import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import Database from "better-sqlite3";
import { parseGromConfig } from "./grom-config.js";
import { createLogger } from "./logger.js";
import { QueueWakeSignal } from "./queue-delivery-consumer.js";
import { QueueGitMirror } from "./queue-git-mirror.js";
import { QueueGitHubFatal } from "./queue-github-poller.js";
import { nextQueuePollMs, openHostedQueueRuntime } from "./queue-runtime.js";
import { recordQueueWebhookDelivery as recordWebhook } from "./queue-webhook.js";
import type { RepositoryRegistration } from "./repository-registry.js";
import { openQueueRepository } from "./storage/queue-sqlite-repository.js";

const sample = { installationId: "8", repositoryId: "100", owner: "fixture", name: "sample" };
const enabledInstance = parseGromConfig("version: 1\nqueue:\n  enabled: true\n");

function recordQueueWebhookDelivery(input: Omit<Parameters<typeof recordWebhook>[0], "rawBody">) {
  return recordWebhook({ ...input, rawBody: Buffer.from(JSON.stringify(input.payload)) });
}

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
    {
      appId: "7",
      installationId: "8",
      privateKeyPath: keyPath,
      repositories: [sample],
      instanceConfig: enabledInstance,
    },
    {
      GROM_HOST_STATE_PATH: root,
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

test("a cycle's requested wake brings the next poll forward within the poll spacing", () => {
  const startMs = 1_000_000;
  const next = (wakeAtMs: number | null) =>
    nextQueuePollMs({ startMs, scheduledMs: startMs + 63_000, wakeAtMs, minSpacingMs: 5_000 });
  assert.equal(next(null), startMs + 63_000);
  // A silent repository wakes exactly at the deadline, well before its regular poll.
  assert.equal(next(startMs + 20_000), startMs + 20_000);
  // A deadline inside GitHub's spacing, or already past, waits only for that spacing.
  assert.equal(next(startMs + 1_000), startMs + 5_000);
  assert.equal(next(startMs - 60_000), startMs + 5_000);
  // A deadline beyond the regular poll never postpones it.
  assert.equal(next(startMs + 600_000), startMs + 63_000);
  // Every cycle before the deadline, whatever triggered it, schedules the same wake.
  assert.equal(
    nextQueuePollMs({
      startMs: startMs + 7_000,
      scheduledMs: startMs + 70_000,
      wakeAtMs: startMs + 20_000,
      minSpacingMs: 5_000,
    }),
    startMs + 20_000,
  );
});

test("the instance must enable the hosted queue before the ledger or filter is loaded", async () => {
  for (const yaml of ["version: 1\n", "version: 1\nqueue:\n  enabled: false\n"]) {
    assert.equal(
      await openHostedQueueRuntime(
        {
          appId: "7",
          installationId: "8",
          privateKeyPath: join(tmpdir(), "queue.pem"),
          repositories: [sample],
          instanceConfig: parseGromConfig(yaml),
        },
        { GROM_QUEUE_REPO_OWNER: "fixture" },
      ),
      undefined,
    );
  }
});

test("the deprecated repository filter requires both coordinates and narrows the registry", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "queue-host-filter-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const logs: string[] = [];
  const app = {
    appId: "7",
    installationId: "8",
    privateKeyPath: join(tmpdir(), "queue.pem"),
    repositories: [sample, sibling],
    instanceConfig: enabledInstance,
    logger: createLogger({ sink: (line) => logs.push(line) }),
  };
  const state = { GROM_HOST_STATE_PATH: root };
  await assert.rejects(
    openHostedQueueRuntime(app, { ...state, GROM_QUEUE_REPO_OWNER: "fixture" }),
    /missing GROM_QUEUE_REPO_NAME/u,
  );
  await assert.rejects(
    openHostedQueueRuntime(app, { ...state, GROM_QUEUE_REPO_NAME: "sample" }),
    /missing GROM_QUEUE_REPO_OWNER/u,
  );
  logs.length = 0;
  const host = await openHostedQueueRuntime(app, {
    ...state,
    GROM_QUEUE_REPO_OWNER: "FIXTURE",
    GROM_QUEUE_REPO_NAME: "SIBLING",
  });
  assert.ok(host);
  try {
    assert.deepEqual(host.servedRepositoryIds, new Set(["101"]));
    assert.equal(logs.length, 1);
    assert.equal(JSON.parse(logs[0] ?? "").event, "queue.config_deprecated");
  } finally {
    await host.close();
  }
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
    const yaml =
      "version: 1\nqueue:\n  enabled: true\n  mode: active\n  checkRun:\n    enabled: true\n";
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    await writeFile(keyPath, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });

    const env = {
      GROM_HOST_STATE_PATH: root,
    };
    const base = "a".repeat(40);
    const configReads: string[] = [];
    const tokenExchanges: { path: string; body: unknown }[] = [];
    const mutations: string[] = [];
    const cycleDone = Promise.withResolvers<void>();
    const repoPath = "/repos/fixture/sample";
    const stop = Promise.withResolvers<never>();
    const fetchMirror = t.mock.method(
      QueueGitMirror.prototype,
      "fetch",
      async () => ({ status: "fetched" }) as const,
    );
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
      {
        appId: "7",
        installationId: "8",
        privateKeyPath: keyPath,
        repositories: [sample],
        instanceConfig: parseGromConfig(yaml),
      },
      env,
    );
    assert.ok(host);
    const record = host.repository.recordPollCycle.bind(host.repository);
    t.mock.method(host.repository, "recordPollCycle", (cycle: Parameters<typeof record>[0]) => {
      const result = record(cycle);
      cycleDone.resolve();
      return result;
    });
    try {
      host.start((error) => stop.reject(error));
      await Promise.race([cycleDone.promise, stop.promise]);
    } finally {
      await host.close();
    }

    assert.equal(fetchMirror.mock.callCount(), 0);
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
    {
      appId: "7",
      installationId: "8",
      privateKeyPath: keyPath,
      repositories: [sample, other],
      instanceConfig: enabledInstance,
    },
    {
      GROM_HOST_STATE_PATH: root,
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
  instanceConfig = enabledInstance,
  debounceSeconds = "1",
) {
  const root = await mkdtemp(join(tmpdir(), "queue-runtime-registered-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const keyPath = join(root, "queue.pem");
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  await writeFile(keyPath, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  const host = await openHostedQueueRuntime(
    {
      appId: "7",
      installationId: sample.installationId,
      privateKeyPath: keyPath,
      repositories,
      instanceConfig,
    },
    {
      GROM_HOST_STATE_PATH: root,
      GROM_QUEUE_POLL_INTERVAL_SECONDS: pollIntervalSeconds,
      GROM_QUEUE_WEBHOOK_DEBOUNCE_SECONDS: debounceSeconds,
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
  observe: (
    registration: RepositoryRegistration,
    resource: string,
    url: URL,
    init?: RequestInit,
  ) => Response | Promise<Response> | undefined,
  onAccessToken?: (permissions: Record<string, string>) => void,
) {
  const base = "a".repeat(40);
  t.mock.method(globalThis, "fetch", async (input: string | URL, init?: RequestInit) => {
    const url = new URL(input);
    const { pathname } = url;
    if (pathname.endsWith("/access_tokens")) {
      const body = JSON.parse(String(init?.body)) as {
        repository_ids: number[];
        permissions: Record<string, string>;
      };
      onAccessToken?.(body.permissions);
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
    if (pathname.startsWith("/repositories/")) {
      const repoId = pathname.slice("/repositories/".length);
      const registration = registrations.find(({ repositoryId }) => repositoryId === repoId);
      assert.ok(registration, pathname);
      return Response.json({
        id: Number(registration.repositoryId),
        owner: { login: registration.owner },
        name: registration.name,
      });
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
    const response = await observe(registration, resource, url, init);
    if (response !== undefined) return response;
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

test("registered queues stay dormant until a default-branch push enables them", {
  timeout: 10_000,
}, async (t) => {
  t.mock.method(Math, "random", () => 0);
  const disabled = { ...sample, repositoryId: "102", name: "disabled" };
  const missing = { ...sample, repositoryId: "103", name: "missing" };
  const registrations = [sample, sibling, disabled, missing];
  const instance = parseGromConfig("version: 1\nqueue:\n  enabled: true\n  mode: active\n");
  const { host } = await openRegisteredQueue(t, registrations, "60", instance, "30");
  assert.deepEqual(
    host.servedRepositoryIds,
    new Set(registrations.map((repo) => repo.repositoryId)),
  );

  const original = "a".repeat(40);
  const advanced = "b".repeat(40);
  let dormantBase = original;
  const reads = new Map<string, string[]>();
  const modes = new Map([
    [sample.repositoryId, "  enabled: true\n  mode: active\n"],
    [sibling.repositoryId, "  enabled: true\n  mode: shadow\n"],
    [disabled.repositoryId, "  enabled: false\n"],
  ]);
  t.mock.method(QueueGitMirror.prototype, "fetch", async () => ({ status: "fetched" }));
  mockQueueReads(t, registrations, ({ repositoryId, owner, name }, resource, url, init) => {
    assert.equal(init?.method, "GET");
    const path = resource + url.search;
    const requests = reads.get(repositoryId) ?? [];
    requests.push(path);
    reads.set(repositoryId, requests);
    const base = repositoryId === disabled.repositoryId ? dormantBase : original;
    if (resource === "") {
      return Response.json({
        id: Number(repositoryId),
        full_name: `${owner}/${name}`,
        default_branch: "main",
        node_id: `node-${repositoryId}`,
      });
    }
    if (resource === "/branches/main") {
      const etag = `"${base}"`;
      if (new Headers(init?.headers).get("if-none-match") === etag) {
        return new Response(null, { status: 304, headers: { etag } });
      }
      return Response.json(
        { commit: { sha: base }, protection: { enabled: false } },
        { headers: { etag } },
      );
    }
    if (resource === "/contents/.grom/grom.yaml") {
      assert.equal(url.searchParams.get("ref"), base);
      const yaml = modes.get(repositoryId);
      if (yaml === undefined) return Response.json({}, { status: 404 });
      return Response.json({
        type: "file",
        encoding: "base64",
        content: Buffer.from(`version: 1\nqueue:\n${yaml}`).toString("base64"),
        sha: base,
      });
    }
    return undefined;
  });

  const recordCycle = host.repository.recordPollCycle.bind(host.repository);
  const cycles = new Map<string, Parameters<typeof recordCycle>[0]>();
  const initial = Promise.withResolvers<void>();
  t.mock.method(host.repository, "recordPollCycle", (cycle: Parameters<typeof recordCycle>[0]) => {
    cycles.set(cycle.repositoryId, cycle);
    if (cycles.size === registrations.length) initial.resolve();
    return recordCycle(cycle);
  });
  const commandSettled = Promise.withResolvers<string | null | undefined>();
  const unchangedSettled = Promise.withResolvers<string | null | undefined>();
  const enabledSettled = Promise.withResolvers<string | null | undefined>();
  const settled = new Map([
    ["dormant-command", commandSettled],
    ["unchanged-push", unchangedSettled],
    ["enable-push", enabledSettled],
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
  const deliver = (
    id: string,
    eventName: "push" | "issue_comment",
    payload: Record<string, unknown>,
  ) => {
    recordQueueWebhookDelivery({
      repository: host.repository,
      deliveryId: id,
      eventName,
      payload: {
        installation: { id: Number(disabled.installationId) },
        repository: { id: Number(disabled.repositoryId) },
        ...payload,
      },
      receivedAtMs: Date.now(),
      nextId: () => id,
    });
    host.notify(disabled.repositoryId);
  };
  try {
    host.start(stopped.reject);
    await Promise.race([initial.promise, stopped.promise]);
    assert.deepEqual(
      registrations.map(({ repositoryId }) => cycles.get(repositoryId)?.detail?.queuePolicy),
      ["active", "shadow", "dormant", "dormant"],
    );
    for (const { repositoryId } of [sample, sibling]) {
      assert.ok(reads.get(repositoryId)?.some((path) => path.startsWith("/pulls?")));
    }
    for (const { repositoryId } of [disabled, missing]) {
      assert.deepEqual(reads.get(repositoryId), [
        "",
        "/branches/main",
        `/contents/.grom/grom.yaml?ref=${original}`,
      ]);
      assert.equal(cycles.get(repositoryId)?.partial, false);
    }
    reads.clear();

    deliver("dormant-command", "issue_comment", {
      action: "created",
      issue: { number: 7, pull_request: {} },
      comment: {
        id: 8,
        body: "/grom queue",
        created_at: new Date().toISOString(),
        user: { id: 9, login: "fixture-user", type: "User" },
      },
    });
    deliver("unchanged-push", "push", { ref: "refs/heads/main", after: original });
    assert.equal(await Promise.race([unchangedSettled.promise, stopped.promise]), "wake_coalesced");
    assert.equal(await commandSettled.promise, "queue_disabled");
    assert.deepEqual([...reads], [[disabled.repositoryId, ["/branches/main"]]]);
    assert.equal(cycles.get(disabled.repositoryId)?.http304, 1);
    reads.clear();

    dormantBase = advanced;
    modes.set(disabled.repositoryId, "  enabled: true\n  mode: canary\n");
    deliver("enable-push", "push", { ref: "refs/heads/main", after: advanced });
    assert.equal(await Promise.race([enabledSettled.promise, stopped.promise]), "wake_triggered");
    assert.deepEqual([...reads.keys()], [disabled.repositoryId]);
    const awakenedReads = reads.get(disabled.repositoryId);
    assert.ok(awakenedReads?.includes(`/contents/.grom/grom.yaml?ref=${advanced}`));
    assert.ok(awakenedReads?.some((path) => path.startsWith("/pulls?state=open")));
    assert.ok(!awakenedReads?.some((path) => path.startsWith("/pulls?state=closed")));
    assert.equal(cycles.get(disabled.repositoryId)?.detail?.queuePolicy, "canary");
    assert.equal(cycles.get(disabled.repositoryId)?.detail?.queueModeDegraded, undefined);
    assert.deepEqual(host.repository.listPendingDeliveries(), []);
  } finally {
    await host.close();
  }
});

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
    return undefined;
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
    return undefined;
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

test("slow poll cycles do not starve pending queue deliveries", {
  timeout: 10_000,
}, async (t) => {
  t.mock.method(Math, "random", () => 0);
  const { host } = await openRegisteredQueue(t, [sample], "1", enabledInstance, "1");
  let branchReads = 0;
  const firstCycleInFlight = Promise.withResolvers<void>();
  mockQueueReads(t, [sample], (_reg, resource) => {
    if (resource !== "/branches/main") return;
    branchReads++;
    if (branchReads === 1) {
      firstCycleInFlight.resolve();
      // Exceed the 1s poll interval so nextPoll is already in the past when cycle 1 finishes.
      return new Promise<Response>((resolve) =>
        setTimeout(
          () =>
            resolve(
              Response.json({ commit: { sha: "a".repeat(40) }, protection: { enabled: false } }),
            ),
          1100,
        ),
      );
    }
    return undefined;
  });
  const settled = Promise.withResolvers<string | null | undefined>();
  const markProcessed = host.repository.markDeliveryProcessed.bind(host.repository);
  t.mock.method(
    host.repository,
    "markDeliveryProcessed",
    (...args: Parameters<typeof markProcessed>) => {
      const result = markProcessed(...args);
      if (args[0] === "delivery-slow-1") settled.resolve(args[3]);
      return result;
    },
  );
  const stopped = Promise.withResolvers<never>();
  try {
    host.start(stopped.reject);
    await Promise.race([firstCycleInFlight.promise, stopped.promise]);
    recordQueueWebhookDelivery({
      repository: host.repository,
      deliveryId: "delivery-slow-1",
      eventName: "status",
      payload: {
        installation: { id: Number(sample.installationId) },
        repository: {
          id: Number(sample.repositoryId),
          full_name: `${sample.owner}/${sample.name}`,
        },
        sha: "a".repeat(40),
      },
      receivedAtMs: Date.now(),
      nextId: () => "delivery-slow-1",
    });
    host.notify(sample.repositoryId);
    assert.equal(await Promise.race([settled.promise, stopped.promise]), "wake_triggered");
    assert.deepEqual(host.repository.listPendingDeliveries(), []);
  } finally {
    await host.close();
  }
});

test("rejected queue commands post a confused reaction and PR comment after settlement in active mode and log failures without blocking", {
  timeout: 10_000,
}, async (t) => {
  t.mock.method(Math, "random", () => 0);
  t.mock.method(QueueGitMirror.prototype, "fetch", async () => ({ status: "fetched" }) as const);
  const activeInstance = parseGromConfig("version: 1\nqueue:\n  enabled: true\n  mode: active\n");
  const { host } = await openRegisteredQueue(t, [sample], "60", activeInstance, "1");
  t.after(() => host.close());
  host.repository.recordPrSnapshot({
    id: "snap-1",
    repositoryId: sample.repositoryId,
    prNumber: 1,
    headSha: "b".repeat(40),
    baseRef: "main",
    draft: false,
    mergeableState: "clean",
    readiness: "eligible",
    readinessReason: null,
    mergedAtMs: null,
    mergeCommitSha: null,
    observedAtMs: Date.now() - 60_000,
  });
  const logs: { event: string; status?: string; reasonCode?: string }[] = [];
  const write = process.stdout.write.bind(process.stdout);
  t.mock.method(process.stdout, "write", (...args: Parameters<typeof write>) => {
    const line = String(args[0]);
    if (line.includes('"event":"queue.command_')) logs.push(JSON.parse(line));
    return write(...args);
  });
  const base = "a".repeat(40);
  const reactions: { commentId: string; body: unknown; settledBeforePost: boolean }[] = [];
  const comments: { body: string; settledBeforePost: boolean }[] = [];
  const allPosted = Promise.withResolvers<void>();
  const maybeResolve = () => {
    if (reactions.length === 2 && comments.length === 2) allPosted.resolve();
  };
  mockQueueReads(t, [sample], (_reg, resource, _url, init) => {
    if (resource === "/contents/.grom/grom.yaml") {
      return Response.json({
        type: "file",
        encoding: "base64",
        content: Buffer.from("version: 1\nqueue:\n  enabled: true\n  mode: active\n").toString(
          "base64",
        ),
        sha: base,
      });
    }
    if (resource === "/pulls/1") {
      return Response.json({
        number: 1,
        state: "open",
        draft: false,
        mergeable: true,
        mergeable_state: "clean",
        merged_at: null,
        merge_commit_sha: null,
        labels: [],
        updated_at: new Date().toISOString(),
        base: { ref: "main", sha: base, repo: { id: 100 } },
        head: { sha: "b".repeat(40), repo: { id: 100 } },
      });
    }
    if (resource === "/collaborators/outsider/permission") {
      return Response.json({ permission: "read", user: { id: 40004, login: "outsider" } });
    }
    if (resource === "/issues/comments/7001/reactions" && init?.method === "POST") {
      reactions.push({
        commentId: "7001",
        body: JSON.parse(String(init.body)),
        settledBeforePost: !host.repository
          .listPendingDeliveries()
          .some(({ id }) => id === "unauth-ok"),
      });
      maybeResolve();
      return Response.json({ id: 1 }, { status: 201 });
    }
    if (resource === "/issues/comments/7002/reactions" && init?.method === "POST") {
      reactions.push({
        commentId: "7002",
        body: JSON.parse(String(init.body)),
        settledBeforePost: !host.repository
          .listPendingDeliveries()
          .some(({ id }) => id === "unauth-fail"),
      });
      maybeResolve();
      return Response.json({}, { status: 403 });
    }
    if (resource === "/issues/1/comments" && init?.method === "POST") {
      const parsed = JSON.parse(String(init.body)) as { body: string };
      const isFail = comments.length === 1;
      comments.push({
        body: parsed.body,
        settledBeforePost: !host.repository
          .listPendingDeliveries()
          .some(({ id }) => id === (isFail ? "unauth-fail" : "unauth-ok")),
      });
      maybeResolve();
      return isFail
        ? Response.json({}, { status: 403 })
        : Response.json({ id: 2 }, { status: 201 });
    }
    return undefined;
  });
  for (const [id, commentId] of [
    ["unauth-ok", 7001],
    ["unauth-fail", 7002],
  ] as const) {
    recordQueueWebhookDelivery({
      repository: host.repository,
      deliveryId: id,
      eventName: "issue_comment",
      payload: {
        action: "created",
        installation: { id: Number(sample.installationId) },
        repository: {
          id: Number(sample.repositoryId),
          full_name: `${sample.owner}/${sample.name}`,
        },
        issue: { number: 1, pull_request: {} },
        comment: {
          id: commentId,
          body: "/grom queue",
          created_at: new Date().toISOString(),
          user: { id: 40004, login: "outsider", type: "User" },
        },
      },
      receivedAtMs: Date.now(),
      nextId: () => id,
    });
  }
  const stopped = Promise.withResolvers<never>();
  try {
    host.start(stopped.reject);
    await Promise.race([allPosted.promise, stopped.promise]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(reactions, [
      { commentId: "7001", body: { content: "confused" }, settledBeforePost: true },
      { commentId: "7002", body: { content: "confused" }, settledBeforePost: true },
    ]);
    assert.equal(comments.length, 2);
    assert.ok(
      comments.every((c) => c.settledBeforePost && c.body.includes("command_unauthorized")),
    );
    assert.deepEqual(
      host.repository.listDeliveriesWithReason("100", "command_unauthorized").map(({ id }) => id),
      ["unauth-ok", "unauth-fail"],
    );
    assert.equal(logs.filter((l) => l.event === "queue.command_rejected").length, 2);
    assert.deepEqual(
      logs
        .filter((l) => l.event === "queue.command_rejection_notify_failed")
        .map(({ status, reasonCode }) => ({ status, reasonCode })),
      [{ status: "403", reasonCode: "command_rejection_notify_failed" }],
    );
  } finally {
    await host.close();
  }
});

test("stale-head queue commands are never swallowed silently in active mode", {
  timeout: 10_000,
}, async (t) => {
  t.mock.method(Math, "random", () => 0);
  t.mock.method(QueueGitMirror.prototype, "fetch", async () => ({ status: "fetched" }) as const);
  const activeInstance = parseGromConfig("version: 1\nqueue:\n  enabled: true\n  mode: active\n");
  const { host } = await openRegisteredQueue(t, [sample], "60", activeInstance, "1");
  t.after(() => host.close());
  const logs: { event: string; reasonCode?: string }[] = [];
  const write = process.stdout.write.bind(process.stdout);
  t.mock.method(process.stdout, "write", (...args: Parameters<typeof write>) => {
    const line = String(args[0]);
    if (line.includes('"event":"queue.command_')) logs.push(JSON.parse(line));
    return write(...args);
  });
  const base = "a".repeat(40);
  const reactions: string[] = [];
  const comments: string[] = [];
  const posted = Promise.withResolvers<void>();
  const maybeResolve = () => {
    if (reactions.length === 1 && comments.length === 1) posted.resolve();
  };
  mockQueueReads(t, [sample], (_reg, resource, _url, init) => {
    if (resource === "/contents/.grom/grom.yaml") {
      return Response.json({
        type: "file",
        encoding: "base64",
        content: Buffer.from("version: 1\nqueue:\n  enabled: true\n  mode: active\n").toString(
          "base64",
        ),
        sha: base,
      });
    }
    if (resource === "/pulls/1") {
      return Response.json({
        number: 1,
        state: "open",
        draft: false,
        mergeable: true,
        mergeable_state: "clean",
        merged_at: null,
        merge_commit_sha: null,
        labels: [],
        updated_at: new Date().toISOString(),
        base: { ref: "main", sha: base, repo: { id: 100 } },
        head: { sha: "b".repeat(40), repo: { id: 100 } },
      });
    }
    if (resource === "/issues/comments/7010/reactions" && init?.method === "POST") {
      reactions.push(JSON.parse(String(init.body)).content as string);
      maybeResolve();
      return Response.json({ id: 1 }, { status: 201 });
    }
    if (resource === "/issues/1/comments" && init?.method === "POST") {
      comments.push(JSON.parse(String(init.body)).body as string);
      maybeResolve();
      return Response.json({ id: 2 }, { status: 201 });
    }
    return undefined;
  });
  recordQueueWebhookDelivery({
    repository: host.repository,
    deliveryId: "stale-cmd",
    eventName: "issue_comment",
    payload: {
      action: "created",
      installation: { id: Number(sample.installationId) },
      repository: {
        id: Number(sample.repositoryId),
        full_name: `${sample.owner}/${sample.name}`,
      },
      issue: { number: 1, pull_request: {} },
      comment: {
        id: 7010,
        body: "/grom queue",
        created_at: new Date().toISOString(),
        user: { id: 30003, login: "maintainer", type: "User" },
      },
    },
    receivedAtMs: Date.now(),
    nextId: () => "stale-cmd",
  });
  const stopped = Promise.withResolvers<never>();
  try {
    host.start(stopped.reject);
    await Promise.race([posted.promise, stopped.promise]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(reactions, ["confused"]);
    assert.equal(comments.length, 1);
    assert.ok(comments[0]?.includes("command_stale_head"));
    assert.deepEqual(
      host.repository.listDeliveriesWithReason("100", "command_stale_head").map(({ id }) => id),
      ["stale-cmd"],
    );
    assert.deepEqual(
      logs,
      [{ event: "queue.command_rejected", reasonCode: "command_stale_head" }].map((expected) => ({
        ...logs[0],
        ...expected,
      })),
    );
  } finally {
    await host.close();
  }
});

test("dormant and shadow queues settle unauthorized commands without minting write tokens or posting reactions", {
  timeout: 10_000,
}, async (t) => {
  t.mock.method(Math, "random", () => 0);
  t.mock.method(QueueGitMirror.prototype, "fetch", async () => ({ status: "fetched" }) as const);
  const shadowInstance = parseGromConfig("version: 1\nqueue:\n  enabled: true\n  mode: shadow\n");
  const { host } = await openRegisteredQueue(t, [sample, sibling], "60", shadowInstance, "1");
  t.after(() => host.close());
  host.repository.recordPrSnapshot({
    id: "snap-1",
    repositoryId: sample.repositoryId,
    prNumber: 1,
    headSha: "b".repeat(40),
    baseRef: "main",
    draft: false,
    mergeableState: "clean",
    readiness: "eligible",
    readinessReason: null,
    mergedAtMs: null,
    mergeCommitSha: null,
    observedAtMs: Date.now() - 60_000,
  });
  const settled = Promise.withResolvers<void>();
  let rejectedLogs = 0;
  const write = process.stdout.write.bind(process.stdout);
  t.mock.method(process.stdout, "write", (...args: Parameters<typeof write>) => {
    const line = String(args[0]);
    if (line.includes('"event":"queue.command_rejected"')) {
      rejectedLogs++;
      if (rejectedLogs === 2) settled.resolve();
    }
    return write(...args);
  });
  const base = "a".repeat(40);
  const settledIds = new Set<string>();
  const bothSettled = Promise.withResolvers<void>();
  const markProcessed = host.repository.markDeliveryProcessed.bind(host.repository);
  t.mock.method(
    host.repository,
    "markDeliveryProcessed",
    (...args: Parameters<typeof markProcessed>) => {
      const result = markProcessed(...args);
      if (args[3] === "command_unauthorized") {
        settledIds.add(args[0]);
        if (settledIds.size === 2) bothSettled.resolve();
      }
      return result;
    },
  );
  const writeTokenMints: Record<string, string>[] = [];
  const writeRequests: string[] = [];
  mockQueueReads(
    t,
    [sample, sibling],
    (reg, resource, _url, init) => {
      if (resource === "/contents/.grom/grom.yaml") {
        const yaml =
          reg.repositoryId === sample.repositoryId
            ? "version: 1\nqueue:\n  enabled: true\n  mode: shadow\n"
            : "version: 1\nqueue:\n  enabled: false\n";
        return Response.json({
          type: "file",
          encoding: "base64",
          content: Buffer.from(yaml).toString("base64"),
          sha: base,
        });
      }
      if (resource === "/pulls/1") {
        return Response.json({
          number: 1,
          state: "open",
          draft: false,
          mergeable: true,
          mergeable_state: "clean",
          merged_at: null,
          merge_commit_sha: null,
          labels: [],
          updated_at: new Date().toISOString(),
          base: { ref: "main", sha: base, repo: { id: Number(reg.repositoryId) } },
          head: { sha: "b".repeat(40), repo: { id: Number(reg.repositoryId) } },
        });
      }
      if (resource === "/collaborators/outsider/permission") {
        return Response.json({ permission: "read", user: { id: 40004, login: "outsider" } });
      }
      if (init?.method !== undefined && init.method !== "GET") {
        writeRequests.push(`${init.method} ${resource}`);
        return Response.json({}, { status: 201 });
      }
      return undefined;
    },
    (permissions) => {
      if (Object.values(permissions).includes("write")) writeTokenMints.push(permissions);
    },
  );
  for (const [reg, id, body] of [
    [sample, "shadow-unauth", "/grom queue"],
    [sibling, "dormant-unauth", "/grom queue remove"],
  ] as const) {
    recordQueueWebhookDelivery({
      repository: host.repository,
      deliveryId: id,
      eventName: "issue_comment",
      payload: {
        action: "created",
        installation: { id: Number(reg.installationId) },
        repository: { id: Number(reg.repositoryId), full_name: `${reg.owner}/${reg.name}` },
        issue: { number: 1, pull_request: {} },
        comment: {
          id: 8001,
          body,
          created_at: new Date().toISOString(),
          user: { id: 40004, login: "outsider", type: "User" },
        },
      },
      receivedAtMs: Date.now(),
      nextId: () => id,
    });
  }
  const stopped = Promise.withResolvers<never>();
  try {
    host.start(stopped.reject);
    await Promise.race([bothSettled.promise, stopped.promise]);
    await Promise.race([settled.promise, stopped.promise]);
    assert.equal(rejectedLogs, 2);
    assert.deepEqual(writeTokenMints, []);
    assert.deepEqual(writeRequests, []);
    assert.deepEqual(
      host.repository.listDeliveriesWithReason("100", "command_unauthorized").map(({ id }) => id),
      ["shadow-unauth"],
    );
    assert.deepEqual(
      host.repository.listDeliveriesWithReason("101", "command_unauthorized").map(({ id }) => id),
      ["dormant-unauth"],
    );
  } finally {
    await host.close();
  }
});

test("authorized /grom queue command persists head_sha across host restarts", {
  timeout: 10_000,
}, async (t) => {
  t.mock.method(Math, "random", () => 0);
  t.mock.method(QueueGitMirror.prototype, "fetch", async () => ({ status: "fetched" }) as const);
  const shadowInstance = parseGromConfig("version: 1\nqueue:\n  enabled: true\n  mode: shadow\n");
  const { host, root } = await openRegisteredQueue(t, [sample], "60", shadowInstance, "1");
  const base = "a".repeat(40);
  const head = "b".repeat(40);
  const settled = Promise.withResolvers<void>();
  const markProcessed = host.repository.markDeliveryProcessed.bind(host.repository);
  t.mock.method(
    host.repository,
    "markDeliveryProcessed",
    (...args: Parameters<typeof markProcessed>) => {
      const result = markProcessed(...args);
      if (args[0] === "cmd-1" && args[3] === "command_authorized") settled.resolve();
      return result;
    },
  );
  mockQueueReads(t, [sample], (_reg, resource) => {
    if (resource === "/contents/.grom/grom.yaml") {
      return Response.json({
        type: "file",
        encoding: "base64",
        content: Buffer.from("version: 1\nqueue:\n  enabled: true\n  mode: shadow\n").toString(
          "base64",
        ),
        sha: base,
      });
    }
    if (resource === "/pulls/1") {
      return Response.json({
        number: 1,
        state: "open",
        draft: false,
        mergeable: true,
        mergeable_state: "clean",
        merged_at: null,
        merge_commit_sha: null,
        labels: [],
        updated_at: new Date().toISOString(),
        base: { ref: "main", sha: base, repo: { id: Number(sample.repositoryId) } },
        head: { sha: head, repo: { id: Number(sample.repositoryId) } },
      });
    }
    if (resource === "/collaborators/maintainer/permission") {
      return Response.json({ permission: "write", user: { id: 30003, login: "maintainer" } });
    }
    return undefined;
  });
  const now = Date.now();
  recordQueueWebhookDelivery({
    repository: host.repository,
    deliveryId: "pr-open-1",
    eventName: "pull_request",
    payload: {
      action: "opened",
      installation: { id: Number(sample.installationId) },
      repository: { id: Number(sample.repositoryId), full_name: `${sample.owner}/${sample.name}` },
      pull_request: { number: 1, head: { sha: head } },
    },
    receivedAtMs: now - 2_000,
    nextId: () => "pr-open-1",
  });
  recordQueueWebhookDelivery({
    repository: host.repository,
    deliveryId: "cmd-1",
    eventName: "issue_comment",
    payload: {
      action: "created",
      installation: { id: Number(sample.installationId) },
      repository: { id: Number(sample.repositoryId), full_name: `${sample.owner}/${sample.name}` },
      issue: { number: 1, pull_request: {} },
      comment: {
        id: 9001,
        body: "/grom queue",
        created_at: new Date(now - 1_000).toISOString(),
        user: { id: 30003, login: "maintainer", type: "User" },
      },
    },
    receivedAtMs: now,
    nextId: () => "cmd-1",
  });
  const stopped = Promise.withResolvers<never>();
  try {
    host.start(stopped.reject);
    await Promise.race([settled.promise, stopped.promise]);
  } finally {
    await host.close();
  }
  const reopened = await openQueueRepository(join(root, "queue", "grom-queue.sqlite"));
  try {
    const authorized = reopened.listDeliveriesWithReason(sample.repositoryId, "command_authorized");
    assert.equal(authorized.length, 1);
    assert.equal(authorized[0]?.headSha, head);
  } finally {
    await reopened.close();
  }
});

test("rejected check_run requeue command skips comment reaction and posts explanatory PR comment", {
  timeout: 10_000,
}, async (t) => {
  t.mock.method(Math, "random", () => 0);
  t.mock.method(QueueGitMirror.prototype, "fetch", async () => ({ status: "fetched" }) as const);
  const activeInstance = parseGromConfig(
    "version: 1\nqueue:\n  enabled: true\n  mode: active\n  checkRun:\n    enabled: true\n",
  );
  const { host } = await openRegisteredQueue(t, [sample], "60", activeInstance, "1");
  const head = "1".repeat(40);
  const base = "b".repeat(40);
  const logs: { event: string; status?: string; reasonCode?: string }[] = [];
  const write = process.stdout.write.bind(process.stdout);
  t.mock.method(process.stdout, "write", (...args: Parameters<typeof write>) => {
    const line = String(args[0]);
    if (line.includes('"event":"queue.command_')) logs.push(JSON.parse(line));
    return write(...args);
  });
  const postedComments: { prNumber: string; body: string }[] = [];
  const postedReactions: string[] = [];
  const commented = Promise.withResolvers<void>();
  mockQueueReads(t, [sample], (_reg, resource, _url, init) => {
    if (resource === "/contents/.grom/grom.yaml") {
      return Response.json({
        type: "file",
        encoding: "base64",
        content: Buffer.from(
          "version: 1\nqueue:\n  enabled: true\n  mode: active\n  checkRun:\n    enabled: true\n  optIn:\n    commands: true\n",
        ).toString("base64"),
        sha: base,
      });
    }
    if (resource === "/pulls/1") {
      return Response.json({
        number: 1,
        state: "open",
        draft: false,
        mergeable: true,
        mergeable_state: "clean",
        merged_at: null,
        merge_commit_sha: null,
        labels: [],
        updated_at: new Date().toISOString(),
        base: { ref: "main", sha: base, repo: { id: Number(sample.repositoryId) } },
        head: { sha: head, repo: { id: Number(sample.repositoryId) } },
      });
    }
    if (resource === `/commits/${head}/check-runs`) {
      return Response.json({
        total_count: 1,
        check_runs: [
          {
            id: 9001,
            name: "grom/queue",
            external_id: `grom-queue:${sample.repositoryId}:1:${head}`,
            status: "completed",
            app: { id: 1, slug: "grom" },
          },
        ],
      });
    }
    if (resource === "/collaborators/outsider/permission") {
      return Response.json({ permission: "read", user: { id: 40004, login: "outsider" } });
    }
    if (/^\/issues\/comments\/\d+\/reactions$/u.test(resource) && init?.method === "POST") {
      postedReactions.push(resource);
      return Response.json({}, { status: 201 });
    }
    if (resource === "/issues/1/comments" && init?.method === "POST") {
      postedComments.push({
        prNumber: "1",
        body: String((JSON.parse(String(init.body ?? "{}")) as { body?: string }).body ?? ""),
      });
      commented.resolve();
      return Response.json({ id: 2 }, { status: 201 });
    }
    return undefined;
  });
  recordQueueWebhookDelivery({
    repository: host.repository,
    deliveryId: "cr-unauth-1",
    eventName: "check_run",
    payload: {
      action: "requested_action",
      installation: { id: Number(sample.installationId) },
      repository: { id: Number(sample.repositoryId), full_name: `${sample.owner}/${sample.name}` },
      check_run: {
        id: 9001,
        name: "grom/queue",
        external_id: `grom-queue:${sample.repositoryId}:1:${head}`,
        head_sha: head,
        app: { id: 1 },
        pull_requests: [{ number: 1 }],
      },
      requested_action: { identifier: "requeue" },
      sender: { id: 40004, login: "outsider", type: "User" },
    },
    receivedAtMs: Date.now(),
    nextId: () => "cr-unauth-1",
  });
  const stopped = Promise.withResolvers<never>();
  try {
    host.start(stopped.reject);
    await Promise.race([commented.promise, stopped.promise]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(postedReactions, []);
    assert.equal(postedComments.length, 1);
    assert.match(postedComments[0]?.body ?? "", /command_unauthorized/u);
    assert.equal(logs.filter((l) => l.event === "queue.command_rejected").length, 1);
  } finally {
    await host.close();
  }
});

test("webhooks and scheduled cycles both discover queue members from the current listing", {
  timeout: 15_000,
}, async (t) => {
  t.mock.method(Math, "random", () => 0);
  const root = await mkdtemp(join(tmpdir(), "queue-runtime-full-poll-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const keyPath = join(root, "queue.pem");
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  await writeFile(keyPath, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });

  const base = "a".repeat(40);
  const head = "1".repeat(40);
  const cycleRequests: string[][] = [];
  let currentRequests: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string | URL, init?: RequestInit) => {
    const url = new URL(input);
    const { pathname, search } = url;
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
    const repoPath = `/repos/${sample.owner}/${sample.name}`;
    if (pathname === repoPath) {
      return Response.json({
        id: Number(sample.repositoryId),
        full_name: `${sample.owner}/${sample.name}`,
        default_branch: "main",
      });
    }
    const resource = pathname.slice(repoPath.length);
    currentRequests.push(`${resource}${search}`);
    if (resource === "/branches/main") {
      return Response.json({
        commit: { sha: base },
        protection: { enabled: false, required_status_checks: { contexts: [], checks: [] } },
      });
    }
    if (resource === "/rules/branches/main") return Response.json([]);
    if (resource === "/contents/.grom/grom.yaml") {
      return Response.json({
        type: "file",
        encoding: "base64",
        content: Buffer.from("version: 1\nqueue:\n  enabled: true\n  mode: shadow\n").toString(
          "base64",
        ),
        sha: base,
      });
    }
    if (resource === "/pulls") {
      return Response.json([{ number: 1, updated_at: new Date().toISOString() }]);
    }
    if (resource === "/pulls/1") {
      return Response.json({
        number: 1,
        state: "open",
        draft: false,
        mergeable: true,
        mergeable_state: "clean",
        labels: [],
        head: { sha: head, repo: { id: Number(sample.repositoryId) } },
        base: { ref: "main", sha: base, repo: { id: Number(sample.repositoryId) } },
        merged_at: null,
        merge_commit_sha: null,
      });
    }
    if (/^\/commits\/[0-9a-f]{40}\/check-runs$/u.test(resource)) {
      return Response.json({ check_runs: [] });
    }
    if (/^\/commits\/[0-9a-f]{40}\/statuses$/u.test(resource)) return Response.json([]);
    if (resource === "/actions/runs") return Response.json({ workflow_runs: [] });
    return Response.json({}, { status: 404 });
  });

  const host = await openHostedQueueRuntime(
    {
      appId: "7",
      installationId: "8",
      privateKeyPath: keyPath,
      repositories: [sample],
      instanceConfig: enabledInstance,
    },
    {
      GROM_HOST_STATE_PATH: root,
      GROM_QUEUE_POLL_INTERVAL_SECONDS: "3",
      GROM_QUEUE_WEBHOOK_DEBOUNCE_SECONDS: "1",
      GROM_QUEUE_RECONCILE_INTERVAL_SECONDS: "60",
    },
  );
  assert.ok(host);

  let cycleCount = 0;
  const firstDone = Promise.withResolvers<void>();
  const webhookDone = Promise.withResolvers<void>();
  const fullPollDone = Promise.withResolvers<void>();
  const recordCycle = host.repository.recordPollCycle.bind(host.repository);
  t.mock.method(host.repository, "recordPollCycle", (cycle: Parameters<typeof recordCycle>[0]) => {
    const recorded = recordCycle(cycle);
    cycleCount += 1;
    cycleRequests.push(currentRequests);
    currentRequests = [];
    if (cycleCount === 1) firstDone.resolve();
    else if (cycleCount === 2) webhookDone.resolve();
    else if (cycleRequests.at(-1)?.some((req) => req.includes("/pulls?state=open"))) {
      if (cycleCount > 2) fullPollDone.resolve();
    }
    return recorded;
  });

  const stopped = Promise.withResolvers<never>();
  try {
    host.start(stopped.reject);
    await Promise.race([firstDone.promise, stopped.promise]);
    assert.ok(
      cycleRequests[0]?.some((req) => req.includes("/pulls?state=open")),
      "initial cycle must perform a full open-PR crawl",
    );

    recordQueueWebhookDelivery({
      repository: host.repository,
      deliveryId: "targeted-1",
      eventName: "pull_request",
      payload: {
        action: "labeled",
        installation: { id: Number(sample.installationId) },
        repository: {
          id: Number(sample.repositoryId),
          full_name: `${sample.owner}/${sample.name}`,
        },
        pull_request: { number: 1, head: { sha: head } },
      },
      receivedAtMs: Date.now(),
      nextId: () => "targeted-1",
    });
    host.notify(sample.repositoryId);
    await Promise.race([webhookDone.promise, stopped.promise]);
    assert.equal(
      cycleRequests[1]?.some((req) => req.includes("/pulls?state=open")),
      true,
      "webhook cycle must refresh membership",
    );
    assert.ok(
      cycleRequests[1]?.some((req) => req === "/pulls/1"),
      "targeted webhook cycle must still refresh PR #1",
    );

    await Promise.race([fullPollDone.promise, stopped.promise]);
    assert.ok(
      cycleRequests.slice(2).some((reqs) => reqs.some((req) => req.includes("/pulls?state=open"))),
      "scheduled discovery must resume after the webhook",
    );
  } finally {
    await host.close();
  }
});

test("command rejection notification 403 falls back to update-only grom/queue check run and logs diagnostics", {
  timeout: 10_000,
}, async (t) => {
  t.mock.method(Math, "random", () => 0);
  t.mock.method(QueueGitMirror.prototype, "fetch", async () => ({ status: "fetched" }) as const);
  const activeInstance = parseGromConfig(
    "version: 1\nqueue:\n  enabled: true\n  mode: active\n  checkRun:\n    enabled: true\n",
  );
  const { host } = await openRegisteredQueue(t, [sample], "60", activeInstance, "1");
  t.after(() => host.close());
  const logs: { event: string; reasonCode?: string; status?: string; checkRunId?: string }[] = [];
  const write = process.stdout.write.bind(process.stdout);
  t.mock.method(process.stdout, "write", (...args: Parameters<typeof write>) => {
    const line = String(args[0]);
    if (line.includes('"event":"queue.command_rejection_')) logs.push(JSON.parse(line));
    return write(...args);
  });

  const base = "a".repeat(40);
  const head1 = "b".repeat(40);
  const head2 = "c".repeat(40);
  const patchedCheckRuns: Array<{ id: string; body: Record<string, unknown> }> = [];
  const postedCheckRuns: unknown[] = [];
  const fallbackHandled = Promise.withResolvers<void>();
  const maybeResolve = () => {
    if (
      logs.some((l) => l.event === "queue.command_rejection_fallback_published") &&
      logs.some((l) => l.event === "queue.command_rejection_fallback_skipped")
    ) {
      fallbackHandled.resolve();
    }
  };

  mockQueueReads(t, [sample], (_reg, resource, _url, init) => {
    if (resource === "/contents/.grom/grom.yaml") {
      return Response.json({
        type: "file",
        encoding: "base64",
        content: Buffer.from(
          "version: 1\nqueue:\n  enabled: true\n  mode: active\n  checkRun:\n    enabled: true\n",
        ).toString("base64"),
        sha: base,
      });
    }
    if (resource === "/pulls/1") {
      return Response.json({
        number: 1,
        state: "open",
        draft: false,
        mergeable: true,
        mergeable_state: "clean",
        merged_at: null,
        merge_commit_sha: null,
        labels: [],
        updated_at: new Date().toISOString(),
        base: { ref: "main", sha: base, repo: { id: 100 } },
        head: { sha: head1, repo: { id: 100 } },
      });
    }
    if (resource === "/pulls/2") {
      return Response.json({
        number: 2,
        state: "open",
        draft: false,
        mergeable: true,
        mergeable_state: "clean",
        merged_at: null,
        merge_commit_sha: null,
        labels: [],
        updated_at: new Date().toISOString(),
        base: { ref: "main", sha: base, repo: { id: 100 } },
        head: { sha: head2, repo: { id: 100 } },
      });
    }
    if (resource === "/collaborators/outsider/permission") {
      return Response.json({ permission: "read", user: { id: 40004, login: "outsider" } });
    }
    if (
      (resource === "/issues/comments/8001/reactions" ||
        resource === "/issues/comments/8002/reactions" ||
        resource === "/issues/1/comments" ||
        resource === "/issues/2/comments") &&
      init?.method === "POST"
    ) {
      return Response.json({}, { status: 403 });
    }
    if (resource === `/commits/${head1}/check-runs`) {
      return Response.json({
        check_runs: [
          {
            id: 9501,
            name: "grom/queue",
            external_id: `grom-queue:${sample.repositoryId}:1:${head1}`,
            status: "queued",
            output: {
              title: "Waiting in the merge queue",
              summary: `Pull request #1 at \`${head1}\` is waiting in the merge queue.`,
            },
            app: { id: 7, slug: "grom" },
          },
        ],
      });
    }
    if (resource === `/commits/${head2}/check-runs`) {
      return Response.json({ check_runs: [] });
    }
    if (resource === "/check-runs" && init?.method === "POST") {
      postedCheckRuns.push(JSON.parse(String(init.body)));
      return Response.json({ id: 9999 }, { status: 201 });
    }
    if (resource === "/check-runs/9501" && init?.method === "PATCH") {
      const parsed = JSON.parse(String(init.body)) as Record<string, unknown>;
      patchedCheckRuns.push({ id: "9501", body: parsed });
      setImmediate(maybeResolve);
      return Response.json({ id: 9501 });
    }
    return undefined;
  });

  for (const [id, prNumber, commentId] of [
    ["fallback-hit", 1, 8001],
    ["fallback-absent", 2, 8002],
  ] as const) {
    recordQueueWebhookDelivery({
      repository: host.repository,
      deliveryId: id,
      eventName: "issue_comment",
      payload: {
        action: "created",
        installation: { id: Number(sample.installationId) },
        repository: {
          id: Number(sample.repositoryId),
          full_name: `${sample.owner}/${sample.name}`,
        },
        issue: { number: prNumber, pull_request: {} },
        comment: {
          id: commentId,
          body: "/grom queue",
          created_at: new Date().toISOString(),
          user: { id: 40004, login: "outsider", type: "User" },
        },
      },
      receivedAtMs: Date.now(),
      nextId: () => id,
    });
  }

  const stopped = Promise.withResolvers<never>();
  try {
    host.start(stopped.reject);
    await Promise.race([fallbackHandled.promise, stopped.promise]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(postedCheckRuns.length, 0);
    assert.ok(patchedCheckRuns.length >= 1);
    const patchedBody = patchedCheckRuns[0]?.body as {
      status?: string;
      conclusion?: string;
      output?: { title?: string; summary?: string };
    };
    assert.equal(patchedBody.status, undefined);
    assert.equal(patchedBody.conclusion, undefined);
    assert.ok(patchedBody.output?.summary?.includes("was rejected"));
    assert.ok(patchedBody.output?.summary?.includes("command_stale_head"));
    // Subsequent QueueCheckRunSync.sync() preserves the rejection note in output.summary.
    for (const patch of patchedCheckRuns) {
      const summary = (patch.body as { output?: { summary?: string } }).output?.summary;
      assert.ok(summary?.includes("command_stale_head"));
    }
    assert.ok(
      logs.some(
        (l) => l.event === "queue.command_rejection_fallback_published" && l.status === "updated",
      ),
    );
    assert.ok(
      logs.some(
        (l) =>
          l.event === "queue.command_rejection_fallback_skipped" &&
          l.reasonCode === "check_run_absent",
      ),
    );
  } finally {
    await host.close();
  }
});
