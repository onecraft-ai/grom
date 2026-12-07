import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import Database from "better-sqlite3";
import { QueueWakeSignal } from "./queue-delivery-consumer.js";
import { type QueueFetchInput, QueueGitMirror } from "./queue-git-mirror.js";
import { QueueGitHubFatal } from "./queue-github-poller.js";
import { openHostedQueueRuntime } from "./queue-runtime.js";
import { recordQueueWebhookDelivery } from "./queue-webhook.js";
import type { RepositoryRegistration } from "./repository-registry.js";
import { openQueueRepository } from "./storage/queue-sqlite-repository.js";

const sample = { installationId: "8", repositoryId: "100", owner: "fixture", name: "sample" };

test("closing the hosted queue aborts an in-flight request and releases the writer lock", {
  timeout: 10_000,
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "queue-host-shutdown-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const keyPath = join(root, "queue.pem");
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  await writeFile(keyPath, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });

  const requested = Promise.withResolvers<void>();
  let requestSignal: AbortSignal | undefined;
  t.mock.method(globalThis, "fetch", async (input: string | URL, init?: RequestInit) => {
    assert.match(String(input), /\/access_tokens$/u);
    assert.equal(init?.method, "POST");
    const signal = init?.signal;
    assert.ok(signal);
    requestSignal = signal;
    requested.resolve();
    await new Promise<void>((resolve) =>
      signal.addEventListener("abort", () => resolve(), { once: true }),
    );
    signal.throwIfAborted();
  });
  const host = await openHostedQueueRuntime(
    { appId: "7", installationId: "8", privateKeyPath: keyPath, repositories: [sample] },
    {
      GROM_HOST_STATE_PATH: root,
      GROM_QUEUE_REPO_OWNER: "fixture",
      GROM_QUEUE_REPO_NAME: "sample",
    },
  );
  assert.ok(host);
  const stopped = Promise.withResolvers<never>();
  try {
    host.start(stopped.reject);
    await Promise.race([requested.promise, stopped.promise]);
  } finally {
    await host.close();
  }
  assert.equal(requestSignal?.aborted, true);
  const reopened = await openQueueRepository(join(root, "queue", "grom-queue.sqlite"));
  await reopened.close();
});

test("hosted queue starts only when a repository is configured and requires both coordinates", async () => {
  const app = {
    appId: "7",
    installationId: "8",
    privateKeyPath: join(tmpdir(), "queue.pem"),
    repositories: [sample],
  };
  assert.equal(await openHostedQueueRuntime(app, {}), undefined);
  const state = { GROM_HOST_STATE_PATH: tmpdir() };
  await assert.rejects(
    openHostedQueueRuntime(app, { ...state, GROM_QUEUE_REPO_OWNER: "fixture" }),
    /missing GROM_QUEUE_REPO_NAME/u,
  );
  await assert.rejects(
    openHostedQueueRuntime(app, { ...state, GROM_QUEUE_REPO_NAME: "sample" }),
    /missing GROM_QUEUE_REPO_OWNER/u,
  );
});

for (const scenario of ["hosted", "hosted_without_node"] as const) {
  test(`queue runtime starts with the expected capabilities: ${scenario}`, {
    timeout: 10_000,
  }, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "queue-runtime-test-"));
    t.after(() => rm(root, { force: true, recursive: true }));
    const credentials = join(root, "queue", "git-credentials", "100");
    for (const name of ["fetch-stale", "push-stale"]) {
      const stale = join(credentials, name);
      await mkdir(stale, { recursive: true });
      await writeFile(join(stale, "git-credentials"), "fixture");
    }
    const keyPath = join(root, "queue.pem");
    const configPath = join(root, "grom.yaml");
    const yaml =
      "version: 1\nqueue:\n  enabled: true\n  mode: active\n  checkRun:\n    enabled: true\n";
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    await writeFile(keyPath, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
    await writeFile(configPath, yaml);
    const previousPath = process.env.GROM_CONFIG_PATH;
    process.env.GROM_CONFIG_PATH = configPath;
    t.after(() => {
      if (previousPath === undefined) delete process.env.GROM_CONFIG_PATH;
      else process.env.GROM_CONFIG_PATH = previousPath;
    });

    const env = {
      GROM_HOST_STATE_PATH: root,
      GROM_QUEUE_REPO_OWNER: "fixture",
      GROM_QUEUE_REPO_NAME: "sample",
    };
    const base = "a".repeat(40);
    const configReads: string[] = [];
    const tokenExchanges: { path: string; body: unknown }[] = [];
    const mutations: string[] = [];
    const requestedMirror = Promise.withResolvers<void>();
    const repoPath = "/repos/fixture/sample";
    const stop = Promise.withResolvers<never>();
    t.mock.method(QueueGitMirror.prototype, "fetch", async (input: QueueFetchInput) => {
      assert.deepEqual(input.base, { ref: "main", sha: base });
      requestedMirror.resolve();
      return { status: "fetched" };
    });
    t.mock.method(globalThis, "fetch", async (input: string | URL, init?: RequestInit) => {
      const target = new URL(input);
      if (target.pathname.endsWith("/access_tokens")) {
        const body = JSON.parse(String(init?.body)) as {
          permissions: Record<string, string>;
        };
        tokenExchanges.push({ path: target.pathname, body });
        if (Object.values(body.permissions).includes("write")) {
          mutations.push("write token");
        }
        return Response.json(
          {
            token: "fixture-token",
            permissions: body.permissions,
            expires_at: new Date(Date.now() + 3_600_000).toISOString(),
          },
          { status: 201 },
        );
      }
      if (init?.method !== "GET") mutations.push(`${init?.method} ${target.pathname}`);
      const path = target.pathname.slice(repoPath.length);
      switch (path) {
        case "":
          return Response.json({
            id: 100,
            full_name: "fixture/sample",
            default_branch: "main",
            ...(scenario === "hosted_without_node" ? {} : { node_id: "fixture-node" }),
          });
        case "/contents/.grom/grom.yaml":
          configReads.push(target.searchParams.get("ref") ?? "");
          return Response.json({
            type: "file",
            encoding: "base64",
            content: Buffer.from(yaml).toString("base64"),
            sha: "b".repeat(40),
          });
        case "/branches/main":
          return Response.json({ commit: { sha: base }, protection: { enabled: false } });
        case "/pulls":
        case "/rules/branches/main":
          return Response.json([]);
        default:
          throw new Error(`Unexpected fixture endpoint: ${target.pathname}`);
      }
    });

    const host = await openHostedQueueRuntime(
      { appId: "7", installationId: "8", privateKeyPath: keyPath, repositories: [sample] },
      env,
    );
    assert.ok(host);
    try {
      host.start((error) => stop.reject(error));
      await Promise.race([requestedMirror.promise, stop.promise]);
    } finally {
      await host.close();
    }

    assert.deepEqual(configReads, [base]);
    const tokenPath = "/app/installations/8/access_tokens";
    assert.deepEqual(tokenExchanges, [
      { path: tokenPath, body: { repository_ids: [100], permissions: { metadata: "read" } } },
      {
        path: tokenPath,
        body: {
          repository_ids: [100],
          permissions: {
            metadata: "read",
            contents: "read",
            pull_requests: "read",
            checks: "read",
            statuses: "read",
            actions: "read",
          },
        },
      },
    ]);
    assert.deepEqual(mutations, []);
    assert.deepEqual(await readdir(credentials), []);
    const database = new Database(join(root, "queue", "grom-queue.sqlite"), { readonly: true });
    try {
      const row = database.prepare("SELECT detail_json FROM poll_cycles").get() as {
        detail_json: string;
      };
      assert.ok(row);
      const detail = JSON.parse(row.detail_json);
      assert.equal(detail.queuePolicy, "active");
      assert.equal(detail.landingReady, scenario === "hosted" ? true : undefined);
      assert.equal(
        detail.queueModeDegraded,
        scenario === "hosted_without_node" ? "runner_unavailable" : undefined,
      );
    } finally {
      database.close();
    }
  });
}

test("one hosted consumer wakes only the runner for each delivered repository", {
  timeout: 15_000,
}, async (t) => {
  t.mock.method(Math, "random", () => 0);
  const root = await mkdtemp(join(tmpdir(), "queue-runtime-routing-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const keyPath = join(root, "queue.pem");
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  await writeFile(keyPath, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });

  const other = { ...sample, repositoryId: "101", name: "other" };
  const host = await openHostedQueueRuntime(
    { appId: "7", installationId: "8", privateKeyPath: keyPath, repositories: [sample, other] },
    {
      GROM_HOST_STATE_PATH: root,
      GROM_QUEUE_REPOSITORIES: "registered",
      GROM_QUEUE_WEBHOOK_DEBOUNCE_SECONDS: "1",
    },
  );
  assert.ok(host);
  assert.deepEqual(host.servedRepositoryIds, new Set(["100", "101"]));

  t.mock.method(globalThis, "fetch", async (input: string | URL, init?: RequestInit) => {
    const { pathname } = new URL(input);
    if (pathname.endsWith("/access_tokens")) {
      return Response.json(
        {
          token: "fixture-token",
          permissions: JSON.parse(String(init?.body)).permissions,
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        },
        { status: 201 },
      );
    }
    for (const { owner, name, repositoryId } of [sample, other]) {
      const fullName = `${owner}/${name}`;
      const path = `/repos/${fullName}`;
      if (pathname === path) {
        return Response.json({
          id: Number(repositoryId),
          full_name: fullName,
          default_branch: "main",
        });
      }
      if (pathname === `${path}/branches/main`) return Response.json({}, { status: 404 });
    }
    throw new Error(`Unexpected fixture endpoint: ${pathname}`);
  });

  const cycles: string[] = [];
  const initialCycles = Promise.withResolvers<void>();
  const recordCycle = host.repository.recordPollCycle.bind(host.repository);
  t.mock.method(host.repository, "recordPollCycle", (cycle: Parameters<typeof recordCycle>[0]) => {
    const recorded = recordCycle(cycle);
    cycles.push(cycle.repositoryId);
    if (cycles.length === 2) initialCycles.resolve();
    return recorded;
  });

  const settled = new Map([
    [sample.repositoryId, Promise.withResolvers<string | null | undefined>()],
    [other.repositoryId, Promise.withResolvers<string | null | undefined>()],
  ]);
  const markProcessed = host.repository.markDeliveryProcessed.bind(host.repository);
  t.mock.method(
    host.repository,
    "markDeliveryProcessed",
    (...args: Parameters<typeof markProcessed>) => {
      const result = markProcessed(...args);
      settled.get(args[0])?.resolve(args[3]);
      return result;
    },
  );

  const stopped = Promise.withResolvers<never>();
  try {
    host.start(stopped.reject);
    await Promise.race([initialCycles.promise, stopped.promise]);
    assert.deepEqual([...cycles].sort(), ["100", "101"]);
    cycles.length = 0;
    for (const { owner, name, repositoryId } of [sample, other]) {
      recordQueueWebhookDelivery({
        repository: host.repository,
        deliveryId: `delivery-${repositoryId}`,
        eventName: "status",
        payload: {
          installation: { id: 8 },
          repository: { id: Number(repositoryId), full_name: `${owner}/${name}` },
          sha: "a".repeat(40),
        },
        receivedAtMs: Date.now(),
        nextId: () => repositoryId,
      });
      host.notify(repositoryId);
      const settlement = settled.get(repositoryId);
      assert.ok(settlement);
      assert.equal(await Promise.race([settlement.promise, stopped.promise]), "wake_triggered");
      assert.deepEqual(cycles, [repositoryId]);
      cycles.length = 0;
    }
    assert.deepEqual(host.repository.listPendingDeliveries(), []);
  } finally {
    await host.close();
  }
});

async function openRegisteredQueue(
  t: TestContext,
  repositories: readonly RepositoryRegistration[],
  pollIntervalSeconds = "60",
) {
  const root = await mkdtemp(join(tmpdir(), "queue-runtime-registered-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const keyPath = join(root, "queue.pem");
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  await writeFile(keyPath, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  const host = await openHostedQueueRuntime(
    { appId: "7", installationId: sample.installationId, privateKeyPath: keyPath, repositories },
    {
      GROM_HOST_STATE_PATH: root,
      GROM_QUEUE_REPOSITORIES: "registered",
      GROM_QUEUE_POLL_INTERVAL_SECONDS: pollIntervalSeconds,
      GROM_QUEUE_WEBHOOK_DEBOUNCE_SECONDS: "1",
    },
  );
  assert.ok(host);
  return { host, root };
}

const sibling = { ...sample, repositoryId: "101", name: "sibling" };
const independent = { ...sample, installationId: "9", repositoryId: "102", name: "independent" };

function mockQueueReads(
  t: TestContext,
  registrations: readonly RepositoryRegistration[],
  observe: (registration: RepositoryRegistration, resource: string) => void,
) {
  const base = "a".repeat(40);
  t.mock.method(globalThis, "fetch", async (input: string | URL, init?: RequestInit) => {
    const { pathname } = new URL(input);
    if (pathname.endsWith("/access_tokens")) {
      const body = JSON.parse(String(init?.body)) as {
        repository_ids: number[];
        permissions: Record<string, string>;
      };
      const registration = registrations.find(({ repositoryId }) =>
        body.repository_ids.includes(Number(repositoryId)),
      );
      assert.ok(registration);
      assert.deepEqual(body.repository_ids, [Number(registration.repositoryId)]);
      assert.equal(pathname, `/app/installations/${registration.installationId}/access_tokens`);
      return Response.json(
        {
          token: `token-${registration.repositoryId}`,
          permissions: body.permissions,
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        },
        { status: 201 },
      );
    }
    const registration = registrations.find(({ owner, name }) => {
      const root = `/repos/${owner}/${name}`;
      return pathname === root || pathname.startsWith(`${root}/`);
    });
    assert.ok(registration, pathname);
    const { owner, name, repositoryId } = registration;
    const fullName = `${owner}/${name}`;
    const resource = pathname.slice(`/repos/${fullName}`.length);
    assert.equal(new Headers(init?.headers).get("authorization"), `Bearer token-${repositoryId}`);
    observe(registration, resource);
    switch (resource) {
      case "":
        return Response.json({
          id: Number(repositoryId),
          full_name: fullName,
          default_branch: "main",
        });
      case "/branches/main":
        return Response.json({ commit: { sha: base }, protection: { enabled: false } });
      case "/contents/.grom/grom.yaml":
        return Response.json({}, { status: 404 });
      case "/pulls":
      case "/rules/branches/main":
        return Response.json([]);
      default:
        throw new Error(`Unexpected fixture endpoint: ${pathname}`);
    }
  });
}

test("the queue host sweeps credentials once before jittered runners share one flight recorder", {
  timeout: 10_000,
}, async (t) => {
  const { host, root } = await openRegisteredQueue(t, [sample, sibling], "1");
  const credentialPaths = [sample, sibling].map(({ repositoryId }) =>
    join(root, "queue", "git-credentials", repositoryId),
  );
  for (const directory of credentialPaths) {
    await mkdir(join(directory, "fetch-stale"), { recursive: true });
    await mkdir(join(directory, "push-stale"), { recursive: true });
  }
  const sweep = t.mock.method(QueueGitMirror, "sweepCredentials");
  const flightPath = join(root, "queue", "logs", "grom-queue.jsonl");
  const openSync = t.mock.method(fs, "openSync");
  syncBuiltinESMExports();
  t.after(() => {
    openSync.mock.restore();
    syncBuiltinESMExports();
  });

  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const startedAt = Date.now();
  const jitter = [0.2, 0.8];
  t.mock.method(Math, "random", () => jitter.shift() ?? 0);
  const initialWaits = Promise.withResolvers<void>();
  const wait = QueueWakeSignal.prototype.wait;
  const startupDelays: number[] = [];
  t.mock.method(
    QueueWakeSignal.prototype,
    "wait",
    function (this: QueueWakeSignal, ms: number, signal: AbortSignal) {
      const waiting = wait.call(this, ms, signal);
      if (ms > 0 && ms < 100) {
        startupDelays.push(ms);
        if (startupDelays.length === 2) initialWaits.resolve();
      }
      return waiting;
    },
  );
  const firstBranchReads = new Map<string, number>();
  mockQueueReads(t, [sample, sibling], (registration, resource) => {
    assert.equal(sweep.mock.callCount(), 2);
    if (resource === "/branches/main" && !firstBranchReads.has(registration.repositoryId)) {
      firstBranchReads.set(registration.repositoryId, Date.now() - startedAt);
    }
  });
  const cycles = [Promise.withResolvers<void>(), Promise.withResolvers<void>()] as const;
  const recordCycle = host.repository.recordPollCycle.bind(host.repository);
  t.mock.method(host.repository, "recordPollCycle", (cycle: Parameters<typeof recordCycle>[0]) => {
    const recorded = recordCycle(cycle);
    cycles[cycle.repositoryId === sample.repositoryId ? 0 : 1].resolve();
    return recorded;
  });
  const loadPause = t.mock.method(host.repository, "loadGitHubPause");
  const stopped = Promise.withResolvers<never>();
  try {
    host.start(stopped.reject);
    host.start(stopped.reject);
    await Promise.race([initialWaits.promise, stopped.promise]);
    assert.deepEqual(startupDelays, [20, 80]);
    assert.deepEqual([...firstBranchReads], []);
    t.mock.timers.tick(20);
    await Promise.race([cycles[0].promise, stopped.promise]);
    assert.deepEqual([...firstBranchReads], [["100", 20]]);
    t.mock.timers.tick(60);
    await Promise.race([cycles[1].promise, stopped.promise]);
    assert.deepEqual(
      [...firstBranchReads],
      [
        ["100", 20],
        ["101", 80],
      ],
    );
  } finally {
    await host.close();
  }
  assert.deepEqual(sweep.mock.calls.map(({ arguments: [path] }) => path).sort(), credentialPaths);
  for (const directory of credentialPaths) assert.deepEqual(await readdir(directory), []);
  assert.equal(
    openSync.mock.calls.filter(({ arguments: [path] }) => path === flightPath).length,
    1,
  );
  assert.deepEqual(
    loadPause.mock.calls.map(({ arguments: args }) => args),
    [["8"]],
  );
  const events = (await readFile(flightPath, "utf8"))
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line) as { effects: { repository_id: string }[] });
  assert.deepEqual(
    events.flatMap(({ effects }) => effects.map((effect) => effect.repository_id)),
    ["100", "101"],
  );
});

test("a fatal poll leaves its deliveries pending and a sibling queue continues processing", {
  timeout: 10_000,
}, async (t) => {
  const { host } = await openRegisteredQueue(t, [sample, independent]);
  t.mock.method(Math, "random", () => 0);
  const failures = Promise.withResolvers<{ repository: string; reasonCode: string }>();
  const write = process.stdout.write.bind(process.stdout);
  t.mock.method(process.stdout, "write", (...args: Parameters<typeof write>) => {
    const line = String(args[0]);
    if (line.includes('"event":"queue.repository_stopped"')) failures.resolve(JSON.parse(line));
    return write(...args);
  });
  const polls = new Map<string, number>();
  let failSamplePoll = false;
  mockQueueReads(t, [sample, independent], ({ repositoryId }, resource) => {
    if (resource !== "/branches/main") return;
    const count = (polls.get(repositoryId) ?? 0) + 1;
    polls.set(repositoryId, count);
    if (repositoryId === sample.repositoryId && failSamplePoll) {
      throw new QueueGitHubFatal("Fixture repository poll failed");
    }
  });
  const initialCycles = Promise.withResolvers<void>();
  const recordCycle = host.repository.recordPollCycle.bind(host.repository);
  const initial = new Set<string>();
  t.mock.method(host.repository, "recordPollCycle", (cycle: Parameters<typeof recordCycle>[0]) => {
    const recorded = recordCycle(cycle);
    initial.add(cycle.repositoryId);
    if (initial.size === 2) initialCycles.resolve();
    return recorded;
  });

  const deliver = (registration: RepositoryRegistration) => {
    recordQueueWebhookDelivery({
      repository: host.repository,
      deliveryId: `delivery-${registration.repositoryId}`,
      eventName: "status",
      payload: {
        installation: { id: Number(registration.installationId) },
        repository: {
          id: Number(registration.repositoryId),
          full_name: `${registration.owner}/${registration.name}`,
        },
        sha: "a".repeat(40),
      },
      receivedAtMs: Date.now(),
      nextId: () => registration.repositoryId,
    });
    host.notify(registration.repositoryId);
  };
  const settled = Promise.withResolvers<string | null | undefined>();
  const markProcessed = host.repository.markDeliveryProcessed.bind(host.repository);
  t.mock.method(
    host.repository,
    "markDeliveryProcessed",
    (...args: Parameters<typeof markProcessed>) => {
      const result = markProcessed(...args);
      if (args[0] === independent.repositoryId) settled.resolve(args[3]);
      return result;
    },
  );
  const stopped = Promise.withResolvers<never>();
  try {
    host.start(stopped.reject);
    await Promise.race([initialCycles.promise, stopped.promise]);
    const samplePolls = polls.get(sample.repositoryId);
    const independentPolls = polls.get(independent.repositoryId);
    assert.ok(samplePolls && independentPolls);
    failSamplePoll = true;
    deliver(sample);
    const failure = await Promise.race([failures.promise, stopped.promise]);
    assert.equal(failure.repository, "fixture/sample");
    assert.equal(failure.reasonCode, "queue_repository_failed");
    deliver(independent);
    assert.equal(await Promise.race([settled.promise, stopped.promise]), "wake_triggered");
    assert.deepEqual(
      host.repository.listPendingDeliveries().map(({ id }) => id),
      ["100"],
    );
    assert.equal(polls.get(sample.repositoryId), samplePolls + 1);
    assert.ok((polls.get(independent.repositoryId) ?? 0) > independentPolls);
  } finally {
    await host.close();
  }
});
