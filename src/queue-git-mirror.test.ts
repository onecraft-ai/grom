import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import test from "node:test";
import { execFileAsync, git, gitEnvironment } from "./git-process.js";
import { parseQueueMergeTreeOutput, QueueGitMirror } from "./queue-git-mirror.js";
import { partitionQueueLanes } from "./queue-lanes.js";

async function repository(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "queue-git-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const work = join(root, "work");
  const remote = join(root, "origin.git");
  const env = {
    ...gitEnvironment(root),
    GIT_AUTHOR_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  };
  const run = async (...args: string[]) =>
    (await execFileAsync("git", ["-C", work, ...args], { env, encoding: "utf8" })).stdout.trim();

  await mkdir(work);
  await run("init", "--initial-branch=main");
  await writeFile(join(work, "shared.txt"), "shared document\n");
  await run("add", ".");
  await run("commit", "-m", "root");
  const base = await run("rev-parse", "HEAD");

  async function commit(branch: string, changes: Record<string, string | null>) {
    await run("switch", "--create", branch, base);
    for (const [path, content] of Object.entries(changes)) {
      const file = join(work, path);
      if (content === null) {
        await rm(file);
      } else {
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, content);
      }
    }
    await run("add", "--all");
    await run("commit", "-m", "[skip ci] untrusted title", "-m", "untrusted body");
    return run("rev-parse", "HEAD");
  }

  async function openMirror(left: string, right: string) {
    await run("clone", "--bare", ".", remote);
    const mirror = await QueueGitMirror.open(root, 1);
    assert.deepEqual(
      await mirror.fetch({
        remote,
        base: { ref: "main", sha: left },
        pulls: [{ prNumber: 17, sha: right }],
      }),
      { status: "fetched" },
    );
    return mirror;
  }

  return { root, remote, base, run, commit, openMirror };
}

test("a clean bare merge has a deterministic coordinator commit and a removable batch pin", async (t) => {
  const repo = await repository(t);
  const baseSha = await repo.commit("left", { "left.txt": "left" });
  const headSha = await repo.commit("right", { "right.txt": "right" });
  const mirror = await repo.openMirror(baseSha, headSha);
  assert.equal((await stat(mirror.path)).mode & 0o777, 0o700);
  for (const [key, value] of Object.entries({
    "gc.auto": "0",
    "core.attributesFile": "/dev/null",
    "core.logAllRefUpdates": "false",
    "core.hooksPath": "/dev/null",
    "fetch.writeCommitGraph": "true",
    "merge.renameLimit": "4000",
  })) {
    assert.equal((await git(mirror.path, ["config", "--get", key])).trim(), value);
  }
  const input = {
    baseSha,
    headSha,
    batchId: "batch-7",
    prNumbers: [17],
    authorDateMs: 1_700_000_000_500,
  };
  const reopened = await QueueGitMirror.open(repo.root, 1);
  const [first, second] = await Promise.all([
    mirror.assembleStep(input),
    reopened.assembleStep(input),
  ]);
  assert.equal(first.status, "clean");
  assert.equal(second.status, "clean");
  assert.ok(Number.isInteger(first.ortDurationMs) && first.ortDurationMs >= 0);
  assert.ok(first.commitOid);
  assert.equal(first.commitOid, second.commitOid);
  const commit = await git(mirror.path, ["cat-file", "commit", first.commitOid]);
  assert.match(
    commit,
    new RegExp(`^tree ${first.treeOid}\nparent ${baseSha}\nparent ${headSha}\n`, "u"),
  );
  assert.match(commit, /author GROM Queue <queue@example\.invalid> 1700000000 \+0000/u);
  assert.match(commit, /committer GROM Queue <queue@example\.invalid> 1700000000 \+0000/u);
  assert.equal(commit.split("\n\n")[1], "grom-queue: batch batch-7 (#17)\n");
  const ref = "refs/grom-queue/batch/batch-7";
  await mirror.maintain();
  assert.equal((await git(mirror.path, ["rev-parse", "--verify", ref])).trim(), first.commitOid);
  await mirror.releaseBatch("batch-7");
  await assert.rejects(git(mirror.path, ["rev-parse", "--verify", ref]));
});

test("ORT reports structural and content conflicts without creating speculative commits", async (t) => {
  const cases = [
    {
      name: "content",
      left: { "shared.txt": "new left" },
      right: { "shared.txt": "new right" },
      paths: ["shared.txt"],
    },
    {
      name: "modify/delete",
      left: { "shared.txt": "modified" },
      right: { "shared.txt": null },
      paths: ["shared.txt"],
    },
    {
      name: "directory/file",
      left: { place: "file" },
      right: { "place/child": "child" },
      paths: [/^place~/u],
    },
    {
      name: "rename/rename",
      left: { "shared.txt": null, "left\tname": "shared document\n" },
      right: { "shared.txt": null, "right\nname": "shared document\n" },
      paths: ["left\tname", "right\nname", "shared.txt"],
    },
  ] satisfies {
    name: string;
    left: Record<string, string | null>;
    right: Record<string, string | null>;
    paths: (string | RegExp)[];
  }[];
  for (const { name, left, right, paths } of cases) {
    await t.test(name, async (subtest) => {
      const repo = await repository(subtest);
      const baseSha = await repo.commit("left", left);
      const headSha = await repo.commit("right", right);
      const mirror = await repo.openMirror(baseSha, headSha);
      const result = await mirror.assembleStep({
        baseSha,
        headSha,
        batchId: "batch-7",
        prNumbers: [17],
        authorDateMs: 1_700_000_000_000,
      });
      assert.equal(result.status, "conflict");
      assert.equal(result.paths.length, paths.length);
      for (const path of paths) {
        assert.ok(
          result.paths.some((actual) =>
            typeof path === "string" ? actual === path : path.test(actual),
          ),
        );
      }
      await assert.rejects(
        git(mirror.path, ["rev-parse", "--verify", "refs/grom-queue/batch/batch-7"]),
      );
    });
  }
});

test("exit one is a conflict even when Git emits no conflicted path records", () => {
  const tree = "a".repeat(40);
  assert.deepEqual(parseQueueMergeTreeOutput(1, `${tree}\0`), { status: "conflict", paths: [] });
  assert.throws(() => parseQueueMergeTreeOutput(0, `${tree}\n`), /Malformed/u);
  assert.throws(() => parseQueueMergeTreeOutput(0, `${tree}\0path\0`), /Malformed/u);
});

test("duplicate pull pins are rejected before invoking fetch", async (t) => {
  const repo = await repository(t);
  const mirror = await repo.openMirror(repo.base, repo.base);
  const result = await mirror.fetch({
    remote: join(repo.root, "missing.git"),
    base: { ref: "invalid..ref", sha: repo.base },
    pulls: [
      { prNumber: 17, sha: repo.base },
      { prNumber: 17, sha: repo.base },
    ],
  });
  assert.equal(result.status, "technical_error");
  assert.match(result.error instanceof Error ? result.error.message : "", /Duplicate PR number/u);
});

test("unrelated histories and cancellation are technical errors and a missing fetch is stale", async (t) => {
  const repo = await repository(t);
  await repo.run("switch", "--orphan", "other");
  await repo.run("commit", "--allow-empty", "-m", "another root");
  const head = await repo.run("rev-parse", "HEAD");
  const mirror = await repo.openMirror(repo.base, head);
  const results = await Promise.all([
    mirror.mergeTree(repo.base, head),
    mirror.fetch({
      remote: repo.remote,
      base: { ref: "main", sha: "1".repeat(40) },
      pulls: [],
    }),
    mirror.mergeTree(repo.base, repo.base, AbortSignal.abort()),
    mirror.mergeTree(repo.base, repo.base),
  ]);
  assert.deepEqual(
    results.map(({ status }) => status),
    ["technical_error", "stale_input", "technical_error", "clean"],
  );
  assert.equal(await mirror.changedPaths(repo.base, head), null);
  assert.equal(
    (await git(mirror.path, ["rev-parse", "--verify", "refs/grom-queue/base/main"])).trim(),
    repo.base,
  );
});

test("changed paths keep both sides of renames and feed barrier globs", async (t) => {
  const repo = await repository(t);
  const head = await repo.commit("right", {
    "shared.txt": null,
    "docs/shared.txt": "shared document\n",
    ".github/workflows/test.yml": "workflow",
  });
  const customHead = await repo.commit("custom-barrier", {
    "modules/service/override.flag": "on",
  });
  const mirror = await repo.openMirror(repo.base, head);
  const changedPaths = await mirror.changedPaths(repo.base, head);
  assert.deepEqual(changedPaths, [".github/workflows/test.yml", "docs/shared.txt", "shared.txt"]);
  const item = { prNumber: 17, changedPaths };
  assert.deepEqual(partitionQueueLanes([item]), [
    {
      key: "global",
      barrier: true,
      items: [item],
      barrierReasons: [
        { prNumber: 17, reason: "barrier_directory", matchedPath: ".github/workflows/test.yml" },
      ],
    },
  ]);
  assert.deepEqual(
    await mirror.fetch({
      remote: repo.remote,
      base: { ref: "main", sha: repo.base },
      pulls: [{ prNumber: 18, sha: customHead }],
    }),
    { status: "fetched" },
  );
  const customItem = {
    prNumber: 18,
    changedPaths: await mirror.changedPaths(repo.base, customHead),
  };
  assert.equal(partitionQueueLanes([customItem])[0]?.barrier, false);
  assert.deepEqual(
    partitionQueueLanes([customItem], { barrierGlobs: ["modules/**/override.flag"] }),
    [
      {
        key: "global",
        barrier: true,
        items: [customItem],
        barrierReasons: [
          { prNumber: 18, reason: "barrier_glob", matchedPath: "modules/service/override.flag" },
        ],
      },
    ],
  );
});

test("multiple merge bases make path evidence global", async (t) => {
  const repo = await repository(t);
  const left = await repo.commit("left", { "left.txt": "left" });
  const right = await repo.commit("right", { "right.txt": "right" });
  const tree = await repo.run("rev-parse", `${repo.base}^{tree}`);
  const leftMerge = await repo.run(
    "commit-tree",
    tree,
    "-p",
    left,
    "-p",
    right,
    "-m",
    "left merge",
  );
  const rightMerge = await repo.run(
    "commit-tree",
    tree,
    "-p",
    right,
    "-p",
    left,
    "-m",
    "right merge",
  );
  await repo.run("update-ref", "refs/heads/cross-left", leftMerge);
  await repo.run("update-ref", "refs/heads/cross-right", rightMerge);
  const mirror = await repo.openMirror(leftMerge, rightMerge);

  const mergeBases = await git(mirror.path, ["merge-base", "--all", leftMerge, rightMerge]);
  assert.deepEqual(mergeBases.trim().split("\n").sort(), [left, right].sort());
  const item = { prNumber: 17, changedPaths: await mirror.changedPaths(leftMerge, rightMerge) };
  assert.equal(item.changedPaths, null);
  assert.deepEqual(partitionQueueLanes([item]), [
    {
      key: "global",
      barrier: true,
      items: [item],
      barrierReasons: [{ prNumber: 17, reason: "paths_unavailable", matchedPath: null }],
    },
  ]);
});

test("custom merge drivers in mirror config fail closed", async (t) => {
  const repo = await repository(t);
  const mirror = await repo.openMirror(repo.base, repo.base);
  await git(mirror.path, ["config", "merge.custom.driver", "false"]);
  const result = await mirror.mergeTree(repo.base, repo.base);
  assert.equal(result.status, "technical_error");
  assert.match(String(result.error), /Custom merge drivers/u);
  await assert.rejects(QueueGitMirror.open(repo.root, 1), /Custom merge drivers/u);
});
