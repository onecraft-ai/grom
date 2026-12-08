import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { execFileAsync, gitEnvironment } from "./git-process.js";
import { defaultGromConfig } from "./grom-config.js";
import { createQueueFlightRecorder } from "./queue-flight-recorder.js";
import { QueueGitMirror } from "./queue-git-mirror.js";
import { QueueGitHubPoller } from "./queue-github-poller.js";
import type { QueueLander } from "./queue-landing.js";
import { makeTestQueueRunner, speculativeQueueScenario } from "./queue-runner-test-helper.js";
import { QueueCommandLedger } from "./queue-runtime-policy.js";
import { openQueueRepository } from "./storage/queue-sqlite-repository.js";

test("a fast-path candidate that is refused or out of attempts never stalls the next one", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "queue-shadow-fast-path-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const { remote, base, heads, api, now, repositoryId } = await setupFastPathRepo(root, 55);
  const database = join(root, "queue.sqlite");
  const repository = await openQueueRepository(database);
  const flight = createQueueFlightRecorder({
    directory: join(root, "logs"),
    maxFileBytes: 1024 ** 2,
    maxFiles: 3,
    maxTotalBytes: 3 * 1024 ** 2,
  });
  const calls: string[] = [];
  // Pull request 1 ranks first: both were enqueued together and ties go to the lower number.
  let refuseFirst = true;
  const lander: Pick<QueueLander, "reconcile" | "selectFastPath" | "land"> = {
    async reconcile() {
      return { ready: true, outcomes: [] };
    },
    async selectFastPath(input) {
      calls.push(`select:${input.members.map(({ prNumber }) => prNumber).join(",")}`);
      return { eligible: true, candidateSha: input.members[0]?.headSha ?? "" };
    },
    async land(request) {
      const [member] = request.members;
      calls.push(`land:${String(member?.prNumber)}`);
      if (member?.prNumber === 1 && refuseFirst) {
        return { status: "blocked", reason: "missing_approval" };
      }
      return { status: "landed", intentId: "landed-intent", landedSha: request.candidateSha };
    },
  };
  // Every allowed attempt for `(base, pull request 1, head)` was already refused by GitHub.
  const exhaust = (prNumber: number) => {
    const headSha = heads.get(prNumber) ?? "";
    const digest = createHash("sha256")
      .update(JSON.stringify([String(repositoryId), "main", base, prNumber, headSha]))
      .digest("hex");
    for (let attempt = 1; attempt <= 3; attempt++) {
      const batchId = `fast-path-${digest}-${attempt}`;
      const id = `land:${String(repositoryId)}:${batchId}`;
      repository.recordOutboxIntent({
        id,
        repositoryId: String(repositoryId),
        batchId,
        kind: "land_ref",
        targetRef: "refs/heads/main",
        expectedOldSha: base,
        newSha: headSha,
        payloadJson: "{}",
        createdAtMs: now,
      });
      const status = attempt === 2 ? "not_applied" : "rejected";
      assert.ok(repository.resolveOutbox(String(repositoryId), id, status, now, base));
    }
  };
  try {
    const runner = makeTestQueueRunner({
      owner: "fixture",
      name: "sample",
      repositoryId,
      targetRef: "main",
      api,
      repository,
      mirror: await QueueGitMirror.open(root, repositoryId),
      flight,
      mirrorTransport: async () => ({ remote }),
      recentClosedMs: 600_000,
      now: () => now,
      queuePolicy: {
        resolve: async () => ({ ...defaultGromConfig.queue, enabled: true, mode: "active" }),
      },
      commands: new QueueCommandLedger(),
      lander,
    });
    const counts = () => ({ http200: 0, http304: 0, httpErr: 0 });

    // A refusal that concerns only pull request 1 moves on to pull request 2 in the same cycle.
    await runner.cycle(false, counts());
    assert.deepEqual(calls, ["select:1", "land:1", "select:2", "land:2"]);

    // Once pull request 1 is out of attempts it is skipped without being tried at all.
    refuseFirst = false;
    calls.length = 0;
    exhaust(1);
    await runner.cycle(false, counts());
    assert.deepEqual(calls, ["select:2", "land:2"]);

    const db = new Database(database, { readonly: true });
    try {
      const rows = db.prepare("SELECT detail_json FROM poll_cycles ORDER BY rowid").all();
      const details = rows.map((row) => JSON.parse((row as { detail_json: string }).detail_json));
      assert.deepEqual(
        details.map(({ landing }) => [landing.prNumber, landing.outcome.status, landing.skipped]),
        [
          [2, "landed", [{ prNumber: 1, reason: "blocked:missing_approval" }]],
          [2, "landed", [{ prNumber: 1, reason: "attempts_exhausted" }]],
        ],
      );
    } finally {
      db.close();
    }
  } finally {
    flight.close();
    await repository.close();
  }
});

speculativeQueueScenario("land");
speculativeQueueScenario("receipt");
speculativeQueueScenario("land_prefix");
speculativeQueueScenario("fast_land");
speculativeQueueScenario("fast_opt_out");
speculativeQueueScenario("speculative_opt_out");
speculativeQueueScenario("workflow");
speculativeQueueScenario("unsupported_rule");
speculativeQueueScenario("conflicting_suite");
speculativeQueueScenario("hung");
speculativeQueueScenario("confirm_flake");
speculativeQueueScenario("confirm_evict");
speculativeQueueScenario("confirm_missing");
speculativeQueueScenario("confirm_infra");

async function setupFastPathRepo(root: string, repositoryId: number) {
  const work = join(root, "work");
  const remote = join(root, "remote.git");
  const env = {
    ...gitEnvironment(root),
    GIT_AUTHOR_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  };
  const gitWork = async (...args: string[]) =>
    (await execFileAsync("git", ["-C", work, ...args], { env, encoding: "utf8" })).stdout.trim();
  await mkdir(work, { recursive: true });
  await gitWork("init", "--initial-branch=main");
  await gitWork("commit", "--allow-empty", "-m", "base");
  const base = await gitWork("rev-parse", "HEAD");
  const heads = new Map<number, string>();
  for (const number of [1, 2]) {
    await gitWork("switch", "-c", `pull-${number}`, base);
    await mkdir(join(work, "src"), { recursive: true });
    await writeFile(join(work, "src", `feature-${number}.ts`), `pull ${number}\n`);
    await gitWork("add", ".");
    await gitWork("commit", "-m", `pull ${number}`);
    heads.set(number, await gitWork("rev-parse", "HEAD"));
  }
  await gitWork("switch", "main");
  await gitWork("clone", "--bare", ".", remote);

  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const now = Date.parse("2026-03-01T10:00:00Z");
  const repoPath = "/repos/fixture/sample";
  const api = new QueueGitHubPoller({
    appId: "90",
    installationId: "95",
    privateKey,
    now: () => now,
    fetch: async (target) => {
      const url = new URL(String(target));
      if (url.pathname.endsWith("/access_tokens")) {
        return Response.json(
          {
            token: "fixture-token",
            permissions: { metadata: "read", contents: "read", pull_requests: "read" },
            expires_at: new Date(now + 3_600_000).toISOString(),
          },
          { status: 201 },
        );
      }
      const path = url.pathname.slice(repoPath.length);
      if (path === "/rules/branches/main") return Response.json([]);
      if (path === "/branches/main") {
        return Response.json({
          commit: { sha: base },
          protection: { enabled: false, required_status_checks: { contexts: [], checks: [] } },
        });
      }
      if (path === "/pulls") {
        return Response.json(
          url.searchParams.get("state") === "open"
            ? [1, 2].map((number) => ({ number, updated_at: new Date(now).toISOString() }))
            : [],
        );
      }
      const pullNumber = path.match(/^\/pulls\/(\d+)$/u)?.[1];
      if (pullNumber) {
        const number = Number(pullNumber);
        return Response.json({
          number,
          state: "open",
          draft: false,
          mergeable: true,
          mergeable_state: "clean",
          labels: [{ name: "queue" }],
          head: { sha: heads.get(number) },
          base: { ref: "main", sha: base, repo: { id: repositoryId } },
          merged_at: null,
          merge_commit_sha: null,
        });
      }
      if (/^\/commits\/[0-9a-f]{40}\/check-runs$/u.test(path)) {
        return Response.json({ check_runs: [] });
      }
      if (/^\/commits\/[0-9a-f]{40}\/statuses$/u.test(path)) return Response.json([]);
      if (path === "/actions/runs") return Response.json({ workflow_runs: [] });
      return Response.json({}, { status: 404 });
    },
  });
  return { remote, base, heads, api, now, repositoryId };
}

test("fast-path landing respects configured fastPathAttempts", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "queue-active-attempts-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const { remote, base, heads, api, now, repositoryId } = await setupFastPathRepo(root, 707);
  const repository = await openQueueRepository(join(root, "queue.sqlite"));
  const flight = createQueueFlightRecorder({
    directory: join(root, "logs"),
    maxFileBytes: 1024 ** 2,
    maxFiles: 3,
    maxTotalBytes: 3 * 1024 ** 2,
  });
  const calls: string[] = [];
  const lander: Pick<QueueLander, "reconcile" | "selectFastPath" | "land"> = {
    async reconcile() {
      return { ready: true, outcomes: [] };
    },
    async selectFastPath(input) {
      calls.push(`select:${input.members.map(({ prNumber }) => prNumber).join(",")}`);
      return { eligible: true, candidateSha: input.members[0]?.headSha ?? "" };
    },
    async land(request) {
      const [member] = request.members;
      calls.push(`land:${String(member?.prNumber)}`);
      return { status: "landed", intentId: "landed-intent", landedSha: request.candidateSha };
    },
  };
  const head1 = heads.get(1) ?? "";
  const digest = createHash("sha256")
    .update(JSON.stringify([String(repositoryId), "main", base, 1, head1]))
    .digest("hex");
  const batchId = `fast-path-${digest}-1`;
  const id = `land:${String(repositoryId)}:${batchId}`;
  repository.recordOutboxIntent({
    id,
    repositoryId: String(repositoryId),
    batchId,
    kind: "land_ref",
    targetRef: "refs/heads/main",
    expectedOldSha: base,
    newSha: head1,
    payloadJson: "{}",
    createdAtMs: now,
  });
  assert.ok(repository.resolveOutbox(String(repositoryId), id, "rejected", now, base));
  try {
    const runner = makeTestQueueRunner({
      owner: "fixture",
      name: "sample",
      repositoryId,
      targetRef: "main",
      api,
      repository,
      mirror: await QueueGitMirror.open(root, repositoryId),
      flight,
      mirrorTransport: async () => ({ remote }),
      recentClosedMs: 600_000,
      now: () => now,
      queuePolicy: {
        resolve: async () => ({
          ...defaultGromConfig.queue,
          enabled: true,
          mode: "active",
          landing: { fastPathAttempts: 1 },
        }),
      },
      commands: new QueueCommandLedger(),
      lander,
    });
    await runner.cycle(false, { http200: 0, http304: 0, httpErr: 0 });
    assert.deepEqual(calls, ["select:2", "land:2"]);
  } finally {
    flight.close();
    await repository.close();
  }
});

test("fast-path skips merge_conflict and github_merge_blocked candidates, and speculative passed() propagates specific cancel reasons", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "queue-active-mergeability-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const { remote, base, heads, api, now, repositoryId } = await setupFastPathRepo(root, 808);
  const repository = await openQueueRepository(join(root, "queue.sqlite"));
  const flight = createQueueFlightRecorder({
    directory: join(root, "logs"),
    maxFileBytes: 1024 ** 2,
    maxFiles: 3,
    maxTotalBytes: 3 * 1024 ** 2,
  });
  const calls: string[] = [];
  const lander: Pick<QueueLander, "reconcile" | "selectFastPath" | "land"> = {
    async reconcile() {
      return { ready: true, outcomes: [] };
    },
    async selectFastPath(input) {
      calls.push(`select:${input.members.map(({ prNumber }) => prNumber).join(",")}`);
      return { eligible: true, candidateSha: input.members[0]?.headSha ?? "" };
    },
    async land(request) {
      const [member] = request.members;
      calls.push(`land:${String(member?.prNumber)}`);
      if (member?.prNumber === 1) return { status: "blocked", reason: "github_merge_blocked" };
      return { status: "landed", intentId: "landed-2", landedSha: request.candidateSha };
    },
  };
  try {
    const runner = makeTestQueueRunner({
      owner: "fixture",
      name: "sample",
      repositoryId,
      targetRef: "main",
      api,
      repository,
      mirror: await QueueGitMirror.open(root, repositoryId),
      flight,
      mirrorTransport: async () => ({ remote }),
      recentClosedMs: 600_000,
      now: () => now,
      queuePolicy: {
        resolve: async () => ({
          ...defaultGromConfig.queue,
          enabled: true,
          mode: "active",
        }),
      },
      commands: new QueueCommandLedger(),
      lander,
    });
    await runner.cycle(false, { http200: 0, http304: 0, httpErr: 0 });
    assert.deepEqual(calls, ["select:1", "land:1", "select:2", "land:2"]);
  } finally {
    flight.close();
    await repository.close();
  }

  // Now verify passed() propagates github_merge_blocked and merge_conflict into batch_cancelled.
  const { ActiveQueueRunner } = await import("./queue-active-runner.js");
  const { QueueSpeculation } = await import("./queue-speculation.js");
  const { QueueEventRecorder } = await import("./queue-flight-recorder.js");
  for (const reason of ["github_merge_blocked", "merge_conflict"] as const) {
    const subDir = await mkdtemp(join(tmpdir(), `queue-active-cancel-${reason}-`));
    t.after(() => rm(subDir, { force: true, recursive: true }));
    const repo = await openQueueRepository(join(subDir, "queue.sqlite"));
    const fl = createQueueFlightRecorder({
      directory: join(subDir, "logs"),
      maxFileBytes: 1024 ** 2,
      maxFiles: 3,
      maxTotalBytes: 3 * 1024 ** 2,
    });
    try {
      const repoId = 909;
      const repoKey = String(repoId);
      const batchId = `batch-${reason}`;
      const batchSha = "c".repeat(40);
      const events = new QueueEventRecorder(
        {
          repository: repo,
          repositoryId: repoId,
          now: () => now,
          flight: fl,
        },
        false,
      );
      events.record({
        kind: "pr_observed",
        payload: {
          prNumber: 1,
          headSha: heads.get(1) ?? "1".repeat(40),
          baseRef: "main",
          draft: false,
          readiness: "eligible",
          readinessReason: null,
          laneKey: "fifo",
          priority: 0,
        },
      });
      const itemId = [...repo.loadSnapshot(repoKey).items.values()][0]?.id ?? "";
      events.record({
        kind: "batch_assembly_started",
        payload: {
          batchId,
          targetRef: "main",
          scenarioId: "active",
          attemptKind: "speculative",
          laneKey: "fifo",
          parentBatchId: null,
          baseSha: base,
          authorDateMs: now,
          memberItemIds: [itemId],
          depth: 0,
        },
      });
      events.record({
        kind: "batch_built",
        payload: { batchId, treeSha: "d".repeat(40), batchSha, ortDurationMs: 1 },
      });
      events.record({ kind: "batch_testing_started", payload: { batchId } });
      const composition = repo.getBatch(repoKey, batchId);
      assert.ok(composition);

      const mirror = await QueueGitMirror.open(subDir, repoId);
      const speculation = new QueueSpeculation({
        owner: "fixture",
        name: "sample",
        repositoryId: repoId,
        repository: repo,
        mirror,
        targetRef: "main",
        api,
        flight: fl,
        refPublisher: {
          async create() {
            throw new Error("not expected");
          },
          async delete() {},
        },
        now: () => now,
      });
      const active = new ActiveQueueRunner({
        repositoryId: repoId,
        repository: repo,
        targetRef: "main",
        lander: {
          async selectFastPath() {
            return { eligible: false, reason: "batch_size" };
          },
          async land() {
            return { status: "blocked", reason };
          },
        },
        speculation,
      });
      const detail: Record<string, unknown> = {};
      await active.passed(composition, {
        baseSha: base,
        policy: { ...defaultGromConfig.queue, enabled: true, mode: "active" },
        requiredChecks: [],
        startedAtMs: now,
        prepareCandidates: async () => null,
        mirrorTransport: async () => ({ remote }),
        localHeads: new Set(),
        observedMembers: new Set([1]),
        detail,
        attemptRead: async (_gap, op) => op(),
        requestWake: () => {},
        verifySpeculation: async () => true,
      });
      const finished = repo.getBatch(repoKey, batchId)?.batch;
      assert.equal(finished?.state, "cancelled");
      assert.equal(finished?.failureReason, reason);
    } finally {
      fl.close();
      await repo.close();
    }
  }
});
