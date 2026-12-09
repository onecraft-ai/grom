import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AnalysisContainerRequest, AnalysisContainerResult } from "./analysis-container.js";
import { GitDiffStore } from "./git-review-source.js";
import {
  artifactViewTool,
  RepositoryToolBroker,
  repositoryDynamicTools,
} from "./repository-tool-broker.js";

const image = `sha256:${"a".repeat(64)}`;
const headSha = "b".repeat(40);
const digest = (value: string): string =>
  `sha256:${createHash("sha256").update(value).digest("hex")}`;

function fixture(): { readonly path: string; readonly cleanup: () => void } {
  const path = mkdtempSync(join(tmpdir(), "grom-tool-broker-"));
  mkdirSync(join(path, "src"));
  writeFileSync(
    join(path, "src", "consumer.ts"),
    [
      "export function consume(value: string) {",
      '  if (value === "new") throw new Error();',
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(join(path, "src", "producer.ts"), 'export const value = "new";\n');
  return { path, cleanup: () => rmSync(path, { recursive: true, force: true }) };
}

function broker(
  sourcePath: string,
  runContainer?: (request: AnalysisContainerRequest) => Promise<AnalysisContainerResult>,
  fullDiff?: string,
): RepositoryToolBroker {
  const content = fullDiff ?? "";
  const diffPath = join(sourcePath, ".trusted-review.diff");
  writeFileSync(diffPath, content);
  const starts: number[] = [];
  let offset = content.startsWith("diff --git ") ? 0 : -1;
  while (offset >= 0) {
    starts.push(offset);
    offset = content.indexOf("\ndiff --git ", offset + 1);
    if (offset >= 0) offset += 1;
  }
  const paths = content
    .split("\n")
    .filter((line) => line.startsWith("diff --git "))
    .map((line) => line.slice(line.lastIndexOf(" b/") + 3));
  const inventory = paths.map((path) => ({
    path,
    status: "modified" as const,
    additions: 1,
    deletions: 1,
  }));
  const inventoryDigest = digest(JSON.stringify(inventory));
  const diffStore = new GitDiffStore({
    path: diffPath,
    digest: digest(content),
    byteLength: Buffer.byteLength(content),
    inventory,
    inventoryDigest,
    sections: starts.map((start, index) => ({
      path: paths[index] ?? "",
      start,
      end: starts[index + 1] ?? Buffer.byteLength(content),
    })),
    anchorRanges: [],
  });
  return new RepositoryToolBroker({
    runId: "run-1",
    headSha,
    sourcePath,
    image,
    knownSecrets: ["controller-secret-value"],
    diffStore,
    commandTimeoutMs: 5_000,
    maxCommandOutputBytes: 8_192,
    maxWorkspaceBytes: 16 * 1024 * 1024,
    now: () => 42,
    ...(runContainer === undefined ? {} : { runContainer }),
  });
}

test("repo_read returns bounded exact-head content and a digest-bound observation", async () => {
  const repository = fixture();
  try {
    const result = await broker(repository.path).execute({
      callId: "read-1",
      tool: "repo_read",
      arguments: { path: "src/consumer.ts", startLine: 2, endLine: 2 },
    });
    const response = JSON.parse(result.content) as Record<string, unknown>;
    assert.equal(response.evidence_id, "tool:read-1");
    assert.equal(response.source, "src/consumer.ts");
    assert.equal(response.provenance_class, "repository_observation");
    assert.equal(response.content, '2:  if (value === "new") throw new Error();');
    assert.equal(
      response.content_digest,
      digest(
        [
          "export function consume(value: string) {",
          '  if (value === "new") throw new Error();',
          "}",
          "",
        ].join("\n"),
      ),
    );
    assert.deepEqual(result.observation, {
      runId: "run-1",
      headSha,
      evidenceId: "tool:read-1",
      provenanceClass: "repository_observation",
      source: "src/consumer.ts",
      contentDigest: response.content_digest,
      support: "supports",
      retrievedAtMs: 42,
      verifierId: "grom-repository-tool-broker",
      verifierVersion: "1",
    });
    assert.match(String(result.completionEvidenceIdentity), /^sha256:[a-f0-9]{64}$/u);
    const whole = await broker(repository.path).execute({
      callId: "read-whole",
      tool: "repo_read",
      arguments: { path: "src/consumer.ts", startLine: 1, endLine: 400 },
    });
    const sameWhole = await broker(repository.path).execute({
      callId: "read-same-whole",
      tool: "repo_read",
      arguments: { path: "src/consumer.ts", startLine: 1, endLine: 399 },
    });
    assert.equal(whole.completionEvidenceIdentity, sameWhole.completionEvidenceIdentity);
    const empty = await broker(repository.path).execute({
      callId: "read-empty",
      tool: "repo_read",
      arguments: { path: "src/consumer.ts", startLine: 100, endLine: 120 },
    });
    assert.equal(empty.completionEvidenceIdentity, undefined);
  } finally {
    repository.cleanup();
  }
});

test("repo_search finds unchanged code but requires a later read for file evidence", async () => {
  const repository = fixture();
  try {
    const result = await broker(repository.path).execute({
      callId: "search-1",
      tool: "repo_search",
      arguments: { query: "throw new Error", path: "src" },
    });
    const response = JSON.parse(result.content) as Record<string, unknown>;
    assert.match(String(response.content), /src\/consumer\.ts:2:/);
    assert.match(String(response.source), /^repo_search:sha256:[a-f0-9]{64}$/u);
  } finally {
    repository.cleanup();
  }
});

test("repo_changes exposes the complete digest-bound inventory by cursor", async () => {
  const repository = fixture();
  const fullDiff = [
    "diff --git a/src/producer.ts b/src/producer.ts",
    "--- a/src/producer.ts",
    "+++ b/src/producer.ts",
    "@@ -1 +1 @@",
    "-old",
    "+new",
    "diff --git a/README.md b/README.md",
    "--- a/README.md",
    "+++ b/README.md",
    "@@ -1 +1 @@",
    "-old",
    "+new",
  ].join("\n");
  try {
    const firstResult = await broker(repository.path, undefined, fullDiff).execute({
      callId: "changes-1",
      tool: "repo_changes",
      arguments: { pageSize: 1 },
    });
    const firstEnvelope = JSON.parse(firstResult.content) as Record<string, unknown>;
    const first = JSON.parse(String(firstEnvelope.content)) as Record<string, unknown>;
    assert.equal(first.total, 2);
    assert.equal(first.cursor, 0);
    assert.equal(first.next_cursor, 1);
    assert.equal((first.files as readonly Record<string, unknown>[])[0]?.path, "src/producer.ts");

    const secondResult = await broker(repository.path, undefined, fullDiff).execute({
      callId: "changes-2",
      tool: "repo_changes",
      arguments: { cursor: 1, pageSize: 1 },
    });
    const secondEnvelope = JSON.parse(secondResult.content) as Record<string, unknown>;
    const second = JSON.parse(String(secondEnvelope.content)) as Record<string, unknown>;
    assert.equal(second.next_cursor, null);
    assert.equal((second.files as readonly Record<string, unknown>[])[0]?.path, "README.md");
  } finally {
    repository.cleanup();
  }
});

test("repo_diff serves one bounded changed hunk without embedding the full diff", async () => {
  const repository = fixture();
  const fullDiff = [
    "diff --git a/src/producer.ts b/src/producer.ts",
    "--- a/src/producer.ts",
    "+++ b/src/producer.ts",
    "@@ -1 +1 @@",
    '-export const value = "old";',
    '+export const value = "new";',
    "diff --git a/README.md b/README.md",
    "--- a/README.md",
    "+++ b/README.md",
    "@@ -1 +1 @@",
    "-old",
    "+new",
  ].join("\n");
  try {
    const result = await broker(repository.path, undefined, fullDiff).execute({
      callId: "diff-1",
      tool: "repo_diff",
      arguments: { path: "src/producer.ts" },
    });
    const payload = JSON.parse(result.content) as Record<string, unknown>;
    assert.equal(payload.source, `repo_diff:${digest(fullDiff)}:path:src/producer.ts:cursor:0`);
    assert.equal(payload.content_digest, digest(String(payload.content)));
    const page = JSON.parse(String(payload.content)) as Record<string, unknown>;
    assert.equal(page.cursor, 0);
    assert.equal(page.next_cursor, null);
    assert.match(String(page.content), /value = "new"/u);
    assert.doesNotMatch(String(page.content), /README/u);
    assert.match(String(result.completionEvidenceIdentity), /^sha256:[a-f0-9]{64}$/u);

    const nextSection = fullDiff.indexOf("\ndiff --git a/README.md") + 1;
    const empty = await broker(repository.path, undefined, fullDiff).execute({
      callId: "diff-empty",
      tool: "repo_diff",
      arguments: { path: "src/producer.ts", cursor: nextSection },
    });
    assert.equal(empty.completionEvidenceIdentity, undefined);

    await assert.rejects(
      broker(repository.path, undefined, fullDiff).execute({
        callId: "diff-2",
        tool: "repo_diff",
        arguments: { path: "src/producer.ts", startLine: 5 },
      }),
      /unsupported fields/u,
    );
  } finally {
    repository.cleanup();
  }
});

test("repo_diff pages a large hunk with a byte cursor", async () => {
  const repository = fixture();
  const fullDiff = [
    "diff --git a/src/producer.ts b/src/producer.ts",
    "--- a/src/producer.ts",
    "+++ b/src/producer.ts",
    "@@ -1 +1 @@",
    `+${"x".repeat(140 * 1024)}`,
  ].join("\n");
  try {
    const result = await broker(repository.path, undefined, fullDiff).execute({
      callId: "diff-large",
      tool: "repo_diff",
      arguments: { path: "src/producer.ts" },
    });
    const payload = JSON.parse(result.content) as Record<string, unknown>;
    const first = JSON.parse(String(payload.content)) as Record<string, unknown>;
    assert.equal(first.cursor, 0);
    assert.equal(first.next_cursor, 128 * 1024);
    const secondResult = await broker(repository.path, undefined, fullDiff).execute({
      callId: "diff-large-2",
      tool: "repo_diff",
      arguments: { path: "src/producer.ts", cursor: first.next_cursor as number },
    });
    const secondPayload = JSON.parse(secondResult.content) as Record<string, unknown>;
    const second = JSON.parse(String(secondPayload.content)) as Record<string, unknown>;
    assert.equal(second.cursor, 128 * 1024);
    assert.equal(second.next_cursor, null);
  } finally {
    repository.cleanup();
  }
});

test("review exposes one shell tool and no CI-owned test runner", () => {
  assert.deepEqual(
    repositoryDynamicTools.map(({ name }) => name),
    ["repo_tree", "repo_changes", "repo_read", "repo_search", "repo_diff", "repo_shell"],
  );
});

test("shell investigations run only in bounded writable compute and retain exit provenance", async () => {
  const repository = fixture();
  const requests: AnalysisContainerRequest[] = [];
  const runContainer = async (
    request: AnalysisContainerRequest,
  ): Promise<AnalysisContainerResult> => {
    requests.push(request);
    return {
      containerName: "compute-1",
      outcome: "failed",
      exitCode: 1,
      stdout: "expected failure\n",
      stderr: "",
    };
  };
  try {
    const toolBroker = broker(repository.path, runContainer);
    const shell = await toolBroker.execute({
      callId: "shell-1",
      tool: "repo_shell",
      arguments: { command: "git grep consume" },
    });
    assert.equal(
      (JSON.parse(shell.content) as Record<string, unknown>).provenance_class,
      "local_experiment",
    );
    assert.equal(requests.length, 1);
    for (const request of requests) {
      assert.equal(request.snapshotPath, realpathSync(repository.path));
      assert.deepEqual(request.allowedEnvironmentNames, []);
      assert.equal(request.providerControlPlane, undefined);
      assert.deepEqual(request.writableWorkspace, { maxBytes: 16 * 1024 * 1024 });
    }
  } finally {
    repository.cleanup();
  }
});

test("repo_diff cannot replay already delivered repo_read content as fresh completion evidence", async () => {
  const repository = fixture();
  const diff = [
    "diff --git a/src/producer.ts b/src/producer.ts",
    "index 1111111..2222222 100644",
    "--- a/src/producer.ts",
    "+++ b/src/producer.ts",
    "@@ -0,0 +1 @@",
    '+export const value = "new";',
    "",
  ].join("\n");
  try {
    const toolBroker = broker(repository.path, undefined, diff);
    const read = await toolBroker.execute({
      callId: "read-current",
      tool: "repo_read",
      arguments: { path: "src/producer.ts" },
    });
    const deliveredDiff = await toolBroker.execute({
      callId: "diff-current",
      tool: "repo_diff",
      arguments: { path: "src/producer.ts" },
    });

    assert.equal(deliveredDiff.completionEvidenceIdentity, read.completionEvidenceIdentity);
  } finally {
    repository.cleanup();
  }
});

test("broker admits internal symlinks but rejects traversal and escaping links", async () => {
  const repository = fixture();
  try {
    await assert.rejects(
      broker(repository.path).execute({
        callId: "read-1",
        tool: "repo_read",
        arguments: { path: "../outside" },
      }),
      /repository path is not readable/,
    );
    symlinkSync("consumer.ts", join(repository.path, "src", "alias.ts"));
    const aliasRead = await broker(repository.path).execute({
      callId: "read-alias",
      tool: "repo_read",
      arguments: { path: "src/alias.ts" },
    });
    assert.equal(
      (JSON.parse(aliasRead.content) as Record<string, unknown>).content_digest,
      digest(
        [
          "export function consume(value: string) {",
          '  if (value === "new") throw new Error();',
          "}",
          "",
        ].join("\n"),
      ),
    );
    const canonicalRead = await broker(repository.path).execute({
      callId: "read-canonical",
      tool: "repo_read",
      arguments: { path: "src/consumer.ts" },
    });
    assert.equal(aliasRead.completionEvidenceIdentity, canonicalRead.completionEvidenceIdentity);
    rmSync(join(repository.path, "src", "alias.ts"));
    symlinkSync("/etc/hosts", join(repository.path, "src", "alias.ts"));
    await assert.rejects(
      broker(repository.path).execute({
        callId: "read-escaping-alias",
        tool: "repo_read",
        arguments: { path: "src/alias.ts" },
      }),
      /outside exact head/,
    );
    rmSync(join(repository.path, "src", "alias.ts"));
    writeFileSync(join(repository.path, ".env"), "SAFE=false\n");
    const environmentFile = await broker(repository.path).execute({
      callId: "read-environment-file",
      tool: "repo_read",
      arguments: { path: ".env" },
    });
    assert.match(JSON.stringify(environmentFile.content), /SAFE=false/);
  } finally {
    repository.cleanup();
  }
});

// Search results must report truncation. Otherwise a review can mistake an incomplete class sweep
// for an exhaustive one.
test("repo_search names its own truncation instead of implying complete coverage", async () => {
  const repository = fixture();
  try {
    writeFileSync(
      join(repository.path, "src", "many.ts"),
      Array.from({ length: 150 }, (_, index) => `export const needle${String(index)} = 1;`).join(
        "\n",
      ),
    );
    const result = await broker(repository.path).execute({
      callId: "search-truncated",
      tool: "repo_search",
      arguments: { query: "needle", path: "src" },
    });
    const content = String((JSON.parse(result.content) as Record<string, unknown>).content);
    assert.match(content, /^\[repo_search truncated at 100 matches\b/u);
    assert.match(content, /incomplete/u);
    assert.equal(content.split("\n").filter((line) => line.includes("needle")).length, 100);
  } finally {
    repository.cleanup();
  }
});

test("repo_search names files it never searched because of their size", async () => {
  const repository = fixture();
  try {
    writeFileSync(
      join(repository.path, "src", "huge.ts"),
      `const needle = 1;\n${"x".repeat(1024 * 1024)}`,
    );
    const result = await broker(repository.path).execute({
      callId: "search-skipped",
      tool: "repo_search",
      arguments: { query: "needle", path: "src" },
    });
    const content = String((JSON.parse(result.content) as Record<string, unknown>).content);
    assert.match(content, /^\[repo_search skipped 1 file over 1048576 bytes\b/mu);
    assert.doesNotMatch(content, /huge\.ts:1:/u);
  } finally {
    repository.cleanup();
  }
});

test("an unlimited repo_search result carries no notice line", async () => {
  const repository = fixture();
  try {
    const result = await broker(repository.path).execute({
      callId: "search-clean",
      tool: "repo_search",
      arguments: { query: "throw new Error", path: "src" },
    });
    const content = String((JSON.parse(result.content) as Record<string, unknown>).content);
    assert.doesNotMatch(content, /^\[repo_search/mu);
  } finally {
    repository.cleanup();
  }
});

// Count oversized files only within the requested path. A large root package-lock.json should not
// make a scoped search look incomplete.
test("repo_search counts only the oversized files inside the requested path", async () => {
  const repository = fixture();
  try {
    writeFileSync(join(repository.path, "package-lock.json"), "x".repeat(1024 * 1024 + 1));
    const result = await broker(repository.path).execute({
      callId: "search-scoped",
      tool: "repo_search",
      arguments: { query: "throw new Error", path: "src" },
    });
    const content = String((JSON.parse(result.content) as Record<string, unknown>).content);
    assert.doesNotMatch(content, /^\[repo_search/mu);
    assert.match(content, /src\/consumer\.ts:2:/u);
  } finally {
    repository.cleanup();
  }
});

test("repo_search still names oversized files when they sit inside the requested path", async () => {
  const repository = fixture();
  try {
    writeFileSync(join(repository.path, "package-lock.json"), "x".repeat(1024 * 1024 + 1));
    writeFileSync(join(repository.path, "src", "huge.ts"), "y".repeat(1024 * 1024 + 1));
    const result = await broker(repository.path).execute({
      callId: "search-scoped-hit",
      tool: "repo_search",
      arguments: { query: "throw new Error", path: "src" },
    });
    const parsed = JSON.parse(result.content) as Record<string, unknown>;
    const content = String(parsed.content);
    assert.match(content, /^\[repo_search skipped 1 file over 1048576 bytes \(src\/huge\.ts\)/mu);
    assert.deepEqual(parsed.omissions, [
      { path: "src/huge.ts", reason: "exceeds_max_read_bytes", max_read_bytes: 1024 * 1024 },
    ]);
  } finally {
    repository.cleanup();
  }
});

test("repo_search supports cursor pagination past 100 matches and queries over 200 chars", async () => {
  const repository = fixture();
  try {
    const longPrefix = "q".repeat(250);
    writeFileSync(
      join(repository.path, "src", "many.ts"),
      Array.from(
        { length: 150 },
        (_, index) => `export const ${longPrefix}_${String(index)} = 1;`,
      ).join("\n"),
    );
    const page1 = await broker(repository.path).execute({
      callId: "search-page-1",
      tool: "repo_search",
      arguments: { query: longPrefix, path: "src" },
    });
    const parsed1 = JSON.parse(page1.content) as Record<string, unknown>;
    assert.equal(parsed1.cursor, 0);
    assert.equal(parsed1.nextCursor, 100);
    assert.equal(parsed1.next_cursor, 100);
    const lines1 = String(parsed1.content)
      .split("\n")
      .filter((line) => line.includes(longPrefix));
    assert.equal(lines1.length, 100);

    const page2 = await broker(repository.path).execute({
      callId: "search-page-2",
      tool: "repo_search",
      arguments: { query: longPrefix, path: "src", cursor: 100 },
    });
    const parsed2 = JSON.parse(page2.content) as Record<string, unknown>;
    assert.equal(parsed2.cursor, 100);
    assert.equal(parsed2.nextCursor, null);
    assert.equal(parsed2.next_cursor, null);
    assert.doesNotMatch(String(parsed2.content), /^\[repo_search truncated/mu);
    const lines2 = String(parsed2.content)
      .split("\n")
      .filter((line) => line.includes(longPrefix));
    assert.equal(lines2.length, 50);
  } finally {
    repository.cleanup();
  }
});

test("repo_read and repo_search handle >1 MiB files and >1M lines when configured", async () => {
  const repository = fixture();
  try {
    const largeContent = `const needle = 1;\n${"x".repeat(1024 * 1024 + 100)}\n`;
    writeFileSync(join(repository.path, "src", "huge.ts"), largeContent);
    const unlimitedBroker = new RepositoryToolBroker({
      runId: "run-1",
      headSha,
      sourcePath: repository.path,
      image: "grom-analysis:latest",
      knownSecrets: [],
      commandTimeoutMs: 5_000,
      maxCommandOutputBytes: 4_096,
      maxReadBytes: "unlimited",
      maxReadLines: 2_000,
    });
    const searchResult = await unlimitedBroker.execute({
      callId: "search-huge",
      tool: "repo_search",
      arguments: { query: "needle", path: "src" },
    });
    const parsedSearch = JSON.parse(searchResult.content) as Record<string, unknown>;
    assert.doesNotMatch(String(parsedSearch.content), /^\[repo_search skipped/mu);
    assert.match(String(parsedSearch.content), /src\/huge\.ts:1:const needle = 1;/u);

    const readResult = await unlimitedBroker.execute({
      callId: "read-huge",
      tool: "repo_read",
      arguments: { path: "src/huge.ts", startLine: 1, endLine: 2 },
    });
    const parsedRead = JSON.parse(readResult.content) as Record<string, unknown>;
    assert.match(String(parsedRead.content), /^1:const needle = 1;/u);
    assert.equal(parsedRead.next_start_line, 3);

    const highLineResult = await unlimitedBroker.execute({
      callId: "read-high-line",
      tool: "repo_read",
      arguments: { path: "src/consumer.ts", startLine: 1_000_005, endLine: 1_000_010 },
    });
    assert.equal(highLineResult.success, true);
  } finally {
    repository.cleanup();
  }
});

test("artifact_view returns only an attached image by ID with metadata and observation", async (t) => {
  const { path, cleanup } = fixture();
  t.after(cleanup);
  const artifact = {
    id: "artifact-1",
    name: "screenshot.png",
    width: 32,
    height: 24,
    byteLength: 42,
    contentDigest: digest("artifact fixture"),
    image: { mimeType: "image/png" as const, data: "png-fixture-payload" },
  };
  const options = {
    runId: "run-1",
    headSha,
    sourcePath: path,
    image,
    knownSecrets: [],
    commandTimeoutMs: 1000,
    maxCommandOutputBytes: 8192,
    now: () => 42,
  };
  const call = { callId: "view-1", tool: "artifact_view", arguments: { id: artifact.id } };
  assert.ok(!repositoryDynamicTools.some(({ name }) => name === "artifact_view"));
  assert.match(artifactViewTool([artifact]).description, /artifact-1/u);
  await assert.rejects(new RepositoryToolBroker(options).execute(call), /attached artifact id/u);
  const attached = new RepositoryToolBroker({ ...options, operatorArtifacts: [artifact] });
  await assert.rejects(
    attached.execute({ ...call, arguments: { id: "src/consumer.ts" } }),
    /attached artifact id/u,
  );
  await assert.rejects(
    attached.execute({ ...call, arguments: { id: artifact.id, path: "/etc/passwd" } }),
    /unsupported fields/u,
  );
  const result = await attached.execute(call);
  assert.equal(result.success, true);
  assert.deepEqual(result.image, artifact.image);
  assert.equal(result.completionEvidenceIdentity, undefined);
  assert.deepEqual(JSON.parse(result.content), {
    evidence_id: "tool:view-1",
    provenance_class: "operator_artifact",
    source: "operator_artifact:artifact-1",
    content_digest: artifact.contentDigest,
    support: "supports",
    id: artifact.id,
    name: artifact.name,
    width: 32,
    height: 24,
    byte_length: 42,
    mime_type: "image/png",
    content: "Untrusted operator-supplied PNG.",
  });
  assert.deepEqual(result.observation, {
    runId: "run-1",
    headSha,
    evidenceId: "tool:view-1",
    provenanceClass: "operator_artifact",
    source: "operator_artifact:artifact-1",
    contentDigest: artifact.contentDigest,
    support: "supports",
    retrievedAtMs: 42,
    verifierId: "grom-repository-tool-broker",
    verifierVersion: "1",
  });
  const repeated = await attached.execute({ ...call, callId: "view-2" });
  assert.equal(repeated.success, true);
  assert.equal(repeated.image, undefined);
  assert.deepEqual(JSON.parse(repeated.content), {
    ...JSON.parse(result.content),
    evidence_id: "tool:view-2",
    content: "Untrusted operator-supplied PNG. This image was already attached in this session.",
  });
  const fresh = new RepositoryToolBroker({ ...options, operatorArtifacts: [artifact] });
  assert.deepEqual((await fresh.execute(call)).image, artifact.image);
});

test("repo_tree lists repository paths safely and deliveredRanges records exact read and search lines", async () => {
  const repository = fixture();
  try {
    mkdirSync(join(repository.path, ".git"));
    writeFileSync(join(repository.path, ".git", "HEAD"), "ref: refs/heads/main\n");
    symlinkSync("/etc/passwd", join(repository.path, "src", "escape.txt"));
    const b = broker(repository.path);
    const treeResult = await b.execute({
      callId: "tree-1",
      tool: "repo_tree",
      arguments: { path: "src", maxDepth: 2 },
    });
    assert.equal(treeResult.success, true);
    const treePayload = JSON.parse(treeResult.content) as {
      content: string;
      next_cursor: number | null;
    };
    assert.equal(treePayload.next_cursor, null);
    assert.match(treePayload.content, /src\/consumer\.ts/u);
    assert.match(treePayload.content, /src\/producer\.ts/u);
    assert.doesNotMatch(treePayload.content, /\.git|escape\.txt/u);

    const readResult = await b.execute({
      callId: "read-2",
      tool: "repo_read",
      arguments: { path: "src/consumer.ts", startLine: 1, endLine: 2 },
    });
    assert.equal(readResult.success, true);
    const searchResult = await b.execute({
      callId: "search-2",
      tool: "repo_search",
      arguments: { query: 'value = "new"' },
    });
    assert.equal(searchResult.success, true);

    const ranges = b.deliveredRanges();
    assert.equal(ranges.length, 2);
    assert.equal(ranges[0]?.path, "src/consumer.ts");
    assert.equal(ranges[0]?.startLine, 1);
    assert.equal(ranges[0]?.endLine, 2);
    assert.equal(ranges[0]?.evidenceId, "tool:read-2");
    assert.equal(ranges[1]?.path, "src/producer.ts");
    assert.equal(ranges[1]?.startLine, 1);
    assert.equal(ranges[1]?.endLine, 1);
    assert.equal(ranges[1]?.evidenceId, "tool:search-2");

    writeFileSync(
      join(repository.path, "src", "pem.txt"),
      [
        "line 1",
        `-----BEGIN ${"PRIVATE KEY"}-----`,
        "secret-body-line-3",
        `-----END ${"PRIVATE KEY"}-----`,
        "line 5 after pem",
      ].join("\n"),
    );
    await b.execute({
      callId: "read-pem",
      tool: "repo_read",
      arguments: { path: "src/pem.txt", startLine: 1, endLine: 5 },
    });
    const pemRange = b.deliveredRanges().find((item) => item.path === "src/pem.txt");
    assert.ok(pemRange !== undefined);
    assert.equal(pemRange.lines.length, 5);
    assert.equal(pemRange.lines[1], "[REDACTED PEM]");
    assert.equal(pemRange.lines[4], "line 5 after pem");
  } finally {
    repository.cleanup();
  }
});
