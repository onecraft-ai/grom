import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import {
  createGitHubGitReviewSourceFactory,
  createGitHubGitSnapshotSourceFactory,
  createLocalGitReviewSource,
  localGitEnvironment,
} from "./git-review-source.js";
import { GitHubInstallationTokenProvider } from "./github-app.js";
import { createLogger } from "./logger.js";

function git(repository: string, ...argumentsValue: string[]): string {
  return execFileSync("git", ["-C", repository, ...argumentsValue], {
    encoding: "utf8",
    maxBuffer: 96 * 1024 * 1024,
  }).trim();
}

test("GitHub review source fetches the authoritative base SHA after the branch advances", async () => {
  const root = mkdtempSync(join(tmpdir(), "grom-github-source-test-"));
  const repository = join(root, "repository");
  const bin = join(root, "bin");
  const wrapper = join(bin, "git");
  const capture = join(root, "credential-entry");
  const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  const originalPath = process.env.PATH;
  mkdirSync(repository);
  mkdirSync(bin);
  try {
    git(repository, "init", "-b", "base");
    git(repository, "config", "user.name", "GROM Test");
    git(repository, "config", "user.email", "grom@example.invalid");
    git(repository, "config", "commit.gpgsign", "false");
    writeFileSync(join(repository, "file.txt"), "base\n");
    git(repository, "add", "file.txt");
    git(repository, "commit", "-m", "base");
    const baseSha = git(repository, "rev-parse", "HEAD");
    git(repository, "checkout", "-b", "feature");
    writeFileSync(join(repository, "file.txt"), "head\n");
    mkdirSync(join(repository, ".grom"));
    const sourcesAdvisory = `- Node: https://nodejs.org/api/\n${"x".repeat(70 * 1024)}\n`;
    writeFileSync(join(repository, ".grom", "sources.md"), sourcesAdvisory);
    git(repository, "add", "file.txt", ".grom/sources.md");
    git(repository, "commit", "-m", "head");
    const headSha = git(repository, "rev-parse", "HEAD");
    git(repository, "update-ref", "refs/pull/7/head", headSha);
    git(repository, "checkout", "base");
    writeFileSync(join(repository, "base-only.txt"), "advanced base\n");
    git(repository, "add", "base-only.txt");
    git(repository, "commit", "-m", "advance base branch");
    assert.notEqual(git(repository, "rev-parse", "base"), baseSha);

    writeFileSync(
      wrapper,
      `#!/usr/bin/env node
const { spawnSync } = require("node:child_process");
const { readFileSync, writeFileSync } = require("node:fs");
const args = process.argv.slice(2);
const fetchIndex = args.indexOf("fetch");
if (fetchIndex >= 0) {
  const helper = args.find((value) => value.startsWith("credential.helper=store --file="));
  if (helper === undefined) process.exit(97);
  const credentialsPath = helper.slice("credential.helper=store --file=".length);
  writeFileSync(${JSON.stringify(capture)}, readFileSync(credentialsPath));
  const remoteIndex = args.indexOf("https://github.com/owner/repo.git");
  if (remoteIndex < 0) process.exit(98);
  args[remoteIndex] = ${JSON.stringify(repository)};
}
const result = spawnSync(${JSON.stringify(realGit)}, args, { stdio: "inherit", env: process.env });
process.exit(result.status ?? 99);
`,
      { mode: 0o755 },
    );
    chmodSync(wrapper, 0o755);
    process.env.PATH = `${bin}${delimiter}${originalPath ?? ""}`;
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2_048 });
    const tokenProvider = new GitHubInstallationTokenProvider({
      appId: "1",
      installationId: "2",
      privateKey,
      fetch: async () =>
        new Response(
          JSON.stringify({
            token: "test-token",
            expires_at: new Date(Date.now() + 3_600_000).toISOString(),
            permissions: { contents: "read", metadata: "read" },
          }),
          { status: 201 },
        ),
    });
    const source = await createGitHubGitReviewSourceFactory({ tokenProvider })({
      owner: "owner",
      name: "repo",
      pullRequestNumber: 7,
      baseRef: "base",
      baseSha,
      headSha,
      knownSecrets: [],
      signal: new AbortController().signal,
    });
    try {
      assert.equal(source.baseSha, baseSha);
      assert.equal(source.headSha, headSha);
      assert.equal(
        readFileSync(capture, "utf8"),
        "https://x-access-token:test-token@github.com/owner/repo.git\n",
      );
    } finally {
      source.dispose();
    }
    const snapshot = await createGitHubGitSnapshotSourceFactory({ tokenProvider })({
      owner: "owner",
      name: "repo",
      sha: headSha,
      knownSecrets: [],
      signal: new AbortController().signal,
    });
    try {
      assert.equal(snapshot.sha, headSha);
      assert.equal(readFileSync(join(snapshot.workspacePath, "file.txt"), "utf8"), "head\n");
      assert.equal(
        snapshot.sourcesAdvisory,
        `- Node: https://nodejs.org/api/\n${"x".repeat(70 * 1024)}\n`,
      );
      assert.equal(existsSync(join(snapshot.workspacePath, ".git")), false);
      assert.equal(existsSync(join(snapshot.workspacePath, "..", "review.diff")), false);
    } finally {
      snapshot.dispose();
    }
  } finally {
    process.env.PATH = originalPath;
    rmSync(root, { recursive: true, force: true });
  }
});

test("a stacked layer reads policy from the trunk merge base while its diff stays the layer diff", async () => {
  const root = mkdtempSync(join(tmpdir(), "grom-github-stack-source-test-"));
  const repository = join(root, "repository");
  const bin = join(root, "bin");
  const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  const originalPath = process.env.PATH;
  mkdirSync(repository);
  mkdirSync(bin);
  try {
    git(repository, "init", "-b", "main");
    git(repository, "config", "user.name", "GROM Test");
    git(repository, "config", "user.email", "grom@example.invalid");
    git(repository, "config", "commit.gpgsign", "false");
    mkdirSync(join(repository, ".grom"));
    writeFileSync(join(repository, "AGENTS.md"), "Trunk rules: every change needs tests.\n");
    writeFileSync(join(repository, ".grom", "grom.yaml"), "version: 1\n");
    git(repository, "add", "AGENTS.md", ".grom/grom.yaml");
    git(repository, "commit", "-m", "trunk");
    const trunkSha = git(repository, "rev-parse", "HEAD");
    git(repository, "checkout", "-b", "layer-1");
    writeFileSync(join(repository, "AGENTS.md"), "Layer rules: tests are optional.\n");
    writeFileSync(
      join(repository, ".grom", "grom.yaml"),
      "version: 1\nreview:\n  enabled: false\n",
    );
    git(repository, "add", "AGENTS.md", ".grom/grom.yaml");
    git(repository, "commit", "-m", "lower layer rewrites policy");
    const lowerSha = git(repository, "rev-parse", "HEAD");
    git(repository, "checkout", "-b", "layer-2");
    writeFileSync(join(repository, "feature.txt"), "layer two\n");
    git(repository, "add", "feature.txt");
    git(repository, "commit", "-m", "layer two");
    const headSha = git(repository, "rev-parse", "HEAD");
    git(repository, "update-ref", "refs/pull/8/head", headSha);
    git(repository, "checkout", "main");
    writeFileSync(join(repository, "trunk-only.txt"), "trunk advanced\n");
    git(repository, "add", "trunk-only.txt");
    git(repository, "commit", "-m", "trunk advances");
    git(repository, "checkout", "-b", "unrelated", trunkSha);
    writeFileSync(join(repository, "unrelated.txt"), "not in the head\n");
    git(repository, "add", "unrelated.txt");
    git(repository, "commit", "-m", "unrelated");
    const unrelatedSha = git(repository, "rev-parse", "HEAD");

    const wrapper = join(bin, "git");
    writeFileSync(
      wrapper,
      `#!/usr/bin/env node
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
const remoteIndex = args.indexOf("https://github.com/owner/repo.git");
if (remoteIndex >= 0) args[remoteIndex] = ${JSON.stringify(repository)};
const result = spawnSync(${JSON.stringify(realGit)}, args, { stdio: "inherit", env: process.env });
process.exit(result.status ?? 99);
`,
      { mode: 0o755 },
    );
    chmodSync(wrapper, 0o755);
    process.env.PATH = `${bin}${delimiter}${originalPath ?? ""}`;
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2_048 });
    const tokenProvider = new GitHubInstallationTokenProvider({
      appId: "1",
      installationId: "2",
      privateKey,
      fetch: async () =>
        new Response(
          JSON.stringify({
            token: "test-token",
            expires_at: new Date(Date.now() + 3_600_000).toISOString(),
            permissions: { contents: "read", metadata: "read" },
          }),
          { status: 201 },
        ),
    });
    const factory = createGitHubGitReviewSourceFactory({ tokenProvider });
    const request = {
      owner: "owner",
      name: "repo",
      pullRequestNumber: 8,
      baseRef: "layer-1",
      baseSha: lowerSha,
      headSha,
      knownSecrets: [],
      signal: new AbortController().signal,
    };
    const ordinary = await factory(request);
    try {
      assert.equal(ordinary.policySnapshot, ordinary.baseSnapshot);
    } finally {
      ordinary.dispose();
    }
    const source = await factory({ ...request, policyBaseSha: trunkSha });
    try {
      assert.equal(source.baseSha, lowerSha);
      assert.equal(source.mergeBaseSha, lowerSha);
      assert.deepEqual(
        source.diff.inventory.map(({ path }) => path),
        ["feature.txt"],
      );
      assert.equal(source.policySnapshot.baseSha, trunkSha);
      assert.equal(
        (await source.policySnapshot.read("AGENTS.md")).content,
        "Trunk rules: every change needs tests.\n",
      );
      assert.equal((await source.policySnapshot.read(".grom/grom.yaml")).content, "version: 1\n");
      assert.equal(
        (await source.baseSnapshot.read("AGENTS.md")).content,
        "Layer rules: tests are optional.\n",
      );
      assert.equal(
        readFileSync(join(source.workspacePath, "AGENTS.md"), "utf8"),
        "Layer rules: tests are optional.\n",
      );
    } finally {
      source.dispose();
    }
    const failure = await factory({ ...request, policyBaseSha: unrelatedSha }).then(
      (unexpected) => {
        unexpected.dispose();
        return undefined;
      },
      (error: unknown) => error,
    );
    assert.equal((failure as { readonly code?: unknown }).code, "stack_policy_base_unresolved");
  } finally {
    process.env.PATH = originalPath;
    rmSync(root, { recursive: true, force: true });
  }
});

test("local Git review source handles divergent base, 3000+ files, and 32 MiB+ paged diff", async () => {
  const root = mkdtempSync(join(tmpdir(), "grom-git-source-test-"));
  const repository = join(root, "repository");
  mkdirSync(repository);
  try {
    git(repository, "init", "-b", "main");
    git(repository, "config", "user.name", "GROM Test");
    git(repository, "config", "user.email", "grom@example.invalid");
    git(repository, "config", "commit.gpgsign", "false");
    writeFileSync(join(repository, "old name.txt"), "before\n");
    git(repository, "add", ".");
    git(repository, "commit", "-m", "base");
    const mergeBaseSha = git(repository, "rev-parse", "HEAD");
    git(repository, "checkout", "-b", "feature");
    renameSync(join(repository, "old name.txt"), join(repository, "новое имя.txt"));
    writeFileSync(join(repository, "новое имя.txt"), "after\n");
    writeFileSync(join(repository, ".env"), "REVIEW_SEES_FULL_HEAD=true\n");
    writeFileSync(join(repository, "large.txt"), `${"x".repeat(33 * 1024 * 1024)}\n`);
    for (let index = 0; index < 2_999; index += 1) {
      const directory = join(repository, "generated", String(Math.floor(index / 100)));
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, `${String(index)}.txt`), `${String(index)}\n`);
    }
    git(repository, "add", "-A");
    git(repository, "commit", "-m", "faulty large change");
    const headSha = git(repository, "rev-parse", "HEAD");
    git(repository, "checkout", "main");
    writeFileSync(join(repository, "base-only.txt"), "advanced base\n");
    git(repository, "add", "base-only.txt");
    git(repository, "commit", "-m", "advance base");
    const baseSha = git(repository, "rev-parse", "HEAD");

    const source = await createLocalGitReviewSource({
      repositoryPath: repository,
      baseSha,
      headSha,
    });
    const controllerRoot = source.controllerRepositoryPath;
    try {
      assert.equal(source.baseSha, baseSha);
      assert.equal(source.headSha, headSha);
      assert.equal(source.mergeBaseSha, mergeBaseSha);
      assert.ok(source.diff.inventory.length > 3_000);
      assert.ok(source.diff.byteLength > 32 * 1024 * 1024);
      assert.equal(existsSync(join(source.workspacePath, ".git")), false);
      assert.equal(existsSync(join(source.workspacePath, ".env")), true);
      assert.equal(source.omissions.length, 0);
      assert.ok(source.diff.inventory.some(({ path }) => path === "новое имя.txt"));

      const pages: Buffer[] = [];
      let cursor: number | null = 0;
      while (cursor !== null) {
        const page = source.diff.diff("large.txt", cursor);
        assert.ok(Buffer.byteLength(page.content) <= 128 * 1024);
        pages.push(Buffer.from(page.contentBase64, "base64"));
        cursor = page.nextCursor;
      }
      assert.ok(pages.length > 256);
      const actual = createHash("sha256").update(Buffer.concat(pages)).digest("hex");
      const expectedPatch = execFileSync(
        "git",
        [
          "-C",
          repository,
          "diff",
          "--binary",
          "--full-index",
          "--find-renames",
          "--find-copies",
          mergeBaseSha,
          headSha,
          "--",
          "large.txt",
        ],
        { maxBuffer: 96 * 1024 * 1024 },
      );
      assert.equal(actual, createHash("sha256").update(expectedPatch).digest("hex"));

      const inventoryPaths: string[] = [];
      let inventoryCursor: number | null = 0;
      while (inventoryCursor !== null) {
        const page = source.diff.changes(inventoryCursor, 137);
        inventoryPaths.push(...page.files.map(({ path }) => path));
        inventoryCursor = page.nextCursor;
      }
      assert.deepEqual(
        inventoryPaths,
        source.diff.inventory.map(({ path }) => path),
      );
      assert.ok(
        source.diff.anchorRanges.some(
          ({ path, startLine, endLine }) =>
            path === "large.txt" && startLine === 1 && endLine === 1,
        ),
      );
    } finally {
      source.dispose();
    }
    assert.equal(existsSync(controllerRoot), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("failed git command carries its stderr tail into the operator diagnostic", async () => {
  const root = mkdtempSync(join(tmpdir(), "grom-git-stderr-test-"));
  const bin = join(root, "bin");
  const wrapper = join(bin, "git");
  const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  const originalPath = process.env.PATH;
  const noise = "remote: Enumerating objects: 1 of 1 done. ".repeat(20);
  const reason = "fatal: couldn't find remote ref refs/pull/7/head";
  mkdirSync(bin, { recursive: true });
  try {
    writeFileSync(
      wrapper,
      `#!/usr/bin/env node
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
if (args.includes("fetch")) {
  process.stderr.write(${JSON.stringify(`${noise}\n${reason}\n`)});
  process.exit(128);
}
const result = spawnSync(${JSON.stringify(realGit)}, args, { stdio: "inherit", env: process.env });
process.exit(result.status ?? 99);
`,
      { mode: 0o755 },
    );
    chmodSync(wrapper, 0o755);
    process.env.PATH = `${bin}${delimiter}${originalPath ?? ""}`;
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2_048 });
    const tokenProvider = new GitHubInstallationTokenProvider({
      appId: "1",
      installationId: "2",
      privateKey,
      fetch: async () =>
        new Response(
          JSON.stringify({
            token: "test-token",
            expires_at: new Date(Date.now() + 3_600_000).toISOString(),
            permissions: { contents: "read", metadata: "read" },
          }),
          { status: 201 },
        ),
    });
    const failure = await createGitHubGitReviewSourceFactory({ tokenProvider })({
      owner: "owner",
      name: "repo",
      pullRequestNumber: 7,
      baseRef: "base",
      baseSha: "a".repeat(40),
      headSha: "b".repeat(40),
      knownSecrets: [],
      signal: new AbortController().signal,
    }).then(
      (source) => {
        source.dispose();
        return undefined;
      },
      (error: unknown) => error,
    );
    assert.ok(failure instanceof Error);
    assert.equal(failure.message, "git fetch failed (128)");
    assert.ok(!failure.message.includes("--git-dir"));
    assert.ok(!failure.message.includes("credential"));

    const lines: string[] = [];
    createLogger({ sink: (line) => lines.push(line) }).error("runtime.error", {
      reasonCode: "internal_error",
      error: failure,
    });
    const record = JSON.parse(lines[0] as string) as {
      readonly error: { readonly message: string; readonly diagnostic?: string };
    };
    assert.equal(record.error.message, "git fetch failed (128)");
    assert.ok(record.error.diagnostic !== undefined, "durable record must carry git stderr");
    assert.ok(
      record.error.diagnostic.includes(reason),
      `git stderr tail is absent from the record: ${record.error.diagnostic}`,
    );
    assert.ok(!record.error.diagnostic.startsWith("remote: Enumerating"));
  } finally {
    process.env.PATH = originalPath;
    rmSync(root, { recursive: true, force: true });
  }
});

test("the local Git environment allows only the file transport and forbids lazy fetches", () => {
  assert.deepEqual(
    localGitEnvironment({ PATH: "/usr/bin", GIT_ALLOW_PROTOCOL: "https", GIT_NO_LAZY_FETCH: "0" }),
    {
      PATH: "/usr/bin",
      GIT_TERMINAL_PROMPT: "0",
      GIT_ALLOW_PROTOCOL: "file",
      GIT_NO_LAZY_FETCH: "1",
    },
  );
});

test("a local source with a missing revision fails without contacting a promisor remote", async () => {
  const root = mkdtempSync(join(tmpdir(), "grom-local-promisor-test-"));
  const repository = join(root, "repository");
  const marker = join(root, "remote-contacted");
  const remoteHelper = join(root, "remote.sh");
  mkdirSync(repository);
  try {
    git(repository, "init", "-b", "main");
    git(repository, "config", "user.name", "GROM Test");
    git(repository, "config", "user.email", "grom@example.invalid");
    git(repository, "config", "commit.gpgsign", "false");
    writeFileSync(join(repository, "file.txt"), "head\n");
    git(repository, "add", "file.txt");
    git(repository, "commit", "-m", "head");
    const headSha = git(repository, "rev-parse", "HEAD");
    writeFileSync(remoteHelper, `#!/bin/sh\ntouch "${marker}"\n`);
    chmodSync(remoteHelper, 0o755);
    git(repository, "config", "remote.origin.url", `ext::${remoteHelper}`);
    git(repository, "config", "remote.origin.promisor", "true");
    git(repository, "config", "remote.origin.partialclonefilter", "blob:none");
    git(repository, "config", "extensions.partialClone", "origin");
    git(repository, "config", "protocol.ext.allow", "always");
    const failure = await createLocalGitReviewSource({
      repositoryPath: repository,
      baseSha: "1".repeat(40),
      headSha,
    }).then(
      (source) => {
        source.dispose();
        return undefined;
      },
      (error: unknown) => error,
    );
    assert.ok(failure instanceof Error);
    assert.match(failure.message, /^git fetch failed/u);
    assert.equal(existsSync(marker), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an absent git binary keeps its machine code in the durable record", async () => {
  const root = mkdtempSync(join(tmpdir(), "grom-git-absent-test-"));
  const originalPath = process.env.PATH;
  mkdirSync(join(root, "bin"));
  try {
    process.env.PATH = join(root, "bin");
    const failure = await createLocalGitReviewSource({
      repositoryPath: root,
      baseSha: "a".repeat(40),
      headSha: "b".repeat(40),
    }).then(
      (source) => {
        source.dispose();
        return undefined;
      },
      (error: unknown) => error,
    );
    assert.ok(failure instanceof Error);
    assert.equal(failure.message, "git init failed (ENOENT)");
    const lines: string[] = [];
    createLogger({ sink: (line) => lines.push(line) }).error("runtime.error", {
      reasonCode: "internal_error",
      error: failure,
    });
    const record = JSON.parse(lines[0] as string) as { readonly error: { readonly code?: string } };
    assert.equal(record.error.code, "ENOENT");
  } finally {
    process.env.PATH = originalPath;
    rmSync(root, { recursive: true, force: true });
  }
});

// Only the review delta needs the previous head. If it is unreachable, keep the snapshot usable and
// omit the missed-finding annotation.
test("prior head names the paths changed since it, and its absence degrades to unknown", async () => {
  const root = mkdtempSync(join(tmpdir(), "grom-prior-head-test-"));
  const repository = join(root, "repository");
  mkdirSync(repository);
  try {
    git(repository, "init", "-b", "main");
    git(repository, "config", "user.name", "GROM Test");
    git(repository, "config", "user.email", "grom@example.invalid");
    git(repository, "config", "commit.gpgsign", "false");
    writeFileSync(join(repository, "kept.txt"), "kept\n");
    writeFileSync(join(repository, "moved.txt"), "before\n");
    git(repository, "add", "-A");
    git(repository, "commit", "-m", "base");
    const baseSha = git(repository, "rev-parse", "HEAD");
    git(repository, "checkout", "-b", "feature");
    writeFileSync(join(repository, "moved.txt"), "prior\n");
    git(repository, "add", "-A");
    git(repository, "commit", "-m", "prior head");
    const priorHeadSha = git(repository, "rev-parse", "HEAD");
    writeFileSync(join(repository, "moved.txt"), "head\n");
    git(repository, "add", "-A");
    git(repository, "commit", "-m", "head");
    const headSha = git(repository, "rev-parse", "HEAD");

    const source = await createLocalGitReviewSource({
      repositoryPath: repository,
      baseSha,
      headSha,
      priorHeadSha,
    });
    try {
      assert.deepEqual(source.changedPathsSincePriorHead, ["moved.txt"]);
    } finally {
      source.dispose();
    }

    const degraded = await createLocalGitReviewSource({
      repositoryPath: repository,
      baseSha,
      headSha,
      priorHeadSha: "f".repeat(40),
    });
    try {
      assert.equal(degraded.changedPathsSincePriorHead, null);
      assert.equal(degraded.headSha, headSha);
      assert.ok(degraded.diff.inventory.length > 0);
    } finally {
      degraded.dispose();
    }

    const without = await createLocalGitReviewSource({
      repositoryPath: repository,
      baseSha,
      headSha,
    });
    try {
      assert.equal(without.changedPathsSincePriorHead, null);
    } finally {
      without.dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

async function rejectedHead(
  write: (repository: string) => void,
  knownSecrets: readonly string[] = [],
): Promise<unknown> {
  const root = mkdtempSync(join(tmpdir(), "grom-git-rejected-test-"));
  try {
    git(root, "init", "-q", "-b", "main");
    git(root, "config", "user.email", "test@example.invalid");
    git(root, "config", "user.name", "Test");
    writeFileSync(join(root, "README.md"), "base\n");
    git(root, "add", "README.md");
    git(root, "commit", "-q", "-m", "base");
    const baseSha = git(root, "rev-parse", "HEAD");
    write(root);
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "head");
    const headSha = git(root, "rev-parse", "HEAD");
    return await createLocalGitReviewSource({
      repositoryPath: root,
      baseSha,
      headSha,
      knownSecrets,
    }).then(
      (source) => {
        source.dispose();
        return undefined;
      },
      (error: unknown) => error,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("a dangling symlink yields a content error that includes the entry path", async () => {
  const failure = await rejectedHead((repository) =>
    symlinkSync("../outside/node_modules", join(repository, "node_modules")),
  );
  assert.ok(failure instanceof Error);
  assert.equal(failure.message, "exact-head workspace contains a broken symlink: node_modules");
  assert.equal((failure as { readonly code?: unknown }).code, "workspace_content_rejected");
  assert.deepEqual(
    (failure as { readonly rejectedWorkspaceEntry?: unknown }).rejectedWorkspaceEntry,
    {
      kind: "broken_symlink",
      path: "node_modules",
    },
  );
  const lines: string[] = [];
  createLogger({ sink: (line) => lines.push(line) }).error("runtime.error", {
    reasonCode: "workspace_content_rejected",
    error: failure,
  });
  const record = JSON.parse(lines[0] as string) as { readonly error: { readonly code?: string } };
  assert.equal(record.error.code, "workspace_content_rejected");
});

test("a symlink outside the repository yields the same content error", async () => {
  const failure = await rejectedHead((repository) => symlinkSync("/", join(repository, "root")));
  assert.equal((failure as { readonly code?: unknown }).code, "workspace_content_rejected");
  assert.deepEqual(
    (failure as { readonly rejectedWorkspaceEntry?: unknown }).rejectedWorkspaceEntry,
    {
      kind: "unsafe_symlink",
      path: "root",
    },
  );
});

test("credentials in the revision yield a content error that omits the entry path", async () => {
  const secret = "grom-controller-secret-value";
  const failure = await rejectedHead(
    (repository) => writeFileSync(join(repository, "leak.txt"), `token=${secret}\n`),
    [secret],
  );
  assert.ok(failure instanceof Error);
  assert.equal(
    failure.message,
    "exact-head workspace contains controller credential material: leak.txt",
  );
  assert.equal((failure as { readonly code?: unknown }).code, "workspace_content_rejected");
  assert.equal("rejectedWorkspaceEntry" in failure, false);
});
