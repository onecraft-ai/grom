import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { execFileAsync, gitEnvironment } from "./git-process.js";
import { defaultGromConfig } from "./grom-config.js";
import { createQueueFlightRecorder } from "./queue-flight-recorder.js";
import { QueueDeliveryConsumer } from "./queue-delivery-consumer.js";
import { QueueGitMirror } from "./queue-git-mirror.js";
import { QueueGitHubPoller } from "./queue-github-poller.js";
import type { QueueLander, QueueLandingRequest } from "./queue-landing.js";
import { QueueRunner } from "./queue-runner.js";
import { makeTestQueueRunner, speculativeQueueScenario } from "./queue-runner-test-helper.js";
import { QueueCheckRunSync, QueueCommandLedger, type QueuePolicy } from "./queue-runtime-policy.js";
import { planRecordedQueueStep } from "./queue-state-machine.js";
import { ShadowQueueRunner } from "./queue-shadow-runner.js";
import { recordQueueWebhookDelivery } from "./queue-webhook.js";
import { openQueueRepository } from "./storage/queue-sqlite-repository.js";

test("exact-base queue policy gates opt-in and controls check run publication", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "queue-shadow-policy-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const now = Date.parse("2026-03-01T10:00:00Z");
  const repositoryId = 53;
  const repoPath = "/repos/fixture/sample";
  const base = "c".repeat(40);
  const heads = new Map([
    [1, "1".repeat(40)],
    [2, "2".repeat(40)],
  ]);
  const requests: string[] = [];
  const api = new QueueGitHubPoller({
    appId: "90",
    installationId: "93",
    privateKey,
    now: () => now,
    fetch: async (target, init) => {
      const url = new URL(String(target));
      requests.push(`${init?.method} ${url.pathname}`);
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
      if (path === "/collaborators/maintainer/permission") {
        return Response.json({ permission: "write", user: { id: 30003, login: "maintainer" } });
      }
      if (path === "/rules/branches/main") return Response.json([]);
      if (path === "/branches/main") {
        return Response.json({
          commit: { sha: base },
          protection: { enabled: false, required_status_checks: { contexts: [], checks: [] } },
        });
      }
      if (path === "/pulls") {
        return Response.json(
          [1, 2].map((number) => ({ number, updated_at: new Date(now).toISOString() })),
        );
      }
      if (path === "/pulls/78") return Response.json({}, { status: 502 });
      if (path === "/pulls/79") return Response.json({}, { status: 404 });
      if (path === "/pulls/77") {
        return Response.json(
          { message: "rate limited" },
          { status: 429, headers: { "retry-after": "60" } },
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
          labels: number === 1 ? [{ name: "queue" }] : [],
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
  const database = join(root, "queue.sqlite");
  const repository = await openQueueRepository(database);
  const flight = createQueueFlightRecorder({
    directory: join(root, "logs"),
    maxFileBytes: 1024 ** 2,
    maxFiles: 3,
    maxTotalBytes: 3 * 1024 ** 2,
  });
  const published: string[] = [];
  const checkRuns = new QueueCheckRunSync(async ({ prNumber, state }) => {
    published.push(`${String(prNumber)}:${state}`);
    return { status: "created", checkRunId: String(prNumber) };
  });
  const enabled: QueuePolicy = { ...defaultGromConfig.queue, enabled: true };
  let policy: QueuePolicy | Error = enabled;
  const resolvedBases: string[] = [];
  const readiness = () => {
    const latest = new Map<number, string>();
    for (const { event } of repository.listEvents(String(repositoryId))) {
      if (event.kind !== "pr_observed") continue;
      const { prNumber, readiness: status, readinessReason } = event.payload;
      latest.set(prNumber, readinessReason === null ? status : `${status}:${readinessReason}`);
    }
    return Object.fromEntries(latest);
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
      mirrorTransport: async () => {
        throw new Error("the mirror is not part of this test");
      },
      recentClosedMs: 600_000,
      now: () => now,
      queuePolicy: {
        resolve: async (baseSha) => {
          resolvedBases.push(baseSha);
          if (policy instanceof Error) throw policy;
          return policy;
        },
      },
      commands: new QueueCommandLedger(),
      checkRuns,
    });
    const counts = () => ({ http200: 0, http304: 0, httpErr: 0 });

    // Shadow mode with an enabled queue: only the labeled pull request is opted in.
    await runner.cycle(false, counts());
    assert.deepEqual(readiness(), { 1: "eligible", 2: "blocked:not_opted_in" });

    const enqueue = (deliveryId: string, prNumber: number, commentCreatedAtMs: number) => ({
      source: "comment" as const,
      deliveryId,
      repositoryId: String(repositoryId),
      prNumber,
      command: "enqueue" as const,
      commentId: "501",
      actorId: "30003",
      actorLogin: "maintainer",
      actorType: "User",
      commentCreatedAtMs,
      headBeforeCommand: null,
      headChangedAfterCommand: false,
    });
    // The first poll saw PR 2's head at `now`. A comment no later than that sighting cannot be
    // shown to cover it; a comment a minute after it binds to the head its author saw.
    const applied = await runner.applyCommands([
      enqueue("delivery-early", 2, now),
      enqueue("delivery-command", 2, now + 60_000),
    ]);
    assert.equal(applied.paused, false);
    assert.deepEqual(Object.fromEntries(applied.settlements), {
      "delivery-early": { disposition: "ignored", reasonCode: "command_stale_head" },
      "delivery-command": {
        disposition: "processed",
        reasonCode: "command_authorized",
        headSha: "2".repeat(40),
      },
    });
    await runner.cycle(false, counts());
    assert.deepEqual(readiness(), { 1: "eligible", 2: "eligible" });
    assert.deepEqual(published, []);

    // Active mode publishes when the check run is enabled.
    policy = { ...enabled, mode: "active", checkRun: { enabled: true } };
    await runner.cycle(false, counts());
    assert.deepEqual(published, ["1:queued", "2:queued"]);

    // An unreadable policy fails closed: nothing is eligible and nothing is published.
    policy = new Error("unreadable policy");
    await runner.cycle(false, counts());
    assert.deepEqual(readiness(), { 1: "eligible", 2: "eligible" });
    assert.deepEqual(published, ["1:queued", "2:queued"]);
    // One resolution per cycle, plus a live re-resolution before each of the two writes.
    assert.deepEqual(resolvedBases, [base, base, base, base, base, base]);
    const prTwoReads = requests.filter((request) => request === `GET ${repoPath}/pulls/2`);
    // The first three cycles each read PR 2; the commands read it twice; the write re-read it once.
    assert.equal(prTwoReads.length, 6);

    // The runtime itself never sent anything but reads; only the token exchange is a POST.
    const writes = requests.filter(
      (request) => !request.startsWith("GET ") && !request.endsWith("/access_tokens"),
    );
    assert.deepEqual(writes, []);
    const db = new Database(database, { readonly: true });
    try {
      // Every cycle shares one clock reading, so insertion order identifies the cycle.
      const rows = db.prepare("SELECT detail_json FROM poll_cycles ORDER BY rowid").all();
      const details = rows.map((row) => JSON.parse((row as { detail_json: string }).detail_json));
      const policies = details.map((detail) => detail.queuePolicy);
      assert.deepEqual(policies, ["shadow", "shadow", "active", "unavailable"]);
      assert.ok(details[3]?.coverageGaps.includes("queue_config"));
      assert.equal(details[2]?.queueModeDegraded, "runner_unavailable");
      assert.deepEqual(details[2]?.checkRuns, { created: 2 });
    } finally {
      db.close();
    }

    // Only GitHub's answer that a pull request is gone settles a command for good. A transient
    // read failure decides nothing, so that delivery stays pending for a later wake.
    const reads = await runner.applyCommands([
      enqueue("delivery-transient", 78, now + 60_000),
      enqueue("delivery-missing", 79, now + 60_000),
    ]);
    assert.equal(reads.paused, false);
    assert.deepEqual([...reads.deferred], ["delivery-transient"]);
    assert.deepEqual(Object.fromEntries(reads.settlements), {
      "delivery-missing": { disposition: "ignored", reasonCode: "command_subject_unavailable" },
    });

    // A rate limit while reading a command's pull request leaves the command undecided, so its
    // delivery stays pending until the pause ends instead of being dropped.
    const limited = await runner.applyCommands([enqueue("delivery-limited", 77, now + 60_000)]);
    assert.deepEqual(limited, { settlements: new Map(), deferred: new Set(), paused: true });
    assert.ok(api.pauseUntilMs > now);
  } finally {
    flight.close();
    await repository.close();
  }
});
test("only an active exact-base policy reconciles and lands an eligible pull request on the fast path", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "queue-shadow-landing-"));
  t.after(() => rm(root, { force: true, recursive: true }));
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
  await mkdir(join(work, "src"), { recursive: true });
  await gitWork("init", "--initial-branch=main");
  await gitWork("commit", "--allow-empty", "-m", "base");
  const base = await gitWork("rev-parse", "HEAD");
  await gitWork("switch", "-c", "pull-1", base);
  await writeFile(join(work, "src", "feature.ts"), "pull 1\n");
  await gitWork("add", ".");
  await gitWork("commit", "-m", "pull 1");
  const head = await gitWork("rev-parse", "HEAD");
  await gitWork("switch", "main");
  await gitWork("clone", "--bare", ".", remote);

  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const now = Date.parse("2026-03-01T10:00:00Z");
  const repositoryId = 54;
  const repoPath = "/repos/fixture/sample";
  const requests: string[] = [];
  const api = new QueueGitHubPoller({
    appId: "90",
    installationId: "94",
    privateKey,
    now: () => now,
    fetch: async (target, init) => {
      const url = new URL(String(target));
      requests.push(`${init?.method} ${url.pathname}`);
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
            ? [{ number: 1, updated_at: new Date(now).toISOString() }]
            : [],
        );
      }
      if (path === "/pulls/1") {
        return Response.json({
          number: 1,
          state: "open",
          draft: false,
          mergeable: true,
          mergeable_state: "clean",
          labels: [{ name: "queue" }],
          head: { sha: head },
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
  const database = join(root, "queue.sqlite");
  const repository = await openQueueRepository(database);
  const flight = createQueueFlightRecorder({
    directory: join(root, "logs"),
    maxFileBytes: 1024 ** 2,
    maxFiles: 3,
    maxTotalBytes: 3 * 1024 ** 2,
  });
  const calls: string[] = [];
  const requested: QueueLandingRequest[] = [];
  let ready = false;
  const lander: Pick<QueueLander, "reconcile" | "selectFastPath" | "land"> = {
    async reconcile() {
      calls.push("reconcile");
      return { ready, outcomes: [] };
    },
    async selectFastPath(input) {
      calls.push(`select:${input.members.map(({ prNumber }) => prNumber).join(",")}`);
      return { eligible: true, candidateSha: input.members[0]?.headSha ?? "" };
    },
    async land(request) {
      calls.push(`land:${request.mode}`);
      requested.push(request);
      return { status: "landed", intentId: "landed-intent", landedSha: request.candidateSha };
    },
  };
  const landed: string[] = [];
  let policy: QueuePolicy = { ...defaultGromConfig.queue, enabled: true };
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
      queuePolicy: { resolve: async () => policy },
      commands: new QueueCommandLedger(),
      lander,
      onLanding: (outcome) => landed.push(outcome.status),
    });
    const counts = () => ({ http200: 0, http304: 0, httpErr: 0 });

    // Shadow mode never consults the lander, and shadow assembly runs as before.
    await runner.cycle(false, counts());
    assert.deepEqual(calls, []);

    // Active mode reconciles first. While an intent is unresolved, nothing is assembled or landed.
    policy = { ...policy, mode: "active" };
    await runner.cycle(false, counts());
    assert.deepEqual(calls, ["reconcile"]);

    // Once reconciled, the single eligible pull request lands at its own head on the live base.
    ready = true;
    await runner.cycle(false, counts());
    assert.deepEqual(calls, ["reconcile", "reconcile", "select:1", "land:fast_path"]);
    assert.equal(requested.length, 1);
    const [request] = requested;
    assert.match(request?.batchId ?? "", /^fast-path-[0-9a-f]{64}-1$/u);
    assert.deepEqual(
      { ...request, batchId: undefined },
      {
        batchId: undefined,
        targetBranch: "main",
        baseSha: base,
        candidateSha: head,
        mode: "fast_path",
        members: [{ prNumber: 1, headSha: head }],
      },
    );
    assert.deepEqual(landed, ["landed"]);

    // The runtime itself sent only reads; the landing mutation belongs to the lander.
    const writes = requests.filter(
      (entry) => !entry.startsWith("GET ") && !entry.endsWith("/access_tokens"),
    );
    assert.deepEqual(writes, []);
    const db = new Database(database, { readonly: true });
    try {
      const rows = db.prepare("SELECT detail_json FROM poll_cycles ORDER BY rowid").all();
      const details = rows.map((row) => JSON.parse((row as { detail_json: string }).detail_json));
      assert.deepEqual(
        details.map((detail) => [detail.queuePolicy, detail.landingReady, detail.lanes?.length]),
        [
          ["shadow", undefined, 1],
          ["active", false, undefined],
          ["active", true, 1],
        ],
      );
      assert.equal(details[2]?.landing.outcome.status, "landed");
    } finally {
      db.close();
    }
  } finally {
    flight.close();
    await repository.close();
  }
});

speculativeQueueScenario("shadow_downgrade");
speculativeQueueScenario("disabled_downgrade");
speculativeQueueScenario("receipt_shadow");
speculativeQueueScenario("receipt_disabled");
speculativeQueueScenario("canary_to_active");
speculativeQueueScenario("ref_publish_failed");
speculativeQueueScenario("mode_retry_cap");

test("dormant applyCommands authorizes opt-out commands so labeled PRs stay opted out on re-enable", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "queue-dormant-optout-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const now = Date.parse("2026-03-01T10:00:00Z");
  const repositoryId = 54;
  const repoPath = "/repos/fixture/sample";
  const base = "c".repeat(40);
  const head = "1".repeat(40);
  const api = new QueueGitHubPoller({
    appId: "90",
    installationId: "93",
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
      if (path === "/collaborators/maintainer/permission") {
        return Response.json({ permission: "write", user: { id: 30003, login: "maintainer" } });
      }
      if (path === "/rules/branches/main") return Response.json([]);
      if (path === "/branches/main") {
        return Response.json({
          commit: { sha: base },
          protection: { enabled: false, required_status_checks: { contexts: [], checks: [] } },
        });
      }
      if (path === "/pulls") {
        return Response.json(
          url.searchParams.get("state") === "closed"
            ? []
            : [{ number: 1, updated_at: new Date(now).toISOString() }],
        );
      }
      if (path === "/pulls/1") {
        return Response.json({
          number: 1,
          state: "open",
          draft: false,
          head: { sha: head },
          base: { ref: "main", sha: base, repo: { id: repositoryId } },
          mergeable: true,
          mergeable_state: "clean",
          merged_at: null,
          merge_commit_sha: null,
          labels: [{ name: "queue" }],
          updated_at: new Date(now).toISOString(),
        });
      }
      if (path === `/commits/${head}/check-runs`) return Response.json({ check_runs: [] });
      if (path === `/commits/${head}/statuses`) return Response.json([]);
      if (path === "/actions/runs") return Response.json({ workflow_runs: [] });
      return Response.json({}, { status: 404 });
    },
  });
  t.mock.method(QueueGitMirror.prototype, "fetch", async () => ({ status: "fetched" }) as const);
  t.mock.method(QueueGitMirror.prototype, "changedPaths", async () => ["README.md"]);
  const repository = await openQueueRepository(join(root, "queue.sqlite"));
  const flight = createQueueFlightRecorder({
    directory: join(root, "logs"),
    maxFileBytes: 1024 ** 2,
    maxFiles: 3,
    maxTotalBytes: 3 * 1024 ** 2,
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
  const commands = new QueueCommandLedger();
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
      mirrorTransport: async () => {
        throw new Error("the mirror is not part of this test");
      },
      recentClosedMs: 600_000,
      now: () => now,
      queuePolicy: { resolve: async () => ({ ...defaultGromConfig.queue, enabled: true }) },
      commands,
    });
    const command = (deliveryId: string, name: "enqueue" | "remove") => ({
      source: "comment" as const,
      deliveryId,
      repositoryId: String(repositoryId),
      prNumber: 1,
      command: name,
      commentId: deliveryId,
      actorId: "30003",
      actorLogin: "maintainer",
      actorType: "User",
      commentCreatedAtMs: now + 60_000,
      headBeforeCommand: null,
      headChangedAfterCommand: false,
    });
    const dormant = await runner.applyCommands(
      [command("dormant-enqueue", "enqueue"), command("dormant-remove", "remove")],
      false,
    );
    assert.deepEqual(Object.fromEntries(dormant.settlements), {
      "dormant-enqueue": { disposition: "ignored", reasonCode: "queue_disabled" },
      "dormant-remove": {
        disposition: "processed",
        reasonCode: "command_authorized",
        headSha: "1".repeat(40),
      },
    });
    await runner.cycle(false, { http200: 0, http304: 0, httpErr: 0 });
    assert.equal(commands.facts(1).at(-1)?.command, "remove");
    assert.equal(readiness()[1], "blocked:not_opted_in");
  } finally {
    flight.close();
    await repository.close();
  }
});

test("immediate /grom queue on PR open queues check run while CI is pending and admits automatically once green", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "queue-immediate-enqueue-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  let now = Date.parse("2026-12-08T10:16:56Z");
  const repositoryId = 55;
  const repoPath = "/repos/fixture/sample";
  const base = "c".repeat(40);
  const head = "1".repeat(40);
  let ciPassed = false;
  const api = new QueueGitHubPoller({
    appId: "90",
    installationId: "93",
    privateKey,
    now: () => now,
    fetch: async (target) => {
      const url = new URL(String(target));
      if (url.pathname.endsWith("/access_tokens")) {
        return Response.json(
          {
            token: "fixture-token",
            permissions: {
              metadata: "read",
              contents: "read",
              pull_requests: "read",
              checks: "read",
            },
            expires_at: new Date(now + 3_600_000).toISOString(),
          },
          { status: 201 },
        );
      }
      if (url.pathname === `/repositories/${String(repositoryId)}`) {
        return Response.json({ id: repositoryId, owner: { login: "fixture" }, name: "sample" });
      }
      const path = url.pathname.slice(repoPath.length);
      if (path === "/collaborators/maintainer/permission") {
        return Response.json({ permission: "write", user: { id: 30003, login: "maintainer" } });
      }
      if (path === "/rules/branches/main") {
        return Response.json([
          {
            type: "required_status_checks",
            parameters: {
              required_status_checks: [{ context: "CI passed", integration_id: 15368 }],
            },
          },
        ]);
      }
      if (path === "/branches/main") {
        return Response.json({
          commit: { sha: base },
          protection: { enabled: false, required_status_checks: { contexts: [], checks: [] } },
        });
      }
      if (path === "/pulls") {
        return Response.json([{ number: 1, updated_at: new Date(now).toISOString() }]);
      }
      if (path === "/pulls/1") {
        return Response.json({
          number: 1,
          state: "open",
          draft: false,
          mergeable: true,
          mergeable_state: ciPassed ? "clean" : "blocked",
          labels: [],
          head: { sha: head, repo: { id: repositoryId } },
          base: { ref: "main", sha: base, repo: { id: repositoryId } },
          merged_at: null,
          merge_commit_sha: null,
        });
      }
      if (path === "/pulls/1/reviews") {
        return Response.json([{ user: { id: 30004, login: "reviewer" }, state: "APPROVED" }]);
      }
      if (path === `/commits/${head}/check-runs`) {
        return Response.json({
          check_runs: ciPassed
            ? [
                {
                  id: 10,
                  name: "CI passed",
                  head_sha: head,
                  status: "completed",
                  conclusion: "success",
                  app: { id: 15368 },
                  check_suite: { id: 99 },
                  started_at: new Date(now).toISOString(),
                  completed_at: new Date(now).toISOString(),
                },
              ]
            : [],
        });
      }
      if (path === `/commits/${head}/statuses`) return Response.json([]);
      if (path === "/actions/runs") return Response.json({ workflow_runs: [] });
      return Response.json({}, { status: 404 });
    },
  });
  t.mock.method(QueueGitMirror.prototype, "fetch", async () => ({ status: "fetched" }) as const);
  t.mock.method(QueueGitMirror.prototype, "changedPaths", async () => ["README.md"]);
  const repository = await openQueueRepository(join(root, "queue.sqlite"));
  const flight = createQueueFlightRecorder({
    directory: join(root, "logs"),
    maxFileBytes: 1024 ** 2,
    maxFiles: 3,
    maxTotalBytes: 3 * 1024 ** 2,
  });
  const published: string[] = [];
  const checkRuns = new QueueCheckRunSync(async ({ prNumber, state, reasonCode }) => {
    published.push(`${String(prNumber)}:${state}:${reasonCode ?? ""}`);
    return { status: "created", checkRunId: String(prNumber) };
  });
  const commands = new QueueCommandLedger();
  try {
    // PR opened webhook arrives 2s after comment.created_at (10:16:57Z vs 10:16:59Z).
    repository.recordDelivery({
      id: "pr-opened-delivery",
      githubDeliveryId: "gh-pr-opened",
      installationId: "93",
      repositoryId: String(repositoryId),
      eventName: "pull_request",
      action: "opened",
      subjectNumber: 1,
      headSha: head,
      payloadDigest: `sha256:${"d".repeat(64)}`,
      payloadJson: "{}",
      disposition: "pending",
      receivedAtMs: Date.parse("2026-12-08T10:16:59Z"),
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
      mirrorTransport: async () => {
        throw new Error("the mirror is not part of this test");
      },
      recentClosedMs: 600_000,
      now: () => now,
      queuePolicy: {
        resolve: async () => ({
          ...defaultGromConfig.queue,
          enabled: true,
          mode: "active",
          checkRun: { enabled: true },
        }),
      },
      commands,
      checkRuns,
    });
    const applied = await runner.applyCommands([
      {
        source: "comment",
        deliveryId: "enqueue-immediate",
        repositoryId: String(repositoryId),
        prNumber: 1,
        command: "enqueue",
        commentId: "501",
        actorId: "30003",
        actorLogin: "maintainer",
        actorType: "User",
        commentCreatedAtMs: Date.parse("2026-12-08T10:16:57Z"),
        headBeforeCommand: null,
        headChangedAfterCommand: false,
      },
    ]);
    assert.deepEqual(Object.fromEntries(applied.settlements), {
      "enqueue-immediate": {
        disposition: "processed",
        reasonCode: "command_authorized",
        headSha: "1".repeat(40),
      },
    });

    // Cycle 1: CI has not reported yet -> check run is published as queued:check_never_reported.
    await runner.cycle(false, { http200: 0, http304: 0, httpErr: 0 });
    assert.deepEqual(published, ["1:queued:check_never_reported"]);

    // Cycle 2: CI passes -> PR automatically moves to eligible and check run updates to queued.
    now += 120_000;
    ciPassed = true;
    await runner.cycle(false, { http200: 0, http304: 0, httpErr: 0 });
    assert.deepEqual(published, ["1:queued:check_never_reported", "1:queued:"]);
    const items = [...repository.loadSnapshot(String(repositoryId)).items.values()];
    assert.equal(items.find((item) => item.prNumber === 1)?.state, "queued");
  } finally {
    flight.close();
    await repository.close();
  }
});

test("check_run requeue button re-queues an evicted PR, creates a new queued check run, and rejects invalid clicks", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "queue-requeue-button-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  let now = Date.parse("2026-12-08T10:00:00Z");
  const repositoryId = 53;
  const appId = 90;
  const repoPath = "/repos/fixture/sample";
  const base = "c".repeat(40);
  const head = "1".repeat(40);
  const externalId = `grom-queue:${String(repositoryId)}:1:${head}`;
  let latestCheckRunId = 9001;
  let latestCheckRunStatus = "completed";
  let currentPrHead = head;
  const publishedStates: string[] = [];

  const api = new QueueGitHubPoller({
    appId: String(appId),
    installationId: "93",
    privateKey,
    now: () => now,
    fetch: async (target) => {
      const url = new URL(String(target));
      if (url.pathname.endsWith("/access_tokens")) {
        return Response.json(
          {
            token: "fixture-token",
            permissions: {
              metadata: "read",
              contents: "read",
              pull_requests: "read",
              checks: "read",
            },
            expires_at: new Date(now + 3_600_000).toISOString(),
          },
          { status: 201 },
        );
      }
      if (url.pathname === `/repositories/${String(repositoryId)}`) {
        return Response.json({ id: repositoryId, owner: { login: "fixture" }, name: "sample" });
      }
      const path = url.pathname.slice(repoPath.length);
      if (path === "/collaborators/maintainer/permission") {
        return Response.json({ permission: "write", user: { id: 30003, login: "maintainer" } });
      }
      if (path === "/collaborators/outsider/permission") {
        return Response.json({ permission: "read", user: { id: 30004, login: "outsider" } });
      }
      if (path === "/rules/branches/main") return Response.json([]);
      if (path === "/branches/main") {
        return Response.json({
          name: "main",
          commit: { sha: base },
          protection: { enabled: false, required_status_checks: { contexts: [], checks: [] } },
        });
      }
      if (path === "/pulls" && url.searchParams.get("state") === "open") {
        return Response.json([
          {
            number: 1,
            state: "open",
            draft: false,
            updated_at: new Date(now).toISOString(),
            base: { ref: "main", sha: base, repo: { id: repositoryId } },
            head: { sha: currentPrHead },
          },
        ]);
      }
      if (path === "/pulls/1") {
        return Response.json({
          number: 1,
          state: "open",
          draft: false,
          mergeable: true,
          mergeable_state: "clean",
          merged_at: null,
          merge_commit_sha: null,
          labels: [{ name: "grom-queue" }],
          updated_at: new Date(now).toISOString(),
          base: { ref: "main", sha: base, repo: { id: repositoryId } },
          head: { sha: currentPrHead },
        });
      }
      if (path === `/commits/${head}/check-runs`) {
        return Response.json({
          total_count: 1,
          check_runs: [
            {
              id: latestCheckRunId,
              name: "grom/queue",
              external_id: externalId,
              head_sha: head,
              status: latestCheckRunStatus,
              conclusion: latestCheckRunStatus === "completed" ? "failure" : null,
              started_at: null,
              completed_at: null,
              app: { id: appId, slug: "grom" },
            },
          ],
        });
      }
      if (path === `/commits/${head}/statuses`) {
        return Response.json([]);
      }
      if (path === "/actions/runs") {
        return Response.json({ workflow_runs: [] });
      }
      if (path === "/pulls/1/reviews") {
        return Response.json([]);
      }
      return Response.json({}, { status: 404 });
    },
  });

  t.mock.method(QueueGitMirror.prototype, "fetch", async () => ({ status: "fetched" }) as const);
  t.mock.method(QueueGitMirror.prototype, "changedPaths", async () => ["README.md"]);
  const repository = await openQueueRepository(join(root, "queue.sqlite"));
  const flight = createQueueFlightRecorder({
    directory: join(root, "flight"),
    maxFileBytes: 1024 ** 2,
    maxFiles: 3,
    maxTotalBytes: 3 * 1024 ** 2,
  });
  try {
    const policy: QueuePolicy = {
      ...defaultGromConfig.queue,
      enabled: true,
      mode: "active",
      checkRun: { enabled: true },
      optIn: { label: "grom-queue", commands: true },
    };
    const commands = new QueueCommandLedger();
    const checkRuns = new QueueCheckRunSync(async (content) => {
      publishedStates.push(
        `${content.state}:${content.reasonCode ?? ""}:${Boolean(content.enableRequeueAction)}`,
      );
      if (content.state === "queued") {
        latestCheckRunId += 1;
        latestCheckRunStatus = "queued";
        return { status: "created", checkRunId: String(latestCheckRunId) };
      }
      if (content.state === "evicted") {
        latestCheckRunStatus = "completed";
      }
      return { status: "updated", checkRunId: String(latestCheckRunId) };
    });
    const runner = makeTestQueueRunner({
      owner: "fixture",
      name: "sample",
      targetRef: "main",
      repositoryId,
      api,
      repository,
      mirror: await QueueGitMirror.open(root, repositoryId),
      flight,
      mirrorTransport: async () => ({
        remote: "https://example.invalid/repo.git",
        credentials: { owner: "fixture", name: "sample", token: "fixture-token" },
      }),
      recentClosedMs: 600_000,
      now: () => now,
      queuePolicy: { resolve: async () => policy },
      commands,
      commandActors: [],
      appId,
      checkRuns,
    });

    // Seed an evicted PR (singleton_failure_confirmed) on head at now.
    await runner.cycle(false, { http200: 0, http304: 0, httpErr: 0 });
    const item = [...repository.loadSnapshot(String(repositoryId)).items.values()].find(
      (entry) => entry.prNumber === 1,
    );
    assert.ok(item);
    const evictEvent = {
      eventId: "evict-1",
      repositoryId: String(repositoryId),
      observedAtMs: now + 10_000,
      simulated: false,
      kind: "item_evicted",
      payload: { itemId: item.id, reason: "singleton_failure_confirmed" },
    } as const;
    repository.appendEvent(
      evictEvent,
      planRecordedQueueStep(repository.loadSnapshot(String(repositoryId)), evictEvent),
    );
    await runner.cycle(false, { http200: 0, http304: 0, httpErr: 0 });
    assert.equal(publishedStates.at(-1), "evicted:singleton_failure_confirmed:true");

    const baseClick = {
      source: "check_run" as const,
      deliveryId: "click-1",
      repositoryId: String(repositoryId),
      prNumber: 1,
      command: "enqueue" as const,
      checkRunId: String(latestCheckRunId),
      checkRunExternalId: externalId,
      checkRunHeadSha: head,
      checkRunAppId: String(appId),
      actorId: "30003",
      actorLogin: "maintainer",
      actorType: "User",
      commentCreatedAtMs: now + 20_000,
      headBeforeCommand: null,
      headChangedAfterCommand: false,
    };

    // Rejection cases: disabled optIn.commands, stale checkRunId, foreign App ID, unauthorized sender, unconfigured Bot, changed head SHA.
    const disabled = await runner.applyCommands([baseClick], true, false);
    assert.deepEqual(disabled.settlements.get("click-1"), {
      disposition: "ignored",
      reasonCode: "command_unauthorized",
    });

    const stale = await runner.applyCommands([
      { ...baseClick, deliveryId: "click-stale", checkRunId: "8999" },
    ]);
    assert.deepEqual(stale.settlements.get("click-stale"), {
      disposition: "ignored",
      reasonCode: "command_stale_head",
    });

    const foreignApp = await runner.applyCommands([
      { ...baseClick, deliveryId: "click-foreign", checkRunAppId: "999" },
    ]);
    assert.deepEqual(foreignApp.settlements.get("click-foreign"), {
      disposition: "ignored",
      reasonCode: "command_unauthorized",
    });

    const unauthorized = await runner.applyCommands([
      { ...baseClick, deliveryId: "click-unauth", actorId: "30004", actorLogin: "outsider" },
    ]);
    assert.deepEqual(unauthorized.settlements.get("click-unauth"), {
      disposition: "ignored",
      reasonCode: "command_unauthorized",
    });

    const unconfiguredBot = await runner.applyCommands([
      {
        ...baseClick,
        deliveryId: "click-bot",
        actorId: "40001",
        actorLogin: "some-bot[bot]",
        actorType: "Bot",
      },
    ]);
    assert.deepEqual(unconfiguredBot.settlements.get("click-bot"), {
      disposition: "ignored",
      reasonCode: "command_unauthorized",
    });

    currentPrHead = "2".repeat(40);
    const movedHead = await runner.applyCommands([{ ...baseClick, deliveryId: "click-moved" }]);
    assert.deepEqual(movedHead.settlements.get("click-moved"), {
      disposition: "ignored",
      reasonCode: "command_stale_head",
    });
    currentPrHead = head;

    // Valid click re-queues the evicted PR and creates a new queued check run.
    now += 30_000;
    const accepted = await runner.applyCommands([baseClick]);
    assert.deepEqual(accepted.settlements.get("click-1"), {
      disposition: "processed",
      reasonCode: "command_authorized",
      headSha: head,
    });
    await runner.cycle(false, { http200: 0, http304: 0, httpErr: 0 });
    assert.equal(publishedStates.at(-1), "queued::true");
    const updatedItem = [...repository.loadSnapshot(String(repositoryId)).items.values()].findLast(
      (entry) => entry.prNumber === 1,
    );
    assert.equal(updatedItem?.state, "queued");
  } finally {
    flight.close();
    await repository.close();
  }
});

async function setupMergeabilityRepo(
  root: string,
  repositoryId: number,
  prs: readonly { readonly prNumber: number; readonly file: string; readonly content: string }[],
) {
  const remote = join(root, "remote.git");
  const work = join(root, "work");
  const git = async (cwd: string, ...args: string[]) => {
    const { stdout } = await execFileAsync("git", args, { cwd, env: gitEnvironment(root) });
    return stdout.trim();
  };
  await git(root, "init", "--bare", remote);
  await git(root, "clone", remote, work);
  await git(work, "config", "user.name", "GROM Test");
  await git(work, "config", "user.email", "grom@example.test");
  await writeFile(join(work, "README.md"), "base\n", "utf8");
  await git(work, "add", "README.md");
  await git(work, "commit", "-m", "base");
  await git(work, "branch", "-M", "main");
  await git(work, "push", "-u", "origin", "main");
  const base = await git(work, "rev-parse", "HEAD");
  const heads = new Map<number, string>();
  for (const pr of prs) {
    await git(work, "checkout", "-B", `pr-${pr.prNumber}`, base);
    await writeFile(join(work, pr.file), pr.content, "utf8");
    await git(work, "add", pr.file);
    await git(work, "commit", "-m", `pr-${pr.prNumber}`);
    await git(work, "push", "origin", `pr-${pr.prNumber}:refs/pull/${pr.prNumber}/head`);
    heads.set(pr.prNumber, await git(work, "rev-parse", "HEAD"));
  }
  return { remote, base, heads, repositoryId };
}

test("10 queued PRs with mergeable: null under a simple ruleset are all eligible, batched in fair order, and fast-path skips them", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "queue-null-ten-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const prs = Array.from({ length: 10 }, (_, i) => ({
    prNumber: i + 1,
    file: `file-${i + 1}.txt`,
    content: `content-${i + 1}\n`,
  }));
  const { remote, base, heads, repositoryId } = await setupMergeabilityRepo(root, 601, prs);
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const now = Date.parse("2026-03-01T10:00:00Z");
  const api = new QueueGitHubPoller({
    appId: "90",
    installationId: "93",
    privateKey,
    now: () => now,
    fetch: async (url) => {
      const pathname = new URL(String(url)).pathname;
      if (pathname.endsWith("/access_tokens")) {
        return Response.json(
          {
            token: "fixture-token",
            permissions: { metadata: "read", contents: "read", pull_requests: "read" },
            expires_at: new Date(now + 3_600_000).toISOString(),
          },
          { status: 201 },
        );
      }
      if (pathname === `/repositories/${String(repositoryId)}`) {
        return Response.json({ id: repositoryId, owner: { login: "fixture" }, name: "sample" });
      }
      const path = pathname.replace("/repos/fixture/sample", "");
      if (path === "/branches/main") {
        return Response.json({
          commit: { sha: base },
          protection: { enabled: false, required_status_checks: { contexts: [], checks: [] } },
        });
      }
      if (path === "/rules/branches/main") {
        return Response.json([
          {
            type: "required_status_checks",
            parameters: {
              strict_required_status_checks_policy: false,
              required_status_checks: [{ context: "CI passed", integration_id: 15368 }],
            },
          },
        ]);
      }
      if (path === "/pulls") {
        return Response.json(
          prs.map(({ prNumber }) => ({
            number: prNumber,
            updated_at: new Date(now).toISOString(),
          })),
        );
      }
      const pullMatch = /^\/pulls\/(\d+)$/u.exec(path);
      if (pullMatch) {
        const prNumber = Number(pullMatch[1]);
        const head = heads.get(prNumber);
        if (head !== undefined) {
          return Response.json({
            number: prNumber,
            state: "open",
            draft: false,
            mergeable: null,
            mergeable_state: "unknown",
            labels: [{ name: "queue" }],
            head: { sha: head, repo: { id: repositoryId } },
            base: { ref: "main", sha: base, repo: { id: repositoryId } },
            merged_at: null,
            merge_commit_sha: null,
          });
        }
      }
      const checksMatch = /^\/commits\/([a-f0-9]{40})\/check-runs$/u.exec(path);
      if (checksMatch) {
        const oid = checksMatch[1];
        return Response.json({
          check_runs: [
            {
              id: 10,
              name: "CI passed",
              head_sha: oid,
              status: "completed",
              conclusion: "success",
              app: { id: 15368 },
              check_suite: { id: 99 },
              started_at: new Date(now).toISOString(),
              completed_at: new Date(now).toISOString(),
            },
          ],
        });
      }
      if (/^\/commits\/[a-f0-9]{40}\/statuses$/u.test(path)) return Response.json([]);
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
  const fastPathSelections: number[] = [];
  const lander: Pick<QueueLander, "reconcile" | "selectFastPath" | "land"> = {
    async reconcile() {
      return { ready: true, outcomes: [] };
    },
    async selectFastPath(input) {
      fastPathSelections.push(input.members[0]?.prNumber ?? 0);
      return { eligible: true, candidateSha: input.members[0]?.headSha ?? "" };
    },
    async land() {
      throw new Error("should not fast-path land mergeable: null PRs");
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
          batch: { ...defaultGromConfig.queue.batch, minSize: 1, maxSize: 10 },
          speculation: { ...defaultGromConfig.queue.speculation, pipelineDepth: 1 },
        }),
      },
      commands: new QueueCommandLedger(),
      lander,
      refPublisher: { async create() {}, async delete() {} },
    });
    await runner.cycle(false, { http200: 0, http304: 0, httpErr: 0 });
    assert.deepEqual(fastPathSelections, []);
    const snapshot = repository.loadSnapshot(String(repositoryId));
    assert.equal(snapshot.items.size, 10);
    const batches = [...snapshot.batches.values()];
    assert.equal(batches.length, 1);
    const batch = batches[0];
    assert.ok(batch);
    assert.equal(batch.state, "testing");
    assert.deepEqual(
      batch.members.map(({ itemId }) => snapshot.items.get(itemId)?.prNumber),
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
    );
  } finally {
    flight.close();
    await repository.close();
  }
});

test("conflicting PR with mergeable: null is isolated by ORT", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "queue-null-ort-conflict-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const prs = [
    { prNumber: 1, file: "shared.txt", content: "from-pr-1\n" },
    { prNumber: 2, file: "shared.txt", content: "from-pr-2\n" },
    { prNumber: 3, file: "clean.txt", content: "from-pr-3\n" },
  ];
  const { remote, base, heads, repositoryId } = await setupMergeabilityRepo(root, 602, prs);
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const now = Date.parse("2026-03-01T10:00:00Z");
  const api = new QueueGitHubPoller({
    appId: "90",
    installationId: "93",
    privateKey,
    now: () => now,
    fetch: async (url) => {
      const pathname = new URL(String(url)).pathname;
      if (pathname.endsWith("/access_tokens")) {
        return Response.json(
          {
            token: "fixture-token",
            permissions: { metadata: "read", contents: "read", pull_requests: "read" },
            expires_at: new Date(now + 3_600_000).toISOString(),
          },
          { status: 201 },
        );
      }
      if (pathname === `/repositories/${String(repositoryId)}`) {
        return Response.json({ id: repositoryId, owner: { login: "fixture" }, name: "sample" });
      }
      const path = pathname.replace("/repos/fixture/sample", "");
      if (path === "/branches/main") {
        return Response.json({
          commit: { sha: base },
          protection: { enabled: false, required_status_checks: { contexts: [], checks: [] } },
        });
      }
      if (path === "/rules/branches/main") {
        return Response.json([
          {
            type: "required_status_checks",
            parameters: {
              required_status_checks: [{ context: "CI passed", integration_id: 15368 }],
            },
          },
        ]);
      }
      if (path === "/pulls") {
        return Response.json(
          prs.map(({ prNumber }) => ({
            number: prNumber,
            updated_at: new Date(now).toISOString(),
          })),
        );
      }
      const pullMatch = /^\/pulls\/(\d+)$/u.exec(path);
      if (pullMatch) {
        const prNumber = Number(pullMatch[1]);
        const head = heads.get(prNumber);
        if (head !== undefined) {
          return Response.json({
            number: prNumber,
            state: "open",
            draft: false,
            mergeable: null,
            mergeable_state: "unknown",
            labels: [{ name: "queue" }],
            head: { sha: head, repo: { id: repositoryId } },
            base: { ref: "main", sha: base, repo: { id: repositoryId } },
            merged_at: null,
            merge_commit_sha: null,
          });
        }
      }
      const checksMatch = /^\/commits\/([a-f0-9]{40})\/check-runs$/u.exec(path);
      if (checksMatch) {
        return Response.json({
          check_runs: [
            {
              id: 10,
              name: "CI passed",
              head_sha: checksMatch[1],
              status: "completed",
              conclusion: "success",
              app: { id: 15368 },
              check_suite: { id: 99 },
              started_at: new Date(now).toISOString(),
              completed_at: new Date(now).toISOString(),
            },
          ],
        });
      }
      if (/^\/commits\/[a-f0-9]{40}\/statuses$/u.test(path)) return Response.json([]);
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
  const lander: Pick<QueueLander, "reconcile" | "selectFastPath" | "land"> = {
    async reconcile() {
      return { ready: true, outcomes: [] };
    },
    async selectFastPath() {
      return { eligible: false, reason: "mergeability_pending" };
    },
    async land() {
      throw new Error("not expected");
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
          batch: { ...defaultGromConfig.queue.batch, minSize: 1, maxSize: 3 },
          speculation: { ...defaultGromConfig.queue.speculation, pipelineDepth: 1 },
        }),
      },
      commands: new QueueCommandLedger(),
      lander,
      refPublisher: { async create() {}, async delete() {} },
    });
    await runner.cycle(false, { http200: 0, http304: 0, httpErr: 0 });
    const snapshot = repository.loadSnapshot(String(repositoryId));
    const batches = [...snapshot.batches.values()];
    const conflicted = batches.find((batch) => batch.state === "conflicted");
    assert.ok(conflicted);
    assert.equal(
      conflicted.members.find((m) => snapshot.items.get(m.itemId)?.prNumber === 2)?.stepOutcome,
      "conflict",
    );
    const testing = batches.find((batch) => batch.state === "testing");
    assert.ok(testing);
    assert.deepEqual(
      testing.members.map(({ itemId }) => snapshot.items.get(itemId)?.prNumber),
      [1, 3],
    );
  } finally {
    flight.close();
    await repository.close();
  }
});

test("legacyProtection, advancedReviews, and strictRequiredChecks still withhold mergeable: null", async (t) => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const now = Date.parse("2026-03-01T10:00:00Z");
  const base = "a".repeat(40);
  const head = "b".repeat(40);
  const repositoryId = 603;

  const scenarios = [
    {
      name: "legacyProtection",
      rules: [],
      protection: {
        enabled: true,
        required_status_checks: { contexts: [], checks: [{ context: "CI passed", app_id: 15368 }] },
      },
    },
    {
      name: "advancedReviews",
      rules: [
        {
          type: "pull_request",
          parameters: { required_approving_review_count: 0, require_code_owner_review: true },
        },
        {
          type: "required_status_checks",
          parameters: { required_status_checks: [{ context: "CI passed", integration_id: 15368 }] },
        },
      ],
      protection: { enabled: false, required_status_checks: { contexts: [], checks: [] } },
    },
    {
      name: "strictRequiredChecks",
      rules: [
        {
          type: "required_status_checks",
          parameters: {
            strict_required_status_checks_policy: true,
            required_status_checks: [{ context: "CI passed", integration_id: 15368 }],
          },
        },
      ],
      protection: { enabled: false, required_status_checks: { contexts: [], checks: [] } },
    },
  ];

  for (const scenario of scenarios) {
    const dir = await mkdtemp(join(tmpdir(), `queue-strict-${scenario.name}-`));
    t.after(() => rm(dir, { force: true, recursive: true }));
    const api = new QueueGitHubPoller({
      appId: "90",
      installationId: "93",
      privateKey,
      now: () => now,
      fetch: async (url) => {
        const pathname = new URL(String(url)).pathname;
        if (pathname.endsWith("/access_tokens")) {
          return Response.json(
            {
              token: "fixture-token",
              permissions: { metadata: "read", contents: "read", pull_requests: "read" },
              expires_at: new Date(now + 3_600_000).toISOString(),
            },
            { status: 201 },
          );
        }
        if (pathname === `/repositories/${String(repositoryId)}`) {
          return Response.json({ id: repositoryId, owner: { login: "fixture" }, name: "sample" });
        }
        const path = pathname.replace("/repos/fixture/sample", "");
        if (path === "/branches/main") {
          return Response.json({ commit: { sha: base }, protection: scenario.protection });
        }
        if (path === "/rules/branches/main") return Response.json(scenario.rules);
        if (path === "/pulls") {
          return Response.json([{ number: 1, updated_at: new Date(now).toISOString() }]);
        }
        if (path === "/pulls/1") {
          return Response.json({
            number: 1,
            state: "open",
            draft: false,
            mergeable: null,
            mergeable_state: "unknown",
            labels: [{ name: "queue" }],
            head: { sha: head, repo: { id: repositoryId } },
            base: { ref: "main", sha: base, repo: { id: repositoryId } },
            merged_at: null,
            merge_commit_sha: null,
          });
        }
        if (path === "/pulls/1/reviews") return Response.json([]);
        if (path === `/commits/${head}/check-runs`) {
          return Response.json({
            check_runs: [
              {
                id: 10,
                name: "CI passed",
                head_sha: head,
                status: "completed",
                conclusion: "success",
                app: { id: 15368 },
                check_suite: { id: 99 },
                started_at: new Date(now).toISOString(),
                completed_at: new Date(now).toISOString(),
              },
            ],
          });
        }
        if (path === `/commits/${head}/statuses`) return Response.json([]);
        if (path === "/actions/runs") return Response.json({ workflow_runs: [] });
        return Response.json({}, { status: 404 });
      },
    });
    const repository = await openQueueRepository(join(dir, "queue.sqlite"));
    const flight = createQueueFlightRecorder({
      directory: join(dir, "logs"),
      maxFileBytes: 1024 ** 2,
      maxFiles: 3,
      maxTotalBytes: 3 * 1024 ** 2,
    });
    try {
      const runner = makeTestQueueRunner({
        owner: "fixture",
        name: "sample",
        repositoryId,
        targetRef: "main",
        api,
        repository,
        mirror: await QueueGitMirror.open(dir, repositoryId),
        flight,
        mirrorTransport: async () => {
          throw new Error("mirror should not be fetched when PR is withheld");
        },
        recentClosedMs: 600_000,
        now: () => now,
        queuePolicy: {
          resolve: async () => ({
            ...defaultGromConfig.queue,
            enabled: true,
            mode: "shadow",
          }),
        },
        commands: new QueueCommandLedger(),
      });
      await runner.cycle(false, { http200: 0, http304: 0, httpErr: 0 });
      const observed = repository
        .listEvents(String(repositoryId))
        .map(({ event }) => event)
        .filter((event) => event.kind === "pr_observed")
        .at(-1);
      assert.equal(observed?.payload.readiness, "unknown", scenario.name);
      assert.equal(observed?.payload.readinessReason, "mergeability_pending", scenario.name);
    } finally {
      flight.close();
      await repository.close();
    }
  }
});

test("targeted webhook wake re-reads only touched PR and active batch members while preserving all queued PRs", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "queue-cached-poll-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  let now = Date.parse("2026-03-01T10:00:00Z");
  const repositoryId = 55;
  const repoPath = "/repos/fixture/sample";
  let base = "a".repeat(40);
  const heads = new Map([
    [1, "1".repeat(40)],
    [2, "2".repeat(40)],
    [3, "3".repeat(40)],
  ]);
  const closedPrs = new Set<number>();
  const requests: string[] = [];
  const api = new QueueGitHubPoller({
    appId: "90",
    installationId: "93",
    privateKey,
    now: () => now,
    fetch: async (target, init) => {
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
      requests.push(`${init?.method ?? "GET"} ${path}${url.search}`);
      if (path === "/rules/branches/main") return Response.json([]);
      if (path === "/branches/main") {
        return Response.json({
          commit: { sha: base },
          protection: { enabled: false, required_status_checks: { contexts: [], checks: [] } },
        });
      }
      if (path === "/pulls") {
        return Response.json(
          [1, 2, 3]
            .filter((number) => !closedPrs.has(number))
            .map((number) => ({ number, updated_at: new Date(now).toISOString() })),
        );
      }
      const pullNumber = path.match(/^\/pulls\/(\d+)$/u)?.[1];
      if (pullNumber) {
        const number = Number(pullNumber);
        return Response.json({
          number,
          state: closedPrs.has(number) ? "closed" : "open",
          draft: false,
          mergeable: true,
          mergeable_state: "clean",
          labels: [{ name: "queue" }],
          head: { sha: heads.get(number), repo: { id: repositoryId } },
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
  const repository = await openQueueRepository(join(root, "queue.sqlite"));
  const flight = createQueueFlightRecorder({
    directory: join(root, "logs"),
    maxFileBytes: 1024 ** 2,
    maxFiles: 3,
    maxTotalBytes: 3 * 1024 ** 2,
  });
  const syncedPrs: number[] = [];
  const checkRuns = new QueueCheckRunSync(async ({ prNumber }) => {
    return { status: "created", checkRunId: String(prNumber) };
  });
  const origSync = checkRuns.sync.bind(checkRuns);
  checkRuns.sync = (input) => {
    syncedPrs.push(input.prNumber);
    return origSync(input);
  };
  let policy: QueuePolicy = {
    ...defaultGromConfig.queue,
    enabled: true,
    mode: "canary",
    checkRun: { ...defaultGromConfig.queue.checkRun, enabled: true },
  };
  let lastObservedMembers: ReadonlySet<number> = new Set();
  let lastLocalHeads: ReadonlySet<string> = new Set();
  let lastCandidatePrs: number[] = [];
  const mirror = await QueueGitMirror.open(root, repositoryId);
  // Seed bare git mirror so prepareCandidates / changedPaths succeed without network.
  const seed = join(root, "seed");
  await mkdir(seed, { recursive: true });
  const gitEnv = gitEnvironment(root);
  await execFileAsync("git", ["init", "-b", "main"], { cwd: seed, env: gitEnv });
  await execFileAsync("git", ["config", "user.email", "test@example.com"], {
    cwd: seed,
    env: gitEnv,
  });
  await execFileAsync("git", ["config", "user.name", "Test"], { cwd: seed, env: gitEnv });
  await writeFile(join(seed, "file.txt"), "base\n");
  await execFileAsync("git", ["add", "file.txt"], { cwd: seed, env: gitEnv });
  await execFileAsync("git", ["commit", "-m", "base"], { cwd: seed, env: gitEnv });
  base = (
    await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: seed, env: gitEnv })
  ).stdout.trim();
  for (const [number] of heads) {
    await execFileAsync("git", ["checkout", "-B", `pr-${String(number)}`, base], {
      cwd: seed,
      env: gitEnv,
    });
    await writeFile(join(seed, `pr-${String(number)}.txt`), `pr ${String(number)}\n`);
    await execFileAsync("git", ["add", `pr-${String(number)}.txt`], {
      cwd: seed,
      env: gitEnv,
    });
    await execFileAsync("git", ["commit", "-m", `pr ${String(number)}`], {
      cwd: seed,
      env: gitEnv,
    });
    const sha = (
      await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: seed, env: gitEnv })
    ).stdout.trim();
    heads.set(number, sha);
    await execFileAsync("git", ["update-ref", `refs/pull/${String(number)}/head`, sha], {
      cwd: seed,
      env: gitEnv,
    });
  }
  await execFileAsync("git", ["checkout", "main"], { cwd: seed, env: gitEnv });
  try {
    const shadow = new ShadowQueueRunner({
      repositoryId,
      targetRef: "main",
      repository,
      mirror,
      flight,
    });
    const runner = new QueueRunner({
      owner: "fixture",
      name: "sample",
      repositoryId,
      targetRef: "main",
      api,
      repository,
      mirror,
      flight,
      mirrorTransport: async () => ({ remote: seed }),
      recentClosedMs: 600_000,
      now: () => now,
      queuePolicy: { resolve: async () => policy },
      commands: new QueueCommandLedger(),
      checkRuns,
      modes: {
        shadow,
        canary: {
          mode: "canary",
          settle: async (cycle) => {
            lastObservedMembers = cycle.observedMembers;
            lastLocalHeads = cycle.localHeads;
            const prepared = await cycle.prepareCandidates();
            lastCandidatePrs = (prepared?.candidates ?? []).map(({ prNumber }) => prNumber);
            return shadow.settle(cycle);
          },
          advance: async (cycle) => {
            await shadow.advance(cycle);
          },
        },
      },
    });
    const counts = () => ({ http200: 0, http304: 0, httpErr: 0 });

    // Cycle 1: full crawl populates cache and enqueues PRs 1, 2, 3.
    await runner.cycle(false, counts());
    assert.deepEqual([...lastObservedMembers].sort(), [1, 2, 3]);
    assert.equal(lastLocalHeads.size, 3);
    assert.ok(requests.some((req) => req.includes("/pulls?state=open")));

    // Start an active (non-terminal) batch containing PR 1.
    const snapshot = repository.loadSnapshot(String(repositoryId));
    const item1 = [...snapshot.items.values()].find((item) => item.prNumber === 1);
    assert.ok(item1);
    repository.appendEvent({
      eventId: "batch-1-start",
      repositoryId: String(repositoryId),
      observedAtMs: now,
      simulated: true,
      kind: "batch_assembly_started",
      payload: {
        batchId: "batch-1",
        targetRef: "main",
        scenarioId: "shadow",
        attemptKind: "shadow_ort",
        laneKey: "fifo",
        parentBatchId: null,
        baseSha: base,
        memberItemIds: [item1.id],
        depth: 0,
        authorDateMs: now,
      },
    });

    // Cycle 2: targeted wake for PR 3 only -> re-reads PR 3 (subject) and PR 1 (active batch member),
    // skips /pulls?state=open and PR 2, while preserving all 3 in prepareCandidates & syncCheckRuns.
    now += 1_000;
    requests.length = 0;
    syncedPrs.length = 0;
    await runner.cycle(false, counts(), undefined, {
      subjectNumbers: [3],
      hasAmbiguousEvent: false,
      fullPoll: false,
    });
    assert.equal(
      requests.some((req) => req.includes("/pulls?state=open")),
      false,
      "targeted wake must not list open PRs",
    );
    assert.equal(
      requests.some((req) => req.includes("/pulls/2")),
      false,
      "targeted wake must not re-read untouched PR 2",
    );
    assert.ok(
      requests.some((req) => req.includes("/pulls/1")),
      "targeted wake must re-read active batch member PR 1",
    );
    assert.ok(
      requests.some((req) => req.includes("/pulls/3")),
      "targeted wake must re-read touched PR 3",
    );
    assert.deepEqual([...lastObservedMembers].sort(), [1, 2, 3]);
    assert.equal(lastLocalHeads.size, 3);
    assert.deepEqual([...lastCandidatePrs].sort(), [1, 2, 3]);
    assert.deepEqual([...syncedPrs].sort(), [1, 2, 3]);

    // Cycle 3: targeted wake when PR 3 closes -> removes PR 3 from cache.
    closedPrs.add(3);
    now += 1_000;
    requests.length = 0;
    syncedPrs.length = 0;
    await runner.cycle(false, counts(), undefined, {
      subjectNumbers: [3],
      hasAmbiguousEvent: false,
      fullPoll: false,
    });
    assert.deepEqual([...lastCandidatePrs].sort(), [1, 2]);
    assert.deepEqual([...syncedPrs].sort(), [1, 2]);

    // Cycle 4: subsequent targeted wake for PR 2 no longer includes closed PR 3.
    now += 1_000;
    requests.length = 0;
    await runner.cycle(false, counts(), undefined, {
      subjectNumbers: [2],
      hasAmbiguousEvent: false,
      fullPoll: false,
    });
    assert.deepEqual([...lastObservedMembers].sort(), [1, 2]);
    assert.deepEqual([...lastCandidatePrs].sort(), [1, 2]);

    // Cycle 5: ambiguous webhook (e.g. push/status) forces a full crawl.
    now += 1_000;
    requests.length = 0;
    await runner.cycle(false, counts(), undefined, {
      subjectNumbers: [2],
      hasAmbiguousEvent: true,
      fullPoll: false,
    });
    assert.ok(
      requests.some((req) => req.includes("/pulls?state=open")),
      "ambiguous webhook must force a full open-PR crawl",
    );

    // Cycle 6: base_advanced forces a full crawl even on a targeted wake.
    now += 1_000;
    requests.length = 0;
    await execFileAsync("git", ["checkout", "-B", "main", base], {
      cwd: seed,
      env: gitEnv,
    });
    await writeFile(join(seed, "base2.txt"), "base2\n");
    await execFileAsync("git", ["add", "base2.txt"], { cwd: seed, env: gitEnv });
    await execFileAsync("git", ["commit", "-m", "base2"], { cwd: seed, env: gitEnv });
    base = (
      await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: seed, env: gitEnv })
    ).stdout.trim();
    await runner.cycle(false, counts(), undefined, {
      subjectNumbers: [2],
      hasAmbiguousEvent: false,
      fullPoll: false,
    });
    assert.ok(
      requests.some((req) => req.includes("/pulls?state=open")),
      "base_advanced must force a full open-PR crawl",
    );

    // Cycle 7: policy change forces a full crawl even on a targeted wake.
    now += 1_000;
    requests.length = 0;
    policy = { ...policy, batch: { ...policy.batch, maxSize: 4 } };
    await runner.cycle(false, counts(), undefined, {
      subjectNumbers: [2],
      hasAmbiguousEvent: false,
      fullPoll: false,
    });
    assert.ok(
      requests.some((req) => req.includes("/pulls?state=open")),
      "policy change must force a full open-PR crawl",
    );
  } finally {
    flight.close();
    await repository.close();
  }
});

test("QueueRunner accepts #178 same-actor synchronize in same or separate wake windows and explicit SHA", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "queue-178-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const repositoryId = 53;
  const head = "a".repeat(40);
  const head2 = "b".repeat(40);
  const head3 = "c".repeat(40);
  const commentCreatedAt = "2026-12-08T16:01:28Z";
  const commentAtMs = Date.parse(commentCreatedAt);
  const syncAtMs = Date.parse("2026-12-08T16:01:31Z");
  const now = commentAtMs;
  const prHeads = new Map([
    [1, head],
    [2, head2],
    [3, head3],
  ]);
  const api = new QueueGitHubPoller({
    appId: "90",
    installationId: "93",
    privateKey,
    now: () => now,
    fetch: async (target) => {
      const url = new URL(String(target));
      if (url.pathname.endsWith("/access_tokens")) {
        return Response.json(
          {
            token: "inst-tok",
            permissions: { metadata: "read", contents: "read", pull_requests: "read" },
            expires_at: new Date(now + 3_600_000).toISOString(),
          },
          { status: 201 },
        );
      }
      if (url.pathname === `/repositories/${repositoryId}`) {
        return Response.json(
          { id: repositoryId, owner: { login: "fixture" }, name: "sample" },
          { status: 200 },
        );
      }
      const prMatch = url.pathname.match(/\/repos\/fixture\/sample\/pulls\/(\d+)$/);
      if (prMatch) {
        const prNumber = Number(prMatch[1]);
        const headSha = prHeads.get(prNumber);
        return Response.json(
          {
            number: prNumber,
            state: "open",
            draft: false,
            mergeable: true,
            mergeable_state: "clean",
            head: { sha: headSha },
            base: { ref: "main", sha: "0".repeat(40), repo: { id: repositoryId } },
            merged_at: null,
            merge_commit_sha: null,
            labels: [],
          },
          { status: 200 },
        );
      }
      if (url.pathname.endsWith("/collaborators/maintainer/permission")) {
        return new Response(
          JSON.stringify({ permission: "write", user: { id: 30003, login: "maintainer" } }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    },
  });
  const repository = await openQueueRepository(join(root, "queue.db"));
  const flight = createQueueFlightRecorder({
    directory: join(root, "logs"),
    maxFileBytes: 1024 ** 2,
    maxFiles: 3,
    maxTotalBytes: 3 * 1024 ** 2,
    now: () => new Date(now),
  });
  const ledger = new QueueCommandLedger();
  const runner = makeTestQueueRunner({
    owner: "fixture",
    name: "sample",
    repositoryId,
    targetRef: "main",
    api,
    repository,
    mirror: await QueueGitMirror.open(root, repositoryId),
    flight,
    mirrorTransport: async () => {
      throw new Error("the mirror is not part of this test");
    },
    recentClosedMs: 600_000,
    now: () => now,
    queuePolicy: { resolve: async () => ({ ...defaultGromConfig.queue, enabled: true }) },
    commands: ledger,
  });

  try {
    let seq = 0;
    const nextId = () => `d-${++seq}`;
    const clock = { now: commentAtMs };
    const consumer = new QueueDeliveryConsumer({
      repository,
      repositoryIds: [String(repositoryId)],
      debounceMs: 1_000,
      maxDebounceMs: 10_000,
      webhookGapMs: 60_000,
      now: () => clock.now,
    });
    const recordWebhook = (
      eventName: "issue_comment" | "pull_request",
      payload: Record<string, unknown>,
      receivedAtMs: number,
    ) => {
      const body = JSON.stringify({
        installation: { id: 10 },
        repository: { id: repositoryId },
        ...payload,
      });
      return recordQueueWebhookDelivery({
        repository,
        deliveryId: `gh-${seq + 1}`,
        eventName,
        payload: JSON.parse(body),
        rawBody: Buffer.from(body),
        receivedAtMs,
        nextId,
      });
    };

    // Case A: PR 1 — same wake window: comment at 16:01:28Z, same-actor synchronize at 16:01:31Z.
    recordWebhook(
      "issue_comment",
      {
        action: "created",
        issue: { number: 1, pull_request: {} },
        comment: {
          id: 501,
          body: "/grom queue",
          created_at: commentCreatedAt,
          user: { id: 30003, login: "maintainer", type: "User" },
        },
      },
      commentAtMs,
    );
    consumer.poll();
    clock.now = syncAtMs;
    recordWebhook(
      "pull_request",
      {
        action: "synchronize",
        number: 1,
        pull_request: { number: 1, head: { sha: head } },
        sender: { id: 30003 },
      },
      syncAtMs,
    );
    consumer.poll();
    clock.now = syncAtMs + 1_000;
    const [wake1] = consumer.takeDue();
    assert.ok(wake1);
    const res1 = await runner.applyCommands(wake1.commands);
    assert.deepEqual(res1.settlements.get(wake1.commands[0]?.deliveryId ?? ""), {
      disposition: "processed",
      reasonCode: "command_authorized",
      headSha: head,
    });
    consumer.settle(wake1, res1.settlements, res1.deferred);

    // Case B: PR 2 — separate wake windows: synchronize arrives first, then comment.
    clock.now = syncAtMs;
    recordWebhook(
      "pull_request",
      {
        action: "synchronize",
        number: 2,
        pull_request: { number: 2, head: { sha: head2 } },
        sender: { id: 30003 },
      },
      syncAtMs,
    );
    consumer.poll();
    clock.now = syncAtMs + 1_000;
    const [syncWake] = consumer.takeDue();
    assert.ok(syncWake);
    consumer.settle(syncWake);

    recordWebhook(
      "issue_comment",
      {
        action: "created",
        issue: { number: 2, pull_request: {} },
        comment: {
          id: 502,
          body: "/grom queue",
          created_at: commentCreatedAt,
          user: { id: 30003, login: "maintainer", type: "User" },
        },
      },
      syncAtMs + 2_000,
    );
    consumer.poll();
    clock.now = syncAtMs + 3_000;
    const [wake2] = consumer.takeDue();
    assert.ok(wake2);
    const res2 = await runner.applyCommands(wake2.commands);
    assert.deepEqual(res2.settlements.get(wake2.commands[0]?.deliveryId ?? ""), {
      disposition: "processed",
      reasonCode: "command_authorized",
      headSha: head2,
    });
    consumer.settle(wake2, res2.settlements, res2.deferred);

    // Case C: PR 3 — explicit `/grom queue <sha>` with empty head history.
    recordWebhook(
      "issue_comment",
      {
        action: "created",
        issue: { number: 3, pull_request: {} },
        comment: {
          id: 503,
          body: `/grom queue ${head3}`,
          created_at: commentCreatedAt,
          user: { id: 30003, login: "maintainer", type: "User" },
        },
      },
      syncAtMs + 4_000,
    );
    consumer.poll();
    clock.now = syncAtMs + 5_000;
    const [wake3] = consumer.takeDue();
    assert.ok(wake3);
    const res3 = await runner.applyCommands(wake3.commands);
    assert.deepEqual(res3.settlements.get(wake3.commands[0]?.deliveryId ?? ""), {
      disposition: "processed",
      reasonCode: "command_authorized",
      headSha: head3,
    });
    consumer.settle(wake3, res3.settlements, res3.deferred);
  } finally {
    flight.close();
    await repository.close();
  }
});

test("QueueRunner propagates repository poller.maxPages and records grouped httpErrors in poll_cycles", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "grom-runner-diag-"));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const repository = await openQueueRepository(join(dir, "queue.sqlite"));
  const flight = createQueueFlightRecorder({
    directory: join(dir, "logs"),
    maxFileBytes: 1024 * 1024,
    maxFiles: 2,
    maxTotalBytes: 2 * 1024 * 1024,
  });
  const clock = { now: 1_700_000_000_000 };
  const recordedMaxPages: number[] = [];
  const recordedCycles: Array<{
    detail: Readonly<Record<string, unknown>> | null;
    httpErr: number;
  }> = [];
  const originalRecordPollCycle = repository.recordPollCycle.bind(repository);
  repository.recordPollCycle = (cycle) => {
    recordedCycles.push({ detail: cycle.detail, httpErr: cycle.httpErr });
    return originalRecordPollCycle(cycle);
  };

  try {
    const api = {
      pauseUntilMs: 0,
      pollIntervalMs: 0,
      pruneCache() {},
      setMaxPages(maxPages: number) {
        recordedMaxPages.push(maxPages);
      },
      async get(path: string) {
        if (path.endsWith("/branches/main")) {
          return {
            status: 200,
            headers: new Headers(),
            body: { commit: { sha: "a".repeat(40) } },
          };
        }
        return { status: 404, headers: new Headers(), body: null };
      },
      async pages() {
        return { items: [], complete: true };
      },
    };
    const mirror = {
      async fetch() {
        return { status: "fetched" };
      },
      async sweepPullPins() {},
    };
    const runner = new QueueRunner({
      repositoryId: 20002,
      owner: "acme",
      name: "grom",
      targetRef: "main",
      repository,
      flight,
      api: api as never,
      mirror: mirror as never,
      mirrorTransport: async () => ({ remote: "https://example.invalid/repo.git" }),
      recentClosedMs: 60_000,
      now: () => clock.now,
      modes: {
        shadow: new ShadowQueueRunner({
          repositoryId: 20002,
          targetRef: "main",
          repository,
          flight,
          mirror: mirror as never,
          now: () => clock.now,
        }),
      },
      queuePolicy: {
        async resolve() {
          return {
            ...defaultGromConfig.queue,
            enabled: true,
            mode: "shadow",
            poller: { maxPages: 7 },
          };
        },
      },
    });

    const counts = {
      http200: 1,
      http304: 0,
      httpErr: 3,
      httpErrors: [
        { endpoint: "/repos/acme/grom/branches/main", status: 502 },
        { endpoint: "/repos/acme/grom/branches/main", status: 502 },
        { endpoint: "/repos/acme/grom/pulls/9", status: null, code: "timeout" },
      ],
    };
    await runner.cycle(false, counts);
    assert.deepEqual(recordedMaxPages, [7]);
    assert.equal(recordedCycles.length, 1);
    assert.equal(recordedCycles[0]?.httpErr, 3);
    assert.deepEqual(recordedCycles[0]?.detail?.httpErrors, [
      { endpoint: "/repos/acme/grom/branches/main", status: 502, count: 2 },
      { endpoint: "/repos/acme/grom/pulls/9", status: null, code: "timeout", count: 1 },
    ]);
  } finally {
    flight.close();
    await repository.close();
  }
});
