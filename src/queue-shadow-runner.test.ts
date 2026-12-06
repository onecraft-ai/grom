import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { execFileAsync, git, gitEnvironment } from "./git-process.js";
import { defaultGromConfig } from "./grom-config.js";
import { loadQueueConfig } from "./queue-config.js";
import { createQueueFlightRecorder } from "./queue-flight-recorder.js";
import { QueueGitHubPoller } from "./queue-github-poller.js";
import { QueueGitMirror } from "./queue-git-mirror.js";
import type { QueueLander, QueueLandingRequest } from "./queue-landing.js";
import { QueueCheckRunSync, QueueCommandLedger, type QueuePolicy } from "./queue-runtime-policy.js";
import { QueueShadowRunner } from "./queue-shadow-runner.js";
import { queueItemId, verifyQueueReplay } from "./queue-state-machine.js";
import { buildQueueReport } from "./storage/queue-report-storage.js";
import { openQueueRepository } from "./storage/queue-sqlite-repository.js";

test("configuration requires shadow and durable paths", () => {
  const root = tmpdir();
  const env = {
    GROM_QUEUE_MODE: "shadow",
    GROM_QUEUE_REPO_OWNER: "fixture",
    GROM_QUEUE_REPO_NAME: "sample",
    GROM_QUEUE_GITHUB_APP_ID: "2",
    GROM_QUEUE_GITHUB_INSTALLATION_ID: "3",
    GROM_QUEUE_GITHUB_APP_PRIVATE_KEY_PATH: join(root, "queue.pem"),
    GROM_HOST_STATE_PATH: root,
  };
  assert.deepEqual(loadQueueConfig(env), {
    mode: "shadow",
    owner: "fixture",
    name: "sample",
    appId: "2",
    installationId: "3",
    privateKeyPath: join(root, "queue.pem"),
    statePath: root,
    mirrorDirectory: join(root, "queue", "mirrors"),
    pollIntervalMs: 60_000,
    reconcileIntervalMs: 600_000,
    webhookDebounceMs: 5_000,
    webhookMaxDebounceMs: 30_000,
    webhookGapMs: 900_000,
  });
  assert.throws(() => loadQueueConfig({ ...env, GROM_QUEUE_MODE: "active" }), /must be shadow/u);
  assert.throws(() => loadQueueConfig({ ...env, GROM_HOST_STATE_PATH: "relative" }), /absolute/u);
});

test("configuration shares the GROM GitHub App and keeps Queue overrides for the pilot", () => {
  const root = tmpdir();
  const product = {
    GROM_QUEUE_MODE: "shadow",
    GROM_QUEUE_REPO_OWNER: "fixture",
    GROM_QUEUE_REPO_NAME: "sample",
    GROM_GITHUB_APP_ID: "7",
    GROM_GITHUB_INSTALLATION_ID: "8",
    GROM_GITHUB_APP_PRIVATE_KEY_PATH: join(root, "grom.pem"),
    GROM_HOST_STATE_PATH: root,
  };
  const shared = loadQueueConfig(product);
  assert.equal(shared.appId, "7");
  assert.equal(shared.installationId, "8");
  assert.equal(shared.privateKeyPath, join(root, "grom.pem"));

  const sameApp = loadQueueConfig({ ...product, GROM_QUEUE_GITHUB_APP_ID: "7" });
  assert.equal(sameApp.appId, "7");

  const pilot = loadQueueConfig({
    ...product,
    GROM_QUEUE_GITHUB_APP_ID: "2",
    GROM_QUEUE_GITHUB_INSTALLATION_ID: "3",
    GROM_QUEUE_GITHUB_APP_PRIVATE_KEY_PATH: join(root, "queue.pem"),
  });
  assert.deepEqual(
    [pilot.appId, pilot.installationId, pilot.privateKeyPath],
    ["2", "3", join(root, "queue.pem")],
  );

  assert.throws(
    () => loadQueueConfig({ ...product, GROM_GITHUB_APP_ID: undefined }),
    /missing GROM_GITHUB_APP_ID/u,
  );
  assert.throws(
    () => loadQueueConfig({ ...product, GROM_QUEUE_GITHUB_INSTALLATION_ID: "0" }),
    /GROM_QUEUE_GITHUB_INSTALLATION_ID/u,
  );
  assert.throws(
    () => loadQueueConfig({ ...product, GROM_GITHUB_APP_PRIVATE_KEY_PATH: "relative.pem" }),
    /GROM_GITHUB_APP_PRIVATE_KEY_PATH must be an absolute path/u,
  );
});

test("queue serve exits nonzero for invalid mode", () => {
  const cli = fileURLToPath(new URL("./cli.js", import.meta.url));
  const result = spawnSync(process.execPath, [cli, "queue", "serve"], {
    encoding: "utf8",
    env: { ...process.env, GROM_QUEUE_MODE: "active" },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /GROM_QUEUE_MODE must be shadow/u);
});

test("queue serve drains an in-flight request and releases the writer lock on SIGTERM", {
  timeout: 10_000,
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "queue-shadow-shutdown-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const cli = fileURLToPath(new URL("./cli.js", import.meta.url));
  const keyPath = join(root, "queue.pem");
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  await writeFile(keyPath, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  const preloader = String.raw`
    globalThis.fetch = async (target, init) => {
      if (!String(target).endsWith("/access_tokens") || init.method !== "POST") {
        throw new Error("unexpected request");
      }
      process.stdout.write("token pending\n");
      const keepAlive = setInterval(() => {}, 1000);
      try {
        await new Promise((resolve) => init.signal.addEventListener("abort", resolve, { once: true }));
        init.signal.throwIfAborted();
      } finally {
        clearInterval(keepAlive);
      }
    };
  `;
  const child = spawn(
    process.execPath,
    ["--import", `data:text/javascript,${encodeURIComponent(preloader)}`, cli, "queue", "serve"],
    {
      env: {
        ...process.env,
        GROM_QUEUE_MODE: "shadow",
        GROM_QUEUE_GITHUB_APP_ID: "2",
        GROM_GITHUB_APP_ID: "1",
        GROM_QUEUE_GITHUB_INSTALLATION_ID: "3",
        GROM_QUEUE_GITHUB_APP_PRIVATE_KEY_PATH: keyPath,
        GROM_HOST_STATE_PATH: root,
        GROM_QUEUE_REPO_OWNER: "fixture",
        GROM_QUEUE_REPO_NAME: "sample",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  });
  let stdout = "";
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk;
    if (stdout.includes("token pending")) child.kill("SIGTERM");
  });
  const [code, signal] = await once(child, "close");
  assert.match(stdout, /token pending/u, stderr);
  assert.equal(signal, null);
  assert.equal(code, 0, stderr);
  const reopened = await openQueueRepository(join(root, "queue", "grom-queue.sqlite"));
  await reopened.close();
});

test("shadow cycles capture exact CI and API squash landings and assemble real B=1 and B=3 trees", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "queue-shadow-"));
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
  t.after(() => rm(root, { force: true, recursive: true }));
  await mkdir(work);
  await gitWork("init", "--initial-branch=main");
  await writeFile(join(work, "shared.txt"), "base\n");
  await gitWork("add", ".");
  await gitWork("commit", "-m", "base");
  const base = await gitWork("rev-parse", "HEAD");
  const heads = new Map<number, string>();
  for (const [number, file] of [
    [1, "shared.txt"],
    [2, "other.txt"],
    [3, "shared.txt"],
  ] as const) {
    await gitWork("switch", "-c", `pull-${number}`, base);
    await writeFile(join(work, file), `pull ${number}\n`);
    await gitWork("add", ".");
    await gitWork("commit", "-m", `pull ${number}`);
    heads.set(number, await gitWork("rev-parse", "HEAD"));
  }
  await gitWork("switch", "main");
  await gitWork("merge", "--squash", "pull-1");
  await gitWork("commit", "-m", "squashed");
  const landed = await gitWork("rev-parse", "HEAD");
  assert.notEqual(landed, heads.get(1));
  assert.equal(await gitWork("rev-parse", "HEAD^"), base);
  await gitWork("clone", "--bare", ".", remote);

  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  let now = Date.parse("2026-03-01T10:00:00Z");
  const stamp = new Date(now - 6_000).toISOString();
  const started = new Date(now - 20_000).toISOString();
  let firstLanded = false;
  let thirdRetargeted = false;
  let thirdClosed = false;
  let paginated = false;
  let secondBehind = false;
  let secondCompletedAt = stamp;
  let closedUpdatedAt: string | null = null;
  let closedListFailed = false;
  let closedDetailsFailed = false;
  const requests: string[] = [];
  const nonGets: string[] = [];
  const violations: string[] = [];
  const tokenBodies: RequestInit["body"][] = [];
  const counts = { http200: 0, http304: 0, httpErr: 0 };
  const repositoryId = 51;
  const repoPath = "/repos/fixture/sample";
  const tokenPath = "/app/installations/91/access_tokens";
  const scope = {
    metadata: "read",
    contents: "read",
    pull_requests: "read",
    checks: "read",
    statuses: "read",
    actions: "read",
  };
  const conditional =
    (respond: typeof fetch): typeof fetch =>
    async (target, init) => {
      const response = await respond(target, init);
      if (response.status !== 200) return response;
      const body = await response.text();
      const headers = response.headers;
      const etag = `"${createHash("sha256")
        .update(body)
        .update(headers.get("link") ?? "")
        .digest("hex")}"`;
      if (new Headers(init?.headers).get("if-none-match") === etag) {
        return new Response(null, { status: 304, headers: { etag } });
      }
      headers.set("etag", etag);
      return new Response(body, { headers });
    };
  const api = new QueueGitHubPoller({
    appId: "90",
    installationId: "91",
    privateKey,
    now: () => now,
    onResponse: (status) => {
      if (status === 200) counts.http200++;
      if (status === 304) counts.http304++;
      if (status >= 400) counts.httpErr++;
    },
    fetch: conditional(async (target, init) => {
      const url = new URL(String(target));
      const request = `${init?.method} ${url.pathname}`;
      requests.push(request);
      if (init?.method !== "GET") nonGets.push(request);
      if (url.origin !== "https://api.github.com") violations.push(url.href);
      if (url.pathname === tokenPath) {
        if (init?.method !== "POST") violations.push(request);
        tokenBodies.push(init?.body);
        return Response.json(
          {
            token: "fixture-token",
            permissions: scope,
            expires_at: new Date(now + 3_600_000).toISOString(),
          },
          { status: 201 },
        );
      }
      if (init?.method !== "GET" || !url.pathname.startsWith(`${repoPath}/`)) {
        violations.push(request);
        return Response.json({}, { status: 400 });
      }
      const path = url.pathname.slice(repoPath.length);
      if (path.startsWith("/git/")) {
        // The Git refs endpoint pins clients to a five-minute interval.
        violations.push(request);
        return Response.json({}, { status: 400, headers: { "x-poll-interval": "300" } });
      }
      if (path === "/rules/branches/main") {
        return Response.json([
          {
            type: "required_status_checks",
            parameters: {
              required_status_checks: [{ context: "build", integration_id: 7 }],
            },
          },
          { type: "pull_request", parameters: { required_approving_review_count: 1 } },
        ]);
      }
      if (path === "/branches/main") {
        return Response.json({
          commit: { sha: firstLanded ? landed : base },
          protection: {
            enabled: false,
            required_status_checks: { contexts: [], checks: [] },
          },
        });
      }
      if (path === "/pulls") {
        if (url.searchParams.get("state") === "closed") {
          if (closedListFailed) return Response.json({}, { status: 500 });
          if (closedUpdatedAt !== null) {
            return Response.json([{ number: 104, updated_at: closedUpdatedAt }]);
          }
          if (url.searchParams.get("page") === "2") {
            return Response.json([
              { number: 104, updated_at: stamp },
              { number: 105, updated_at: new Date(Date.parse(stamp) - 600_000).toISOString() },
            ]);
          }
          return Response.json(
            Array.from({ length: 100 }, (_, index) => ({ number: index + 4, updated_at: stamp })),
            { headers: { link: `<${url.href}&page=2>; rel="next"` } },
          );
        }
        if (url.searchParams.has("page")) return Response.json({}, { status: 500 });
        const numbers = [1, 2, 3].filter(
          (number) => !(number === 1 && firstLanded) && !(number === 3 && thirdRetargeted),
        );
        return Response.json(
          numbers.map((number) => ({ number, updated_at: stamp })),
          {
            headers: paginated ? { link: `<${url.href}&page=2>; rel="next"` } : {},
          },
        );
      }
      const pullNumber = path.match(/^\/pulls\/(\d+)$/u)?.[1];
      if (pullNumber) {
        const number = Number(pullNumber);
        if (number === 104 && closedDetailsFailed) return Response.json({}, { status: 500 });
        const merged = number === 4 || (number === 1 && firstLanded);
        const closed = merged || number >= 5 || (number === 3 && thirdClosed);
        return Response.json({
          number,
          state: closed ? "closed" : "open",
          draft: false,
          mergeable: !closed,
          mergeable_state: closed
            ? "unknown"
            : number === 2 && (secondBehind || firstLanded)
              ? "behind"
              : "clean",
          head: { sha: heads.get(closed && number >= 4 ? 1 : number) },
          base: {
            ref: number === 3 && thirdRetargeted ? "release" : "main",
            sha: base,
            repo: { id: repositoryId },
          },
          merged_at: merged ? stamp : null,
          merge_commit_sha: merged ? landed : null,
        });
      }
      const reviewNumber = path.match(/^\/pulls\/(\d+)\/reviews$/u)?.[1];
      if (reviewNumber)
        return Response.json([
          {
            id: 8,
            user: { id: 11, login: "reviewer" },
            state: "APPROVED",
            commit_id: heads.get(Number(reviewNumber)),
          },
        ]);
      if (path === "/collaborators/reviewer/permission") {
        return Response.json({ user: { id: 11 }, permission: "write" });
      }
      const oid = path.match(/^\/commits\/([0-9a-f]{40})\/check-runs$/u)?.[1];
      if (oid)
        return Response.json({
          check_runs: [
            {
              id: 8,
              head_sha: oid,
              name: "build",
              app: { id: 7 },
              status: "completed",
              conclusion: "success",
              started_at: started,
              completed_at: oid === heads.get(2) ? secondCompletedAt : stamp,
            },
          ],
        });
      if (/^\/commits\/[0-9a-f]{40}\/statuses$/u.test(path)) return Response.json([]);
      if (path === "/actions/runs")
        return Response.json({
          workflow_runs:
            url.searchParams.get("head_sha") === heads.get(2)
              ? [
                  {
                    id: 21,
                    run_attempt: 1,
                    name: "Build",
                    event: "pull_request",
                    head_sha: heads.get(2),
                    run_started_at: started,
                    status: "completed",
                    conclusion: "success",
                  },
                ]
              : [],
        });
      if (path === "/actions/runs/21/attempts/1/jobs") {
        return Response.json({ jobs: [{ completed_at: stamp }] });
      }
      violations.push(request);
      return Response.json({}, { status: 400 });
    }),
  });
  const database = join(root, "queue.sqlite");
  const repository = await openQueueRepository(database);
  const logs = join(root, "logs");
  const flight = createQueueFlightRecorder({
    directory: logs,
    maxFileBytes: 1024 ** 2,
    maxFiles: 3,
    maxTotalBytes: 3 * 1024 ** 2,
  });
  try {
    const mirror = await QueueGitMirror.open(root, repositoryId);
    const newRunner = () =>
      new QueueShadowRunner({
        owner: "fixture",
        name: "sample",
        repositoryId,
        targetRef: "main",
        api,
        repository,
        mirror,
        flight,
        mirrorTransport: async () => ({ remote }),
        recentClosedMs: 600_000,
        reconciledFromMs: repository.lastCompleteReconcile(String(repositoryId), "main"),
        now: () => now,
      });
    const runner = newRunner();
    await runner.cycle(true, counts);
    const snapshot = repository.loadSnapshot();
    const batches = [...snapshot.batches.values()];
    assert.equal(
      batches.filter((batch) => batch.scenarioId === "b1" && batch.state === "built").length,
      3,
    );
    const combined = batches.find((batch) => batch.scenarioId === "b3");
    assert.equal(combined?.state, "conflicted");
    assert.deepEqual(
      combined.members.map(({ stepOutcome }) => stepOutcome),
      ["clean", "clean", "conflict"],
    );
    assert.ok(batches.every((batch) => batch.simulated && batch.finishedAtMs !== null));
    const report = buildQueueReport({ databasePath: database, since: "1h", asOfMs: now + 1 });
    assert.equal(report.observed.coverage.last_full_reconcile_at, new Date(now).toISOString());
    assert.deepEqual(report.observed.assembly.by_scenario, [
      { key: "b1", count: 3 },
      { key: "b3", count: 1 },
    ]);
    assert.equal(report.observed.assembly.clean, 3);
    assert.equal(report.observed.assembly.conflicts, 1);
    assert.equal(report.observed.assembly.ort_duration_ms.n, 6);
    const nextWindow = buildQueueReport({
      databasePath: database,
      since: "1h",
      asOfMs: now + 3_600_001,
    });
    assert.equal(nextWindow.scenario.assumption_set.worst_case.ort_conflict_rate, 1);
    assert.equal(snapshot.items.get(queueItemId(String(repositoryId), 1, 1))?.state, "queued");
    assert.match(
      await git(mirror.path, ["rev-parse", "refs/grom-queue/base/main"]),
      new RegExp(base, "u"),
    );
    assert.equal(await git(mirror.path, ["for-each-ref", "refs/grom-queue/batch"]), "");
    assert.ok(
      repository
        .listEvents()
        .some(
          ({ event }) =>
            event.kind === "batch_conflicted" &&
            event.payload.steps?.[2]?.conflictPaths?.includes("shared.txt"),
        ),
    );
    const db = new Database(database, { readonly: true });
    try {
      assert.deepEqual(db.prepare("SELECT scope, outcome, partial FROM poll_cycles").all(), [
        { scope: "reconcile", outcome: "ok", partial: 0 },
      ]);
      assert.deepEqual(
        db
          .prepare(
            `SELECT json_extract(detail_json, '$.barrier_reason') AS reasons,
                  json_extract(detail_json, '$.lanes') AS lanes FROM poll_cycles`,
          )
          .get(),
        { reasons: "[]", lanes: '[{"key":"/","barrier":false,"members":[1,2,3]}]' },
      );
      assert.deepEqual(
        db.prepare("SELECT pr_number FROM pr_snapshots WHERE pr_number >= 104").all(),
        [{ pr_number: 104 }],
      );
      assert.deepEqual(
        db
          .prepare(
            "SELECT workflow_run_id, run_attempt, completed_at_ms FROM ci_observations WHERE workflow_run_id IS NOT NULL",
          )
          .all(),
        [{ workflow_run_id: 21, run_attempt: 1, completed_at_ms: Date.parse(stamp) }],
      );
      assert.deepEqual(
        db
          .prepare(
            "SELECT pr_number, merge_commit_sha FROM pr_snapshots WHERE merged_at_ms IS NOT NULL",
          )
          .all(),
        [{ pr_number: 4, merge_commit_sha: landed }],
      );

      const totals = () =>
        db
          .prepare(
            `SELECT (SELECT count(*) FROM ci_observations) AS ci,
                (SELECT count(*) FROM pr_snapshots) AS snapshots,
                (SELECT count(*) FROM queue_events) AS events`,
          )
          .get() as { ci: number; snapshots: number; events: number };
      const initial = totals();
      await runner.cycle(false, counts);
      assert.deepEqual(totals(), initial);
      const firstSeen = now;
      now += 60_000;
      const before = { ...counts };
      await runner.cycle(false, counts);
      assert.equal(counts.http200, before.http200);
      assert.ok(counts.http304 > before.http304);
      assert.deepEqual(totals(), initial);
      assert.equal(db.prepare("SELECT count(*) FROM poll_cycles").pluck().get(), 3);
      for (const [table, filter] of [
        ["pr_snapshots", "pr_number = 2"],
        ["ci_observations", "check_run_id = 8 AND sha = ?"],
      ] as const) {
        const times = db.prepare(
          `SELECT observed_at_ms, last_seen_at_ms FROM ${table} WHERE ${filter}`,
        );
        assert.deepEqual(times.get(...(table === "ci_observations" ? [heads.get(2)] : [])), {
          observed_at_ms: firstSeen,
          last_seen_at_ms: now,
        });
      }

      secondBehind = true;
      secondCompletedAt = new Date(Date.parse(stamp) + 1_000).toISOString();
      now += 60_000;
      await runner.cycle(false, counts);
      assert.deepEqual(totals(), {
        ci: initial.ci + 1,
        snapshots: initial.snapshots + 1,
        events: initial.events + 1,
      });

      secondBehind = false;
      secondCompletedAt = stamp;
      now += 60_000;
      await runner.cycle(false, counts);
      assert.deepEqual(totals(), {
        ci: initial.ci + 1,
        snapshots: initial.snapshots + 1,
        events: initial.events + 2,
      });
    } finally {
      db.close();
    }

    firstLanded = true;
    thirdRetargeted = true;
    now += 60_000;
    const requestCount = requests.length;
    await runner.cycle(true, counts);
    assert.ok(!requests.slice(requestCount).includes(`GET ${repoPath}/pulls/4`));
    assert.equal(
      repository.loadSnapshot().items.get(queueItemId(String(repositoryId), 1, 1))?.state,
      "landed",
    );
    const afterRetarget = repository.loadSnapshot();
    assert.equal(
      afterRetarget.items.get(queueItemId(String(repositoryId), 3, 1))?.state,
      "superseded",
    );
    assert.equal(
      afterRetarget.items.get(queueItemId(String(repositoryId), 3, 2))?.baseRef,
      "release",
    );
    const behindBatch = [...afterRetarget.batches.values()].find(
      (batch) => batch.baseSha === landed && batch.scenarioId === "b1" && batch.state === "built",
    );
    assert.deepEqual(
      behindBatch?.members.map(({ itemId }) => itemId),
      [queueItemId(String(repositoryId), 2, 1)],
    );

    thirdClosed = true;
    now += 60_000;
    await runner.cycle(false, counts);
    assert.equal(
      repository.loadSnapshot().items.get(queueItemId(String(repositoryId), 3, 2))?.state,
      "withdrawn",
    );

    paginated = true;
    now += 60_000;
    await runner.cycle(false, counts);
    const dbAfterGap = new Database(database, { readonly: true });
    try {
      assert.deepEqual(
        dbAfterGap
          .prepare("SELECT outcome, partial FROM poll_cycles ORDER BY started_at_ms DESC LIMIT 4")
          .all()
          .reverse(),
        [
          { outcome: "ok", partial: 0 },
          { outcome: "ok", partial: 0 },
          { outcome: "ok", partial: 0 },
          { outcome: "partial", partial: 1 },
        ],
      );
      assert.deepEqual(
        dbAfterGap
          .prepare(
            "SELECT DISTINCT readiness, readiness_reason FROM pr_snapshots WHERE observed_at_ms = ?",
          )
          .all(now),
        [{ readiness: "unknown", readiness_reason: "coverage_partial" }],
      );
    } finally {
      dbAfterGap.close();
    }

    now += 60_000;
    closedUpdatedAt = new Date(now - 1_000).toISOString();
    await runner.cycle(true, counts);
    const watermark = now;
    assert.equal(repository.lastCompleteReconcile(String(repositoryId), "main"), watermark);

    // The overlap survives restarting the runner even when the open list is still incomplete.
    now += 60_000;
    const restarted = newRunner();
    let before = requests.length;
    await restarted.cycle(true, counts);
    assert.ok(requests.slice(before).includes(`GET ${repoPath}/pulls/104`));
    const nextWatermark = now;
    assert.equal(repository.lastCompleteReconcile(String(repositoryId), "main"), nextWatermark);

    now += 60_000;
    before = requests.length;
    await restarted.cycle(true, counts);
    assert.ok(!requests.slice(before).includes(`GET ${repoPath}/pulls/104`));
    assert.equal(repository.lastCompleteReconcile(String(repositoryId), "main"), now);

    const lastWatermark = now;
    now += 60_000;
    closedListFailed = true;
    await restarted.cycle(true, counts);
    assert.equal(repository.lastCompleteReconcile(String(repositoryId), "main"), lastWatermark);
    const cycles = new Database(database, { readonly: true });
    try {
      assert.deepEqual(
        cycles
          .prepare(
            `SELECT partial, json_extract(detail_json, '$.closedPrsComplete') AS closed_complete,
                  json_extract(detail_json, '$.coverageGaps') AS gaps
           FROM poll_cycles WHERE started_at_ms IN (?, ?) ORDER BY started_at_ms`,
          )
          .all(watermark, now),
        [
          { partial: 1, closed_complete: 1, gaps: '["open_prs"]' },
          { partial: 1, closed_complete: 0, gaps: '["open_prs","closed_prs"]' },
        ],
      );
    } finally {
      cycles.close();
    }
    closedListFailed = false;
    closedDetailsFailed = true;
    closedUpdatedAt = new Date(now).toISOString();
    now += 60_000;
    await restarted.cycle(true, counts);
    assert.equal(repository.lastCompleteReconcile(String(repositoryId), "main"), lastWatermark);
    assert.deepEqual(verifyQueueReplay(repository).mismatches, []);
    assert.ok(repository.listEvents().every(({ event }) => event.simulated));
    assert.deepEqual(violations, []);
    assert.deepEqual(nonGets, [`POST ${tokenPath}`]);
    assert.deepEqual(
      tokenBodies.map((body) => JSON.parse(String(body))),
      [{ permissions: scope }],
    );
    assert.ok(requests.filter((entry) => entry.startsWith("GET /repos")).length > 1);
  } finally {
    flight.close();
    await repository.close();
  }
  const lines = (await readFile(join(logs, "grom-queue.jsonl"), "utf8")).trim().split("\n");
  assert.ok(lines.length > 10);
  assert.ok(lines.every((line) => /"simulated":true/u.test(line)));
  assert.match(lines.join("\n"), /"kind":"pr_closed"/u);
});

test("shadow cycles read the base tip from the branch endpoint and record barrier reasons", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "queue-shadow-barrier-"));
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
  await mkdir(work, { recursive: true });
  await gitWork("init", "--initial-branch=main");
  await gitWork("commit", "--allow-empty", "-m", "base");
  const base = await gitWork("rev-parse", "HEAD");
  const heads = new Map<number, string>();
  for (const [number, files] of [
    [1, ["src/feature.ts"]],
    [2, ["src/other.ts", "config.json"]],
  ] as const) {
    await gitWork("switch", "-c", `pull-${number}`, base);
    // Switching branches removes the now-empty src directory left by the previous pull.
    await mkdir(join(work, "src"), { recursive: true });
    for (const file of files) await writeFile(join(work, file), `pull ${number}\n`);
    await gitWork("add", ".");
    await gitWork("commit", "-m", `pull ${number}`);
    heads.set(number, await gitWork("rev-parse", "HEAD"));
  }
  await gitWork("switch", "main");
  await gitWork("clone", "--bare", ".", remote);

  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const now = Date.parse("2026-03-01T10:00:00Z");
  const repositoryId = 52;
  const repoPath = "/repos/fixture/sample";
  const requests: string[] = [];
  const api = new QueueGitHubPoller({
    appId: "90",
    installationId: "92",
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
      if (path.startsWith("/git/")) {
        return Response.json({}, { status: 400, headers: { "x-poll-interval": "300" } });
      }
      // GitHub takes the branch name as one encoded path segment.
      if (path === "/rules/branches/release%2Fstable") return Response.json([]);
      if (path === "/branches/release%2Fstable") {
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
          head: { sha: heads.get(number) },
          base: { ref: "release/stable", sha: base, repo: { id: repositoryId } },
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
  try {
    const runner = new QueueShadowRunner({
      owner: "fixture",
      name: "sample",
      repositoryId,
      targetRef: "release/stable",
      api,
      repository,
      mirror: await QueueGitMirror.open(root, repositoryId),
      flight,
      mirrorTransport: async () => ({ remote }),
      recentClosedMs: 600_000,
      now: () => now,
    });
    await runner.cycle(true, { http200: 0, http304: 0, httpErr: 0 });
    assert.ok(requests.includes(`GET ${repoPath}/branches/release%2Fstable`));
    assert.ok(!requests.some((request) => request.includes("/branches/release/stable")));
    assert.ok(!requests.some((request) => request.includes("/git/")));
    assert.equal(api.pollIntervalMs, 0);
    const db = new Database(database, { readonly: true });
    try {
      const row = db.prepare("SELECT outcome, detail_json FROM poll_cycles").get() as {
        outcome: string;
        detail_json: string;
      };
      assert.equal(row.outcome, "ok", row.detail_json);
      const detail = JSON.parse(row.detail_json);
      const reasons = [{ prNumber: 2, reason: "barrier_glob", matchedPath: "config.json" }];
      assert.deepEqual(detail.barrier_reason, reasons);
      assert.deepEqual(detail.lanes, [
        { key: "src", barrier: false, members: [1] },
        { key: "global", barrier: true, members: [2], barrier_reason: reasons },
      ]);
    } finally {
      db.close();
    }
  } finally {
    flight.close();
    await repository.close();
  }
});

test("exact-base queue policy gates opt-in and only an active policy publishes check runs", async (t) => {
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
    for (const { event } of repository.listEvents()) {
      if (event.kind !== "pr_observed") continue;
      const { prNumber, readiness: status, readinessReason } = event.payload;
      latest.set(prNumber, readinessReason === null ? status : `${status}:${readinessReason}`);
    }
    return Object.fromEntries(latest);
  };
  try {
    const runner = new QueueShadowRunner({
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
      "delivery-command": { disposition: "processed", reasonCode: "command_authorized" },
    });
    await runner.cycle(false, counts());
    assert.deepEqual(readiness(), { 1: "eligible", 2: "eligible" });
    assert.deepEqual(published, []);

    // Active mode with the check run enabled is the only configuration that publishes.
    policy = { ...enabled, mode: "active", checkRun: { enabled: true } };
    await runner.cycle(false, counts());
    assert.deepEqual(published, ["1:queued", "2:queued"]);

    // An unreadable policy fails closed: nothing is eligible and nothing is published.
    policy = new Error("unreadable policy");
    await runner.cycle(false, counts());
    const unknown = "unknown:coverage_partial";
    assert.deepEqual(readiness(), { 1: unknown, 2: unknown });
    assert.deepEqual(published, ["1:queued", "2:queued"]);
    // One resolution per cycle, plus a live re-resolution before each of the two writes.
    assert.deepEqual(resolvedBases, [base, base, base, base, base, base]);
    const prTwoReads = requests.filter((request) => request === `GET ${repoPath}/pulls/2`);
    // Cycles 1-4 each read PR 2; the commands read it twice; the write re-read it once.
    assert.equal(prTwoReads.length, 7);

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
    const runner = new QueueShadowRunner({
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

test("a fast-path candidate that is refused or out of attempts never stalls the next one", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "queue-shadow-fast-path-"));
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
  const repositoryId = 55;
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
      assert.ok(repository.resolveOutbox(id, status, now, base));
    }
  };
  try {
    const runner = new QueueShadowRunner({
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
