import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import Database from "better-sqlite3";
import { digestJson } from "./engines/contract.js";
import {
  createGitHubWebhookServer,
  loadGitHubWebhookMaxBodyBytes,
  maxGitHubWebhookBodyBytes,
} from "./github-webhook-server.js";
import { openQueueRepository, QueueEventConflictError } from "./storage/queue-sqlite-repository.js";
import { openCoordinatorRepository } from "./storage/sqlite-repository.js";

const secret = "test-webhook-secret";

function signature(body: string): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

function pullRequestPayload(action: "opened" | "synchronize" = "opened"): string {
  return JSON.stringify({
    action,
    number: 42,
    installation: { id: 100000001 },
    repository: { id: 200000001 },
    pull_request: { number: 42 },
  });
}

function issuePayload(action: "opened" | "edited" = "opened"): string {
  return JSON.stringify({
    action,
    installation: { id: 100000001 },
    repository: { id: 200000001 },
    issue: { number: 7 },
  });
}

function commandPayload(
  options: {
    readonly action?: "created" | "edited" | "deleted";
    readonly body?: string;
    readonly actorType?: "User" | "Bot";
  } = {},
): string {
  return JSON.stringify({
    action: options.action ?? "created",
    installation: { id: 100000001 },
    repository: { id: 200000001 },
    issue: { number: 42, pull_request: { url: "https://api.github.test/pulls/42" } },
    comment: { id: 9001, body: options.body ?? "/grom review" },
    sender: {
      id: 7001,
      login: options.actorType === "Bot" ? "grom[bot]" : "maintainer",
      type: options.actorType ?? "User",
    },
  });
}

async function listen(server: ReturnType<typeof createGitHubWebhookServer>): Promise<string> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address() as AddressInfo;
  return `http://127.0.0.1:${address.port}`;
}

async function close(server: ReturnType<typeof createGitHubWebhookServer>): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error === undefined ? resolve() : reject(error)));
  });
}

async function queueWebhookFixture(
  t: TestContext,
  enableQueue = true,
  servedRepositoryIds = new Set(["200000001"]),
) {
  const directory = mkdtempSync(join(tmpdir(), "grom-webhook-queue-"));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  const queuePath = join(directory, "queue.sqlite");
  const queue = await openQueueRepository(queuePath);
  const callbacks = { reviews: 0, commands: 0, queue: 0 };
  const errors: unknown[] = [];
  const queueNotifications: string[] = [];
  const server = createGitHubWebhookServer({
    repository,
    ...(enableQueue ? { queueRepository: queue, servedRepositoryIds } : {}),
    webhookSecret: secret,
    installationId: "100000001",
    repositoryId: "200000001",
    repositories: [
      { installationId: "100000001", repositoryId: "200000001", owner: "acme", name: "work" },
      { installationId: "100000001", repositoryId: "200000002", owner: "acme", name: "other" },
    ],
    onError: (error) => errors.push(error),
    onEligiblePullRequestDelivery: () => {
      callbacks.reviews += 1;
    },
    onReviewCommandDelivery: () => {
      callbacks.commands += 1;
    },
    onQueueDelivery: (repositoryId) => {
      queueNotifications.push(repositoryId);
      callbacks.queue += 1;
    },
  });
  t.after(async () => {
    await queue.close();
    await repository.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const send = async (
    event: string,
    payload: Record<string, unknown>,
    headers: Record<string, string> = {},
    indent?: number,
  ): Promise<number> => {
    const body = JSON.stringify(
      {
        installation: { id: 100000001 },
        repository: { id: 200000001, full_name: "Acme/Work" },
        ...payload,
      },
      null,
      indent,
    );
    const request = new IncomingMessage(new Socket());
    request.method = "POST";
    request.url = "/webhooks/github";
    request.headers = {
      "x-github-delivery": randomUUID(),
      "x-github-event": event,
      "x-hub-signature-256": signature(body),
      ...headers,
    };
    request.push(Buffer.from(body));
    request.push(null);
    const response = new ServerResponse(request);
    await new Promise<void>((resolve) => {
      t.mock.method(response, "end", () => {
        resolve();
        return response;
      });
      server.emit("request", request, response);
    });
    await new Promise((resolve) => setImmediate(resolve));
    return response.statusCode;
  };
  return { send, queue, queuePath, databasePath, callbacks, errors, queueNotifications };
}

test("queue-only webhook deliveries require signature, delivery ID and repository authority", async (t) => {
  const { send, queue, databasePath, callbacks } = await queueWebhookFixture(t);
  const status = { sha: "b".repeat(40) };
  assert.equal(await send("status", status, { "x-hub-signature-256": "invalid" }), 401);
  assert.equal(await send("status", status, { "x-github-delivery": "invalid id" }), 400);
  assert.equal(await send("status", { ...status, installation: {} }), 400);
  assert.equal(await send("status", { ...status, installation: { id: 2 } }), 403);
  assert.equal(
    await send("status", { ...status, repository: { id: 200000002, full_name: "acme/work" } }),
    403,
  );
  assert.equal(
    await send("status", { ...status, repository: { id: 200000001, full_name: "acme/other" } }),
    403,
  );
  assert.equal(await send("status", { sha: "invalid" }), 400);
  assert.deepEqual(queue.listPendingDeliveries(), []);
  assert.equal(callbacks.queue, 0);

  assert.equal(await send("pull_request_review", { action: "submitted" }), 202);
  assert.equal(await send("check_run", { action: "completed" }), 202);
  assert.equal(await send("check_suite", { action: "rerequested" }), 202);
  assert.equal(await send("status", status), 202);
  assert.equal(await send("push", { after: "b".repeat(40) }), 202);
  assert.equal(await send("unhandled", {}), 204);
  assert.deepEqual(
    queue.listPendingDeliveries().map(({ eventName }) => eventName),
    ["pull_request_review", "check_run", "check_suite", "status", "push"],
  );
  assert.deepEqual(callbacks, { reviews: 0, commands: 0, queue: 5 });
  const database = new Database(databasePath, { readonly: true });
  try {
    assert.equal(database.prepare("SELECT count(*) FROM deliveries").pluck().get(), 0);
  } finally {
    database.close();
  }
});

test("queue webhooks wake pending deliveries, retain ignored deliveries and reject digest conflicts", async (t) => {
  const { send, queue, queuePath, callbacks, errors } = await queueWebhookFixture(t);
  const headers = { "x-github-delivery": "same-delivery" };
  const status = { sha: "b".repeat(40), extra: "unused" };
  assert.equal(await send("status", status, headers, 2), 202);
  assert.equal(await send("status", status, headers, 2), 202);
  assert.equal(callbacks.queue, 2);
  const [delivery] = queue.listPendingDeliveries();
  assert.ok(delivery);
  const rawBody = JSON.stringify(
    {
      installation: { id: 100000001 },
      repository: { id: 200000001, full_name: "Acme/Work" },
      ...status,
    },
    null,
    2,
  );
  assert.equal(
    delivery.payloadDigest,
    `sha256:${createHash("sha256").update(rawBody).digest("hex")}`,
  );
  assert.equal(delivery.payloadJson, "{}");
  assert.equal(queue.markDeliveryProcessed(delivery.id, "processed", delivery.receivedAtMs), true);
  assert.equal(await send("status", status, headers, 2), 202);
  assert.equal(await send("status", status, headers), 503);
  assert.equal(await send("status", { ...status, extra: "changed" }, headers, 2), 503);
  assert.equal(errors.length, 2);
  assert.ok(errors.every((error) => error instanceof QueueEventConflictError));
  assert.equal(await send("check_run", { action: "requested_action" }), 202);
  assert.equal(await send("push", { after: "0".repeat(40) }), 202);
  assert.equal(callbacks.queue, 2);
  assert.deepEqual(queue.listPendingDeliveries(), []);
  const database = new Database(queuePath, { readonly: true });
  try {
    assert.deepEqual(
      database
        .prepare(
          "SELECT event_name, disposition, reason_code, head_sha FROM queue_deliveries ORDER BY rowid",
        )
        .all(),
      [
        { event_name: "status", disposition: "processed", reason_code: null, head_sha: status.sha },
        {
          event_name: "check_run",
          disposition: "ignored",
          reason_code: "unsupported_action",
          head_sha: null,
        },
        {
          event_name: "push",
          disposition: "ignored",
          reason_code: "branch_deleted",
          head_sha: null,
        },
      ],
    );
  } finally {
    database.close();
  }
});

test("shared webhooks retain review and command handling with independent queue eligibility", async (t) => {
  const { send, queue, queuePath, callbacks, errors } = await queueWebhookFixture(t);
  const pr = { number: 42, pull_request: { number: 42, head: { sha: "a".repeat(40) } } };
  const command = {
    issue: { number: 42, pull_request: {} },
    comment: { id: 10, body: "/grom review" },
    sender: { id: 20, login: "maintainer", type: "User" },
  };
  const triage = {
    ...command,
    issue: { number: 7 },
    comment: { id: 11, body: "/grom triage" },
  };
  assert.equal(await send("pull_request", { ...pr, action: "opened" }), 202);
  assert.equal(await send("pull_request", { ...pr, action: "labeled" }), 202);
  assert.equal(await send("issue_comment", { ...command, action: "created" }), 202);
  assert.equal(await send("issue_comment", { ...command, action: "edited" }), 202);
  assert.equal(await send("issue_comment", { ...triage, action: "created" }), 202);
  const queueCommand = { ...command, comment: { id: 12, body: "/grom queue" } };
  assert.equal(await send("issue_comment", { ...queueCommand, action: "created" }), 202);
  assert.deepEqual(callbacks, { reviews: 1, commands: 2, queue: 3 });
  assert.deepEqual(
    queue.listPendingDeliveries().map(({ action }) => action),
    ["opened", "labeled", "created"],
  );
  const database = new Database(queuePath, { readonly: true });
  try {
    assert.deepEqual(
      database
        .prepare(
          "SELECT subject_number, disposition, reason_code FROM queue_deliveries WHERE event_name = 'issue_comment' ORDER BY rowid",
        )
        .all(),
      [
        { subject_number: 42, disposition: "ignored", reason_code: "not_queue_command" },
        { subject_number: 42, disposition: "ignored", reason_code: "unsupported_action" },
        { subject_number: 7, disposition: "ignored", reason_code: "not_pull_request" },
        { subject_number: 42, disposition: "pending", reason_code: null },
      ],
    );
  } finally {
    database.close();
  }

  const failure = new Error("queue write failed");
  const failingWrite = t.mock.method(queue, "recordDelivery", () => {
    throw failure;
  });
  assert.equal(await send("pull_request", { ...pr, action: "synchronize" }), 202);
  assert.equal(await send("issue_comment", { ...command, action: "created" }), 202);
  assert.deepEqual(callbacks, { reviews: 2, commands: 3, queue: 3 });
  const retryId = { "x-github-delivery": randomUUID() };
  assert.equal(await send("issue_comment", { ...queueCommand, action: "created" }, retryId), 503);
  assert.deepEqual(errors, [failure, failure, failure]);
  failingWrite.mock.restore();
  assert.equal(await send("issue_comment", { ...queueCommand, action: "created" }, retryId), 202);
  assert.ok(
    queue
      .listPendingDeliveries()
      .some(({ githubDeliveryId }) => githubDeliveryId === retryId["x-github-delivery"]),
  );
});

test("webhooks for other registered repositories never enter the Queue ledger", async (t) => {
  const { send, queuePath, callbacks } = await queueWebhookFixture(t);
  const repository = { id: 200000002, full_name: "Acme/Other" };
  assert.equal(await send("push", { repository, after: "a".repeat(40) }), 204);
  assert.equal(
    await send("issue_comment", {
      repository,
      action: "created",
      issue: { number: 42, pull_request: {} },
      comment: { id: 12, body: "/grom queue remove" },
      sender: { id: 18, login: "contributor", type: "User" },
    }),
    202,
  );
  const database = new Database(queuePath, { readonly: true });
  try {
    assert.deepEqual(database.prepare("SELECT id FROM queue_deliveries").all(), []);
  } finally {
    database.close();
  }
  assert.equal(callbacks.queue, 0);
});

test("queue webhooks record and notify by the authorized repository ID", async (t) => {
  const served = new Set(["200000001", "200000002"]);
  const { send, queue, queueNotifications } = await queueWebhookFixture(t, true, served);
  assert.equal(await send("status", { sha: "a".repeat(40) }), 202);
  assert.deepEqual(queueNotifications, ["200000001"]);
  assert.equal(
    await send("pull_request", {
      repository: { id: 200000002, full_name: "Acme/Other" },
      action: "opened",
      number: 42,
      pull_request: { number: 42, head: { sha: "b".repeat(40) } },
    }),
    202,
  );
  assert.deepEqual(queueNotifications, ["200000001", "200000002"]);
  assert.deepEqual(
    queue.listPendingDeliveries().map(({ repositoryId }) => repositoryId),
    ["200000001", "200000002"],
  );
});

test("queue-only events remain unsupported without a queue repository", async (t) => {
  const { send, queue, callbacks } = await queueWebhookFixture(t, false);
  for (const event of ["pull_request_review", "check_run", "check_suite", "status", "push"]) {
    assert.equal(await send(event, { installation: null }), 204);
  }
  assert.deepEqual(queue.listPendingDeliveries(), []);
  assert.deepEqual(callbacks, { reviews: 0, commands: 0, queue: 0 });
});

test("eligible PR delivery is committed before 202 and redelivery is durable duplicate", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-webhook-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const deliveryId = randomUUID();
  let eligibleCallbacks = 0;
  const lifecycle: string[] = [];
  const server = createGitHubWebhookServer({
    repository,
    webhookSecret: secret,
    installationId: "100000001",
    repositoryId: "200000001",
    onEligiblePullRequestDelivery: () => {
      eligibleCallbacks += 1;
    },
    onLifecycleEvent: ({ event, reasonCode }) => lifecycle.push(`${event}:${reasonCode ?? "none"}`),
  });
  t.after(() => close(server));
  const baseUrl = await listen(server);
  const body = pullRequestPayload();
  const headers = {
    "content-type": "application/json",
    "x-github-delivery": deliveryId,
    "x-github-event": "pull_request",
    "x-hub-signature-256": signature(body),
  };

  assert.equal(
    (await fetch(`${baseUrl}/webhooks/github`, { method: "POST", headers, body })).status,
    202,
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(eligibleCallbacks, 1);
  assert.equal(
    (await fetch(`${baseUrl}/webhooks/github`, { method: "POST", headers, body })).status,
    202,
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(eligibleCallbacks, 1);
  assert.deepEqual(lifecycle, ["webhook.accepted:none", "webhook.ignored:duplicate_delivery"]);

  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.deepEqual(
    database
      .prepare(
        `SELECT admission_state, disposition, COUNT(*) AS count
        FROM deliveries GROUP BY admission_state, disposition ORDER BY admission_state`,
      )
      .all(),
    [
      { admission_state: "decided", disposition: "duplicate", count: 1 },
      { admission_state: "pending", disposition: null, count: 1 },
    ],
  );
});

test("multi-repository admission binds ID and full name to one configured scope", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-webhook-multi-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const server = createGitHubWebhookServer({
    repository,
    webhookSecret: secret,
    installationId: "100000001",
    repositoryId: "200000001",
    repositories: [
      {
        installationId: "100000001",
        repositoryId: "200000001",
        owner: "acme",
        name: "service",
      },
      {
        installationId: "100000001",
        repositoryId: "200000002",
        owner: "acme",
        name: "worker",
      },
    ],
  });
  t.after(() => close(server));
  const baseUrl = await listen(server);
  const send = async (repositoryId: number, fullName: string) => {
    const body = JSON.stringify({
      action: "opened",
      number: 42,
      installation: { id: 100000001 },
      repository: { id: repositoryId, full_name: fullName },
      pull_request: { number: 42 },
    });
    return fetch(`${baseUrl}/webhooks/github`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-delivery": randomUUID(),
        "x-github-event": "pull_request",
        "x-hub-signature-256": signature(body),
      },
      body,
    });
  };
  assert.equal((await send(200000002, "acme/worker")).status, 202);
  assert.equal((await send(200000002, "acme/service")).status, 403);
  assert.equal((await send(200000003, "acme/worker")).status, 403);
  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.deepEqual(
    database
      .prepare(
        "SELECT repository_id AS repositoryId, COUNT(*) AS count FROM deliveries GROUP BY repository_id",
      )
      .all(),
    [{ repositoryId: "200000002", count: 1 }],
  );
});

test("configured repository registry admits automatic and manual workflows", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-webhook-pilot-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const registrations = [["200000001", "service"]] as const;
  const callbacks = { reviews: 0, triage: 0, commands: 0 };
  const server = createGitHubWebhookServer({
    repository,
    webhookSecret: secret,
    installationId: "100000001",
    repositoryId: registrations[0][0],
    repositories: registrations.map(([repositoryId, name]) => ({
      installationId: "100000001",
      repositoryId,
      owner: "acme",
      name,
    })),
    onEligiblePullRequestDelivery: () => {
      callbacks.reviews += 1;
    },
    onEligibleIssueDelivery: () => {
      callbacks.triage += 1;
    },
    onReviewCommandDelivery: () => {
      callbacks.commands += 1;
    },
  });
  t.after(() => close(server));
  const baseUrl = await listen(server);
  const send = async (eventName: string, payload: Record<string, unknown>) => {
    const body = JSON.stringify(payload);
    const response = await fetch(`${baseUrl}/webhooks/github`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-delivery": randomUUID(),
        "x-github-event": eventName,
        "x-hub-signature-256": signature(body),
      },
      body,
    });
    assert.equal(response.status, 202);
  };
  for (const [repositoryId, name] of registrations) {
    const authority = {
      installation: { id: 100000001 },
      repository: { id: Number(repositoryId), full_name: `acme/${name}` },
    };
    await send("pull_request", {
      ...authority,
      action: "opened",
      number: 42,
      pull_request: { number: 42 },
    });
    await send("issues", { ...authority, action: "opened", issue: { number: 7 } });
    for (const [body, issue] of [
      ["/grom review", { number: 42, pull_request: { url: "https://api.github.test" } }],
      ["/grom triage", { number: 7 }],
    ] as const) {
      await send("issue_comment", {
        ...authority,
        action: "created",
        issue,
        comment: { id: Number(repositoryId) + issue.number, body },
        sender: { id: 7001, login: "maintainer", type: "User" },
      });
    }
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(callbacks, { reviews: 1, triage: 1, commands: 2 });
  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.deepEqual(
    database
      .prepare(
        `SELECT repository_id AS repositoryId, COUNT(*) AS count
        FROM deliveries GROUP BY repository_id ORDER BY repository_id`,
      )
      .all(),
    registrations.map(([repositoryId]) => ({ repositoryId, count: 4 })),
  );
  assert.deepEqual(
    database
      .prepare("SELECT route, COUNT(*) AS count FROM command_routes GROUP BY route ORDER BY route")
      .all(),
    [
      { route: "review", count: 1 },
      { route: "triage", count: 1 },
    ],
  );
});

test("oversized, malformed, and cross-repository requests never receive 202", async (t) => {
  assert.equal(maxGitHubWebhookBodyBytes, 25 * 1024 * 1024);
  const directory = mkdtempSync(join(tmpdir(), "grom-webhook-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const server = createGitHubWebhookServer({
    repository,
    webhookSecret: secret,
    installationId: "100000001",
    repositoryId: "200000001",
    maxBodyBytes: 256,
  });
  t.after(() => close(server));
  const baseUrl = await listen(server);

  const oversizedBody = "x".repeat(257);
  const oversized = await fetch(`${baseUrl}/webhooks/github`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-github-delivery": randomUUID(),
      "x-github-event": "pull_request",
      "x-hub-signature-256": signature(oversizedBody),
    },
    body: oversizedBody,
  });
  assert.equal(oversized.status, 413);

  const malformedBody = "{";
  const malformed = await fetch(`${baseUrl}/webhooks/github`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-github-delivery": randomUUID(),
      "x-github-event": "pull_request",
      "x-hub-signature-256": signature(malformedBody),
    },
    body: malformedBody,
  });
  assert.equal(malformed.status, 400);

  const foreignBody = pullRequestPayload().replace("200000001", "200000002");
  const foreign = await fetch(`${baseUrl}/webhooks/github`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-github-delivery": randomUUID(),
      "x-github-event": "pull_request",
      "x-hub-signature-256": signature(foreignBody),
    },
    body: foreignBody,
  });
  assert.equal(foreign.status, 403);

  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.equal(database.prepare("SELECT COUNT(*) FROM deliveries").pluck().get(), 0);
});

test("signed ping is acknowledged and eligible issue delivery is durably admitted", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-webhook-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const server = createGitHubWebhookServer({
    repository,
    webhookSecret: secret,
    installationId: "100000001",
    repositoryId: "200000001",
    appSlug: "grom",
    onEligibleIssueDelivery: () => {
      issueCallbacks += 1;
    },
  });
  t.after(() => close(server));
  const baseUrl = await listen(server);

  let issueCallbacks = 0;
  for (const [event, expectedStatus, body] of [
    ["ping", 200, JSON.stringify({ zen: "Keep it logically awesome." })],
    ["issues", 202, issuePayload()],
  ] as const) {
    const deliveryId = randomUUID();
    const response = await fetch(`${baseUrl}/webhooks/github`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-delivery": deliveryId,
        "x-github-event": event,
        "x-hub-signature-256": signature(body),
      },
      body,
    });
    assert.equal(response.status, expectedStatus);
  }

  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(issueCallbacks, 1);
  assert.deepEqual(
    database
      .prepare("SELECT event_name, subject_type, subject_number, admission_state FROM deliveries")
      .get(),
    { event_name: "issues", subject_type: "issue", subject_number: 7, admission_state: "pending" },
  );
});

test("unknown events write nothing and unsupported actions are durably ignored", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-webhook-unsupported-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const callbacks = { reviews: 0, issues: 0, commands: 0 };
  const server = createGitHubWebhookServer({
    repository,
    webhookSecret: secret,
    installationId: "100000001",
    repositoryId: "200000001",
    onEligiblePullRequestDelivery: () => {
      callbacks.reviews += 1;
    },
    onEligibleIssueDelivery: () => {
      callbacks.issues += 1;
    },
    onReviewCommandDelivery: () => {
      callbacks.commands += 1;
    },
  });
  t.after(() => close(server));
  const baseUrl = await listen(server);
  const send = async (event: string, payload: Record<string, unknown>) => {
    const body = JSON.stringify(payload);
    return fetch(`${baseUrl}/webhooks/github`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-delivery": randomUUID(),
        "x-github-event": event,
        "x-hub-signature-256": signature(body),
      },
      body,
    });
  };
  assert.equal((await send("deployment", {})).status, 204);
  const authority = {
    installation: { id: 100000001 },
    repository: { id: 200000001 },
  };
  for (const [event, payload] of [
    [
      "pull_request",
      { ...authority, action: "auto_merge_enabled", number: 42, pull_request: { number: 42 } },
    ],
    ["issues", { ...authority, action: "transferred", issue: { number: 7 } }],
    ["sub_issues", { ...authority, action: "transferred", parent_issue: { number: 8 } }],
    ["issue_dependencies", { ...authority, action: "transferred", blocking_issue: { number: 9 } }],
  ] as const) {
    assert.equal((await send(event, payload)).status, 202, event);
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(callbacks, { reviews: 0, issues: 0, commands: 0 });
  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.deepEqual(
    database
      .prepare(
        "SELECT event_name AS eventName, reason_code AS reasonCode FROM deliveries ORDER BY event_name",
      )
      .all(),
    [
      { eventName: "issue_dependencies", reasonCode: "lifecycle_event_recorded" },
      { eventName: "issues", reasonCode: "unsupported_issue_action" },
      { eventName: "pull_request", reasonCode: "unsupported_pull_request_action" },
      { eventName: "sub_issues", reasonCode: "lifecycle_event_recorded" },
    ],
  );
});

test("relationship hooks are durable while deleted implementation hooks write nothing", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-webhook-auxiliary-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  let reviewCallbacks = 0;
  let issueCallbacks = 0;
  const server = createGitHubWebhookServer({
    repository,
    webhookSecret: secret,
    installationId: "100000001",
    repositoryId: "200000001",
    onEligiblePullRequestDelivery: () => {
      reviewCallbacks += 1;
    },
    onEligibleIssueDelivery: () => {
      issueCallbacks += 1;
    },
  });
  t.after(() => close(server));
  const baseUrl = await listen(server);
  const common = {
    installation: { id: 100000001 },
    repository: { id: 200000001 },
  };
  const removedEvents: ReadonlyArray<{ event: string; payload: Record<string, unknown> }> = [
    {
      event: "pull_request_review",
      payload: { ...common, action: "submitted", pull_request: { number: 42 } },
    },
    {
      event: "pull_request_review_comment",
      payload: { ...common, action: "created", pull_request: { number: 42 } },
    },
    {
      event: "pull_request_review_thread",
      payload: { ...common, action: "resolved", pull_request: { number: 42 } },
    },
    {
      event: "check_suite",
      payload: {
        ...common,
        action: "completed",
        check_suite: { pull_requests: [{ number: 42 }] },
      },
    },
    {
      event: "check_run",
      payload: {
        ...common,
        action: "completed",
        check_run: { pull_requests: [{ number: 42 }] },
      },
    },
  ];
  for (const item of removedEvents) {
    const body = JSON.stringify(item.payload);
    const response = await fetch(`${baseUrl}/webhooks/github`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-delivery": randomUUID(),
        "x-github-event": item.event,
        "x-hub-signature-256": signature(body),
      },
      body,
    });
    assert.equal(response.status, 204, item.event);
  }
  const relationshipEvents: ReadonlyArray<{
    event: string;
    issueNumber: number;
    payload: Record<string, unknown>;
  }> = [
    {
      event: "sub_issues",
      issueNumber: 7,
      payload: { ...common, action: "sub_issue_added", parent_issue: { number: 7 } },
    },
    {
      event: "sub_issues",
      issueNumber: 8,
      payload: { ...common, action: "sub_issue_removed", parent_issue: { number: 8 } },
    },
    {
      event: "sub_issues",
      issueNumber: 9,
      payload: { ...common, action: "parent_issue_added", sub_issue: { number: 9 } },
    },
    {
      event: "sub_issues",
      issueNumber: 10,
      payload: { ...common, action: "parent_issue_removed", sub_issue: { number: 10 } },
    },
    {
      event: "issue_dependencies",
      issueNumber: 11,
      payload: { ...common, action: "blocked_by_added", blocked_issue: { number: 11 } },
    },
    {
      event: "issue_dependencies",
      issueNumber: 12,
      payload: { ...common, action: "blocked_by_removed", blocked_issue: { number: 12 } },
    },
    {
      event: "issue_dependencies",
      issueNumber: 13,
      payload: { ...common, action: "blocking_added", blocking_issue: { number: 13 } },
    },
    {
      event: "issue_dependencies",
      issueNumber: 14,
      payload: { ...common, action: "blocking_removed", blocking_issue: { number: 14 } },
    },
  ];
  const specificationPayload = {
    schema_version: "issue-specification.v2",
    state: "ready",
    goal: "Exercise relationship invalidation.",
    non_goals: [],
    plan: ["Keep the relationship in the semantic revision."],
    acceptance: ["The current specification becomes stale."],
    validation: ["Inspect the durable stale event."],
    risks: [],
    open_decisions: [],
    evidence_refs: ["src/github-webhook-server.ts"],
  } as const;
  for (const { issueNumber } of relationshipEvents) {
    const body = `# specification ${String(issueNumber)}`;
    repository.saveIssueSpecification({
      specificationId: `specification-${String(issueNumber)}`,
      eventId: `specification-${String(issueNumber)}:created`,
      outboxId: `specification-${String(issueNumber)}:outbox`,
      installationId: "100000001",
      repositoryId: "200000001",
      issueNumber,
      revision: 1,
      specificationDigest: digestJson(specificationPayload),
      issueDigest: digestJson({ issueNumber }),
      baseSha: "a".repeat(40),
      instructionManifestDigest: digestJson({ instructions: 1 }),
      configurationHash: digestJson({ configuration: 1 }),
      policyHash: digestJson({ policy: 1 }),
      readiness: "ASSIGNMENT_READY",
      payload: specificationPayload,
      body,
      bodyDigest: digestJson(body),
      githubCommentId: String(9000 + issueNumber),
      atMs: 1,
    });
  }
  const events: ReadonlyArray<{ event: string; payload: Record<string, unknown> }> = [
    ...["assigned", "unassigned", "labeled", "unlabeled", "milestoned", "demilestoned"].map(
      (action) => ({
        event: "issues",
        payload: { ...common, action, issue: { number: 7 } },
      }),
    ),
    ...relationshipEvents,
  ];
  for (const item of events) {
    const body = JSON.stringify(item.payload);
    const response = await fetch(`${baseUrl}/webhooks/github`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-delivery": randomUUID(),
        "x-github-event": item.event,
        "x-hub-signature-256": signature(body),
      },
      body,
    });
    assert.equal(response.status, 202, item.event);
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reviewCallbacks, 0);
  assert.equal(issueCallbacks, 8);
  assert.deepEqual(
    repository
      .listPendingIssueDeliveries(100)
      .map((pending) => pending.action)
      .filter((action) =>
        ["assigned", "unassigned", "labeled", "unlabeled", "milestoned", "demilestoned"].includes(
          action ?? "",
        ),
      ),
    [],
  );
  assert.equal(repository.listPendingIssueDeliveries(100).length, 8);
  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.equal(database.prepare("SELECT COUNT(*) FROM deliveries").pluck().get(), events.length);
  assert.equal(
    database
      .prepare("SELECT COUNT(*) FROM issue_specifications WHERE state = 'stale'")
      .pluck()
      .get(),
    8,
  );
  assert.deepEqual(
    database
      .prepare(
        "SELECT admission_state, COUNT(*) AS count FROM deliveries GROUP BY admission_state ORDER BY admission_state",
      )
      .all(),
    [
      { admission_state: "decided", count: 6 },
      { admission_state: "pending", count: 8 },
    ],
  );
  assert.deepEqual(
    database
      .prepare(
        `SELECT action, disposition, reason_code AS reasonCode FROM deliveries
        WHERE event_name = 'issues' ORDER BY action`,
      )
      .all(),
    ["assigned", "demilestoned", "labeled", "milestoned", "unassigned", "unlabeled"].map(
      (action) => ({ action, disposition: "ignored", reasonCode: "unsupported_issue_action" }),
    ),
  );
});

test("relationship hooks ignore only the exact GROM App actor", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-webhook-relationship-bots-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  t.after(() => repository.close());
  const specificationPayload = {
    schema_version: "issue-specification.v2",
    state: "ready",
    goal: "Preserve exact actor ownership.",
    non_goals: [],
    plan: ["Invalidate only external relationship changes."],
    acceptance: ["The GROM App event leaves the current specification intact."],
    validation: ["Compare the current specification after both actors."],
    risks: [],
    open_decisions: [],
    evidence_refs: ["src/github-webhook-server.ts"],
  } as const;
  const specificationBody = "# specification 7";
  repository.saveIssueSpecification({
    specificationId: "specification-7",
    eventId: "specification-7:created",
    outboxId: "specification-7:outbox",
    installationId: "100000001",
    repositoryId: "200000001",
    issueNumber: 7,
    revision: 1,
    specificationDigest: digestJson(specificationPayload),
    issueDigest: digestJson({ issueNumber: 7 }),
    baseSha: "a".repeat(40),
    instructionManifestDigest: digestJson({ instructions: 1 }),
    configurationHash: digestJson({ configuration: 1 }),
    policyHash: digestJson({ policy: 1 }),
    readiness: "ASSIGNMENT_READY",
    payload: specificationPayload,
    body: specificationBody,
    bodyDigest: digestJson(specificationBody),
    githubCommentId: "9007",
    atMs: 1,
  });
  let issueCallbacks = 0;
  const server = createGitHubWebhookServer({
    repository,
    webhookSecret: secret,
    installationId: "100000001",
    repositoryId: "200000001",
    appSlug: "grom",
    onEligibleIssueDelivery: () => {
      issueCallbacks += 1;
    },
  });
  t.after(() => close(server));
  const baseUrl = await listen(server);
  for (const login of ["grom[bot]", "dependency-bot[bot]"]) {
    const body = JSON.stringify({
      action: "sub_issue_added",
      installation: { id: 100000001 },
      repository: { id: 200000001 },
      parent_issue: { number: 7 },
      sender: { id: login === "grom[bot]" ? 2 : 1, login, type: "Bot" },
    });
    const response = await fetch(`${baseUrl}/webhooks/github`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-delivery": randomUUID(),
        "x-github-event": "sub_issues",
        "x-hub-signature-256": signature(body),
      },
      body,
    });
    assert.equal(response.status, 202);
    if (login === "grom[bot]") {
      assert.equal(
        repository.getCurrentIssueSpecification({
          installationId: "100000001",
          repositoryId: "200000001",
          issueNumber: 7,
        })?.specificationId,
        "specification-7",
      );
    }
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(issueCallbacks, 1);
  assert.equal(repository.listPendingIssueDeliveries(10).length, 1);
  assert.equal(
    repository.getCurrentIssueSpecification({
      installationId: "100000001",
      repositoryId: "200000001",
      issueNumber: 7,
    }),
    null,
  );
});

test("review command route is durable before callback and non-executable commands are ignored", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-webhook-command-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  let callbacks = 0;
  const server = createGitHubWebhookServer({
    repository,
    webhookSecret: secret,
    installationId: "100000001",
    repositoryId: "200000001",
    onReviewCommandDelivery: () => {
      callbacks += 1;
    },
  });
  t.after(() => close(server));
  const baseUrl = await listen(server);

  for (const [body, shouldExecute] of [
    [commandPayload(), true],
    [commandPayload({ action: "edited" }), false],
    [commandPayload({ actorType: "Bot" }), false],
    [commandPayload({ body: "/grom finding finding-1 accept" }), false],
  ] as const) {
    const deliveryId = randomUUID();
    const response = await fetch(`${baseUrl}/webhooks/github`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-delivery": deliveryId,
        "x-github-event": "issue_comment",
        "x-hub-signature-256": signature(body),
      },
      body,
    });
    assert.equal(response.status, 202);
    await new Promise((resolve) => setImmediate(resolve));
    if (shouldExecute) {
      assert.equal(callbacks, 1);
      const redelivery = await fetch(`${baseUrl}/webhooks/github`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-delivery": deliveryId,
          "x-github-event": "issue_comment",
          "x-hub-signature-256": signature(body),
        },
        body,
      });
      assert.equal(redelivery.status, 202);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(callbacks, 2);
    } else {
      assert.equal(callbacks, 2);
    }
  }

  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.deepEqual(
    database
      .prepare("SELECT route, authorization FROM command_routes ORDER BY created_at_ms, id")
      .all(),
    [
      { route: "review", authorization: "pending" },
      { route: "review", authorization: "not_applicable" },
      { route: "review", authorization: "not_applicable" },
      { route: "unrecognized", authorization: "not_applicable" },
    ],
  );
  assert.equal(
    database.prepare("SELECT COUNT(*) FROM deliveries WHERE disposition = 'ignored'").pluck().get(),
    3,
  );
});

test("all metadata changes authored by GROM itself start no work", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-webhook-self-metadata-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  let issueCallbacks = 0;
  const server = createGitHubWebhookServer({
    repository,
    webhookSecret: secret,
    installationId: "100000001",
    repositoryId: "200000001",
    appSlug: "grom-app",
    onEligiblePullRequestDelivery: () => {},
    onEligibleIssueDelivery: () => {
      issueCallbacks += 1;
    },
  });
  t.after(() => close(server));
  const baseUrl = await listen(server);
  for (const action of [
    "assigned",
    "unassigned",
    "labeled",
    "unlabeled",
    "milestoned",
    "demilestoned",
  ]) {
    const body = JSON.stringify({
      installation: { id: 100000001 },
      repository: { id: 200000001 },
      action,
      issue: { number: 7 },
      sender: { login: "grom-app[bot]", type: "Bot" },
    });
    const response = await fetch(`${baseUrl}/webhooks/github`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-delivery": randomUUID(),
        "x-github-event": "issues",
        "x-hub-signature-256": signature(body),
      },
      body,
    });
    assert.equal(response.status, 202, action);
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(issueCallbacks, 0);
  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.equal(
    database
      .prepare(
        "SELECT COUNT(*) FROM deliveries WHERE disposition = 'ignored' AND reason_code = 'self_authored_metadata'",
      )
      .pluck()
      .get(),
    6,
  );
});

test("review and triage commands are ignored on the wrong subject type", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-webhook-command-subject-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  let callbacks = 0;
  const server = createGitHubWebhookServer({
    repository,
    webhookSecret: secret,
    installationId: "100000001",
    repositoryId: "200000001",
    onReviewCommandDelivery: () => {
      callbacks += 1;
    },
  });
  t.after(() => close(server));
  const baseUrl = await listen(server);
  for (const [body, issue] of [
    ["/grom review", { number: 7 }],
    ["/grom triage", { number: 42, pull_request: { url: "https://api.github.test/pulls/42" } }],
  ] as const) {
    const payload = JSON.stringify({
      action: "created",
      installation: { id: 100000001 },
      repository: { id: 200000001 },
      issue,
      comment: { id: body.length + issue.number, body },
      sender: { id: 7001, login: "maintainer", type: "User" },
    });
    const response = await fetch(`${baseUrl}/webhooks/github`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-delivery": randomUUID(),
        "x-github-event": "issue_comment",
        "x-hub-signature-256": signature(payload),
      },
      body: payload,
    });
    assert.equal(response.status, 202, body);
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(callbacks, 0);
  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.deepEqual(
    database
      .prepare(
        `SELECT route, authorization FROM command_routes
         ORDER BY route`,
      )
      .all(),
    [
      { route: "review", authorization: "not_applicable" },
      { route: "triage", authorization: "not_applicable" },
    ],
  );
  assert.equal(
    database
      .prepare(
        "SELECT COUNT(*) FROM deliveries WHERE disposition = 'ignored' AND reason_code = 'command_surface_unsupported'",
      )
      .pluck()
      .get(),
    2,
  );
});

test("an answer to an open analysis or specification question routes without the command", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-webhook-answer-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const authority = {
    installation: { id: 100000001 },
    repository: { id: 200000001, full_name: "acme/service" },
  };
  const askedFor = (
    issueNumber: number,
    disposition:
      | "ready_for_specification"
      | "needs_clarification"
      | "needs_human"
      | "needs_decomposition"
      | "duplicate"
      | "no_action",
  ) => {
    const analysis = {
      schema_version: "issue-analysis.v1",
      disposition,
      title: "Human answer required",
      summary: "The analysis needs a human answer.",
      direction: [],
      evidence_refs: [],
      unknowns: ["Human answer"],
      metadata: { labels: [] },
    } as const;
    const body = `# ${disposition}`;
    repository.recordDelivery({
      id: `delivery-asked-${String(issueNumber)}`,
      githubDeliveryId: `github-delivery-asked-${String(issueNumber)}`,
      installationId: "100000001",
      repositoryId: "200000001",
      eventName: "issues",
      action: "opened",
      subjectNumber: issueNumber,
      subjectType: "issue",
      payload: {},
      payloadDigest: digestJson({}),
      receivedAtMs: 1,
    });
    repository.saveIssueAnalysisResult({
      id: `run-asked-${String(issueNumber)}:issue-analysis`,
      deliveryId: `delivery-asked-${String(issueNumber)}`,
      runId: `run-asked-${String(issueNumber)}`,
      installationId: "100000001",
      repositoryId: "200000001",
      issueNumber,
      baseSha: "a".repeat(40),
      targetRevisionDigest: digestJson({ issueNumber }),
      policyHash: digestJson({ policy: 1 }),
      configurationHash: digestJson({ configuration: 1 }),
      disposition,
      specificationRequired: false,
      duplicateEvidence:
        disposition === "ready_for_specification"
          ? [{ issue_number: issueNumber + 100, match: "exact_title" }]
          : [],
      duplicateEvidenceRetrievedAtMs: 1,
      payload: analysis,
      body,
      bodyDigest: digestJson(body),
      responseDigest: digestJson(analysis),
      invocationId: `run-asked-${String(issueNumber)}:invocation:1`,
      weightedTokens: 0,
      toolCalls: 0,
      atMs: 2,
    });
  };
  askedFor(7, "needs_clarification");
  askedFor(8, "needs_human");
  askedFor(9, "ready_for_specification");
  askedFor(10, "needs_decomposition");
  askedFor(11, "duplicate");
  askedFor(12, "no_action");
  askedFor(13, "ready_for_specification");
  askedFor(14, "ready_for_specification");
  const specifiedFor = (
    issueNumber: number,
    readiness: "ASSIGNMENT_READY" | "DECISION_REQUIRED",
  ) => {
    const payload = {
      schema_version: "issue-specification.v2",
      state: readiness === "DECISION_REQUIRED" ? "needs_human" : "ready",
      goal: "Exercise the human-answer webhook boundary.",
      non_goals: [],
      plan: ["Keep the existing route."],
      acceptance: ["Route only a required human answer."],
      validation: ["Inspect the durable command route."],
      risks: [],
      open_decisions: readiness === "DECISION_REQUIRED" ? ["Choose the safe option."] : [],
      evidence_refs: ["src/github-webhook-server.ts"],
    } as const;
    const body = `# specification ${String(issueNumber)}`;
    repository.saveIssueSpecification({
      specificationId: `specification-${String(issueNumber)}`,
      eventId: `specification-${String(issueNumber)}:created`,
      outboxId: `specification-${String(issueNumber)}:outbox`,
      installationId: "100000001",
      repositoryId: "200000001",
      issueNumber,
      revision: 1,
      specificationDigest: digestJson(payload),
      issueDigest: digestJson({ issueNumber }),
      baseSha: "a".repeat(40),
      instructionManifestDigest: digestJson({ instructions: 1 }),
      configurationHash: digestJson({ configuration: 1 }),
      policyHash: digestJson({ policy: 1 }),
      readiness,
      payload,
      body,
      bodyDigest: digestJson(body),
      githubCommentId: String(9000 + issueNumber),
      atMs: 3,
    });
  };
  specifiedFor(9, "DECISION_REQUIRED");
  specifiedFor(14, "ASSIGNMENT_READY");
  const callbacks = { triage: 0, commands: 0 };
  const server = createGitHubWebhookServer({
    repository,
    webhookSecret: secret,
    installationId: "100000001",
    repositoryId: "200000001",
    repositories: [
      {
        installationId: "100000001",
        repositoryId: "200000001",
        owner: "acme",
        name: "service",
      },
    ],
    onEligiblePullRequestDelivery: () => {},
    onEligibleIssueDelivery: () => {
      callbacks.triage += 1;
    },
    onReviewCommandDelivery: () => {
      callbacks.commands += 1;
    },
  });
  t.after(() => close(server));
  const baseUrl = await listen(server);
  const comment = async (
    issue: Record<string, unknown>,
    body: string,
    sender: Record<string, unknown>,
  ) => {
    const payload = JSON.stringify({
      ...authority,
      action: "created",
      issue,
      comment: { id: Number(issue.number) * 100 + body.length, body },
      sender,
    });
    const response = await fetch(`${baseUrl}/webhooks/github`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-delivery": randomUUID(),
        "x-github-event": "issue_comment",
        "x-hub-signature-256": signature(payload),
      },
      body: payload,
    });
    assert.equal(response.status, 202);
  };
  const human = { id: 7001, login: "maintainer", type: "User" };
  await comment({ number: 7 }, "Yes, this refers to the outgoing payout.", human);
  await comment({ number: 8 }, "Choosing the safe option.", human);
  for (const issueNumber of [9, 10, 11, 12, 13, 14]) {
    await comment({ number: issueNumber }, "Just thinking out loud.", human);
  }
  await comment({ number: 7 }, "Bot reply.", { id: 9, login: "grom[bot]", type: "Bot" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(callbacks, { triage: 0, commands: 3 });
  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.deepEqual(
    database
      .prepare(
        `SELECT subject_number AS subjectNumber, route FROM command_routes
        WHERE route = 'triage' ORDER BY subject_number`,
      )
      .all(),
    [
      { subjectNumber: 7, route: "triage" },
      { subjectNumber: 8, route: "triage" },
      { subjectNumber: 9, route: "triage" },
    ],
  );
});

test("a configured assistant may issue the exact command while its prose may not", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-webhook-actor-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const callbacks = { commands: 0 };
  const server = createGitHubWebhookServer({
    repository,
    webhookSecret: secret,
    installationId: "100000001",
    repositoryId: "200000001",
    commandActors: ["automation[bot]#123456"],
    repositories: [
      {
        installationId: "100000001",
        repositoryId: "200000001",
        owner: "acme",
        name: "service",
      },
    ],
    onEligiblePullRequestDelivery: () => {},
    onEligibleIssueDelivery: () => {},
    onReviewCommandDelivery: () => {
      callbacks.commands += 1;
    },
  });
  t.after(() => close(server));
  const baseUrl = await listen(server);
  const comment = async (body: string, sender: Record<string, unknown>, issue = 7) => {
    const payload = JSON.stringify({
      installation: { id: 100000001 },
      repository: { id: 200000001, full_name: "acme/service" },
      action: "created",
      issue: { number: issue },
      comment: { id: issue * 1000 + body.length, body },
      sender,
    });
    const response = await fetch(`${baseUrl}/webhooks/github`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-delivery": randomUUID(),
        "x-github-event": "issue_comment",
        "x-hub-signature-256": signature(payload),
      },
      body: payload,
    });
    assert.equal(response.status, 202);
  };
  const assistant = { id: 123456, login: "automation[bot]", type: "Bot" };
  await comment("/grom triage", assistant);
  await comment("Prose reply from the assistant.", assistant, 8);
  await comment("/grom triage", { id: 9, login: "other[bot]", type: "Bot" }, 9);
  await comment("/grom spec approve 2", assistant, 10);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(callbacks.commands, 1);
  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.deepEqual(
    database
      .prepare(
        `SELECT subject_number AS subjectNumber, route, authorization FROM command_routes
         WHERE route IN ('triage', 'unrecognized') ORDER BY subject_number`,
      )
      .all(),
    [
      { subjectNumber: 7, route: "triage", authorization: "pending" },
      { subjectNumber: 8, route: "unrecognized", authorization: "not_applicable" },
      { subjectNumber: 9, route: "triage", authorization: "not_applicable" },
      { subjectNumber: 10, route: "unrecognized", authorization: "not_applicable" },
    ],
  );
});

test("webhook max body bytes defaults to 25 MiB and allows operator override via env", async (t) => {
  assert.equal(loadGitHubWebhookMaxBodyBytes({}), 25 * 1024 * 1024);
  assert.equal(
    loadGitHubWebhookMaxBodyBytes({ GROM_WEBHOOK_MAX_BODY_BYTES: "67108864" }),
    67_108_864,
  );
  for (const invalid of ["", "0", "-1", "1.5", "abc"]) {
    assert.throws(
      () => loadGitHubWebhookMaxBodyBytes({ GROM_WEBHOOK_MAX_BODY_BYTES: invalid }),
      /GROM_WEBHOOK_MAX_BODY_BYTES/,
    );
  }

  const previous = process.env.GROM_WEBHOOK_MAX_BODY_BYTES;
  process.env.GROM_WEBHOOK_MAX_BODY_BYTES = "512";
  t.after(() => {
    if (previous === undefined) delete process.env.GROM_WEBHOOK_MAX_BODY_BYTES;
    else process.env.GROM_WEBHOOK_MAX_BODY_BYTES = previous;
  });

  const directory = mkdtempSync(join(tmpdir(), "grom-webhook-env-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  t.after(() => repository.close());
  const server = createGitHubWebhookServer({
    repository,
    webhookSecret: secret,
    installationId: "100000001",
    repositoryId: "200000001",
  });
  t.after(() => close(server));
  const baseUrl = await listen(server);

  const oversizedBody = "x".repeat(513);
  const oversized = await fetch(`${baseUrl}/webhooks/github`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-github-delivery": randomUUID(),
      "x-github-event": "pull_request",
      "x-hub-signature-256": signature(oversizedBody),
    },
    body: oversizedBody,
  });
  assert.equal(oversized.status, 413);
});
