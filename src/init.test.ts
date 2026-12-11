import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { parse } from "yaml";
import { parseGromConfig, resolveGromConfig } from "./grom-config.js";
import { initializeGrom } from "./init.js";
import { GROM_VERSION } from "./version.js";

// `_PATH` variables point to files, while `HOME`/`DIRECTORY` point to host directories. Optional
// subscription homes are commented out but must still name directories that init created.
const stateDirectoryVariables = /^(?:# )?GROM_[A-Z_]*(?:HOME|DIRECTORY)=(.+)$/gm;

test("init creates every state directory its .env.example declares", () => {
  const root = mkdtempSync(join(tmpdir(), "grom-init-"));
  try {
    initializeGrom(root);
    const dataDirectory = resolve(root, "data");
    const example = readFileSync(resolve(root, ".env.example"), "utf8");
    const declared: string[] = [];
    for (const match of example.matchAll(stateDirectoryVariables)) {
      const value = match[1];
      if (value !== undefined) declared.push(value);
    }
    assert.ok(declared.length >= 2, `declared state directories: ${String(declared.length)}`);
    for (const path of declared) {
      assert.ok(path.startsWith(`${dataDirectory}/`), path);
      assert.ok(statSync(path).isDirectory(), path);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("init compose runs grom under an init that reaps orphaned git daemons", () => {
  const root = mkdtempSync(join(tmpdir(), "grom-init-"));
  try {
    initializeGrom(root);
    assert.match(readFileSync(resolve(root, "compose.yaml"), "utf8"), /^ {4}init: true$/m);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("init config selects API-key credentials for both providers and resolves", () => {
  const root = mkdtempSync(join(tmpdir(), "grom-init-"));
  try {
    initializeGrom(root);
    const text = readFileSync(resolve(root, "config/grom.yaml"), "utf8");
    const { config } = resolveGromConfig(parseGromConfig(text), undefined);
    assert.equal(config.engine.providers.codex.enabled, true);
    assert.equal(config.engine.providers.codex.credential, "api_key");
    assert.equal(config.engine.providers.claude.enabled, false);
    assert.equal(config.engine.providers.claude.credential, "api_key");
    assert.equal(config.engine.providers.claude.runtime, "agent_sdk");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the deployment templates show valid, disabled merge queue settings", () => {
  const root = mkdtempSync(join(tmpdir(), "grom-init-"));
  try {
    initializeGrom(root);
    for (const [configPath, envPath] of [
      [resolve(root, "config/grom.yaml"), resolve(root, ".env.example")],
      ["deploy/reference/grom.example.yaml", "deploy/reference/.env.example"],
    ] as const) {
      const config = readFileSync(configPath, "utf8");
      const { queue } = parseGromConfig(config);
      assert.equal(queue, undefined);
      const queueExample = /^# queue:\n(?:^# {3,}[^\n]*\n)+/mu.exec(config)?.[0];
      assert.ok(queueExample);
      const uncommented = queueExample.replace(/^# /gmu, "");
      assert.deepEqual(parseGromConfig(`version: 1\n${uncommented}`).queue, {
        enabled: false,
        mode: "shadow",
        optIn: { commands: true, label: "queue" },
        batch: { minSize: 1, maxSize: 3, minWaitSeconds: 0 },
        lanes: { depth: 2, barrierGlobs: [] },
        checkRun: { enabled: false },
        speculation: { confirmFailedSingleton: false },
        workflowChanges: "block",
      });
      const environment = readFileSync(envPath, "utf8");
      assert.doesNotMatch(environment, /GROM_QUEUE_REPO_(?:OWNER|NAME)/u);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("init config shows the Claude runtime next to the credential and both runtimes resolve", () => {
  const root = mkdtempSync(join(tmpdir(), "grom-init-"));
  try {
    initializeGrom(root);
    const text = readFileSync(resolve(root, "config/grom.yaml"), "utf8");
    assert.match(
      text,
      /^ {6}credential: api_key # api_key \| subscription \| gateway\n {6}# agent_sdk \(default\): locally built grom-claude image; api_key \| subscription \| gateway\n {6}# messages_api: published ghcr\.io\/onecraft-ai\/grom-claude-messages image; api_key \| gateway\n {6}runtime: agent_sdk\n/mu,
    );
    const messages = text.replace(/^ {6}runtime: agent_sdk$/mu, "      runtime: messages_api");
    assert.notEqual(messages, text);
    const { config } = resolveGromConfig(parseGromConfig(messages), undefined);
    assert.equal(config.engine.providers.claude.runtime, "messages_api");
    assert.equal(config.engine.providers.claude.credential, "api_key");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("init environment example leads with provider API keys and keeps homes optional", () => {
  const root = mkdtempSync(join(tmpdir(), "grom-init-"));
  try {
    initializeGrom(root);
    const example = readFileSync(resolve(root, ".env.example"), "utf8");
    const settings = example
      .split("\n")
      .filter((line) => /^(?:# )?[A-Z][A-Z0-9_]*=/u.test(line))
      .map((line) => line.replace(/^# /u, "").split("=")[0]);
    assert.deepEqual(settings.slice(0, 2), ["OPENAI_API_KEY", "ANTHROPIC_API_KEY"]);
    assert.match(example, /^OPENAI_API_KEY=$/m);
    assert.match(example, /^# ANTHROPIC_API_KEY=$/m);
    assert.match(example, /^# GROM_CODEX_HOME=.+$/m);
    assert.match(example, /^# GROM_CLAUDE_HOME=.+$/m);
    assert.doesNotMatch(example, /^GROM_(?:CODEX|CLAUDE)_HOME=/m);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const hostStateVariables =
  /^(?:# )?(GROM_HOST_STATE_PATH|GROM_DATABASE_PATH|GROM_CODEX_HOME|GROM_CLAUDE_HOME|GROM_LOG_DIRECTORY)=(.*)$/gmu;

function declaredHostStateValues(example: string): ReadonlyMap<string, string> {
  return new Map(
    [...example.matchAll(hostStateVariables)].map((match) => [match[1] ?? "", match[2] ?? ""]),
  );
}

test("init derives every host state variable from an explicit host state path", () => {
  const root = mkdtempSync(join(tmpdir(), "grom-init-"));
  try {
    initializeGrom(root, { hostStatePath: "/srv/grom/data" });
    const example = readFileSync(resolve(root, ".env.example"), "utf8");
    assert.deepEqual(Object.fromEntries(declaredHostStateValues(example)), {
      GROM_HOST_STATE_PATH: "/srv/grom/data",
      GROM_DATABASE_PATH: "/srv/grom/data/grom.sqlite",
      GROM_CODEX_HOME: "/srv/grom/data/codex-home",
      GROM_CLAUDE_HOME: "/srv/grom/data/claude-home",
      GROM_LOG_DIRECTORY: "/srv/grom/data/logs",
    });
    assert.ok(!example.includes(root), "no line may mention the init directory");
    const declaredDirectories = [...example.matchAll(stateDirectoryVariables)].map(
      (match) => match[1] ?? "",
    );
    assert.ok(declaredDirectories.length >= 2);
    for (const path of declaredDirectories) {
      assert.ok(path.startsWith("/srv/grom/data/"), path);
      const local = resolve(root, "data", path.slice("/srv/grom/data/".length));
      assert.ok(statSync(local).isDirectory(), local);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("init normalizes trailing and repeated slashes of the host state path", () => {
  const root = mkdtempSync(join(tmpdir(), "grom-init-"));
  try {
    initializeGrom(root, { hostStatePath: "/srv//grom/data///" });
    const example = readFileSync(resolve(root, ".env.example"), "utf8");
    const values = declaredHostStateValues(example);
    assert.equal(values.get("GROM_HOST_STATE_PATH"), "/srv/grom/data");
    assert.equal(values.get("GROM_DATABASE_PATH"), "/srv/grom/data/grom.sqlite");
    assert.doesNotMatch(example, /\/\//u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const composeUnsafe =
  /must not contain whitespace, control characters, or any of \$ : , ' " \\ # /u;

// Each fragment would be reinterpreted by Compose: in the unquoted .env value or in the short
// `source:target` bind-mount syntax.
const composeUnsafeFragments: readonly string[] = [
  "$HOME",
  `\${HOME}`,
  "$$",
  "a:b",
  "a,ro",
  "a b",
  "a\tb",
  "a\u00a0b",
  "a'b",
  'a"b',
  "a\\b",
  "a#b",
  " #comment",
  "a\0b",
  "a\rb",
  "a\nb",
  "a\u001bb",
  "a\u007fb",
];

test("init rejects an unusable host state path before creating anything", () => {
  const rejected: Array<readonly [string, RegExp]> = [
    ["", /^Error: --host-state-path must not be empty$/u],
    ["srv/grom/data", /--host-state-path must be an absolute POSIX path/u],
    ["./data", /--host-state-path must be an absolute POSIX path/u],
    ["-/srv/grom/data", /--host-state-path must be an absolute POSIX path/u],
    ["/", /--host-state-path must not be the filesystem root/u],
    ["///", /--host-state-path must not be the filesystem root/u],
    [" /srv/grom/data", composeUnsafe],
    ["/srv/grom/data ", composeUnsafe],
    ["'/srv/grom/data'", composeUnsafe],
    ["C:\\grom\\data", composeUnsafe],
  ];
  for (const fragment of composeUnsafeFragments) {
    rejected.push([`/srv/${fragment}/data`, composeUnsafe]);
  }
  for (const [hostStatePath, message] of rejected) {
    const root = mkdtempSync(join(tmpdir(), "grom-init-"));
    try {
      assert.throws(
        () => initializeGrom(root, { hostStatePath }),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.match(String(error), message, JSON.stringify(hostStatePath));
          assert.ok(error.message.startsWith("--host-state-path "), error.message);
          return true;
        },
      );
      assert.deepEqual(readdirSync(root), [], JSON.stringify(hostStatePath));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("init rejects a Compose-unsafe default state path before creating the directory", () => {
  const parent = mkdtempSync(join(tmpdir(), "grom-init-"));
  try {
    for (const fragment of composeUnsafeFragments) {
      // NUL cannot appear in any real path; the explicit --host-state-path case covers it.
      if (fragment.includes("\0")) continue;
      const directory = join(parent, fragment, "instance");
      assert.throws(
        () => initializeGrom(directory),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.match(error.message, composeUnsafe, JSON.stringify(fragment));
          assert.ok(
            error.message.startsWith("the <directory>/data state path derived from --directory "),
            error.message,
          );
          return true;
        },
      );
      assert.equal(existsSync(directory), false, JSON.stringify(fragment));
      assert.deepEqual(readdirSync(parent), [], JSON.stringify(fragment));
    }
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("init accepts an explicit host state path from a Compose-unsafe init directory", () => {
  const parent = mkdtempSync(join(tmpdir(), "grom-init-"));
  try {
    // Inside a container the init directory is only a mount point; its own name never reaches
    // .env, so only the explicit host path has to be Compose-safe.
    const directory = join(parent, "my instance");
    initializeGrom(directory, { hostStatePath: "/srv/grom/data" });
    const example = readFileSync(resolve(directory, ".env.example"), "utf8");
    assert.equal(declaredHostStateValues(example).get("GROM_HOST_STATE_PATH"), "/srv/grom/data");
    assert.ok(!example.includes(parent), "no line may mention the init directory");
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("init writes only Compose-safe state values that Compose reads back unchanged", () => {
  const root = mkdtempSync(join(tmpdir(), "grom-init-"));
  try {
    initializeGrom(root, { hostStatePath: "/srv/grom-1/data_2/v1.0/@state+x=y" });
    const example = readFileSync(resolve(root, ".env.example"), "utf8");
    const values = declaredHostStateValues(example);
    assert.equal(values.get("GROM_HOST_STATE_PATH"), "/srv/grom-1/data_2/v1.0/@state+x=y");
    for (const value of values.values()) {
      assert.doesNotMatch(value, /[\s$:,'"\\#]/u, value);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("init writes a local-build-only Claude Compose file next to a GHCR coordinator Compose", () => {
  const root = mkdtempSync(join(tmpdir(), "grom-init-"));
  try {
    const result = initializeGrom(root);
    assert.ok(result.created.includes(resolve(root, "compose.claude.yaml")));
    const claudeText = readFileSync(resolve(root, "compose.claude.yaml"), "utf8");
    const claude = parse(claudeText) as { services: Record<string, Record<string, unknown>> };
    assert.deepEqual(Object.keys(claude), ["services"]);
    assert.deepEqual(Object.keys(claude.services), ["claude-image"]);
    const service = claude.services["claude-image"] as {
      profiles: unknown;
      image: unknown;
      build: { context: string; dockerfile: unknown };
    };
    assert.deepEqual(service.profiles, ["claude"]);
    assert.equal(service.image, `grom-claude:${GROM_VERSION}`);
    assert.equal(service.build.dockerfile, "docker/claude.Dockerfile");
    assert.equal(
      service.build.context,
      "${GROM_CLAUDE_CONTEXT:?set GROM_CLAUDE_CONTEXT to your local GROM checkout path or " +
        "https://github.com/onecraft-ai/grom.git#<40-char-sha>}",
    );
    assert.deepEqual(Object.keys(service.build).sort(), ["context", "dockerfile"]);

    const composeText = readFileSync(resolve(root, "compose.yaml"), "utf8");
    const compose = parse(composeText) as { services: Record<string, Record<string, unknown>> };
    assert.deepEqual(Object.keys(compose.services), ["grom"]);
    const grom = compose.services.grom as Record<string, unknown>;
    // No tag fallback: Compose must refuse to start until the operator pins the coordinator.
    assert.equal(
      grom.image,
      "${GROM_IMAGE:?set GROM_IMAGE to the digest-pinned ghcr.io/onecraft-ai/grom@sha256:... " +
        "reference from the GitHub Release}",
    );
    assert.doesNotMatch(composeText, /GROM_IMAGE:-|ghcr\.io\/onecraft-ai\/grom:/u);
    assert.equal(grom.build, undefined);
    assert.doesNotMatch(composeText, /build:|claude/iu);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("init preserves an operator-edited Claude Compose file byte for byte", () => {
  const root = mkdtempSync(join(tmpdir(), "grom-init-"));
  try {
    initializeGrom(root);
    const path = resolve(root, "compose.claude.yaml");
    const edited = "services:\n  claude-image:\n    image: grom-claude:operator\n";
    writeFileSync(path, edited);
    const second = initializeGrom(root);
    assert.ok(second.preserved.includes(path));
    assert.ok(!second.created.includes(path));
    assert.equal(readFileSync(path, "utf8"), edited);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("init environment example leaves the coordinator and Codex images for the operator to pin", () => {
  const root = mkdtempSync(join(tmpdir(), "grom-init-"));
  try {
    initializeGrom(root);
    const example = readFileSync(resolve(root, ".env.example"), "utf8");
    assert.match(example, /^GROM_IMAGE=$/mu);
    assert.equal(example.match(/^#? ?GROM_IMAGE=/gmu)?.length, 1);
    assert.match(example, /ghcr\.io\/onecraft-ai\/grom@sha256:<digest>/u);
    assert.match(example, /grom:local/u);
    // A version tag is mutable and may not exist for an unreleased build.
    assert.doesNotMatch(example, /ghcr\.io\/onecraft-ai\/grom(?:-codex)?:/u);
    assert.match(example, /^GROM_CODEX_IMAGE=$/mu);
    assert.match(example, /^# GROM_CLAUDE_IMAGE=$/mu);
    assert.match(example, /ghcr\.io\/onecraft-ai\/grom-codex@sha256:<digest>/u);
    assert.match(example, /docker compose -f compose\.claude\.yaml --profile claude build/u);
    // Only the messages_api image is published; the agent_sdk grom-claude image never is.
    assert.match(example, /ghcr\.io\/onecraft-ai\/grom-claude-messages@sha256:<digest>/u);
    assert.doesNotMatch(example, /ghcr\.io\/onecraft-ai\/grom-claude[:@]/u);
    assert.doesNotMatch(example, /ghcr\.io\/onecraft-ai\/grom-claude-messages:/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
