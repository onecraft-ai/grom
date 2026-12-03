#!/usr/bin/env node
// Rewrites the managed container-image section of a GitHub Release body. The release workflow
// pipes the current body in and publishes stdout, so everything outside the markers stays
// operator-owned text. `--check-tag <tag>` only validates a release tag and prints its version,
// so the workflow can refuse an unsupported tag before it builds or pushes anything.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const RELEASE_IMAGES_START = "<!-- grom:release-images:start -->";
export const RELEASE_IMAGES_END = "<!-- grom:release-images:end -->";

const COORDINATOR_IMAGE = "ghcr.io/onecraft-ai/grom";
const CODEX_IMAGE = "ghcr.io/onecraft-ai/grom-codex";
const CLAUDE_MESSAGES_IMAGE = "ghcr.io/onecraft-ai/grom-claude-messages";
const SOURCE_REPOSITORY = "https://github.com/onecraft-ai/grom.git";

const TAG_PATTERN = /^v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/u;
const COMMIT_PATTERN = /^[0-9a-f]{40}$/u;
const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/u;

function requireMatch(name, value, pattern, expected) {
  if (typeof value !== "string" || !pattern.test(value)) {
    throw new Error(`${name} must be ${expected}, got ${JSON.stringify(value)}`);
  }
  return value;
}

function occurrences(text, needle) {
  const positions = [];
  for (let index = text.indexOf(needle); index !== -1; index = text.indexOf(needle, index + 1)) {
    positions.push(index);
  }
  return positions;
}

function renderSection({ version, sourceSha, gromDigest, codexDigest, claudeMessagesDigest }) {
  const coordinator = `${COORDINATOR_IMAGE}@${gromDigest}`;
  const codex = `${CODEX_IMAGE}@${codexDigest}`;
  const claudeMessages = `${CLAUDE_MESSAGES_IMAGE}@${claudeMessagesDigest}`;
  return [
    RELEASE_IMAGES_START,
    "## Container images",
    "",
    `Built for \`linux/amd64\` and \`linux/arm64\` from source commit \`${sourceSha}\`.`,
    "Pin these digests; each image carries an SBOM, build provenance, and a GitHub artifact",
    "attestation.",
    "",
    `- Coordinator: \`${coordinator}\``,
    `- Codex provider: \`${codex}\``,
    `- Claude Messages provider: \`${claudeMessages}\``,
    "",
    "The coordinator starts provider and compute containers with `--pull never`, so pull the",
    "images you run beforehand. Set `GROM_CODEX_IMAGE` to the pinned Codex reference and, when",
    "`engine.providers.claude.runtime: messages_api` is configured, set `GROM_CLAUDE_IMAGE` to the",
    "pinned Claude Messages reference:",
    "",
    "```sh",
    `docker pull ${coordinator}`,
    `docker pull ${codex}`,
    `docker pull ${claudeMessages}`,
    "```",
    "",
    "### Claude provider images",
    "",
    "The Claude provider has two runtimes, and `GROM_CLAUDE_IMAGE` must match the configured one.",
    "`messages_api` runs in the published `grom-claude-messages` image above, which installs the",
    "Apache-2.0 `@anthropic-ai/sdk`. `agent_sdk`, the default, runs in `grom-claude`, which is not",
    "published: `docker/claude.Dockerfile` installs `@anthropic-ai/claude-agent-sdk`, which",
    "Anthropic PBC distributes under proprietary terms (see `NOTICE`). For `agent_sdk`, build it",
    "locally from this exact commit and set `GROM_CLAUDE_IMAGE` to the printed image ID:",
    "",
    "```sh",
    `GROM_CLAUDE_CONTEXT=${SOURCE_REPOSITORY}#${sourceSha} \\`,
    "  docker compose -f compose.claude.yaml --profile claude build claude-image",
    `docker image inspect --format '{{.Id}}' grom-claude:${version}`,
    "```",
    RELEASE_IMAGES_END,
  ].join("\n");
}

/**
 * Returns the version of a supported release tag (`v<major>.<minor>.<patch>` with an optional
 * `-<prerelease>`). Build metadata (`+...`) is rejected: `+` is not valid in an image tag.
 */
export function parseReleaseTag(tag) {
  return requireMatch("tag", tag, TAG_PATTERN, "v<major>.<minor>.<patch>[-<prerelease>]").slice(1);
}

/**
 * Returns `body` with the managed image section inserted or replaced. Malformed markers throw
 * instead of guessing which text the operator meant to keep.
 */
export function renderReleaseImageNotes(
  body,
  { tag, sourceSha, gromDigest, codexDigest, claudeMessagesDigest },
) {
  if (typeof body !== "string") throw new Error("release body must be a string");
  const version = parseReleaseTag(tag);
  const section = renderSection({
    version,
    sourceSha: requireMatch("source commit", sourceSha, COMMIT_PATTERN, "40 lowercase hex"),
    gromDigest: requireMatch("grom digest", gromDigest, DIGEST_PATTERN, "sha256:<64 hex>"),
    codexDigest: requireMatch("codex digest", codexDigest, DIGEST_PATTERN, "sha256:<64 hex>"),
    claudeMessagesDigest: requireMatch(
      "claude messages digest",
      claudeMessagesDigest,
      DIGEST_PATTERN,
      "sha256:<64 hex>",
    ),
  });

  const starts = occurrences(body, RELEASE_IMAGES_START);
  const ends = occurrences(body, RELEASE_IMAGES_END);
  if (starts.length === 0 && ends.length === 0) {
    const existing = body.trimEnd();
    return existing === "" ? `${section}\n` : `${existing}\n\n${section}\n`;
  }
  if (starts.length !== 1 || ends.length !== 1) {
    throw new Error(
      `release body must contain at most one managed section, found ${starts.length} start and ${ends.length} end markers`,
    );
  }
  const [start] = starts;
  const [end] = ends;
  if (end < start) throw new Error("release body has the end marker before the start marker");
  return `${body.slice(0, start)}${section}${body.slice(end + RELEASE_IMAGES_END.length)}`;
}

function main(argv) {
  if (argv[0] === "--check-tag") {
    if (argv.length !== 2) throw new Error("usage: release-image-notes.mjs --check-tag <tag>");
    process.stdout.write(`${parseReleaseTag(argv[1])}\n`);
    return;
  }
  if (argv.length !== 0) throw new Error(`unexpected arguments: ${argv.join(" ")}`);
  const body = readFileSync(0, "utf8");
  process.stdout.write(
    renderReleaseImageNotes(body, {
      tag: process.env.RELEASE_TAG,
      sourceSha: process.env.SOURCE_SHA,
      gromDigest: process.env.GROM_DIGEST,
      codexDigest: process.env.CODEX_DIGEST,
      claudeMessagesDigest: process.env.CLAUDE_MESSAGES_DIGEST,
    }),
  );
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(
      `release-image-notes: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  }
}
