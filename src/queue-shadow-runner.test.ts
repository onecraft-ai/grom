import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { execFileAsync, git, gitEnvironment } from "./git-process.js";
import { createQueueFlightRecorder } from "./queue-flight-recorder.js";
import { QueueGitMirror } from "./queue-git-mirror.js";
import { QueueGitHubPoller } from "./queue-github-poller.js";
import { makeTestQueueRunner } from "./queue-runner-test-helper.js";
import { queueItemId } from "./queue-state-machine.js";
import { buildQueueReport } from "./storage/queue-report-storage.js";
import { openQueueRepository } from "./storage/queue-sqlite-repository.js";

test("shadow cycles follow selected heads through external squash landings and assemble real B=1 and B=3 trees", async (t) => {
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
  let paginated = false;
  let secondBehind = false;
  let optedIn = true;
  let transports = 0;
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
        if (url.searchParams.get("state") !== "open") violations.push(url.href);
        if (url.searchParams.has("page")) return Response.json({}, { status: 500 });
        const numbers = [1, 2, 3].filter(
          (number) => !(number === 1 && firstLanded) && !(number === 3 && thirdRetargeted),
        );
        return Response.json(
          [
            ...numbers.map((number) => ({
              number,
              labels: optedIn ? [{ name: "queue" }] : [],
              head: { sha: heads.get(number) },
              base: { ref: "main" },
            })),
            { number: 4, labels: [], head: { sha: landed }, base: { ref: "main" } },
          ],
          {
            headers: paginated ? { link: `<${url.href}&page=2>; rel="next"` } : {},
          },
        );
      }
      const pullNumber = path.match(/^\/pulls\/(\d+)$/u)?.[1];
      if (pullNumber) {
        const number = Number(pullNumber);
        if (number === 4) violations.push(request);
        const merged = number === 1 && firstLanded;
        return Response.json({
          number,
          state: merged ? "closed" : "open",
          draft: false,
          labels: optedIn ? [{ name: "queue" }] : [],
          mergeable: !merged,
          mergeable_state: merged
            ? "unknown"
            : number === 2 && (secondBehind || firstLanded)
              ? "behind"
              : "clean",
          head: { sha: heads.get(number) },
          base: {
            ref: number === 3 && thirdRetargeted ? "release" : "main",
            sha: base,
            repo: { id: repositoryId },
          },
          merged_at: merged ? stamp : null,
          merge_commit_sha: merged ? landed : "a".repeat(40),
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
      if (oid === "a".repeat(40)) violations.push(request);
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
              completed_at: stamp,
            },
          ],
        });
      if (/^\/commits\/[0-9a-f]{40}\/statuses$/u.test(path)) return Response.json([]);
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
      makeTestQueueRunner({
        owner: "fixture",
        name: "sample",
        repositoryId,
        targetRef: "main",
        api,
        repository,
        mirror,
        flight,
        mirrorTransport: async () => {
          transports++;
          return { remote };
        },
        landingLookbackMs: 600_000,
        now: () => now,
      });
    const runner = newRunner();
    await runner.cycle(true, counts);
    const snapshot = repository.loadSnapshot(String(repositoryId));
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
    assert.equal(report.observed.coverage.poll_cycles.complete, 1);
    assert.deepEqual(report.observed.assembly.by_scenario, [
      { key: "b1", count: 3 },
      { key: "b3", count: 1 },
    ]);
    assert.equal(report.observed.assembly.clean, 3);
    assert.equal(report.observed.assembly.conflicts, 1);
    assert.equal(report.observed.assembly.ort_duration_ms.n, 6);
    assert.equal(snapshot.items.get(queueItemId(String(repositoryId), 1, 1))?.state, "queued");
    assert.match(
      await git(mirror.path, ["rev-parse", "refs/grom-queue/base/main"]),
      new RegExp(base, "u"),
    );
    assert.equal(await git(mirror.path, ["for-each-ref", "refs/grom-queue/batch"]), "");
    assert.ok(
      repository
        .listEvents(String(repositoryId))
        .some(
          ({ event }) =>
            event.kind === "batch_conflicted" &&
            event.payload.steps?.[2]?.conflictPaths?.includes("shared.txt"),
        ),
    );
    const db = new Database(database, { readonly: true });
    try {
      assert.deepEqual(db.prepare("SELECT scope, outcome, partial FROM poll_cycles").all(), [
        { scope: "poll", outcome: "ok", partial: 0 },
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
        db.prepare("SELECT pr_number FROM pr_snapshots ORDER BY pr_number").pluck().all(),
        [1, 2, 3],
      );
      assert.deepEqual(violations, []);
      assert.equal(
        repository.listPrHeadObservations(String(repositoryId), 4).at(-1)?.headSha,
        landed,
      );
      const totals = () =>
        db
          .prepare(
            `SELECT (SELECT count(*) FROM pr_snapshots) AS snapshots,
                (SELECT count(*) FROM queue_events) AS events`,
          )
          .get() as { snapshots: number; events: number };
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
      assert.deepEqual(
        db
          .prepare("SELECT observed_at_ms, last_seen_at_ms FROM pr_snapshots WHERE pr_number = 2")
          .get(),
        { observed_at_ms: firstSeen, last_seen_at_ms: now },
      );

      secondBehind = true;
      now += 60_000;
      await runner.cycle(false, counts);
      assert.deepEqual(totals(), {
        snapshots: initial.snapshots + 1,
        events: initial.events + 1,
      });

      secondBehind = false;
      now += 60_000;
      await runner.cycle(false, counts);
      assert.deepEqual(totals(), {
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
      repository
        .loadSnapshot(String(repositoryId))
        .items.get(queueItemId(String(repositoryId), 1, 1))?.state,
      "landed",
    );
    const afterRetarget = repository.loadSnapshot(String(repositoryId));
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

    const afterMove = requests.length;
    now += 60_000;
    await runner.cycle(false, counts);
    assert.ok(!requests.slice(afterMove).includes(`GET ${repoPath}/pulls/3`));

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

    paginated = false;
    now += 60_000;
    await runner.cycle(false, counts);
    assert.equal(
      repository
        .loadSnapshot(String(repositoryId))
        .items.get(queueItemId(String(repositoryId), 2, 1))?.state,
      "queued",
    );

    optedIn = false;
    now += 60_000;
    await runner.cycle(false, counts);
    assert.equal(
      repository
        .loadSnapshot(String(repositoryId))
        .items.get(queueItemId(String(repositoryId), 2, 1))?.state,
      "withdrawn",
    );
    const beforeIdle = transports;
    assert.ok(beforeIdle > 0);
    now += 60_000;
    const beforeRestart = requests.length;
    await newRunner().cycle(true, counts);
    assert.equal(transports, beforeIdle);
    const idle = requests.slice(beforeRestart);
    assert.ok(idle.includes(`GET ${repoPath}/pulls`));
    assert.ok(
      !idle.some((path) => path.includes("/pulls/") || path.includes("/commits/")),
      idle.join(", "),
    );
    assert.deepEqual(repository.verifyReplay(String(repositoryId)).mismatches, []);
    assert.ok(repository.listEvents(String(repositoryId)).every(({ event }) => event.simulated));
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
          labels: [{ name: "queue" }],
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
    const runner = makeTestQueueRunner({
      owner: "fixture",
      name: "sample",
      repositoryId,
      targetRef: "release/stable",
      api,
      repository,
      mirror: await QueueGitMirror.open(root, repositoryId),
      flight,
      mirrorTransport: async () => ({ remote }),
      landingLookbackMs: 600_000,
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
