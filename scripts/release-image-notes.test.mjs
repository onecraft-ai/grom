import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  parseReleaseTag,
  RELEASE_IMAGES_END,
  RELEASE_IMAGES_START,
  renderReleaseImageNotes,
} from "./release-image-notes.mjs";

const script = fileURLToPath(new URL("./release-image-notes.mjs", import.meta.url));
// Tags the release workflow must refuse before it builds or pushes an image.
const unsupportedTags = [
  "0.17.0",
  "v0.17",
  "v0.17.0.1",
  "v0.17.0+build.1",
  "v0.17.0-rc.1+build.1",
  "v0.17.0-",
  "v0.17.0-rc_1",
  "V0.17.0",
  " v0.17.0",
  "v0.17.0\n",
  "release",
  "",
];

const inputs = {
  tag: "v0.16.0",
  sourceSha: "0123456789abcdef0123456789abcdef01234567",
  gromDigest: `sha256:${"a".repeat(64)}`,
  codexDigest: `sha256:${"b".repeat(64)}`,
  claudeMessagesDigest: `sha256:${"c".repeat(64)}`,
};

const sectionOf = (body) =>
  body.slice(
    body.indexOf(RELEASE_IMAGES_START),
    body.indexOf(RELEASE_IMAGES_END) + RELEASE_IMAGES_END.length,
  );

test("empty body becomes the managed section alone", () => {
  const notes = renderReleaseImageNotes("", inputs);
  assert.ok(notes.startsWith(RELEASE_IMAGES_START));
  assert.ok(notes.endsWith(`${RELEASE_IMAGES_END}\n`));
  assert.equal(renderReleaseImageNotes(" \n\n", inputs), notes);
});

test("section names the commit, pinned images, pulls, and the local Claude build", () => {
  const section = sectionOf(renderReleaseImageNotes("", inputs));
  assert.match(section, /0123456789abcdef0123456789abcdef01234567/);
  assert.match(section, /^docker pull ghcr\.io\/onecraft-ai\/grom@sha256:a{64}$/m);
  assert.match(section, /^docker pull ghcr\.io\/onecraft-ai\/grom-codex@sha256:b{64}$/m);
  assert.match(
    section,
    /^- Claude Messages provider: `ghcr\.io\/onecraft-ai\/grom-claude-messages@sha256:c{64}`$/m,
  );
  assert.match(section, /^docker pull ghcr\.io\/onecraft-ai\/grom-claude-messages@sha256:c{64}$/m);
  assert.match(section, /`--pull never`/);
  assert.match(section, /`engine\.providers\.claude\.runtime: messages_api`/);
  assert.match(section, /`GROM_CLAUDE_IMAGE` must match the configured one/);
  assert.match(section, /`@anthropic-ai\/sdk`/);
  assert.match(section, /@anthropic-ai\/claude-agent-sdk/);
  assert.match(section, /`NOTICE`/);
  assert.ok(
    section.includes(
      [
        `GROM_CLAUDE_CONTEXT=https://github.com/onecraft-ai/grom.git#${inputs.sourceSha} \\`,
        "  docker compose -f compose.claude.yaml --profile claude build claude-image",
        "docker image inspect --format '{{.Id}}' grom-claude:0.16.0",
      ].join("\n"),
    ),
  );
  // The agent_sdk image bundles a proprietary SDK: only the Messages image has a registry name.
  assert.doesNotMatch(section, /ghcr\.io\/onecraft-ai\/grom-claude(?!-messages@)/);
});

test("body without a section gets a blank line and the section appended", () => {
  const notes = renderReleaseImageNotes("Release highlights.\n", inputs);
  assert.ok(notes.startsWith(`Release highlights.\n\n${RELEASE_IMAGES_START}\n`));
  assert.equal(renderReleaseImageNotes("Release highlights.", inputs), notes);
});

test("existing section is replaced in place and surrounding bytes are preserved", () => {
  const before = "# v0.16.0\r\n\r\nIntro text.\n\n";
  const after = "\n\n## Changes\n- Item  \n";
  const stale = `${RELEASE_IMAGES_START}\nstale digests\n${RELEASE_IMAGES_END}`;
  const notes = renderReleaseImageNotes(`${before}${stale}${after}`, inputs);
  const fresh = sectionOf(renderReleaseImageNotes("", inputs));
  assert.equal(notes, `${before}${fresh}${after}`);
});

test("rendering is idempotent", () => {
  for (const body of [
    "",
    "Highlights.",
    `Top\n${RELEASE_IMAGES_START}\nx\n${RELEASE_IMAGES_END}`,
  ]) {
    const once = renderReleaseImageNotes(body, inputs);
    assert.equal(renderReleaseImageNotes(once, inputs), once);
  }
});

test("malformed markers throw instead of guessing", () => {
  const section = `${RELEASE_IMAGES_START}\nx\n${RELEASE_IMAGES_END}`;
  for (const body of [
    `${RELEASE_IMAGES_START}\nno end`,
    `no start\n${RELEASE_IMAGES_END}`,
    `${RELEASE_IMAGES_END}\nswapped\n${RELEASE_IMAGES_START}`,
    `${section}\n${section}`,
    `${RELEASE_IMAGES_START}\n${section}`,
  ]) {
    assert.throws(() => renderReleaseImageNotes(body, inputs), /marker/);
  }
});

test("parseReleaseTag returns the version of a supported tag and rejects everything else", () => {
  assert.equal(parseReleaseTag("v0.17.0"), "0.17.0");
  assert.equal(parseReleaseTag("v10.20.30"), "10.20.30");
  assert.equal(parseReleaseTag("v0.17.0-rc.1"), "0.17.0-rc.1");
  assert.equal(parseReleaseTag("v1.0.0-alpha-2.x"), "1.0.0-alpha-2.x");
  for (const tag of [...unsupportedTags, undefined, null, 17]) {
    assert.throws(
      () => parseReleaseTag(tag),
      /^Error: tag must be v<major>\.<minor>\.<patch>\[-<prerelease>\], got /,
      JSON.stringify(tag),
    );
  }
});

test("rendering rejects exactly the tags parseReleaseTag rejects", () => {
  for (const tag of unsupportedTags) {
    assert.throws(() => renderReleaseImageNotes("", { ...inputs, tag }), /^Error: tag must be /);
  }
  const prerelease = renderReleaseImageNotes("", { ...inputs, tag: "v0.17.0-rc.1" });
  assert.match(prerelease, /grom-claude:0\.17\.0-rc\.1$/m);
});

test("malformed pins and tags are rejected", () => {
  const invalid = {
    tag: ["0.16.0", "v0.16", "release", undefined],
    sourceSha: ["0123456", "0123456789ABCDEF0123456789ABCDEF01234567", `${"0".repeat(40)}\n`, ""],
    gromDigest: ["a".repeat(64), `sha256:${"A".repeat(64)}`, `sha256:${"a".repeat(63)}`, ""],
    codexDigest: [`sha512:${"b".repeat(64)}`, `sha256:${"b".repeat(65)}`, undefined],
    claudeMessagesDigest: [
      "latest",
      `sha256:${"c".repeat(63)}`,
      `sha256:${"C".repeat(64)}`,
      undefined,
    ],
  };
  for (const [name, values] of Object.entries(invalid)) {
    for (const value of values) {
      assert.throws(() => renderReleaseImageNotes("", { ...inputs, [name]: value }), Error, name);
    }
  }
  assert.throws(() => renderReleaseImageNotes(undefined, inputs), /release body/);
});

test("CLI --check-tag prints the version or fails without reading stdin or the environment", () => {
  const run = (...argv) =>
    spawnSync(process.execPath, [script, ...argv], {
      env: { PATH: process.env.PATH },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  for (const [tag, version] of [
    ["v0.17.0", "0.17.0"],
    ["v0.17.0-rc.1", "0.17.0-rc.1"],
  ]) {
    const ok = run("--check-tag", tag);
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(ok.stdout, `${version}\n`);
    assert.equal(ok.stderr, "");
  }
  for (const tag of unsupportedTags) {
    const bad = run("--check-tag", tag);
    assert.equal(bad.status, 1, JSON.stringify(tag));
    assert.equal(bad.stdout, "", JSON.stringify(tag));
    assert.match(bad.stderr, /^release-image-notes: tag must be v<major>\.<minor>\.<patch>/);
  }
  for (const argv of [["--check-tag"], ["--check-tag", "v0.17.0", "extra"], ["--unknown"]]) {
    const bad = run(...argv);
    assert.equal(bad.status, 1, JSON.stringify(argv));
    assert.equal(bad.stdout, "", JSON.stringify(argv));
    assert.match(bad.stderr, /^release-image-notes: (?:usage|unexpected arguments)/);
  }
});

test("CLI reads the body from stdin and inputs from the environment", () => {
  const env = {
    PATH: process.env.PATH,
    RELEASE_TAG: inputs.tag,
    SOURCE_SHA: inputs.sourceSha,
    GROM_DIGEST: inputs.gromDigest,
    CODEX_DIGEST: inputs.codexDigest,
    CLAUDE_MESSAGES_DIGEST: inputs.claudeMessagesDigest,
  };
  const ok = spawnSync(process.execPath, [script], { input: "Notes.\n", env, encoding: "utf8" });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout, renderReleaseImageNotes("Notes.\n", inputs));

  const bad = spawnSync(process.execPath, [script], {
    input: "",
    env: { ...env, CODEX_DIGEST: "latest" },
    encoding: "utf8",
  });
  assert.equal(bad.status, 1);
  assert.equal(bad.stdout, "");
  assert.match(bad.stderr, /^release-image-notes: codex digest must be sha256:<64 hex>/);

  const { CLAUDE_MESSAGES_DIGEST: _omitted, ...withoutMessages } = env;
  const missing = spawnSync(process.execPath, [script], {
    input: "",
    env: withoutMessages,
    encoding: "utf8",
  });
  assert.equal(missing.status, 1);
  assert.equal(missing.stdout, "");
  assert.match(
    missing.stderr,
    /^release-image-notes: claude messages digest must be sha256:<64 hex>, got undefined/,
  );
});
