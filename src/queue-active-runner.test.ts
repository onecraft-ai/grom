import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { execFileAsync, gitEnvironment } from "./git-process.js";
import { defaultGromConfig } from "./grom-config.js";
import { ActiveQueueRunner } from "./queue-active-runner.js";
import { createQueueFlightRecorder } from "./queue-flight-recorder.js";
import { QueueGitMirror } from "./queue-git-mirror.js";
import { QueueGitHubPoller } from "./queue-github-poller.js";
import type { QueueLander, QueueLandingRequest } from "./queue-landing.js";
import { makeTestQueueRunner, speculativeQueueScenario } from "./queue-runner-test-helper.js";
import { QueueCheckRunSync, QueueCommandLedger, type QueuePolicy } from "./queue-runtime-policy.js";
import { planRecordedQueueStep } from "./queue-state-machine.js";
import { queueWorkflowIsolatedPath } from "./queue-workflow-landing.js";
import { openQueueRepository, verifyStoredQueueReplay } from "./storage/queue-sqlite-repository.js";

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
      landingLookbackMs: 600_000,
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
speculativeQueueScenario("workflow_isolated");
speculativeQueueScenario("workflow_isolated_behind");
speculativeQueueScenario("workflow_isolated_canary");
speculativeQueueScenario("workflow_isolated_mixed");
speculativeQueueScenario("workflow_barrier");
speculativeQueueScenario("workflow_barrier_no_required_reviews");
speculativeQueueScenario("workflow_barrier_batch");
speculativeQueueScenario("workflow_barrier_bound");
speculativeQueueScenario("workflow_barrier_behind");
speculativeQueueScenario("workflow_barrier_failed");
speculativeQueueScenario("workflow_barrier_moved");
speculativeQueueScenario("workflow_barrier_block");
speculativeQueueScenario("workflow_barrier_unapproved");
speculativeQueueScenario("workflow_barrier_refused_approval");
speculativeQueueScenario("workflow_barrier_refused_mergeability");
speculativeQueueScenario("workflow_barrier_exhausted");
speculativeQueueScenario("workflow_barrier_refused_behind");
speculativeQueueScenario("workflow_barrier_refused_checks");
speculativeQueueScenario("workflow_barrier_transient_approvals");
speculativeQueueScenario("workflow_barrier_transient_ancestry");
speculativeQueueScenario("workflow_barrier_transient_token");
speculativeQueueScenario("workflow_barrier_transient_mergeability");
speculativeQueueScenario("workflow_barrier_sticky_reviews");
speculativeQueueScenario("workflow_barrier_sticky_permission");
speculativeQueueScenario("workflow_barrier_sticky_ci");
speculativeQueueScenario("workflow_barrier_unreadable_first");
speculativeQueueScenario("workflow_barrier_no_revival");
speculativeQueueScenario("workflow_barrier_matrix_closed");
speculativeQueueScenario("workflow_barrier_matrix_retargeted");
speculativeQueueScenario("workflow_barrier_matrix_unlabeled");
speculativeQueueScenario("workflow_barrier_matrix_tip_moved");
speculativeQueueScenario("workflow_barrier_matrix_mirror_unavailable");
speculativeQueueScenario("workflow_barrier_matrix_pull_unreadable");
speculativeQueueScenario("workflow_barrier_matrix_restart");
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
      landingLookbackMs: 600_000,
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
      landingLookbackMs: 600_000,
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
        holdWorkflowBarrier: () => {},
        ledgerWorkflowBarrier: () => [],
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

test("active 2-deep pipeline lands A then promotes and lands AB with fresh CAS", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "queue-active-pipeline-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const { remote, base, heads, now, repositoryId } = await setupFastPathRepo(root, 77);
  const database = join(root, "queue.sqlite");
  const repository = await openQueueRepository(database);
  const flight = createQueueFlightRecorder({
    directory: join(root, "logs"),
    maxFileBytes: 1024 ** 2,
    maxFiles: 3,
    maxTotalBytes: 3 * 1024 ** 2,
  });
  const mirror = await QueueGitMirror.open(root, repositoryId);
  await mirror.fetch({
    remote,
    base: { ref: "main", sha: base },
    pulls: [...heads.entries()].map(([prNumber, sha]) => ({ prNumber, sha })),
  });

  let clock = now;
  const { ActiveQueueRunner } = await import("./queue-active-runner.js");
  const { QueueSpeculation } = await import("./queue-speculation.js");
  const { QueueEventRecorder } = await import("./queue-flight-recorder.js");
  const events = new QueueEventRecorder(
    { repository, flight, repositoryId, now: () => ++clock },
    false,
  );
  for (const [prNumber, priority] of [
    [1, 10],
    [2, 0],
  ] as const) {
    events.record({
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
          commit: { sha: base },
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
              started_at: new Date(clock).toISOString(),
              completed_at: new Date(clock).toISOString(),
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
              started_at: new Date(clock).toISOString(),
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
  const pipelineApi = {
    get,
    async pages(path: string, parse: (body: unknown) => unknown[]) {
      const response = await get(path);
      return { items: parse(response.body), complete: true };
    },
  } as unknown as QueueGitHubPoller;

  const published: { ref: string; sha: string }[] = [];
  const deleted: string[] = [];
  const speculation = new QueueSpeculation({
    owner: "fixture",
    name: "sample",
    repositoryId,
    repository,
    mirror,
    targetRef: "main",
    api: pipelineApi,
    flight,
    refPublisher: {
      async create(ref, sha) {
        await execFileAsync("git", ["-C", mirror.path, "push", remote, `${sha}:${ref}`], {
          env: gitEnvironment(root),
        });
        published.push({ ref, sha });
      },
      async delete(ref) {
        deleted.push(ref);
      },
    },
    now: () => ++clock,
  });

  let targetTip = base;
  const landedCalls: { batchId: string; baseSha: string; candidateSha: string }[] = [];
  const active = new ActiveQueueRunner({
    repositoryId,
    repository,
    targetRef: "main",
    lander: {
      async selectFastPath() {
        return { eligible: false, reason: "batch_size" };
      },
      async land(request) {
        landedCalls.push({
          batchId: request.batchId,
          baseSha: request.baseSha,
          candidateSha: request.candidateSha,
        });
        assert.equal(request.baseSha, targetTip);
        targetTip = request.candidateSha;
        return {
          status: "landed",
          intentId: request.batchId,
          landedSha: request.candidateSha,
        };
      },
    },
    speculation,
  });

  const makeCycle = (tipSha: string) => {
    const repoKey = String(repositoryId);
    const items = [...repository.loadSnapshot(repoKey).items.values()]
      .filter((item) => item.state !== "landed")
      .map((item) => ({
        ...item,
        changedPaths: [`src/${String(item.prNumber)}.ts`],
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
        batch: { ...defaultGromConfig.queue.batch, minSize: 1, maxSize: 1 },
      },
      startedAtMs: clock,
      localHeads: new Set([...heads.values()]),
      observedMembers: new Set(items.map((item) => item.prNumber)),
      detail: {},
      attemptRead: async (_gap: string, op: () => Promise<unknown>) => op(),
      requestWake: () => {},
      verifySpeculation: async (checkBase: string) => checkBase === targetTip,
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

  try {
    // Cycle 1: both A and AB are published concurrently.
    await active.advance(makeCycle(targetTip) as never);
    assert.equal(published.length, 2);
    const repoKey = String(repositoryId);
    const allBatches = [...repository.loadSnapshot(repoKey).batches.values()];
    const prefix = allBatches.find((b) => b.attemptKind === "speculative");
    const dependent = allBatches.find((b) => b.attemptKind === "speculative_dependent");
    assert.ok(prefix?.batchSha);
    assert.ok(dependent?.batchSha);

    // Both A and AB finish CI concurrently; Cycle 2 lands A and promotes AB.
    greenShas.add(prefix.batchSha);
    greenShas.add(dependent.batchSha);
    assert.equal(await active.settle(makeCycle(targetTip) as never), false);
    assert.equal(targetTip, prefix.batchSha);
    assert.equal(repository.getBatch(repoKey, prefix.id)?.batch.state, "landed");
    const promoted = repository.getBatch(repoKey, dependent.id)?.batch;
    assert.equal(promoted?.state, "testing");
    assert.equal(promoted?.baseSha, prefix.batchSha);
    assert.equal(promoted?.predecessor, undefined);

    // Cycle 3: promoted AB settles and lands via fresh CAS (A.batchSha -> AB.batchSha).
    assert.equal(await active.settle(makeCycle(targetTip) as never), false);
    assert.equal(targetTip, dependent.batchSha);
    assert.equal(repository.getBatch(repoKey, dependent.id)?.batch.state, "landed");
    assert.deepEqual(landedCalls, [
      { batchId: prefix.id, baseSha: base, candidateSha: prefix.batchSha },
      { batchId: dependent.id, baseSha: prefix.batchSha, candidateSha: dependent.batchSha },
    ]);
    assert.equal(deleted.length, 2);
    assert.deepEqual(verifyStoredQueueReplay(database, repoKey).mismatches, []);
  } finally {
    flight.close();
    await repository.close();
  }
});

// A native GitHub stack `main <- 1 <- 2 <- 3`: only pull request 1 is based on the target; the
// others are based on the branch below them. Only the top carries the queue label.
async function setupStackRepo(
  root: string,
  options: {
    readonly mode: QueuePolicy["mode"];
    readonly workflowLayer?: number;
    readonly workflowChanges?: QueuePolicy["workflowChanges"];
  },
) {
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
  for (const number of [1, 2, 3]) {
    await gitWork("switch", "-c", `layer-${number}`);
    const directory = options.workflowLayer === number ? ".github/workflows" : "src";
    await mkdir(join(work, directory), { recursive: true });
    await writeFile(join(work, directory, `layer-${number}.yml`), `layer ${number}\n`);
    await gitWork("add", ".");
    await gitWork("commit", "-m", `layer ${number}`);
    heads.set(number, await gitWork("rev-parse", "HEAD"));
  }
  await gitWork("switch", "main");
  await gitWork("clone", "--bare", ".", remote);

  const repositoryId = 57;
  const now = Date.parse("2026-03-01T10:00:00Z");
  const repoPath = "/repos/fixture/sample";
  const requests: string[] = [];
  const failing = new Set<string>();
  const stackOf = (position: number) => ({
    id: 900,
    number: 4,
    position,
    size: 3,
    base: { ref: "main", sha: null },
  });
  const pullBody = (number: number) => ({
    number,
    state: "open",
    draft: false,
    mergeable: true,
    mergeable_state: "clean",
    labels: number === 3 ? [{ name: "queue" }] : [],
    head: { sha: heads.get(number), ref: `layer-${number}`, repo: { id: repositoryId } },
    base: {
      ref: number === 1 ? "main" : `layer-${number - 1}`,
      sha: number === 1 ? base : heads.get(number - 1),
      repo: { id: repositoryId },
    },
    stack: stackOf(number),
    merged_at: null,
    merge_commit_sha: null,
  });
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const api = new QueueGitHubPoller({
    appId: "90",
    installationId: "96",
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
      if (url.pathname === `/repositories/${String(repositoryId)}`) {
        return Response.json({ id: repositoryId, owner: { login: "fixture" }, name: "sample" });
      }
      const path = url.pathname.slice(repoPath.length);
      requests.push(`${path}${url.search}`);
      if (path === "/collaborators/maintainer/permission") {
        return Response.json({ permission: "write", user: { id: 30003, login: "maintainer" } });
      }
      if (path === "/rules/branches/main") {
        return Response.json([
          {
            type: "required_status_checks",
            parameters: { required_status_checks: [{ context: "build", integration_id: 7 }] },
          },
        ]);
      }
      if (path === "/branches/main") {
        return Response.json({ commit: { sha: base }, protection: { enabled: false } });
      }
      if (path === "/pulls") {
        const updated_at = new Date(now).toISOString();
        if (url.searchParams.get("state") !== "open") return Response.json([]);
        return Response.json([
          ...[1, 2, 3].map((number) => {
            const { base: pullBase, stack } = pullBody(number);
            return { number, updated_at, base: { ref: pullBase.ref }, stack };
          }),
          // A pull request that lands on another branch is never read in full.
          { number: 9, updated_at, base: { ref: "release" } },
        ]);
      }
      const pullNumber = path.match(/^\/pulls\/(\d+)$/u)?.[1];
      if (pullNumber !== undefined && heads.has(Number(pullNumber))) {
        return Response.json(pullBody(Number(pullNumber)));
      }
      const check = /^\/commits\/([0-9a-f]{40})\/check-runs$/u.exec(path)?.[1];
      if (check !== undefined) {
        return Response.json({
          check_runs: [
            {
              id: 1,
              check_suite: { id: 11 },
              head_sha: check,
              name: "build",
              app: { id: 7 },
              status: "completed",
              conclusion: failing.has(check) ? "failure" : "success",
              started_at: null,
              completed_at: null,
            },
          ],
        });
      }
      if (/^\/commits\/[0-9a-f]{40}\/statuses$/u.test(path)) return Response.json([]);
      if (path === "/actions/runs") return Response.json({ workflow_runs: [] });
      return Response.json({}, { status: 404 });
    },
  });
  const repository = await openQueueRepository(join(root, "queue.sqlite"));
  const flight = createQueueFlightRecorder({
    directory: join(root, "logs"),
    maxFileBytes: 1024 ** 2,
    maxFiles: 3,
    maxTotalBytes: 3 * 1024 ** 2,
  });
  const landings: QueueLandingRequest[] = [];
  const selections: number[] = [];
  const lander: Pick<QueueLander, "reconcile" | "selectFastPath" | "land"> = {
    async reconcile() {
      return { ready: true, outcomes: [] };
    },
    async selectFastPath(input) {
      selections.push(...input.members.map(({ prNumber }) => prNumber));
      return { eligible: false, reason: "behind_base" };
    },
    async land(request) {
      landings.push(request);
      return { status: "landed", intentId: "stack-intent", landedSha: request.candidateSha };
    },
  };
  const published: Parameters<ConstructorParameters<typeof QueueCheckRunSync>[0]>[0][] = [];
  const checkRuns = new QueueCheckRunSync(async (content) => {
    published.push(content);
    return { status: "created", checkRunId: String(content.prNumber) };
  });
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
    landingLookbackMs: 600_000,
    now: () => now,
    queuePolicy: {
      resolve: async () => ({
        ...defaultGromConfig.queue,
        enabled: true,
        mode: options.mode,
        checkRun: { enabled: true },
        workflowChanges: options.workflowChanges ?? "block",
      }),
    },
    commands: new QueueCommandLedger(),
    commandActors: [],
    appId: 90,
    checkRuns,
    lander,
  });
  const readiness = () => {
    const latest = new Map<number, string>();
    for (const { event } of repository.listEvents(String(repositoryId))) {
      if (event.kind !== "pr_observed") continue;
      const { prNumber, readiness: status, readinessReason } = event.payload;
      latest.set(prNumber, readinessReason === null ? status : `${status}:${readinessReason}`);
    }
    return Object.fromEntries(latest);
  };
  const cycle = () => runner.cycle(false, { http200: 0, http304: 0, httpErr: 0 });
  const close = async () => {
    flight.close();
    await repository.close();
  };
  return {
    base,
    heads,
    now,
    repositoryId,
    repository,
    requests,
    failing,
    landings,
    selections,
    published,
    runner,
    readiness,
    cycle,
    close,
  };
}

test("an opted-in stack top lands the whole native stack as one active unit", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "queue-active-stack-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const stack = await setupStackRepo(root, { mode: "active" });
  try {
    await stack.cycle();
    // Members based on their parent's branch are observed against the stack trunk.
    assert.deepEqual(stack.readiness(), { 1: "eligible", 2: "eligible", 3: "eligible" });
    const items = [...stack.repository.loadSnapshot(String(stack.repositoryId)).items.values()];
    assert.deepEqual(
      items.map(({ prNumber, baseRef, state }) => [prNumber, baseRef, state]),
      [
        [1, "main", "queued"],
        [2, "main", "queued"],
        [3, "main", "queued"],
      ],
    );
    assert.equal(
      stack.requests.some((request) => request.startsWith("/pulls/9")),
      false,
    );
    // One stack landing for the whole prefix; no member is tried alone.
    assert.deepEqual(stack.selections, []);
    assert.equal(stack.landings.length, 1);
    const [landing] = stack.landings;
    assert.equal(landing?.mode, "stack");
    assert.deepEqual(landing?.stack, { number: 4 });
    assert.equal(landing?.baseSha, stack.base);
    assert.equal(landing?.candidateSha, stack.heads.get(3));
    assert.deepEqual(
      landing?.members,
      [1, 2, 3].map((prNumber) => ({ prNumber, headSha: stack.heads.get(prNumber) })),
    );
    // Each member's check run shows its stack position and the landing prefix.
    const views = new Map(stack.published.map((content) => [content.prNumber, content]));
    assert.deepEqual(
      [1, 2, 3].map((prNumber) => [views.get(prNumber)?.state, views.get(prNumber)?.stack]),
      [1, 2, 3].map((position) => ["queued", { number: 4, position, size: 3, prefix: [1, 2, 3] }]),
    );

    // A command on a stacked child binds to its exact head even though its base is not `main`.
    const applied = await stack.runner.applyCommands([
      {
        source: "comment",
        deliveryId: "stacked-command",
        repositoryId: String(stack.repositoryId),
        prNumber: 2,
        command: "enqueue",
        commentId: "601",
        actorId: "30003",
        actorLogin: "maintainer",
        actorType: "User",
        commentCreatedAtMs: stack.now + 60_000,
        headBeforeCommand: null,
        headChangedAfterCommand: false,
      },
    ]);
    assert.deepEqual(Object.fromEntries(applied.settlements), {
      "stacked-command": {
        disposition: "processed",
        reasonCode: "command_authorized",
        headSha: stack.heads.get(2),
      },
    });

    // A recorded stack merge that GitHub built on a newer tip is published honestly on every
    // member's check run.
    const repositoryKey = String(stack.repositoryId);
    const members = [1, 2, 3].map((prNumber) => ({
      prNumber,
      headSha: stack.heads.get(prNumber) ?? "",
    }));
    stack.repository.recordOutboxIntent({
      id: "land:57:stack-recorded",
      repositoryId: repositoryKey,
      batchId: "stack-recorded",
      kind: "merge_stack",
      targetRef: "refs/heads/main",
      expectedOldSha: stack.base,
      newSha: stack.heads.get(3) ?? "",
      payloadJson: JSON.stringify({
        mode: "stack",
        path: "workflow_isolated",
        stackNumber: 4,
        members,
        mergeMethod: "merge",
      }),
      createdAtMs: stack.now,
    });
    stack.repository.resolveOutbox(
      repositoryKey,
      "land:57:stack-recorded",
      "landed",
      stack.now,
      "5".repeat(40),
      "6".repeat(40),
    );
    stack.published.length = 0;
    await stack.cycle();
    assert.deepEqual(
      stack.published
        .filter(({ state }) => state === "landed")
        .map(({ prNumber, reasonCode, landingPath }) => [prNumber, reasonCode, landingPath]),
      // An isolated stack on a moved base shows both facts: the reason and the path.
      [
        [1, "landed_on_moved_base", "workflow_isolated"],
        [2, "landed_on_moved_base", "workflow_isolated"],
        [3, "landed_on_moved_base", "workflow_isolated"],
      ],
    );
  } finally {
    await stack.close();
  }
});

async function evictStackMember(
  stack: Awaited<ReturnType<typeof setupStackRepo>>,
  prNumber: number,
) {
  await stack.cycle();
  stack.landings.length = 0;
  stack.published.length = 0;
  const repositoryId = String(stack.repositoryId);
  const snapshot = stack.repository.loadSnapshot(repositoryId);
  const item = [...snapshot.items.values()].find((entry) => entry.prNumber === prNumber);
  assert.ok(item);
  const event = {
    eventId: "evict",
    repositoryId,
    observedAtMs: stack.now + 10_000,
    simulated: false,
    kind: "item_evicted",
    payload: { itemId: item.id, reason: "singleton_failure_confirmed" },
  } as const;
  stack.repository.appendEvent(event, planRecordedQueueStep(snapshot, event));
}

test("a confirmed failure on an unlabeled lower member blocks the whole stack", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "queue-stack-held-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const stack = await setupStackRepo(root, { mode: "active" });
  try {
    await evictStackMember(stack, 2);
    await stack.cycle();
    const held = "blocked:singleton_failure_confirmed";
    assert.deepEqual(stack.readiness(), { 1: held, 2: held, 3: held });
    assert.equal(stack.landings.length, 0);
    const top = stack.published.find(({ prNumber }) => prNumber === 3);
    assert.deepEqual(top?.stack?.blocking, {
      prNumber: 2,
      reasonCode: "singleton_failure_confirmed",
    });
  } finally {
    await stack.close();
  }
});

test("an immediate re-enqueue on an unchanged head creates one new queued generation", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "queue-stack-reenqueue-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const stack = await setupStackRepo(root, { mode: "active" });
  try {
    await evictStackMember(stack, 3);
    const repositoryId = String(stack.repositoryId);
    const result = await stack.runner.applyCommands([
      {
        source: "comment",
        deliveryId: "enqueue-top",
        repositoryId,
        prNumber: 3,
        command: "enqueue",
        commentId: "501",
        actorId: "30003",
        actorLogin: "maintainer",
        actorType: "User",
        commentCreatedAtMs: stack.now + 60_000,
        headBeforeCommand: null,
        headChangedAfterCommand: false,
      },
    ]);
    assert.equal(result.settlements.get("enqueue-top")?.disposition, "processed");
    await stack.cycle();
    const items = [...stack.repository.loadSnapshot(repositoryId).items.values()];
    assert.deepEqual(
      items.filter(({ prNumber }) => prNumber === 3).map(({ state }) => state),
      ["evicted", "queued"],
    );
    assert.equal(stack.landings.length, 1);
  } finally {
    await stack.close();
  }
});

test("an explicit remove on a lower stack member blocks the stack until it is re-queued", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "queue-active-stack-removed-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const stack = await setupStackRepo(root, { mode: "active" });
  const command = (deliveryId: string, kind: "remove" | "enqueue", afterMs: number) => ({
    source: "comment" as const,
    deliveryId,
    repositoryId: String(stack.repositoryId),
    prNumber: 2,
    command: kind,
    commentId: deliveryId,
    actorId: "30003",
    actorLogin: "maintainer",
    actorType: "User",
    commentCreatedAtMs: stack.now + afterMs,
    headBeforeCommand: null,
    headChangedAfterCommand: false,
  });
  const request: QueueLandingRequest = {
    batchId: "stack-authority",
    targetBranch: "main",
    baseSha: stack.base,
    candidateSha: stack.heads.get(3) ?? "",
    mode: "stack",
    stack: { number: 4 },
    members: [1, 2, 3].map((prNumber) => ({ prNumber, headSha: stack.heads.get(prNumber) ?? "" })),
  };
  try {
    // The ready stack lands, and the live landing authority accepts unlabeled lower members.
    await stack.cycle();
    assert.equal(stack.landings.length, 1);
    assert.equal(await stack.runner.verifyLandingAuthority(request), "verified");

    // A maintainer withdraws a lower member: the live re-check refuses it.
    await stack.runner.applyCommands([command("remove-2", "remove", 60_000)]);
    assert.equal(await stack.runner.verifyLandingAuthority(request), "not_opted_in");
    // The planner blocks the whole prefix on that member.
    stack.landings.length = 0;
    stack.published.length = 0;
    await stack.cycle();
    const blocked = "blocked:opted_out";
    assert.deepEqual(stack.readiness(), { 1: blocked, 2: blocked, 3: blocked });
    assert.equal(stack.landings.length, 0);
    const top = stack.published.find(({ prNumber }) => prNumber === 3);
    assert.deepEqual(top?.stack?.blocking, { prNumber: 2, reasonCode: "opted_out" });

    // Re-queueing that member unblocks the stack.
    await stack.runner.applyCommands([command("enqueue-2", "enqueue", 120_000)]);
    await stack.cycle();
    assert.deepEqual(stack.readiness(), { 1: "eligible", 2: "eligible", 3: "eligible" });
    assert.equal(stack.landings.length, 1);
    assert.equal(await stack.runner.verifyLandingAuthority(request), "verified");
  } finally {
    await stack.close();
  }
});

test("a stack waits as one unit on its blocking member and never enters speculation", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "queue-active-stack-blocked-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const stack = await setupStackRepo(root, { mode: "active" });
  try {
    stack.failing.add(stack.heads.get(2) ?? "");
    await stack.cycle();
    const blocked = "blocked:required_check_failed";
    assert.deepEqual(stack.readiness(), { 1: blocked, 2: blocked, 3: blocked });
    assert.deepEqual(stack.landings, []);
    const top = stack.published.find(({ prNumber }) => prNumber === 3);
    assert.equal(top?.state, "blocked");
    assert.deepEqual(top?.stack?.blocking, { prNumber: 2, reasonCode: "required_check_failed" });
  } finally {
    await stack.close();
  }
});

test("stacks are reported but never assembled or published outside active mode", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "queue-canary-stack-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  // The helper's ref publisher fails the test on any publication.
  const stack = await setupStackRepo(root, { mode: "canary" });
  try {
    await stack.cycle();
    const reason = "blocked:stack_requires_active";
    assert.deepEqual(stack.readiness(), { 1: reason, 2: reason, 3: reason });
    assert.deepEqual(stack.landings, []);
    const snapshot = stack.repository.loadSnapshot(String(stack.repositoryId));
    assert.equal(snapshot.batches.size, 0);
    assert.deepEqual(
      stack.published.map(({ prNumber, state, reasonCode }) => [prNumber, state, reasonCode]),
      [
        [1, "blocked", "stack_requires_active"],
        [2, "blocked", "stack_requires_active"],
        [3, "blocked", "stack_requires_active"],
      ],
    );
  } finally {
    await stack.close();
  }
});

test("a stack whose prefix touches workflows is refused under `block`", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "queue-active-stack-workflow-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const stack = await setupStackRepo(root, { mode: "active", workflowLayer: 2 });
  try {
    await stack.cycle();
    const reason = "blocked:workflow_permission_required";
    assert.deepEqual(stack.readiness(), { 1: reason, 2: reason, 3: reason });
    assert.deepEqual(stack.landings, []);
  } finally {
    await stack.close();
  }
});

test("a stack whose prefix touches workflows lands on the isolated path under `isolated`", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "queue-active-stack-isolated-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const stack = await setupStackRepo(root, {
    mode: "active",
    workflowLayer: 2,
    workflowChanges: "isolated",
  });
  try {
    await stack.cycle();
    assert.deepEqual(stack.readiness(), { 1: "eligible", 2: "eligible", 3: "eligible" });
    assert.equal(stack.landings.length, 1);
    const [landing] = stack.landings;
    assert.equal(landing?.mode, "stack");
    assert.equal(landing?.path, queueWorkflowIsolatedPath);
    assert.equal(landing?.candidateSha, stack.heads.get(3));
  } finally {
    await stack.close();
  }
});

test("a held workflow barrier keeps a ready stack from landing until it is released", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "queue-active-stack-barrier-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const repository = await openQueueRepository(join(root, "queue.sqlite"));
  t.after(() => repository.close());
  const base = "a".repeat(40);
  const workflowHead = "d".repeat(40);
  const candidate = (prNumber: number, headSha: string, cohortLane: string) => ({
    id: `item-${String(prNumber)}`,
    repositoryId: "61",
    prNumber,
    generation: 1,
    headSha,
    baseRef: "main",
    state: "queued" as const,
    laneKey: "fifo",
    priority: 0,
    eligibleAtMs: 1_000,
    enqueuedAtMs: 1_000,
    bypassCount: 0,
    stateVersion: 1,
    terminalReason: null,
    terminalAtMs: null,
    simulated: true,
    barrier: false,
    cohortLane,
    fastPathAllowed: true,
  });
  // An isolated workflow pull request waiting on its own mergeability holds the barrier.
  const workflowMember = {
    ...candidate(5, workflowHead, queueWorkflowIsolatedPath),
    barrier: true,
  };
  const members = [
    { prNumber: 11, headSha: "1".repeat(40) },
    { prNumber: 12, headSha: "2".repeat(40) },
  ];
  const stackCandidate = {
    top: candidate(12, "2".repeat(40), "stack:4"),
    stackNumber: 4,
    members,
  };
  const landings: QueueLandingRequest[] = [];
  const selections: number[] = [];
  const active = new ActiveQueueRunner({
    repositoryId: 61,
    repository,
    targetRef: "main",
    lander: {
      async selectFastPath(input) {
        selections.push(...input.members.map(({ prNumber }) => prNumber));
        return { eligible: false, reason: "mergeability_pending" };
      },
      async land(request) {
        landings.push(request);
        return { status: "landed", intentId: "stack-intent", landedSha: request.candidateSha };
      },
    },
    speculation: {
      advance: async () => assert.fail("a held or landed cycle starts no speculation"),
    } as never,
  });
  const cycle = (held: boolean) => {
    const detail: Record<string, unknown> = {};
    return {
      detail,
      value: {
        baseSha: base,
        policy: {
          ...defaultGromConfig.queue,
          enabled: true,
          mode: "active" as const,
          workflowChanges: "isolated" as const,
        },
        startedAtMs: 1_000,
        detail,
        attemptRead: async <T>(_gap: string, operation: () => Promise<T>) => operation(),
        requestWake: () => {},
        prepareCandidates: async () => ({
          candidates: [],
          paths: [],
          isolated: held ? [workflowMember] : [],
          barrier: held ? [{ prNumber: 5, headSha: workflowHead, untilMs: 60_000 }] : [],
          stacks: [stackCandidate],
        }),
        ledgerWorkflowBarrier: () => [],
        holdWorkflowBarrier: () => {},
        noteStackLanding: () => {},
      },
    };
  };

  // While the barrier holds, only its member is offered the fast path: the stack waits.
  const heldCycle = cycle(true);
  await active.advance(heldCycle.value as never);
  assert.deepEqual(selections, [5]);
  assert.equal(landings.length, 0);
  assert.deepEqual(heldCycle.detail.stacksHeld, { reason: "workflow_barrier", stacks: [4] });

  // Once the barrier ends, the stack lands as one unit.
  const released = cycle(false);
  await active.advance(released.value as never);
  assert.equal(landings.length, 1);
  assert.equal(landings[0]?.mode, "stack");
  assert.deepEqual(landings[0]?.members, members);
  assert.equal(released.detail.stacksHeld, undefined);
});

test("an in-flight isolated workflow batch holds fast-path and stack landings and lands with workflow_isolated", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "queue-active-isolated-hold-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const repository = await openQueueRepository(join(root, "queue.sqlite"));
  t.after(() => repository.close());

  const base = "a".repeat(40);
  const ordinaryHead = "b".repeat(40);
  const workflowHead = "c".repeat(40);
  const candidateSha = "d".repeat(40);
  const selections: number[] = [];
  const landings: { mode: string; path?: string; candidateSha: string }[] = [];
  let inFlightIsolated = true;

  const active = new ActiveQueueRunner({
    repositoryId: 902,
    repository,
    targetRef: "main",
    lander: {
      async selectFastPath({ members }) {
        selections.push(members[0]?.prNumber ?? 0);
        return { eligible: true as const, candidateSha: members[0]?.headSha ?? ordinaryHead };
      },
      async land(request) {
        landings.push({
          mode: request.mode,
          ...(request.path === undefined ? {} : { path: request.path }),
          candidateSha: request.candidateSha,
        });
        return {
          status: "landed" as const,
          intentId: `intent:${request.batchId}`,
          landedSha: request.candidateSha,
          ...(request.path === undefined ? {} : { path: request.path }),
        };
      },
    },
    speculation: {
      settle: async () => true,
      advance: async () => {
        assert.fail(
          "Should not start a new speculative batch while isolated workflow batch is in flight",
        );
      },
      cleanBeforeFinish: async () => {},
      record: () => {},
      hasInFlightWorkflowIsolated: () => inFlightIsolated,
    } as never,
  });

  const detail: Record<string, unknown> = {};
  const cycle = {
    baseSha: base,
    policy: {
      ...defaultGromConfig.queue,
      enabled: true,
      mode: "active" as const,
      workflowChanges: "isolated" as const,
    },
    startedAtMs: 1_000,
    detail,
    attemptRead: async <T>(_gap: string, operation: () => Promise<T>) => operation(),
    requestWake: () => {},
    prepareCandidates: async () => ({
      candidates: [
        {
          id: "item:2",
          repositoryId: "902",
          prNumber: 2,
          headSha: ordinaryHead,
          baseRef: "main",
          laneKey: "fifo",
          priority: 0,
          enqueuedAtMs: 100,
          eligibleAtMs: 100,
          bypassCount: 0,
          state: "queued" as const,
          simulated: true,
          cohortLane: "/",
          barrier: false,
          fastPathAllowed: true,
        },
      ],
      paths: [],
      isolated: [],
      barrier: [],
      stacks: [
        {
          stackNumber: 4,
          members: [{ prNumber: 3, headSha: ordinaryHead }],
          top: {
            id: "item:3",
            repositoryId: "902",
            prNumber: 3,
            headSha: ordinaryHead,
            baseRef: "main",
            laneKey: "fifo",
            priority: 0,
            enqueuedAtMs: 100,
            eligibleAtMs: 100,
            bypassCount: 0,
            state: "queued" as const,
            simulated: true,
            cohortLane: "stack:4",
            barrier: false,
            fastPathAllowed: true,
          },
        },
      ],
    }),
    ledgerWorkflowBarrier: () => [],
    holdWorkflowBarrier: () => {},
    noteStackLanding: () => {},
  };

  // While isolated workflow batch is in flight, neither fast-path PR #2 nor stack #4 can land.
  await active.advance(cycle as never);
  assert.deepEqual(selections, []);
  assert.equal(landings.length, 0);
  assert.deepEqual(detail.stacksHeld, { reason: "workflow_barrier", stacks: [4] });

  // When the isolated workflow batch passes CI, passed() lands it with path: "workflow_isolated".
  inFlightIsolated = false;
  await active.passed(
    {
      batch: {
        id: "batch-iso-1",
        repositoryId: "902",
        targetRef: "main",
        baseSha: base,
        batchSha: candidateSha,
        state: "testing",
        scenarioId: "active",
        attemptKind: "speculative_initial",
        laneKey: "workflow_isolated",
        parentBatchId: null,
        depth: 0,
        failureReason: null,
        createdAtMs: 100,
        finishedAtMs: null,
        members: [],
      },
      members: [{ itemId: "item:1", prNumber: 1, headSha: workflowHead }],
    } as never,
    cycle as never,
  );
  assert.deepEqual(landings, [{ mode: "speculative", path: "workflow_isolated", candidateSha }]);
});
