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
import type { QueueJobLogFetchResult } from "./queue-job-logs.js";
import { QueueSpeculation } from "./queue-speculation.js";
import { replayQueueEvents } from "./queue-state-machine.js";
import { openQueueRepository, verifyStoredQueueReplay } from "./storage/queue-sqlite-repository.js";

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
      holdWorkflowBarrier: () => {},
      ledgerWorkflowBarrier: () => [],
      mirrorTransport: async () => ({ remote }),
      prepareCandidates: async () => ({
        paths: items,
        candidates: items,
        isolated: [],
        barrier: [],
      }),
    },
    "active",
  );

  const batches = [...repository.loadSnapshot("100").batches.values()];
  assert.equal(batches.length, 3);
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

test("speculation assembles, bisects, and replays batches larger than 16 members", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "queue-large-batch-"));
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
  await writeFile(join(work, "README.md"), "base\n", "utf8");
  await runGit(work, "add", "README.md");
  await runGit(work, "commit", "-m", "base");
  const baseSha = await runGit(work, "rev-parse", "HEAD");
  await runGit(work, "push", "origin", "main");

  const pulls: { prNumber: number; sha: string }[] = [];
  for (let prNumber = 1; prNumber <= 18; prNumber++) {
    await runGit(work, "checkout", "-b", `pr-${String(prNumber)}`, baseSha);
    await writeFile(
      join(work, `src/file-${String(prNumber)}.ts`),
      `export const n = ${String(prNumber)};\n`,
      "utf8",
    ).catch(async () => {
      const { mkdir } = await import("node:fs/promises");
      await mkdir(join(work, "src"), { recursive: true });
      await writeFile(
        join(work, `src/file-${String(prNumber)}.ts`),
        `export const n = ${String(prNumber)};\n`,
        "utf8",
      );
    });
    await runGit(work, "add", ".");
    await runGit(work, "commit", "-m", `pr ${String(prNumber)}`);
    const sha = await runGit(work, "rev-parse", "HEAD");
    await runGit(work, "push", "origin", `HEAD:refs/pull/${String(prNumber)}/head`);
    pulls.push({ prNumber, sha });
  }

  const mirror = await QueueGitMirror.open(root, 100);
  await mirror.fetch({ remote, base: { ref: "main", sha: baseSha }, pulls });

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
  for (const { prNumber, sha } of pulls) {
    recorder.record({
      kind: "pr_observed",
      payload: {
        prNumber,
        headSha: sha,
        baseRef: "main",
        draft: false,
        readiness: "eligible",
        readinessReason: null,
        laneKey: "src",
        priority: 0,
      },
    });
  }

  const published: string[] = [];
  let checkConclusion: "pending" | "failure" = "pending";
  const get = async (path: string) => {
    if (path.includes("/rules/branches/main")) {
      return { status: 200, headers: new Headers(), body: [] };
    }
    if (path.includes("/branches/main")) {
      return {
        status: 200,
        headers: new Headers(),
        body: {
          commit: { sha: baseSha },
          protection: {
            enabled: true,
            required_status_checks: { contexts: [], checks: [{ context: "ci", app_id: 1 }] },
          },
        },
      };
    }
    const checkRunsMatch = path.match(/\/commits\/([0-9a-f]{40})\/check-runs/u);
    if (checkRunsMatch) {
      return {
        status: 200,
        headers: new Headers(),
        body: {
          total_count: 1,
          check_runs: [
            {
              id: 1,
              head_sha: checkRunsMatch[1],
              check_suite: { id: 1 },
              name: "ci",
              app: { id: 1 },
              status: checkConclusion === "pending" ? "in_progress" : "completed",
              conclusion: checkConclusion === "pending" ? null : "failure",
              started_at: new Date(now).toISOString(),
              completed_at: checkConclusion === "pending" ? null : new Date(now).toISOString(),
            },
          ],
        },
      };
    }
    if (path.includes("/statuses")) {
      return { status: 200, headers: new Headers(), body: [] };
    }
    throw new Error(`Unexpected GET ${path}`);
  };
  const api = {
    get,
    async pages(path: string, parse: (body: unknown) => unknown[]) {
      const response = await get(path);
      return { items: parse(response.body), complete: true };
    },
  } as unknown as QueueGitHubPoller;

  const speculation = new QueueSpeculation({
    repository,
    flight,
    repositoryId: 100,
    owner: "fixture",
    name: "sample",
    targetRef: "main",
    api,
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
    changedPaths: [`src/file-${String(item.prNumber)}.ts`],
    barrier: false,
    cohortLane: "src",
  }));
  const cycle = {
    requiredChecks: [{ name: "ci", appId: 1 }],
    baseSha,
    policy: {
      ...defaultGromConfig.queue,
      enabled: true,
      mode: "active" as const,
      batch: { ...defaultGromConfig.queue.batch, minSize: 1, maxSize: 18 },
      speculation: { ...defaultGromConfig.queue.speculation, maxWaitMs: 90 * 60_000 },
    },
    startedAtMs: now,
    localHeads: new Set(pulls.map(({ sha }) => sha)),
    observedMembers: new Set(pulls.map(({ prNumber }) => prNumber)),
    detail: {},
    attemptRead: async (_label: string, fn: () => Promise<unknown>) => fn(),
    requestWake: () => {},
    verifySpeculation: async () => true,
    holdWorkflowBarrier: () => {},
    ledgerWorkflowBarrier: () => [],
    mirrorTransport: async () => ({ remote }),
    prepareCandidates: async () => ({ paths: items, candidates: items, isolated: [], barrier: [] }),
  };

  await speculation.advance(cycle as never, "active");
  const initialBatches = [...repository.loadSnapshot("100").batches.values()];
  assert.equal(initialBatches.length, 1);
  assert.equal(initialBatches[0]?.members.length, 18);

  // Verify >60m CI wait remains pending when maxWaitMs is 90m.
  now += 75 * 60_000;
  const stillPending = await speculation.settle(cycle as never, {
    mode: "active",
    passed: async () => "stop",
  });
  assert.equal(stillPending, true);
  assert.equal(
    repository.loadSnapshot("100").batches.get(initialBatches[0]?.id ?? "")?.state,
    "testing",
  );

  // Trigger a failure to verify bisection splits 18 -> 9 and replays cleanly.
  checkConclusion = "failure";
  await speculation.settle(cycle as never, {
    mode: "active",
    passed: async () => "stop",
  });
  const afterBisect = [...repository.loadSnapshot("100").batches.values()];
  assert.equal(afterBisect.length, 2);
  const splitBatch = afterBisect.find((batch) => batch.id === initialBatches[0]?.id);
  const childBatch = afterBisect.find((batch) => batch.id !== initialBatches[0]?.id);
  assert.equal(splitBatch?.state, "split");
  assert.equal(childBatch?.state, "testing");
  assert.equal(childBatch?.members.length, 9);
  assert.equal(published.length, 2);

  const replayed = replayQueueEvents(repository.listEvents("100").map(({ event }) => event));
  assert.deepEqual(replayed, repository.loadSnapshot("100"));
  assert.equal(replayed.batches.size, 2);
});

test("speculation respects custom missingCheckWaitMs and speculativeAttempts", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "queue-custom-speculation-"));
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
  await writeFile(join(work, "a.txt"), "base\n", "utf8");
  await runGit(work, "add", "a.txt");
  await runGit(work, "commit", "-m", "base");
  const baseSha = await runGit(work, "rev-parse", "HEAD");
  await runGit(work, "push", "origin", "main");

  await runGit(work, "checkout", "-b", "pr-1", baseSha);
  await writeFile(join(work, "a.txt"), "pr1\n", "utf8");
  await runGit(work, "commit", "-am", "pr 1");
  const head1 = await runGit(work, "rev-parse", "HEAD");
  await runGit(work, "push", "origin", "HEAD:refs/pull/1/head");

  const mirror = await QueueGitMirror.open(root, 100);
  await mirror.fetch({
    remote,
    base: { ref: "main", sha: baseSha },
    pulls: [{ prNumber: 1, sha: head1 }],
  });

  const repository = await openQueueRepository(join(root, "queue.sqlite"));
  t.after(() => repository.close());
  const flight = {
    record() {},
    async close() {},
  } as unknown as QueueFlightRecorder;
  let now = 2_000_000;
  const recorder = new QueueEventRecorder(
    { repository, flight, repositoryId: 100, now: () => ++now },
    false,
  );
  recorder.record({
    kind: "pr_observed",
    payload: {
      prNumber: 1,
      headSha: head1,
      baseRef: "main",
      draft: false,
      readiness: "eligible",
      readinessReason: null,
      laneKey: "/",
      priority: 0,
    },
  });

  const get = async (path: string) => {
    if (path.includes("/rules/branches/main")) {
      return { status: 200, headers: new Headers(), body: [] };
    }
    if (path.includes("/branches/main")) {
      return {
        status: 200,
        headers: new Headers(),
        body: {
          commit: { sha: baseSha },
          protection: {
            enabled: true,
            required_status_checks: { contexts: [], checks: [{ context: "ci", app_id: 1 }] },
          },
        },
      };
    }
    if (path.includes("/check-runs")) {
      return { status: 200, headers: new Headers(), body: { total_count: 0, check_runs: [] } };
    }
    if (path.includes("/statuses")) {
      return { status: 200, headers: new Headers(), body: [] };
    }
    throw new Error(`Unexpected GET ${path}`);
  };
  const api = {
    get,
    async pages(path: string, parse: (body: unknown) => unknown[]) {
      const response = await get(path);
      return { items: parse(response.body), complete: true };
    },
  } as unknown as QueueGitHubPoller;

  const speculation = new QueueSpeculation({
    repository,
    flight,
    repositoryId: 100,
    owner: "fixture",
    name: "sample",
    targetRef: "main",
    api,
    mirror,
    refPublisher: { async create() {}, async delete() {} },
    now: () => now,
  });

  const items = [...repository.loadSnapshot("100").items.values()].map((item) => ({
    ...item,
    changedPaths: ["a.txt"],
    barrier: false,
    cohortLane: "/",
  }));
  const cycle = {
    requiredChecks: [{ name: "ci", appId: 1 }],
    baseSha,
    policy: {
      ...defaultGromConfig.queue,
      enabled: true,
      mode: "active" as const,
      speculation: {
        ...defaultGromConfig.queue.speculation,
        missingCheckWaitMs: 30_000,
        speculativeAttempts: 1,
      },
    },
    startedAtMs: now,
    localHeads: new Set([head1]),
    observedMembers: new Set([1]),
    detail: {},
    attemptRead: async (_label: string, fn: () => Promise<unknown>) => fn(),
    requestWake: () => {},
    verifySpeculation: async () => true,
    holdWorkflowBarrier: () => {},
    ledgerWorkflowBarrier: () => [],
    mirrorTransport: async () => ({ remote }),
    prepareCandidates: async () => ({ paths: items, candidates: items, isolated: [], barrier: [] }),
  };

  await speculation.advance(cycle as never, "active");
  assert.equal(repository.loadSnapshot("100").batches.size, 1);

  // Advance past the custom 30s missingCheckWaitMs (far below default 10m).
  now += 31_000;
  await speculation.settle(cycle as never, { mode: "active", passed: async () => "stop" });
  const settled = [...repository.loadSnapshot("100").batches.values()][0];
  assert.equal(settled?.state, "checks_missing");

  // With speculativeAttempts: 1, advancing again does not start a second attempt.
  await speculation.advance(cycle as never, "active");
  assert.equal(repository.loadSnapshot("100").batches.size, 1);
});

test("speculation persists bypassCount, pins bypassed PRs after maxBypass, and passes replay", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "queue-bypass-persist-"));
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
  await writeFile(join(work, "base.txt"), "base\n", "utf8");
  await runGit(work, "add", "base.txt");
  await runGit(work, "commit", "-m", "base");
  const baseSha = await runGit(work, "rev-parse", "HEAD");
  await runGit(work, "push", "origin", "main");

  const heads = new Map<number, string>();
  for (const prNumber of [1, 2, 3]) {
    await runGit(work, "checkout", "-b", `pr-${String(prNumber)}`, baseSha);
    await writeFile(join(work, `pr-${String(prNumber)}.txt`), `pr ${String(prNumber)}\n`, "utf8");
    await runGit(work, "add", `pr-${String(prNumber)}.txt`);
    await runGit(work, "commit", "-m", `pr ${String(prNumber)}`);
    heads.set(prNumber, await runGit(work, "rev-parse", "HEAD"));
    await runGit(work, "push", "origin", `HEAD:refs/pull/${String(prNumber)}/head`);
  }

  const mirror = await QueueGitMirror.open(root, 100);
  await mirror.fetch({
    remote,
    base: { ref: "main", sha: baseSha },
    pulls: [...heads.entries()].map(([prNumber, sha]) => ({ prNumber, sha })),
  });

  const dbPath = join(root, "queue.sqlite");
  const repository = await openQueueRepository(dbPath);
  const flight = {
    record() {},
    async close() {},
  } as unknown as QueueFlightRecorder;
  let now = 1_000_000;
  const recorder = new QueueEventRecorder(
    { repository, flight, repositoryId: 100, now: () => ++now },
    false,
  );
  recorder.record({
    kind: "pr_observed",
    payload: {
      prNumber: 1,
      headSha: heads.get(1) ?? "",
      baseRef: "main",
      draft: false,
      readiness: "eligible",
      readinessReason: null,
      laneKey: "global",
      priority: 0,
    },
  });
  recorder.record({
    kind: "pr_observed",
    payload: {
      prNumber: 2,
      headSha: heads.get(2) ?? "",
      baseRef: "main",
      draft: false,
      readiness: "eligible",
      readinessReason: null,
      laneKey: "global",
      priority: 10,
    },
  });

  const makeSpeculation = (repo: typeof repository) =>
    new QueueSpeculation({
      repository: repo,
      flight,
      repositoryId: 100,
      owner: "fixture",
      name: "sample",
      targetRef: "main",
      api: {} as QueueGitHubPoller,
      mirror,
      refPublisher: { async create() {}, async delete() {} },
      now: () => ++now,
    });

  const makeCycle = (repo: typeof repository, observedPrs: number[]) => {
    const items = [...repo.loadSnapshot("100").items.values()]
      .filter((item) => observedPrs.includes(item.prNumber))
      .map((item) => ({
        ...item,
        changedPaths: [`pr-${String(item.prNumber)}.txt`],
        barrier: false,
        cohortLane: "global",
      }));
    return {
      requiredChecks: [{ name: "ci", appId: 1 }],
      baseSha,
      policy: {
        ...defaultGromConfig.queue,
        enabled: true,
        mode: "active" as const,
        batch: {
          ...defaultGromConfig.queue.batch,
          minSize: 1,
          maxSize: 1,
          maxBypass: 1,
        },
      },
      startedAtMs: now,
      localHeads: new Set(observedPrs.map((pr) => heads.get(pr) ?? "")),
      observedMembers: new Set(observedPrs),
      detail: {},
      attemptRead: async (_label: string, fn: () => Promise<unknown>) => fn(),
      requestWake: () => {},
      verifySpeculation: async () => true,
      holdWorkflowBarrier: () => {},
      ledgerWorkflowBarrier: () => [],
      mirrorTransport: async () => ({ remote }),
      prepareCandidates: async () => ({
        paths: items,
        candidates: items,
        isolated: [],
        barrier: [],
      }),
    };
  };

  const speculation1 = makeSpeculation(repository);
  await speculation1.advance(makeCycle(repository, [1, 2]) as never, "active");

  const firstSnapshot = repository.loadSnapshot("100");
  const pr1 = [...firstSnapshot.items.values()].find((item) => item.prNumber === 1);
  const pr2 = [...firstSnapshot.items.values()].find((item) => item.prNumber === 2);
  assert.equal(pr1?.bypassCount, 1);
  assert.equal(pr2?.bypassCount, 0);
  assert.equal(pr2?.state, "batched");

  // Cancel PR 2's batch and evict PR 2, then observe higher-priority PR 3 and reopen the DB.
  const firstBatch = [...firstSnapshot.batches.values()][0];
  assert.ok(firstBatch);
  assert.ok(pr2);
  recorder.record({
    kind: "batch_cancelled",
    payload: { batchId: firstBatch.id, reason: "member_withdrawn" },
  });
  recorder.record({
    kind: "item_evicted",
    payload: { itemId: pr2.id, reason: "draft" },
  });
  recorder.record({
    kind: "pr_observed",
    payload: {
      prNumber: 3,
      headSha: heads.get(3) ?? "",
      baseRef: "main",
      draft: false,
      readiness: "eligible",
      readinessReason: null,
      laneKey: "global",
      priority: 20,
    },
  });
  repository.close();

  // Reload from disk: PR 1 must retain bypassCount === 1 and get pinned ahead of PR 3.
  const reopened = await openQueueRepository(dbPath);
  t.after(() => reopened.close());
  assert.equal(
    [...reopened.loadSnapshot("100").items.values()].find((item) => item.prNumber === 1)
      ?.bypassCount,
    1,
  );

  const speculation2 = makeSpeculation(reopened);
  await speculation2.advance(makeCycle(reopened, [1, 3]) as never, "active");

  const secondSnapshot = reopened.loadSnapshot("100");
  const secondBatch = [...secondSnapshot.batches.values()].find(
    (batch) => batch.id !== firstBatch.id && batch.state === "testing",
  );
  assert.ok(secondBatch);
  assert.deepEqual(
    secondBatch.members.map((member) => member.itemId),
    [pr1?.id],
  );
  assert.equal(
    [...secondSnapshot.items.values()].find((item) => item.prNumber === 3)?.bypassCount,
    1,
  );
  assert.deepEqual(verifyStoredQueueReplay(dbPath, "100").mismatches, []);
});

test("active mode fills 2-deep pipeline, blocks dependent on receipt_pending, and settles promoted dependent", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "queue-speculation-active-pipeline-"));
  t.after(() => rm(root, { force: true, recursive: true }));

  const remote = join(root, "remote.git");
  const work = join(root, "work");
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
  await writeFile(join(work, "base.txt"), "base\n", "utf8");
  await runGit(work, "add", "base.txt");
  await runGit(work, "commit", "-m", "base");
  const baseSha = await runGit(work, "rev-parse", "HEAD");
  await runGit(work, "push", "origin", "main");

  const heads = new Map<number, string>();
  for (const prNumber of [1, 2]) {
    await runGit(work, "checkout", "-b", `pr-${String(prNumber)}`, baseSha);
    await writeFile(join(work, `pr-${String(prNumber)}.txt`), `pr ${String(prNumber)}\n`, "utf8");
    await runGit(work, "add", `pr-${String(prNumber)}.txt`);
    await runGit(work, "commit", "-m", `pr ${String(prNumber)}`);
    heads.set(prNumber, await runGit(work, "rev-parse", "HEAD"));
    await runGit(work, "push", "origin", `HEAD:refs/pull/${String(prNumber)}/head`);
  }

  const mirror = await QueueGitMirror.open(root, 100);
  await mirror.fetch({
    remote,
    base: { ref: "main", sha: baseSha },
    pulls: [...heads.entries()].map(([prNumber, sha]) => ({ prNumber, sha })),
  });

  const dbPath = join(root, "queue.sqlite");
  const repository = await openQueueRepository(dbPath);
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
  for (const [prNumber, priority] of [
    [1, 10],
    [2, 0],
  ] as const) {
    recorder.record({
      kind: "pr_observed",
      payload: {
        prNumber,
        headSha: heads.get(prNumber) ?? "",
        baseRef: "main",
        draft: false,
        readiness: "eligible",
        readinessReason: null,
        laneKey: "global",
        priority,
      },
    });
  }

  const greenShas = new Set<string>();
  const get = async (path: string) => {
    if (path.includes("/rules/branches/main")) {
      return { status: 200, headers: new Headers(), body: [] };
    }
    if (path.includes("/branches/main")) {
      return {
        status: 200,
        headers: new Headers(),
        body: {
          commit: { sha: baseSha },
          protection: {
            enabled: true,
            required_status_checks: { contexts: [], checks: [{ context: "ci", app_id: 1 }] },
          },
        },
      };
    }
    if (path.includes("/check-runs")) {
      const match = path.match(/\/commits\/([0-9a-f]{40})\//);
      const sha = match?.[1] ?? "";
      const check_runs = greenShas.has(sha)
        ? [
            {
              id: 1,
              name: "ci",
              head_sha: sha,
              status: "completed",
              conclusion: "success",
              started_at: new Date(now).toISOString(),
              completed_at: new Date(now).toISOString(),
              app: { id: 1 },
            },
          ]
        : [
            {
              id: 1,
              name: "ci",
              head_sha: sha,
              status: "in_progress",
              conclusion: null,
              started_at: new Date(now).toISOString(),
              completed_at: null,
              app: { id: 1 },
            },
          ];
      return { status: 200, headers: new Headers(), body: { total_count: 1, check_runs } };
    }
    if (path.includes("/statuses")) {
      return { status: 200, headers: new Headers(), body: [] };
    }
    throw new Error(`Unexpected GET ${path}`);
  };
  const api = {
    get,
    async pages(path: string, parse: (body: unknown) => unknown[]) {
      const response = await get(path);
      return { items: parse(response.body), complete: true };
    },
  } as unknown as QueueGitHubPoller;

  const published: string[] = [];
  const speculation = new QueueSpeculation({
    repository,
    flight,
    repositoryId: 100,
    owner: "fixture",
    name: "sample",
    targetRef: "main",
    api,
    mirror,
    refPublisher: {
      async create(ref, sha) {
        await execFileAsync("git", ["-C", mirror.path, "push", remote, `${sha}:${ref}`], { env });
        published.push(sha);
      },
      async delete() {},
    },
    now: () => ++now,
  });

  const makeCycle = (tipSha: string, observedPrs: number[]) => {
    const items = [...repository.loadSnapshot("100").items.values()]
      .filter((item) => observedPrs.includes(item.prNumber) && item.state !== "landed")
      .map((item) => ({
        ...item,
        changedPaths: [`pr-${String(item.prNumber)}.txt`],
        barrier: false,
        cohortLane: "global",
      }));
    return {
      requiredChecks: [{ name: "ci", appId: 1 }],
      baseSha: tipSha,
      policy: {
        ...defaultGromConfig.queue,
        enabled: true,
        mode: "active" as const,
        batch: {
          ...defaultGromConfig.queue.batch,
          minSize: 1,
          maxSize: 1,
        },
      },
      startedAtMs: now,
      localHeads: new Set(observedPrs.map((pr) => heads.get(pr) ?? "")),
      observedMembers: new Set(observedPrs),
      detail: {},
      attemptRead: async (_label: string, fn: () => Promise<unknown>) => fn(),
      requestWake: () => {},
      verifySpeculation: async () => true,
      holdWorkflowBarrier: () => {},
      ledgerWorkflowBarrier: () => [],
      mirrorTransport: async () => ({ remote }),
      prepareCandidates: async () => ({
        paths: items,
        candidates: items,
        isolated: [],
        barrier: [],
      }),
    };
  };

  await speculation.advance(makeCycle(baseSha, [1, 2]) as never, "active");
  assert.equal(published.length, 2);

  const batches = [...repository.loadSnapshot("100").batches.values()];
  const prefix = batches.find((batch) => batch.attemptKind === "speculative");
  const dependent = batches.find((batch) => batch.attemptKind === "speculative_dependent");
  assert.ok(prefix?.batchSha);
  assert.ok(dependent?.batchSha);
  assert.deepEqual(dependent.predecessor, { batchId: prefix.id, candidateSha: prefix.batchSha });

  // Move prefix to receipt_pending while dependent CI is already green.
  greenShas.add(dependent.batchSha);
  recorder.record({ kind: "batch_checks_passed", payload: { batchId: prefix.id } });
  recorder.record({ kind: "batch_landing_started", payload: { batchId: prefix.id } });
  recorder.record({ kind: "batch_receipt_pending", payload: { batchId: prefix.id } });

  const passedBatches: string[] = [];
  const verdict = {
    mode: "active" as const,
    passed: async (composition: { batch: { id: string } }) => {
      passedBatches.push(composition.batch.id);
      return "stop" as const;
    },
  };
  assert.equal(await speculation.settle(makeCycle(baseSha, [1, 2]) as never, verdict), false);
  assert.deepEqual(passedBatches, []);
  assert.equal(repository.loadSnapshot("100").batches.get(dependent.id)?.state, "testing");

  // Once prefix lands, dependent is promoted and settles on the next cycle.
  recorder.record({ kind: "batch_landed", payload: { batchId: prefix.id } });
  const promoted = repository.loadSnapshot("100").batches.get(dependent.id);
  assert.equal(promoted?.baseSha, prefix.batchSha);
  assert.equal(promoted?.predecessor, undefined);

  assert.equal(await speculation.settle(makeCycle(prefix.batchSha, [2]) as never, verdict), false);
  assert.deepEqual(passedBatches, [dependent.id]);
  assert.deepEqual(verifyStoredQueueReplay(dbPath, "100").mismatches, []);
});

test("speculation retries after mergeability_pending, approvals_unreadable, and batch_assembly_failed up to speculativeAttempts", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "queue-retry-transient-"));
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
  await writeFile(join(work, "base.txt"), "base\n", "utf8");
  await runGit(work, "add", "base.txt");
  await runGit(work, "commit", "-m", "base");
  const baseSha = await runGit(work, "rev-parse", "HEAD");
  await runGit(work, "push", "origin", "main");

  await runGit(work, "checkout", "-b", "pr1");
  await writeFile(join(work, "a.txt"), "one\n", "utf8");
  await runGit(work, "add", "a.txt");
  await runGit(work, "commit", "-m", "pr 1");
  const head1 = await runGit(work, "rev-parse", "HEAD");
  await runGit(work, "push", "origin", "HEAD:refs/pull/1/head");

  const mirror = await QueueGitMirror.open(root, 100, join(root, "mirror"));
  await mirror.fetch({
    remote,
    base: { ref: "main", sha: baseSha },
    pulls: [{ prNumber: 1, sha: head1 }],
  });

  const dbPath = join(root, "queue.sqlite");
  const repository = await openQueueRepository(dbPath);
  t.after(() => repository.close());
  const flight = {
    record() {},
    async close() {},
  } as unknown as QueueFlightRecorder;
  let now = 1_700_000_000_000;
  const recorder = new QueueEventRecorder(
    { repository, flight, repositoryId: 100, now: () => (now += 100) },
    false,
  );
  recorder.record({ kind: "base_advanced", payload: { targetRef: "main", sha: baseSha } });
  recorder.record({
    kind: "pr_observed",
    payload: {
      prNumber: 1,
      headSha: head1,
      baseRef: "main",
      draft: false,
      readiness: "eligible",
      readinessReason: null,
      laneKey: "fifo",
      priority: 0,
    },
  });

  const speculation = new QueueSpeculation({
    repository,
    flight,
    repositoryId: 100,
    owner: "fixture",
    name: "sample",
    targetRef: "main",
    api: {} as never,
    mirror,
    refPublisher: { async create() {}, async delete() {} },
    now: () => (now += 100),
  });

  const items = [...repository.loadSnapshot("100").items.values()].map((item) => ({
    ...item,
    changedPaths: ["a.txt"],
    barrier: false,
    cohortLane: "/",
  }));
  const cycle = {
    requiredChecks: [{ name: "ci", appId: 1 }],
    baseSha,
    policy: {
      ...defaultGromConfig.queue,
      enabled: true,
      mode: "active" as const,
      speculation: {
        ...defaultGromConfig.queue.speculation,
        speculativeAttempts: 4,
      },
    },
    startedAtMs: now,
    localHeads: new Set([head1]),
    observedMembers: new Set([1]),
    detail: {},
    attemptRead: async (_label: string, fn: () => Promise<unknown>) => fn(),
    requestWake: () => {},
    verifySpeculation: async () => true,
    holdWorkflowBarrier: () => {},
    ledgerWorkflowBarrier: () => [],
    mirrorTransport: async () => ({ remote }),
    prepareCandidates: async () => ({ paths: items, candidates: items, isolated: [], barrier: [] }),
  };

  // Attempt 1: cancelled by transient mergeability_pending.
  await speculation.advance(cycle as never, "active");
  let batches = [...repository.loadSnapshot("100").batches.values()];
  assert.equal(batches.length, 1);
  const firstBatch = batches.find((b) => b.state === "testing");
  assert.ok(firstBatch);
  recorder.record({
    kind: "batch_cancelled",
    payload: { batchId: firstBatch.id, reason: "mergeability_pending" },
  });

  // Attempt 2: re-assembled, then cancelled by transient approvals_unreadable.
  await speculation.advance(cycle as never, "active");
  batches = [...repository.loadSnapshot("100").batches.values()];
  assert.equal(batches.length, 2);
  const secondBatch = batches.find((b) => b.state === "testing");
  assert.ok(secondBatch);
  recorder.record({
    kind: "batch_cancelled",
    payload: { batchId: secondBatch.id, reason: "approvals_unreadable" },
  });

  // Attempt 3: re-assembled, then cancelled by queue_reordered.
  await speculation.advance(cycle as never, "active");
  batches = [...repository.loadSnapshot("100").batches.values()];
  assert.equal(batches.length, 3);
  const thirdBatch = batches.find((b) => b.state === "testing");
  assert.ok(thirdBatch);
  recorder.record({
    kind: "batch_cancelled",
    payload: { batchId: thirdBatch.id, reason: "queue_reordered" },
  });

  await speculation.advance(cycle as never, "active");
  batches = [...repository.loadSnapshot("100").batches.values()];
  assert.equal(batches.length, 4);

  // Attempt 4 exhausted speculativeAttempts (4); advancing again does not create a 5th attempt.
  const fourthBatch = batches.find((b) => b.state === "testing");
  assert.ok(fourthBatch);
  recorder.record({
    kind: "batch_cancelled",
    payload: { batchId: fourthBatch.id, reason: "mergeability_pending" },
  });
  await speculation.advance(cycle as never, "active");
  assert.equal(repository.loadSnapshot("100").batches.size, 4);

  // Also verify technical_error (from batch_assembly_failed) is retryable on the same base.
  await runGit(work, "checkout", "main");
  await writeFile(join(work, "base2.txt"), "base2\n", "utf8");
  await runGit(work, "add", "base2.txt");
  await runGit(work, "commit", "-m", "base2");
  const base2 = await runGit(work, "rev-parse", "HEAD");
  await runGit(work, "push", "origin", "main");
  await mirror.fetch({
    remote,
    base: { ref: "main", sha: base2 },
    pulls: [{ prNumber: 1, sha: head1 }],
  });
  recorder.record({ kind: "base_advanced", payload: { targetRef: "main", sha: base2 } });

  const originalAssemble = mirror.assembleBatch.bind(mirror);
  let failOnce = true;
  mirror.assembleBatch = async (...args) => {
    if (failOnce) {
      failOnce = false;
      return {
        kind: "batch_assembly_failed",
        payload: { batchId: args[0], ortDurationMs: 5, steps: [] },
      };
    }
    return originalAssemble(...args);
  };
  await speculation.advance({ ...cycle, baseSha: base2 } as never, "active");
  const base2First = [...repository.loadSnapshot("100").batches.values()].filter(
    (b) => b.baseSha === base2,
  );
  assert.equal(base2First.length, 1);
  assert.equal(base2First[0]?.state, "technical_error");

  // Next cycle retries on base2 and succeeds.
  await speculation.advance({ ...cycle, baseSha: base2 } as never, "active");
  const base2Batches = [...repository.loadSnapshot("100").batches.values()].filter(
    (b) => b.baseSha === base2,
  );
  assert.equal(base2Batches.length, 2);
  assert.ok(base2Batches.some((b) => b.state === "technical_error"));
  assert.ok(base2Batches.some((b) => b.state === "testing"));
});

test("detectRunnerShutdown retries pure runner shutdowns once, refuses mixed failures, and falls back on log error", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "queue-runner-shutdown-"));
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
  await writeFile(join(work, "a.txt"), "base\n", "utf8");
  await runGit(work, "add", "a.txt");
  await runGit(work, "commit", "-m", "base");
  const baseSha = await runGit(work, "rev-parse", "HEAD");
  await runGit(work, "push", "origin", "main");

  await runGit(work, "checkout", "-b", "pr-1", baseSha);
  await writeFile(join(work, "a.txt"), "pr-1\n", "utf8");
  await runGit(work, "add", "a.txt");
  await runGit(work, "commit", "-m", "pr-1");
  const head1 = await runGit(work, "rev-parse", "HEAD");
  await runGit(work, "push", "origin", "pr-1");

  const repository = await openQueueRepository(join(root, "queue.sqlite"));
  t.after(() => repository.close());
  const mirror = await QueueGitMirror.open(root, 100, join(root, "mirrors"));
  await mirror.fetch({
    remote,
    base: { ref: "main", sha: baseSha },
    pulls: [{ prNumber: 1, sha: head1 }],
  });

  const flight = {
    record() {},
    async close() {},
  } as unknown as QueueFlightRecorder;
  let now = 1_700_000_000_000;
  const resources = {
    repositoryId: 100,
    repository,
    flight,
    now: () => (now += 100),
  };
  const recorder = new QueueEventRecorder(resources, false);
  recorder.record({ kind: "base_advanced", payload: { targetRef: "main", sha: baseSha } });
  recorder.record({
    kind: "pr_observed",
    payload: {
      prNumber: 1,
      headSha: head1,
      baseRef: "main",
      draft: false,
      readiness: "eligible",
      readinessReason: null,
      laneKey: "fifo",
      priority: 0,
    },
  });

  let checkMode: "shutdown" | "mixed" | "timeout" = "shutdown";
  const api = {
    async get(path: string) {
      if (path.includes("/rules/branches/")) {
        return {
          status: 200,
          headers: new Headers(),
          body: [
            {
              type: "required_status_checks",
              parameters: {
                required_status_checks: [
                  { context: "ci", integration_id: 15368 },
                  ...(checkMode === "mixed" ? [{ context: "lint", integration_id: 15368 }] : []),
                ],
              },
            },
          ],
        };
      }
      if (path.includes("/branches/main/protection"))
        return { status: 404, headers: new Headers(), body: {} };
      if (path.endsWith("/branches/main")) {
        return { status: 200, headers: new Headers(), body: { protection: { enabled: false } } };
      }
      if (path.includes("/check-runs")) {
        const match = /commits\/([0-9a-f]{40})\//u.exec(path);
        const sha = match?.[1] ?? baseSha;
        return {
          status: 200,
          headers: new Headers(),
          body: {
            total_count: checkMode === "mixed" ? 2 : 1,
            check_runs: [
              {
                id: 7001,
                name: "ci",
                app: { id: 15368 },
                check_suite: { id: 10 },
                head_sha: sha,
                status: "completed",
                conclusion: "failure",
                started_at: "2026-12-08T10:00:00Z",
                completed_at: "2026-12-08T10:05:00Z",
              },
              ...(checkMode === "mixed"
                ? [
                    {
                      id: 7002,
                      name: "lint",
                      app: { id: 15368 },
                      check_suite: { id: 10 },
                      head_sha: sha,
                      status: "completed",
                      conclusion: "failure",
                      started_at: "2026-12-08T10:00:00Z",
                      completed_at: "2026-12-08T10:05:00Z",
                    },
                  ]
                : []),
            ],
          },
        };
      }
      if (path.includes("/statuses")) return { status: 200, headers: new Headers(), body: [] };
      throw new Error(`Unexpected GET ${path}`);
    },
    async pages(path: string, parse: (b: unknown) => unknown[]) {
      const res = await api.get(path);
      return { items: res.status === 200 ? parse(res.body) : [], complete: true };
    },
  } as unknown as QueueGitHubPoller;

  const speculation = new QueueSpeculation({
    ...resources,
    owner: "fixture",
    name: "sample",
    targetRef: "main",
    api,
    mirror,
    refPublisher: { async create() {}, async delete() {} },
    jobLogFetcher: async (jobId) => {
      if (checkMode === "timeout") return { status: "timeout" };
      if (jobId === 7001) {
        return { status: "ok", text: "##[error]The runner has received a shutdown signal." };
      }
      return { status: "ok", text: "Error: lint failed on src/index.ts" };
    },
  });

  const policy = {
    ...defaultGromConfig.queue,
    enabled: true,
    mode: "active" as const,
    speculation: {
      ...defaultGromConfig.queue.speculation,
      detectRunnerShutdown: true,
      confirmFailedSingleton: true,
    },
  };
  const detail: Record<string, unknown> = {};
  const items = [...repository.loadSnapshot("100").items.values()].map((item) => ({
    ...item,
    changedPaths: ["a.txt"],
    barrier: false,
    cohortLane: "/",
  }));
  const cycle = {
    baseSha,
    policy,
    requiredChecks: [{ name: "ci", appId: 15368 }],
    startedAtMs: 1_700_000_000_000,
    prepareCandidates: async () => ({
      candidates: items,
      paths: items,
      isolated: [],
      barrier: [],
    }),
    mirrorTransport: async () => ({ remote }),
    localHeads: new Set([head1]),
    observedMembers: new Set([1]),
    detail,
    attemptRead: async (_gap: string, op: () => Promise<unknown>) => op(),
    requestWake() {},
    verifySpeculation: async () => true,
    holdWorkflowBarrier: () => {},
    ledgerWorkflowBarrier: () => [],
  };

  // 1. First batch created in testing.
  await speculation.advance(cycle as never, "active");
  const [firstBatch] = [...repository.loadSnapshot("100").batches.values()];
  assert.ok(firstBatch !== undefined);

  // 2. Shutdown signal triggers infra_failure retry (not confirm/evict).
  await speculation.settle(cycle as never, { mode: "active", passed: async () => "continue" });
  assert.equal(detail.infraFailureDetail, "runner_shutdown");
  const batchesAfterRetry = [...repository.loadSnapshot("100").batches.values()];
  assert.equal(batchesAfterRetry.length, 2);
  const retryBatch = batchesAfterRetry.find((b) => b.id !== firstBatch.id);
  assert.equal(retryBatch?.attemptKind, "speculative_retry");
  assert.equal(retryBatch?.state, "testing");

  // 3. Second shutdown on the retry lineage does NOT trigger another retry.
  await speculation.settle(cycle as never, { mode: "active", passed: async () => "continue" });
  const batchesAfterSecond = [...repository.loadSnapshot("100").batches.values()];
  assert.equal(batchesAfterSecond.length, 2);
  assert.equal(batchesAfterSecond.find((b) => b.id === retryBatch?.id)?.state, "cancelled");

  // 4. Mixed failure (7001 shutdown + 7002 real error) on a fresh PR stays `failed`.
  await runGit(work, "checkout", "-b", "pr-2", baseSha);
  await writeFile(join(work, "b.txt"), "pr-2\n", "utf8");
  await runGit(work, "add", "b.txt");
  await runGit(work, "commit", "-m", "pr-2");
  const head2 = await runGit(work, "rev-parse", "HEAD");
  await runGit(work, "push", "origin", "pr-2");
  await mirror.fetch({
    remote,
    base: { ref: "main", sha: baseSha },
    pulls: [{ prNumber: 2, sha: head2 }],
  });

  recorder.record({
    kind: "pr_observed",
    payload: {
      prNumber: 2,
      headSha: head2,
      baseRef: "main",
      draft: false,
      readiness: "eligible",
      readinessReason: null,
      laneKey: "fifo",
      priority: 0,
    },
  });
  checkMode = "mixed";
  const items2 = [...repository.loadSnapshot("100").items.values()]
    .filter((item) => item.prNumber === 2)
    .map((item) => ({ ...item, changedPaths: ["b.txt"], barrier: false, cohortLane: "/" }));
  const mixedCycle = {
    ...cycle,
    localHeads: new Set([head2]),
    observedMembers: new Set([2]),
    requiredChecks: [
      { name: "ci", appId: 15368 },
      { name: "lint", appId: 15368 },
    ],
    prepareCandidates: async () => ({
      candidates: items2,
      paths: items2,
      isolated: [],
      barrier: [],
    }),
  };
  delete detail.infraFailureDetail;
  await speculation.advance(mixedCycle as never, "active");
  await speculation.settle(mixedCycle as never, { mode: "active", passed: async () => "continue" });
  assert.equal(detail.infraFailureDetail, undefined);
  const allAfterMixed = [...repository.loadSnapshot("100").batches.values()];
  assert.equal(
    allAfterMixed.some((b) => b.attemptKind === "speculative_confirm"),
    true,
  );

  // 5. Log timeout on the confirm batch falls back to `failed` and evicts PR 2.
  checkMode = "timeout";
  await speculation.settle(mixedCycle as never, { mode: "active", passed: async () => "continue" });
  assert.equal(
    (detail.speculation as { status: string; reason?: string }).reason,
    "singleton_failure_confirmed",
  );
});

interface ShutdownScenarioCheckRun {
  readonly id: number;
  readonly name: string;
  readonly suite: number;
  readonly conclusion: "success" | "failure" | "cancelled" | "skipped" | "action_required" | null;
  readonly status?: "completed" | "in_progress";
  /** Lane jobs run 10:00–10:05 unless set; `null` omits the timestamp. */
  readonly startedAt?: string | null;
  readonly completedAt?: string | null;
}

// A job that ran after its lanes finished, as a `needs:` aggregator does.
const afterLanes = { startedAt: "2026-12-08T10:06:00Z", completedAt: "2026-12-08T10:06:10Z" };
const shutdownLog = [
  "2026-12-08T10:03:00.0000000Z ##[error]The runner has received a shutdown signal. This can happen when the runner service is stopped, or a manually started runner is canceled.",
  "2026-12-08T10:03:00.1000000Z ##[error]The operation was canceled.",
].join("\n");
const aggregatorLog = [
  "2026-12-08T10:06:00.0000000Z ##[group]Run test success = failure",
  "2026-12-08T10:06:00.1000000Z ##[endgroup]",
  "2026-12-08T10:06:00.2000000Z ##[error]Process completed with exit code 1.",
].join("\n");
// A real test failure prints no annotation, so its log looks like an aggregator's.
const testFailureLog = [
  "2026-12-08T10:04:00.0000000Z not ok 3 - rejects an expired session",
  "2026-12-08T10:04:00.1000000Z ##[error]Process completed with exit code 1.",
].join("\n");

async function runShutdownScenario(
  t: { after(fn: () => unknown): void },
  input: {
    readonly required?: readonly string[];
    readonly checkRuns: readonly ShutdownScenarioCheckRun[];
    readonly logs: Readonly<
      Record<
        number,
        string | "timeout" | "forbidden" | { readonly advanceMs: number } | QueueJobLogFetchResult
      >
    >;
    readonly budgetMs?: number;
    readonly suiteRetry?:
      | { readonly active: true; readonly runAttempt: number }
      | { readonly active: false };
    // Publishes the batch at one time and settles it at each of the others, a rerun of the suite
    // being active or not at each.
    readonly clock?: {
      readonly publishedAtMs: number;
      readonly settlements: readonly {
        readonly atMs: number;
        readonly rerunning: boolean | "unreadable";
        readonly checkRuns?: readonly ShutdownScenarioCheckRun[];
        readonly unreadableLogs?: boolean;
        readonly statuses?: readonly { readonly context: string; readonly state: string }[];
      }[];
    };
    readonly policy?: { readonly siblingTransitionGraceMs?: number; readonly maxWaitMs?: number };
  },
) {
  const required = input.required ?? ["ci"];
  const root = await mkdtemp(join(tmpdir(), "queue-runner-shutdown-sibling-"));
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
  await writeFile(join(work, "a.txt"), "base\n", "utf8");
  await runGit(work, "add", "a.txt");
  await runGit(work, "commit", "-m", "base");
  const baseSha = await runGit(work, "rev-parse", "HEAD");
  await runGit(work, "push", "origin", "main");
  await runGit(work, "checkout", "-b", "pr-1", baseSha);
  await writeFile(join(work, "a.txt"), "pr-1\n", "utf8");
  await runGit(work, "add", "a.txt");
  await runGit(work, "commit", "-m", "pr-1");
  const head1 = await runGit(work, "rev-parse", "HEAD");
  await runGit(work, "push", "origin", "pr-1");

  const repository = await openQueueRepository(join(root, "queue.sqlite"));
  t.after(() => repository.close());
  const mirror = await QueueGitMirror.open(root, 100, join(root, "mirrors"));
  await mirror.fetch({
    remote,
    base: { ref: "main", sha: baseSha },
    pulls: [{ prNumber: 1, sha: head1 }],
  });
  const flight = { record() {}, async close() {} } as unknown as QueueFlightRecorder;
  let now = input.clock?.publishedAtMs ?? 1_700_000_000_000;
  let rerunning: boolean | "unreadable" = false;
  let checkRuns = input.checkRuns;
  let unreadableLogs = false;
  let statuses: readonly { readonly context: string; readonly state: string }[] = [];
  const resources = { repositoryId: 100, repository, flight, now: () => (now += 100) };
  const recorder = new QueueEventRecorder(resources, false);
  recorder.record({ kind: "base_advanced", payload: { targetRef: "main", sha: baseSha } });
  recorder.record({
    kind: "pr_observed",
    payload: {
      prNumber: 1,
      headSha: head1,
      baseRef: "main",
      draft: false,
      readiness: "eligible",
      readinessReason: null,
      laneKey: "fifo",
      priority: 0,
    },
  });

  const api = {
    async get(path: string) {
      if (path.includes("/rules/branches/")) {
        return {
          status: 200,
          headers: new Headers(),
          body: [
            {
              type: "required_status_checks",
              parameters: {
                required_status_checks: required.map((context) => ({
                  context,
                  integration_id: 15368,
                })),
              },
            },
          ],
        };
      }
      if (path.includes("/branches/main/protection"))
        return { status: 404, headers: new Headers(), body: {} };
      if (path.endsWith("/branches/main")) {
        return { status: 200, headers: new Headers(), body: { protection: { enabled: false } } };
      }
      if (path.includes("/check-runs")) {
        const sha = /commits\/([0-9a-f]{40})\//u.exec(path)?.[1] ?? baseSha;
        return {
          status: 200,
          headers: new Headers(),
          body: {
            total_count: checkRuns.length,
            check_runs: checkRuns.map((run) => ({
              id: run.id,
              name: run.name,
              app: { id: 15368 },
              check_suite: { id: run.suite },
              head_sha: sha,
              status: run.status ?? "completed",
              conclusion: run.conclusion,
              started_at: run.startedAt === undefined ? "2026-12-08T10:00:00Z" : run.startedAt,
              completed_at:
                run.completedAt === undefined ? "2026-12-08T10:05:00Z" : run.completedAt,
            })),
          },
        };
      }
      if (path.includes("/statuses"))
        return { status: 200, headers: new Headers(), body: statuses };
      throw new Error(`Unexpected GET ${path}`);
    },
    async pages(path: string, parse: (b: unknown) => unknown[]) {
      const res = await api.get(path);
      return { items: res.status === 200 ? parse(res.body) : [], complete: true };
    },
  } as unknown as QueueGitHubPoller;

  const fetched: number[] = [];
  const speculation = new QueueSpeculation({
    ...resources,
    owner: "fixture",
    name: "sample",
    targetRef: "main",
    api,
    mirror,
    refPublisher: { async create() {}, async delete() {} },
    ...(input.budgetMs === undefined ? {} : { runnerShutdownTimeoutMs: input.budgetMs }),
    ...(input.suiteRetry === undefined && input.clock === undefined
      ? {}
      : {
          suiteRetryChecker: async () =>
            input.suiteRetry ??
            (rerunning === "unreadable"
              ? { active: false as const, incomplete: true as const }
              : rerunning
                ? { active: true as const, runAttempt: 2 }
                : { active: false as const }),
        }),
    jobLogFetcher: async (jobId) => {
      fetched.push(jobId);
      if (unreadableLogs) return { status: "timeout" };
      const log = input.logs[jobId];
      if (log === undefined) throw new Error(`Unexpected job log ${jobId}`);
      if (log === "timeout" || log === "forbidden") return { status: log };
      if (typeof log === "object") {
        if ("status" in log) return log;
        now += log.advanceMs;
        return { status: "ok", text: shutdownLog };
      }
      return { status: "ok", text: log };
    },
  });
  const policy = {
    ...defaultGromConfig.queue,
    enabled: true,
    mode: "active" as const,
    speculation: {
      ...defaultGromConfig.queue.speculation,
      ...input.policy,
      detectRunnerShutdown: true,
    },
  };
  let detail: Record<string, unknown> = {};
  const details: Record<string, unknown>[] = [];
  const wakes: number[] = [];
  const items = [...repository.loadSnapshot("100").items.values()].map((item) => ({
    ...item,
    changedPaths: ["a.txt"],
    barrier: false,
    cohortLane: "/",
  }));
  const cycle = {
    baseSha,
    policy,
    requiredChecks: required.map((name) => ({ name, appId: 15368 })),
    startedAtMs: 1_700_000_000_000,
    prepareCandidates: async () => ({ candidates: items, paths: items, isolated: [], barrier: [] }),
    mirrorTransport: async () => ({ remote }),
    localHeads: new Set([head1]),
    observedMembers: new Set([1]),
    detail,
    attemptRead: async (_gap: string, op: () => Promise<unknown>) => op(),
    requestWake: (atMs: number) => wakes.push(atMs),
    verifySpeculation: async () => true,
    holdWorkflowBarrier: () => {},
    ledgerWorkflowBarrier: () => [],
  };
  await speculation.advance(cycle as never, "active");
  const batchCounts: number[] = [];
  const passed: string[] = [];
  for (const settlement of input.clock?.settlements ?? [undefined]) {
    if (settlement !== undefined) {
      now = settlement.atMs;
      rerunning = settlement.rerunning;
      checkRuns = settlement.checkRuns ?? input.checkRuns;
      unreadableLogs = settlement.unreadableLogs ?? false;
      statuses = settlement.statuses ?? [];
    }
    detail = {};
    details.push(detail);
    await speculation.settle(
      { ...cycle, detail } as never,
      {
        mode: "active",
        passed: async ({ batch }: { batch: { id: string } }) => {
          passed.push(batch.id);
          return "continue";
        },
      } as never,
    );
    batchCounts.push(repository.loadSnapshot("100").batches.size);
  }
  return {
    detail,
    details,
    fetched,
    wakes,
    batchCounts,
    passed,
    batches: [...repository.loadSnapshot("100").batches.values()],
  };
}

type ShutdownScenarioResult = Awaited<ReturnType<typeof runShutdownScenario>>;

function assertRunnerShutdownRetry(result: ShutdownScenarioResult) {
  assert.equal(result.detail.infraFailureDetail, "runner_shutdown");
  assert.equal(result.detail.runnerShutdownSkip, undefined);
  assert.equal(result.batches.length, 2);
  assert.equal(
    result.batches.find((batch) => batch.attemptKind === "speculative_retry")?.state,
    "testing",
  );
}

function assertNoRunnerShutdownRetry(result: ShutdownScenarioResult, skip: string) {
  assert.equal(result.detail.infraFailureDetail, undefined);
  assert.equal(result.detail.runnerShutdownSkip, skip);
  assert.equal(
    result.batches.some((batch) => batch.attemptKind === "speculative_retry"),
    false,
  );
  assert.equal((result.detail.speculation as { status: string }).status, "failed");
}

test("detectRunnerShutdown explains an aggregator required check through failed jobs of its suite", async (t) => {
  await t.test("an aggregator that started after its preempted lane is retried", async (t) => {
    const result = await runShutdownScenario(t, {
      checkRuns: [
        { id: 7001, name: "ci", suite: 10, conclusion: "failure", ...afterLanes },
        { id: 7002, name: "lane-a", suite: 10, conclusion: "failure" },
        { id: 7003, name: "lane-b", suite: 10, conclusion: "success" },
        { id: 7004, name: "lane-c", suite: 10, conclusion: "skipped" },
      ],
      logs: { 7001: aggregatorLog, 7002: shutdownLog },
    });
    assertRunnerShutdownRetry(result);
    assert.deepEqual(result.fetched, [7001, 7002]);
  });

  await t.test("a real test failure alongside a preempted job is not retried", async (t) => {
    const result = await runShutdownScenario(t, {
      required: ["test"],
      checkRuns: [
        { id: 7001, name: "test", suite: 10, conclusion: "failure" },
        { id: 7002, name: "lane-a", suite: 10, conclusion: "failure" },
      ],
      logs: { 7001: testFailureLog, 7002: shutdownLog },
    });
    assertNoRunnerShutdownRetry(result, "not_matched");
    assert.deepEqual(result.fetched, [7001]);
  });

  await t.test(
    "a real required failure alongside a preempted required job is not retried",
    async (t) => {
      const result = await runShutdownScenario(t, {
        required: ["test", "lint"],
        checkRuns: [
          { id: 7001, name: "test", suite: 10, conclusion: "failure" },
          { id: 7002, name: "lint", suite: 10, conclusion: "failure" },
        ],
        logs: { 7001: testFailureLog, 7002: shutdownLog },
      });
      assertNoRunnerShutdownRetry(result, "not_matched");
      assert.deepEqual(result.fetched, [7001, 7002]);
    },
  );

  await t.test("a preempted required job can explain a later aggregator", async (t) => {
    const result = await runShutdownScenario(t, {
      required: ["lint", "ci"],
      checkRuns: [
        { id: 7001, name: "lint", suite: 10, conclusion: "failure" },
        { id: 7002, name: "ci", suite: 10, conclusion: "failure", ...afterLanes },
        { id: 7003, name: "lane-a", suite: 10, conclusion: "failure" },
      ],
      logs: { 7001: shutdownLog, 7002: aggregatorLog, 7003: shutdownLog },
    });
    assertRunnerShutdownRetry(result);
    assert.deepEqual(result.fetched, [7001, 7002, 7003]);
  });

  await t.test("an aggregator without a start time is not retried", async (t) => {
    const result = await runShutdownScenario(t, {
      checkRuns: [
        { id: 7001, name: "ci", suite: 10, conclusion: "failure", startedAt: null },
        { id: 7002, name: "lane-a", suite: 10, conclusion: "failure" },
      ],
      logs: { 7001: aggregatorLog, 7002: shutdownLog },
    });
    assertNoRunnerShutdownRetry(result, "not_matched");
    assert.deepEqual(result.fetched, [7001]);
  });

  await t.test("a sibling job still running is reported as incomplete", async (t) => {
    const result = await runShutdownScenario(t, {
      checkRuns: [
        { id: 7001, name: "ci", suite: 10, conclusion: "failure", ...afterLanes },
        { id: 7002, name: "lane-a", suite: 10, conclusion: "failure" },
        {
          id: 7003,
          name: "deploy-preview",
          suite: 10,
          conclusion: null,
          status: "in_progress",
          completedAt: null,
        },
      ],
      logs: { 7001: aggregatorLog, 7002: shutdownLog },
    });
    assertNoRunnerShutdownRetry(result, "sibling_incomplete");
    assert.deepEqual(result.fetched, [7001]);
  });

  await t.test("a second lane with a real error keeps the batch failed", async (t) => {
    const result = await runShutdownScenario(t, {
      checkRuns: [
        { id: 7001, name: "ci", suite: 10, conclusion: "failure", ...afterLanes },
        { id: 7002, name: "lane-a", suite: 10, conclusion: "failure" },
        { id: 7003, name: "lane-b", suite: 10, conclusion: "failure" },
      ],
      logs: { 7001: aggregatorLog, 7002: shutdownLog, 7003: testFailureLog },
    });
    assertNoRunnerShutdownRetry(result, "not_matched");
    assert.deepEqual(result.fetched, [7001, 7002, 7003]);
  });

  await t.test("a lane cancelled without a shutdown line keeps the batch failed", async (t) => {
    const result = await runShutdownScenario(t, {
      checkRuns: [
        { id: 7001, name: "ci", suite: 10, conclusion: "failure", ...afterLanes },
        { id: 7002, name: "lane-a", suite: 10, conclusion: "failure" },
        { id: 7003, name: "lane-b", suite: 10, conclusion: "cancelled" },
      ],
      logs: {
        7001: aggregatorLog,
        7002: shutdownLog,
        7003: "2026-12-08T10:02:00.0000000Z ##[error]The operation was canceled.",
      },
    });
    assertNoRunnerShutdownRetry(result, "not_matched");
  });

  await t.test("an aggregator with its own error line keeps the batch failed", async (t) => {
    const result = await runShutdownScenario(t, {
      checkRuns: [
        { id: 7001, name: "ci", suite: 10, conclusion: "failure", ...afterLanes },
        { id: 7002, name: "lane-a", suite: 10, conclusion: "failure" },
      ],
      logs: {
        7001: `##[error]coverage dropped below 80%\n${aggregatorLog}`,
        7002: shutdownLog,
      },
    });
    assertNoRunnerShutdownRetry(result, "not_matched");
    assert.deepEqual(result.fetched, [7001]);
  });

  await t.test(
    "a preempted job in another check suite does not explain the aggregator",
    async (t) => {
      const result = await runShutdownScenario(t, {
        checkRuns: [
          { id: 7001, name: "ci", suite: 10, conclusion: "failure", ...afterLanes },
          { id: 7002, name: "lane-a", suite: 11, conclusion: "failure" },
        ],
        logs: { 7001: aggregatorLog, 7002: shutdownLog },
      });
      assertNoRunnerShutdownRetry(result, "not_matched");
      assert.deepEqual(result.fetched, [7001]);
    },
  );

  for (const status of ["timeout", "forbidden"] as const) {
    await t.test(`a ${status} sibling log fetch keeps the batch failed`, async (t) => {
      const result = await runShutdownScenario(t, {
        checkRuns: [
          { id: 7001, name: "ci", suite: 10, conclusion: "failure", ...afterLanes },
          { id: 7002, name: "lane-a", suite: 10, conclusion: "failure" },
        ],
        logs: { 7001: aggregatorLog, 7002: status },
      });
      assertNoRunnerShutdownRetry(result, status);
      assert.deepEqual(result.fetched, [7001, 7002]);
    });
  }

  await t.test("one budget covers every inspected log in a fixed order", async (t) => {
    const result = await runShutdownScenario(t, {
      checkRuns: [
        { id: 7001, name: "ci", suite: 10, conclusion: "failure", ...afterLanes },
        { id: 7003, name: "lane-b", suite: 10, conclusion: "failure" },
        { id: 7002, name: "lane-a", suite: 10, conclusion: "failure" },
      ],
      logs: { 7001: aggregatorLog, 7002: { advanceMs: 5_000 }, 7003: shutdownLog },
      budgetMs: 5_000,
    });
    assertNoRunnerShutdownRetry(result, "timeout");
    assert.deepEqual(result.fetched, [7001, 7002]);
  });

  await t.test("a required check that shows the shutdown itself is still retried", async (t) => {
    const result = await runShutdownScenario(t, {
      checkRuns: [
        { id: 7001, name: "ci", suite: 10, conclusion: "failure" },
        { id: 7002, name: "lane-a", suite: 10, conclusion: "success" },
      ],
      logs: { 7001: shutdownLog },
    });
    assertRunnerShutdownRetry(result);
    assert.deepEqual(result.fetched, [7001]);
  });

  await t.test(
    "a required check that shows the shutdown itself ignores an unrelated failed job",
    async (t) => {
      const result = await runShutdownScenario(t, {
        checkRuns: [
          { id: 7001, name: "ci", suite: 10, conclusion: "failure" },
          { id: 7002, name: "lint", suite: 10, conclusion: "failure" },
        ],
        logs: {
          7001: shutdownLog,
          7002: "src/index.ts:1:1 lint/style/useConst\n##[error]Process completed with exit code 1.",
        },
      });
      assertRunnerShutdownRetry(result);
      assert.deepEqual(result.fetched, [7001]);
    },
  );

  await t.test("a generic aggregator failure without failed siblings is not retried", async (t) => {
    const result = await runShutdownScenario(t, {
      checkRuns: [
        { id: 7001, name: "ci", suite: 10, conclusion: "failure", ...afterLanes },
        { id: 7002, name: "lane-a", suite: 10, conclusion: "success" },
      ],
      logs: { 7001: aggregatorLog },
    });
    assertNoRunnerShutdownRetry(result, "not_matched");
  });

  await t.test(
    "an active rerun sibling in the same suite keeps the batch pending instead of launching duplicate confirm",
    async (t) => {
      const result = await runShutdownScenario(t, {
        suiteRetry: { active: true, runAttempt: 2 },
        checkRuns: [
          { id: 7001, name: "ci", suite: 10, conclusion: "failure", ...afterLanes },
          {
            id: 7005,
            name: "lane-a",
            suite: 10,
            status: "in_progress",
            conclusion: null,
            startedAt: "2026-12-08T10:07:00Z",
            completedAt: null,
          },
        ],
        logs: {},
      });
      assert.equal(result.batches.length, 1);
      assert.equal(result.batches[0]?.state, "testing");
      assert.deepEqual(result.fetched, []);
      assert.equal((result.detail.speculation as { status: string }).status, "pending");
      assert.deepEqual(result.detail.activeSuiteRetry, {
        batchId: result.batches[0]?.id,
        checkSuiteId: 10,
        runAttempt: 2,
      });
    },
  );

  await t.test(
    "a sequential attempt-1 sibling (needs/always) still running does not delay a genuine failure",
    async (t) => {
      const result = await runShutdownScenario(t, {
        suiteRetry: { active: false },
        required: ["test"],
        checkRuns: [
          {
            id: 7001,
            name: "test",
            suite: 10,
            conclusion: "failure",
            startedAt: "2026-12-08T10:00:00Z",
            completedAt: "2026-12-08T10:05:00Z",
          },
          {
            id: 7005,
            name: "cleanup",
            suite: 10,
            status: "in_progress",
            conclusion: null,
            startedAt: "2026-12-08T10:06:00Z",
            completedAt: null,
          },
        ],
        logs: {
          7001: "##[error]AssertionError: expected 1 to equal 2\n##[error]Process completed with exit code 1.",
        },
      });
      assertNoRunnerShutdownRetry(result, "not_matched");
      assert.equal(result.detail.activeSuiteRetry, undefined);
    },
  );

  const failedAtMs = Date.parse(afterLanes.completedAt);
  const preempted: readonly ShutdownScenarioCheckRun[] = [
    { id: 7001, name: "ci", suite: 10, conclusion: "failure", ...afterLanes },
    { id: 7002, name: "lane-a", suite: 10, conclusion: "failure" },
  ];
  const preemptedLogs = { 7001: aggregatorLog, 7002: shutdownLog };
  const publishedAtMs = failedAtMs - 10 * 60_000;

  await t.test(
    "a rerun that starts seconds after a runner shutdown is waited for instead of a second batch",
    async (t) => {
      const result = await runShutdownScenario(t, {
        checkRuns: preempted,
        logs: preemptedLogs,
        clock: {
          publishedAtMs,
          settlements: [
            { atMs: failedAtMs + 7_000, rerunning: false },
            { atMs: failedAtMs + 12_000, rerunning: true },
            { atMs: failedAtMs + 6 * 60_000, rerunning: true },
          ],
        },
      });
      assert.deepEqual(result.batchCounts, [1, 1, 1]);
      assert.equal(result.batches[0]?.state, "testing");
      assert.deepEqual(result.wakes, [failedAtMs + 2 * 60_000]);
      assert.deepEqual(result.details[0]?.suiteRerunWait, {
        batchId: result.batches[0]?.id,
        untilMs: failedAtMs + 2 * 60_000,
      });
      assert.equal((result.detail.speculation as { status: string }).status, "pending");
    },
  );

  const lanesRerun: readonly ShutdownScenarioCheckRun[] = [
    { id: 7001, name: "ci", suite: 10, conclusion: "failure", ...afterLanes },
    {
      id: 7102,
      name: "lane-a",
      suite: 10,
      status: "in_progress",
      conclusion: null,
      startedAt: "2026-12-08T10:06:30Z",
      completedAt: null,
    },
  ];

  await t.test("the green result of an awaited rerun settles the original batch", async (t) => {
    const rerunDone = { startedAt: "2026-12-08T10:16:00Z", completedAt: "2026-12-08T10:16:10Z" };
    const result = await runShutdownScenario(t, {
      checkRuns: preempted,
      logs: preemptedLogs,
      clock: {
        publishedAtMs,
        settlements: [
          { atMs: failedAtMs + 7_000, rerunning: false },
          { atMs: failedAtMs + 60_000, rerunning: true, checkRuns: lanesRerun },
          {
            atMs: failedAtMs + 11 * 60_000,
            rerunning: false,
            checkRuns: [
              { id: 7101, name: "ci", suite: 10, conclusion: "success", ...rerunDone },
              { id: 7102, name: "lane-a", suite: 10, conclusion: "success" },
            ],
          },
        ],
      },
    });
    assert.deepEqual(result.batchCounts, [1, 1, 1]);
    assert.deepEqual(result.passed, [result.batches[0]?.id]);
  });

  await t.test(
    "unreadable logs or runs during the wait do not turn a recognized shutdown into a failure",
    async (t) => {
      const result = await runShutdownScenario(t, {
        checkRuns: preempted,
        logs: preemptedLogs,
        clock: {
          publishedAtMs,
          settlements: [
            { atMs: failedAtMs + 7_000, rerunning: false },
            { atMs: failedAtMs + 20_000, rerunning: false, unreadableLogs: true },
            { atMs: failedAtMs + 5 * 60_000, rerunning: true, checkRuns: lanesRerun },
            {
              atMs: failedAtMs + 6 * 60_000,
              rerunning: "unreadable",
              checkRuns: lanesRerun,
              unreadableLogs: true,
            },
          ],
        },
      });
      assert.deepEqual(result.batchCounts, [1, 1, 1, 1]);
      assert.deepEqual(result.fetched, [7001, 7002]);
      assert.equal(result.batches[0]?.state, "testing");
    },
  );

  await t.test(
    "a rerun that turned one of several failed required checks green is still waited for",
    async (t) => {
      const failedAt = (completedAt: string) => ({
        startedAt: "2026-12-08T10:06:00Z",
        completedAt,
      });
      const ciA: ShutdownScenarioCheckRun = {
        id: 7001,
        name: "ci-a",
        suite: 10,
        conclusion: "failure",
        ...failedAt("2026-12-08T10:06:10Z"),
      };
      const both: readonly ShutdownScenarioCheckRun[] = [
        ciA,
        { id: 7002, name: "lane-a", suite: 10, conclusion: "failure" },
        {
          id: 7003,
          name: "ci-b",
          suite: 20,
          conclusion: "failure",
          ...failedAt("2026-12-08T10:06:30Z"),
        },
        { id: 7004, name: "lane-b", suite: 20, conclusion: "failure" },
      ];
      const result = await runShutdownScenario(t, {
        required: ["ci-a", "ci-b"],
        checkRuns: both,
        logs: { 7001: aggregatorLog, 7002: shutdownLog, 7003: aggregatorLog, 7004: shutdownLog },
        clock: {
          publishedAtMs,
          settlements: [
            { atMs: failedAtMs + 27_000, rerunning: false },
            { atMs: failedAtMs + 5 * 60_000, rerunning: true },
            {
              atMs: failedAtMs + 6 * 60_000,
              rerunning: "unreadable",
              checkRuns: [
                ciA,
                { ...lanesRerun[1], id: 7102 } as ShutdownScenarioCheckRun,
                {
                  id: 7103,
                  name: "ci-b",
                  suite: 20,
                  conclusion: "success",
                  startedAt: "2026-12-08T10:11:00Z",
                  completedAt: "2026-12-08T10:11:10Z",
                },
              ],
            },
          ],
        },
      });
      assert.deepEqual(result.batchCounts, [1, 1, 1]);
      assert.equal(result.batches[0]?.state, "testing");
    },
  );

  await t.test("the wait is renewed while a required check itself is being rerun", async (t) => {
    const laneGreen: readonly ShutdownScenarioCheckRun[] = [
      { id: 7001, name: "ci", suite: 10, conclusion: "failure", ...afterLanes },
      {
        id: 7102,
        name: "lane-a",
        suite: 10,
        conclusion: "success",
        startedAt: "2026-12-08T10:06:30Z",
        completedAt: "2026-12-08T10:12:00Z",
      },
    ];
    const result = await runShutdownScenario(t, {
      required: ["ci", "lane-a"],
      checkRuns: preempted,
      logs: preemptedLogs,
      clock: {
        publishedAtMs,
        settlements: [
          { atMs: failedAtMs + 7_000, rerunning: false },
          { atMs: failedAtMs + 5 * 60_000, rerunning: true, checkRuns: lanesRerun },
          { atMs: failedAtMs + 6 * 60_000, rerunning: "unreadable", checkRuns: laneGreen },
        ],
      },
    });
    assert.deepEqual(result.batchCounts, [1, 1, 1]);
    assert.equal(result.batches[0]?.state, "testing");
  });

  await t.test(
    "a recognized shutdown is never blamed on a member once the wait ends",
    async (t) => {
      for (const settlements of [
        [
          { atMs: failedAtMs + 7_000, rerunning: false },
          { atMs: failedAtMs + 2 * 60_000, rerunning: false, unreadableLogs: true },
        ],
        [
          { atMs: failedAtMs + 7_000, rerunning: false },
          { atMs: failedAtMs + 20_000, rerunning: true },
          { atMs: failedAtMs + 200_000, rerunning: false, unreadableLogs: true },
        ],
      ]) {
        const result = await runShutdownScenario(t, {
          checkRuns: preempted,
          logs: preemptedLogs,
          clock: { publishedAtMs, settlements },
        });
        assert.equal(result.batchCounts.at(-1), 2);
        assertRunnerShutdownRetry(result);
      }
    },
  );

  await t.test(
    "a rerun already active at the first look outlives one unreadable answer",
    async (t) => {
      const result = await runShutdownScenario(t, {
        checkRuns: lanesRerun,
        logs: {},
        clock: {
          publishedAtMs,
          settlements: [
            { atMs: failedAtMs + 20_000, rerunning: true },
            { atMs: failedAtMs + 80_000, rerunning: "unreadable", unreadableLogs: true },
          ],
        },
      });
      assert.deepEqual(result.batchCounts, [1, 1]);
      assert.equal(result.batches[0]?.state, "testing");
    },
  );

  await t.test("a check that newly fails during the wait is settled on its own", async (t) => {
    const lint = (conclusion: "success" | "action_required"): ShutdownScenarioCheckRun => ({
      id: 7003,
      name: "lint",
      suite: 20,
      conclusion,
    });
    for (const { change, skip } of [
      {
        change: { checkRuns: [...preempted, { ...lint("action_required"), id: 7103 }] },
        skip: "missing_check_run_fact",
      },
      {
        change: { statuses: [{ context: "lint", state: "failure" }] },
        skip: "status_check_conflict",
      },
    ]) {
      const result = await runShutdownScenario(t, {
        required: ["ci", "lint"],
        checkRuns: [...preempted, lint("success")],
        logs: preemptedLogs,
        clock: {
          publishedAtMs,
          settlements: [
            { atMs: failedAtMs + 7_000, rerunning: false },
            { atMs: failedAtMs + 30_000, rerunning: false, ...change },
          ],
        },
      });
      assertNoRunnerShutdownRetry(result, skip);
      assert.notEqual(result.batches[0]?.state, "testing");
    }
  });

  await t.test("a rerun that fails genuinely is settled as a failure", async (t) => {
    const rerunDone = { startedAt: "2026-12-08T10:16:00Z", completedAt: "2026-12-08T10:16:10Z" };
    const result = await runShutdownScenario(t, {
      checkRuns: preempted,
      logs: { ...preemptedLogs, 7101: aggregatorLog, 7102: testFailureLog },
      clock: {
        publishedAtMs,
        settlements: [
          { atMs: failedAtMs + 7_000, rerunning: false },
          {
            atMs: failedAtMs + 10 * 60_000 + 5_000,
            rerunning: false,
            checkRuns: [
              { id: 7101, name: "ci", suite: 10, conclusion: "failure", ...rerunDone },
              { id: 7102, name: "lane-a", suite: 10, conclusion: "failure" },
            ],
          },
        ],
      },
    });
    assert.notEqual(result.batches[0]?.state, "testing");
    assert.equal((result.detail.speculation as { status: string }).status, "failed");
    assert.equal(result.detail.runnerShutdownSkip, "not_matched");
  });

  await t.test("a runner shutdown that no rerun follows is retried after the grace", async (t) => {
    const result = await runShutdownScenario(t, {
      checkRuns: preempted,
      logs: preemptedLogs,
      clock: {
        publishedAtMs,
        settlements: [
          { atMs: failedAtMs + 60_000, rerunning: false },
          { atMs: failedAtMs + 2 * 60_000, rerunning: false },
        ],
      },
    });
    assert.deepEqual(result.batchCounts, [1, 2]);
    assertRunnerShutdownRetry(result);
  });

  await t.test("the wait for a rerun never outlasts maxWaitMs", async (t) => {
    const result = await runShutdownScenario(t, {
      checkRuns: preempted,
      logs: preemptedLogs,
      policy: { maxWaitMs: 10 * 60_000 + 30_000 },
      clock: {
        publishedAtMs,
        settlements: [
          { atMs: failedAtMs + 7_000, rerunning: false },
          { atMs: failedAtMs + 31_000, rerunning: false },
        ],
      },
    });
    assert.deepEqual(result.batchCounts, [1, 2]);
    assertRunnerShutdownRetry(result);
  });

  await t.test("a genuine failure is settled at once, without waiting for a rerun", async (t) => {
    const result = await runShutdownScenario(t, {
      checkRuns: preempted,
      logs: { 7001: aggregatorLog, 7002: testFailureLog },
      clock: { publishedAtMs, settlements: [{ atMs: failedAtMs + 7_000, rerunning: false }] },
    });
    assertNoRunnerShutdownRetry(result, "not_matched");
    assert.deepEqual(result.wakes, []);
    assert.notEqual(result.batches[0]?.state, "testing");
  });

  await t.test("records structured skip diagnostics when job log download fails", async (t) => {
    const result = await runShutdownScenario(t, {
      checkRuns: [{ id: 7001, name: "ci", suite: 10, conclusion: "failure" }],
      logs: {
        7001: {
          status: "network_error",
          stage: "log_download",
          errorCode: "SELF_SIGNED_CERT_IN_CHAIN",
        },
      },
    });
    assertNoRunnerShutdownRetry(result, "network_error");
    assert.deepEqual(result.detail.runnerShutdownSkipDetail, {
      reason: "network_error",
      stage: "log_download",
      errorCode: "SELF_SIGNED_CERT_IN_CHAIN",
    });
  });
});
