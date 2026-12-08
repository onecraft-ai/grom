import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { defaultGromConfig } from "./grom-config.js";
import { QueueEventRecorder, type QueueFlightRecorder } from "./queue-flight-recorder.js";
import { QueueGitMirror } from "./queue-git-mirror.js";
import type { QueueGitHubPoller } from "./queue-github-poller.js";
import { QueueSpeculation } from "./queue-speculation.js";
import { openQueueRepository } from "./storage/queue-sqlite-repository.js";

const execFileAsync = promisify(execFile);

test("advance isolates conflicting member and immediately builds clean prefix on ORT conflict", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "queue-ort-fallback-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const work = join(root, "work");
  const remote = join(root, "remote.git");
  const env = {
    ...process.env,
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "commit.gpgsign",
    GIT_CONFIG_VALUE_0: "false",
    GIT_AUTHOR_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  };
  const runGit = async (directory: string, ...args: string[]) =>
    (await execFileAsync("git", ["-C", directory, ...args], { env })).stdout.trim();

  await execFileAsync("git", ["init", "--bare", "--initial-branch=main", remote], { env });
  await execFileAsync("git", ["clone", remote, work], { env });
  await writeFile(join(work, "shared.txt"), "base\n", "utf8");
  await runGit(work, "add", "shared.txt");
  await runGit(work, "commit", "-m", "base");
  const baseSha = await runGit(work, "rev-parse", "HEAD");
  await runGit(work, "push", "origin", "main");

  await runGit(work, "checkout", "-b", "pr-1", baseSha);
  await writeFile(join(work, "shared.txt"), "pr-1\n", "utf8");
  await runGit(work, "commit", "-am", "pr 1");
  const head1 = await runGit(work, "rev-parse", "HEAD");
  await runGit(work, "push", "origin", "HEAD:refs/pull/1/head");

  await runGit(work, "checkout", "-b", "pr-2", baseSha);
  await writeFile(join(work, "shared.txt"), "pr-2\n", "utf8");
  await runGit(work, "commit", "-am", "pr 2");
  const head2 = await runGit(work, "rev-parse", "HEAD");
  await runGit(work, "push", "origin", "HEAD:refs/pull/2/head");

  const mirror = await QueueGitMirror.open(root, 100);
  await mirror.fetch({
    remote,
    base: { ref: "main", sha: baseSha },
    pulls: [
      { prNumber: 1, sha: head1 },
      { prNumber: 2, sha: head2 },
    ],
  });

  const repository = await openQueueRepository(join(root, "queue.sqlite"));
  t.after(() => repository.close());
  const flight = {
    record() {},
    async close() {},
  } as unknown as QueueFlightRecorder;
  let now = 1_000_000;
  const recorder = new QueueEventRecorder(
    { repository, flight, repositoryId: 100, now: () => ++now },
    false,
  );
  for (const [prNumber, headSha] of [
    [1, head1],
    [2, head2],
  ] as const) {
    recorder.record({
      kind: "pr_observed",
      payload: {
        prNumber,
        headSha,
        baseRef: "main",
        draft: false,
        readiness: "eligible",
        readinessReason: null,
        laneKey: "shared.txt",
        priority: 0,
      },
    });
  }

  const published: string[] = [];
  const speculation = new QueueSpeculation({
    repository,
    flight,
    repositoryId: 100,
    owner: "fixture",
    name: "sample",
    targetRef: "main",
    api: {} as QueueGitHubPoller,
    mirror,
    refPublisher: {
      async create(ref) {
        published.push(ref);
      },
      async delete() {},
    },
    now: () => now,
  });

  const items = [...repository.loadSnapshot("100").items.values()].map((item) => ({
    ...item,
    changedPaths: ["shared.txt"],
    barrier: false,
    cohortLane: "shared.txt",
  }));

  await speculation.advance(
    {
      requiredChecks: [{ name: "ci", appId: 1 }],
      baseSha,
      policy: defaultGromConfig.queue,
      startedAtMs: 1_000_000,
      localHeads: new Set([head1, head2]),
      observedMembers: new Set([1, 2]),
      detail: {},
      attemptRead: async (_label, fn) => fn(),
      requestWake: () => {},
      verifySpeculation: async () => true,
      mirrorTransport: async () => ({ remote }),
      prepareCandidates: async () => ({ paths: items, candidates: items }),
    },
    "active",
  );

  const batches = [...repository.loadSnapshot("100").batches.values()];
  assert.equal(batches.length, 2);
  assert.equal(
    batches.some((b) => b.state === "conflicted" && b.members.length === 2),
    true,
  );
  assert.equal(
    batches.some(
      (b) => b.state === "testing" && b.members.length === 1 && b.members[0]?.prHeadSha === head1,
    ),
    true,
  );
  assert.equal(published.length, 1);
});
