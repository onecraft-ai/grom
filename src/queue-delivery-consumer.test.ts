import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import {
  QueueDeliveryConsumer,
  type QueueDeliverySettlement,
  QueueWakeSignal,
  queueDeliveryReasonCodes,
} from "./queue-delivery-consumer.js";
import { recordQueueWebhookDelivery } from "./queue-webhook.js";
import {
  type QueueDeliveryDisposition,
  type QueueDeliveryRecord,
  type QueueRepository,
  queueDeliveryDispositions,
} from "./storage/queue-repository.js";
import { openQueueRepository } from "./storage/queue-sqlite-repository.js";

const headA = "a".repeat(40);
const headB = "b".repeat(40);

interface Marked {
  readonly id: string;
  readonly disposition: QueueDeliveryDisposition;
  readonly reasonCode: string | null;
  readonly headSha?: string;
}

function ledger() {
  const pending: QueueDeliveryRecord[] = [];
  const marked: Marked[] = [];
  let sequence = 0;
  const repository: Pick<QueueRepository, "listPendingDeliveries" | "markDeliveryProcessed"> = {
    listPendingDeliveries: (limit) => pending.slice(0, limit ?? pending.length),
    markDeliveryProcessed(id, disposition, _processedAtMs, reasonCode = null, headSha = null) {
      const index = pending.findIndex((delivery) => delivery.id === id);
      if (index === -1) return false;
      pending.splice(index, 1);
      marked.push({ id, disposition, reasonCode, ...(headSha === null ? {} : { headSha }) });
      return true;
    },
  };
  const add = (fields: Partial<QueueDeliveryRecord> = {}): string => {
    sequence += 1;
    const id = fields.id ?? `delivery-${String(sequence)}`;
    pending.push({
      id,
      githubDeliveryId: `github-${id}`,
      installationId: "10",
      repositoryId: "20",
      eventName: "pull_request",
      action: "synchronize",
      subjectNumber: 7,
      headSha: headA,
      payloadDigest: `sha256:${"0".repeat(64)}`,
      payloadJson: "{}",
      disposition: queueDeliveryDispositions.pending,
      reasonCode: null,
      receivedAtMs: 0,
      processedAtMs: null,
      ...fields,
    });
    return id;
  };
  return { repository, pending, marked, add };
}

const commentCreatedAt = "2026-03-01T10:00:00Z";

function commentPayload(
  body: string,
  user: Record<string, unknown> = {},
  comment: Record<string, unknown> = {},
): string {
  return JSON.stringify({
    action: "created",
    issue: { number: 7, pull_request: {} },
    comment: {
      id: 501,
      body,
      created_at: commentCreatedAt,
      user: { id: 30003, login: "maintainer", type: "User", ...user },
      ...comment,
    },
  });
}

function consumer(
  repository: Pick<QueueRepository, "listPendingDeliveries" | "markDeliveryProcessed">,
  clock: { now: number },
  overrides: { readonly repositoryIds?: readonly string[] } = {},
) {
  return new QueueDeliveryConsumer({
    repository,
    repositoryIds: overrides.repositoryIds ?? ["20"],
    debounceMs: 1_000,
    maxDebounceMs: 5_000,
    webhookGapMs: 60_000,
    now: () => clock.now,
  });
}

test("deliveries for one repository coalesce into a single debounced wake", () => {
  const clock = { now: 0 };
  const { repository, marked, add, pending } = ledger();
  const queue = consumer(repository, clock);
  const first = add();
  assert.deepEqual(queue.poll(), { claimed: 1, ignored: 0 });
  clock.now = 600;
  const second = add({ subjectNumber: 9, action: "labeled" });
  queue.poll();
  // The second delivery restarts the quiet period.
  clock.now = 1_500;
  assert.deepEqual(queue.takeDue(), []);
  assert.equal(queue.nextDeadlineMs(), 1_600);
  clock.now = 1_600;
  const [wake, ...rest] = queue.takeDue();
  assert.deepEqual(rest, []);
  assert.deepEqual(wake, {
    repositoryId: "20",
    trigger: "webhook",
    reconcile: false,
    deliveryIds: [first, second],
    commands: [],
    subjectNumbers: [7, 9],
    hasAmbiguousEvent: false,
  });
  // Claimed deliveries stay pending until the wake completes.
  assert.equal(pending.length, 2);
  queue.poll();
  assert.deepEqual(queue.takeDue(), []);
  if (wake === undefined) return;
  queue.settle(wake);
  assert.deepEqual(marked, [
    {
      id: first,
      disposition: queueDeliveryDispositions.processed,
      reasonCode: queueDeliveryReasonCodes.wakeTriggered,
    },
    {
      id: second,
      disposition: queueDeliveryDispositions.processed,
      reasonCode: queueDeliveryReasonCodes.wakeCoalesced,
    },
  ]);
  assert.equal(pending.length, 0);
});

test("a busy runner retains its command window while another repository wakes", () => {
  const clock = { now: 0 };
  const { repository, add, marked } = ledger();
  const queue = consumer(repository, clock, { repositoryIds: ["20", "21"] });
  const command = add({
    eventName: "issue_comment",
    action: "created",
    payloadJson: commentPayload("/grom queue"),
  });
  const other = add({ repositoryId: "21" });
  const readyAt = (repositoryId: string) => (repositoryId === "20" ? 7_000 : 0);
  assert.deepEqual(queue.poll(), { claimed: 2, ignored: 0 });
  clock.now = 1_000;
  const [wake, ...rest] = queue.takeDue(readyAt);
  assert.ok(wake);
  assert.deepEqual(rest, []);
  assert.equal(wake.repositoryId, "21");
  assert.deepEqual(wake.deliveryIds, [other]);
  queue.settle(wake);
  assert.equal(queue.nextDeadlineMs(readyAt), 7_000);

  clock.now = 6_000;
  const synchronize = add({ receivedAtMs: 6_000, headSha: headB });
  queue.poll();
  clock.now = 7_000;
  const [delayed, ...remaining] = queue.takeDue(readyAt);
  assert.ok(delayed);
  assert.deepEqual(remaining, []);
  assert.equal(delayed.repositoryId, "20");
  assert.deepEqual(delayed.deliveryIds, [command, synchronize]);
  assert.equal(delayed.commands[0]?.headChangedAfterCommand, false);
  assert.deepEqual(delayed.commands[0]?.headsAfterCommand, [headB]);
  queue.settle(delayed);
  assert.deepEqual(
    marked.map(({ reasonCode }) => reasonCode),
    ["wake_triggered", "wake_triggered", "wake_coalesced"],
  );
});

test("a busy delivery stream cannot postpone a wake past the maximum debounce", () => {
  const clock = { now: 0 };
  const { repository, add } = ledger();
  const queue = consumer(repository, clock);
  for (let at = 0; at < 5_000; at += 500) {
    clock.now = at;
    add();
    queue.poll();
    assert.deepEqual(queue.takeDue(), [], String(at));
  }
  clock.now = 5_000;
  const wakes = queue.takeDue();
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0]?.deliveryIds.length, 10);
});

test("repositories wake independently and unserved repositories are ignored", () => {
  const clock = { now: 0 };
  const { repository, add, marked } = ledger();
  const queue = consumer(repository, clock, { repositoryIds: ["20", "21"] });
  add({ repositoryId: "20" });
  assert.deepEqual(queue.poll(), { claimed: 1, ignored: 0 });
  clock.now = 500;
  add({ repositoryId: "21" });
  const stray = add({ repositoryId: "99" });
  assert.deepEqual(queue.poll(), { claimed: 1, ignored: 1 });
  assert.deepEqual(marked, [
    {
      id: stray,
      disposition: queueDeliveryDispositions.ignored,
      reasonCode: queueDeliveryReasonCodes.repositoryNotServed,
    },
  ]);
  clock.now = 1_000;
  assert.deepEqual(
    queue.takeDue().map(({ repositoryId }) => repositoryId),
    ["20"],
  );
  clock.now = 1_500;
  assert.deepEqual(
    queue.takeDue().map(({ repositoryId }) => repositoryId),
    ["21"],
  );
});

test("a silent webhook stream triggers one reconciliation per gap", () => {
  const clock = { now: 0 };
  const { repository, add } = ledger();
  const queue = consumer(repository, clock);
  clock.now = 59_999;
  assert.deepEqual(queue.takeDue(), []);
  clock.now = 60_000;
  assert.deepEqual(queue.takeDue(), [
    {
      repositoryId: "20",
      trigger: "webhook_gap",
      reconcile: true,
      deliveryIds: [],
      commands: [],
      subjectNumbers: [],
      hasAmbiguousEvent: true,
    },
  ]);
  // The gap is signaled once, then measured again from the signal.
  clock.now = 90_000;
  assert.deepEqual(queue.takeDue(), []);
  assert.equal(queue.nextDeadlineMs(), 120_000);
  // A delivery proves the stream is alive and restarts the gap timer.
  add();
  queue.poll();
  clock.now = 91_000;
  assert.deepEqual(
    queue.takeDue().map(({ trigger }) => trigger),
    ["webhook"],
  );
  // The gap is measured from the delivery claimed at 90_000.
  clock.now = 149_999;
  assert.deepEqual(queue.takeDue(), []);
  clock.now = 150_000;
  assert.deepEqual(
    queue.takeDue().map(({ trigger }) => trigger),
    ["webhook_gap"],
  );
});

test("queue commands carry the actor and whether the head moved around them", () => {
  const clock = { now: 0 };
  const { repository, add, marked } = ledger();
  const queue = consumer(repository, clock);
  add({ action: "labeled", headSha: headA });
  const enqueue = add({
    eventName: "issue_comment",
    action: "created",
    headSha: null,
    payloadJson: commentPayload("/grom queue"),
  });
  add({ action: "synchronize", headSha: headB });
  const dequeue = add({
    eventName: "issue_comment",
    action: "created",
    headSha: null,
    payloadJson: commentPayload("/grom dequeue", { id: 30004, login: "lead" }),
  });
  const broken = add({
    eventName: "issue_comment",
    action: "created",
    headSha: null,
    payloadJson: commentPayload("/grom queue", { id: "not-an-id" }),
  });
  // Without GitHub's creation time no head can be bound to the command.
  const undated = add({
    eventName: "issue_comment",
    action: "created",
    headSha: null,
    payloadJson: commentPayload("/grom queue", {}, { created_at: "yesterday" }),
  });
  assert.deepEqual(queue.poll(), { claimed: 4, ignored: 2 });
  const ignored = marked.map(({ id, reasonCode }) => ({ id, reasonCode }));
  const { invalidPayload } = queueDeliveryReasonCodes;
  assert.deepEqual(ignored, [
    { id: broken, reasonCode: invalidPayload },
    { id: undated, reasonCode: invalidPayload },
  ]);
  clock.now = 1_000;
  const [wake] = queue.takeDue();
  assert.deepEqual(wake?.commands, [
    {
      source: "comment",
      deliveryId: enqueue,
      repositoryId: "20",
      prNumber: 7,
      command: "enqueue",
      explicitHeadSha: null,
      commentId: "501",
      actorId: "30003",
      actorLogin: "maintainer",
      actorType: "User",
      commentCreatedAtMs: Date.parse(commentCreatedAt),
      headBeforeCommand: headA,
      headChangedAfterCommand: true,
      headsAfterCommand: [headB],
    },
    {
      source: "comment",
      deliveryId: dequeue,
      repositoryId: "20",
      prNumber: 7,
      command: "remove",
      explicitHeadSha: null,
      commentId: "501",
      actorId: "30004",
      actorLogin: "lead",
      actorType: "User",
      commentCreatedAtMs: Date.parse(commentCreatedAt),
      headBeforeCommand: headB,
      headChangedAfterCommand: false,
      headsAfterCommand: [],
    },
  ]);
});

test("same-SHA synchronize after a command keeps headChangedAfterCommand false and records headsAfterCommand and explicitHeadSha", () => {
  const clock = { now: 0 };
  const { repository, add } = ledger();
  const queue = consumer(repository, clock);
  const bare = add({
    eventName: "issue_comment",
    action: "created",
    headSha: null,
    payloadJson: commentPayload("/grom queue"),
  });
  const explicit = add({
    eventName: "issue_comment",
    action: "created",
    headSha: null,
    payloadJson: commentPayload(`/grom queue ${headA.toUpperCase()}`),
  });
  add({ action: "synchronize", headSha: headA });
  queue.poll();
  clock.now = 1_000;
  const [wake] = queue.takeDue();
  assert.equal(wake?.commands.length, 2);
  assert.equal(wake?.commands[0]?.deliveryId, bare);
  assert.equal(wake?.commands[0]?.explicitHeadSha, null);
  assert.equal(wake?.commands[0]?.headChangedAfterCommand, false);
  assert.deepEqual(wake?.commands[0]?.headsAfterCommand, [headA]);
  assert.equal(wake?.commands[1]?.deliveryId, explicit);
  assert.equal(wake?.commands[1]?.explicitHeadSha, headA);
  assert.equal(wake?.commands[1]?.headChangedAfterCommand, false);
  assert.deepEqual(wake?.commands[1]?.headsAfterCommand, [headA]);
});

test("a released wake leaves its deliveries pending for the next poll", () => {
  const clock = { now: 0 };
  const { repository, add, marked } = ledger();
  const queue = consumer(repository, clock);
  const id = add();
  queue.poll();
  clock.now = 1_000;
  const [wake] = queue.takeDue();
  assert.ok(wake);
  queue.release(wake);
  assert.deepEqual(marked, []);
  assert.deepEqual(queue.poll(), { claimed: 1, ignored: 0 });
  clock.now = 2_000;
  assert.deepEqual(queue.takeDue()[0]?.deliveryIds, [id]);
});

test("command outcomes decided by the runtime override the wake reason codes", () => {
  const clock = { now: 0 };
  const { repository, add, marked } = ledger();
  const queue = consumer(repository, clock);
  const comment = add({
    eventName: "issue_comment",
    action: "created",
    headSha: null,
    payloadJson: commentPayload("/grom queue"),
  });
  queue.poll();
  clock.now = 1_000;
  const [wake] = queue.takeDue();
  assert.ok(wake);
  const outcome: QueueDeliverySettlement = {
    disposition: queueDeliveryDispositions.ignored,
    reasonCode: queueDeliveryReasonCodes.commandUnauthorized,
  };
  queue.settle(wake, new Map([[comment, outcome]]));
  assert.deepEqual(marked, [{ id: comment, ...outcome }]);
});

test("an open debounce window postpones the gap deadline instead of returning an expired one", () => {
  const clock = { now: 0 };
  const { repository, add } = ledger();
  // A gap shorter than the debounce expires while the delivery window is still open.
  const queue = new QueueDeliveryConsumer({
    repository,
    repositoryIds: ["20"],
    debounceMs: 10_000,
    maxDebounceMs: 20_000,
    webhookGapMs: 1_000,
    now: () => clock.now,
  });
  add();
  queue.poll();
  clock.now = 5_000;
  assert.deepEqual(queue.takeDue(), []);
  // The deadline is the window's own, never the expired gap a waiting loop would spin on.
  assert.equal(queue.nextDeadlineMs(), 10_000);
});

test("a completed wake leaves deferred deliveries pending for the next poll", () => {
  const clock = { now: 0 };
  const { repository, add, marked, pending } = ledger();
  const queue = consumer(repository, clock);
  const push = add();
  const deferred = add({
    eventName: "issue_comment",
    action: "created",
    headSha: null,
    payloadJson: commentPayload("/grom queue"),
  });
  queue.poll();
  clock.now = 1_000;
  const [wake] = queue.takeDue();
  assert.ok(wake);
  queue.settle(wake, new Map(), new Set([deferred]));
  assert.deepEqual(
    marked.map(({ id }) => id),
    [push],
  );
  assert.deepEqual(
    pending.map(({ id }) => id),
    [deferred],
  );
  // The deferred command is claimed again and retried by a later wake.
  assert.deepEqual(queue.poll(), { claimed: 1, ignored: 0 });
  clock.now = 2_000;
  assert.deepEqual(queue.takeDue()[0]?.deliveryIds, [deferred]);
});

test("decided commands settle before a pause while the rest of the wake stays pending", () => {
  const clock = { now: 0 };
  const { repository, add, marked, pending } = ledger();
  const queue = consumer(repository, clock);
  const decided = add({
    eventName: "issue_comment",
    action: "created",
    headSha: null,
    payloadJson: commentPayload("/grom queue"),
  });
  const undecided = add({
    eventName: "issue_comment",
    action: "created",
    headSha: null,
    payloadJson: commentPayload("/grom queue remove"),
  });
  queue.poll();
  clock.now = 1_000;
  const [wake] = queue.takeDue();
  assert.ok(wake);
  const outcome: QueueDeliverySettlement = {
    disposition: queueDeliveryDispositions.processed,
    reasonCode: queueDeliveryReasonCodes.commandAuthorized,
  };
  queue.settleSome(new Map([[decided, outcome]]));
  queue.release(wake);
  assert.deepEqual(marked, [{ id: decided, ...outcome }]);
  assert.deepEqual(
    pending.map(({ id }) => id),
    [undecided],
  );
  // Only the undecided command is claimed again once requests resume.
  queue.poll();
  clock.now = 2_000;
  assert.deepEqual(queue.takeDue()[0]?.deliveryIds, [undecided]);
});

test("consumer options reject inverted or empty timing windows", () => {
  const { repository } = ledger();
  const base = { repository, repositoryIds: ["20"], debounceMs: 10, maxDebounceMs: 20 };
  assert.throws(
    () => new QueueDeliveryConsumer({ ...base, maxDebounceMs: 5, webhookGapMs: 1 }),
    /maximum debounce/u,
  );
  assert.throws(() => new QueueDeliveryConsumer({ ...base, webhookGapMs: 0 }), /gap/u);
  assert.throws(() => new QueueDeliveryConsumer({ ...base, debounceMs: -1, webhookGapMs: 1 }));
});

test("the wake signal releases a waiting loop and remembers an early notification", async () => {
  const wake = new QueueWakeSignal();
  const controller = new AbortController();
  const startedAt = Date.now();
  setTimeout(() => wake.notify(), 10);
  await wake.wait(60_000, controller.signal);
  assert.ok(Date.now() - startedAt < 30_000);
  wake.notify();
  await wake.wait(60_000, controller.signal);
  const aborted = wake.wait(60_000, controller.signal);
  controller.abort();
  await aborted;
});

test("the SQLite ledger records settled deliveries with structured reason codes", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "queue-delivery-consumer-"));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const database = join(directory, "queue.sqlite");
  const repository = await openQueueRepository(database);
  let id = 0;
  const nextId = () => {
    id += 1;
    return `queue-delivery-${String(id)}`;
  };
  try {
    const record = (deliveryId: string, repositoryId: number) => {
      const payload = {
        action: "synchronize",
        installation: { id: 10 },
        repository: { id: repositoryId },
        pull_request: { number: 7, head: { sha: headA } },
      };
      return recordQueueWebhookDelivery({
        repository,
        deliveryId,
        eventName: "pull_request",
        payload,
        rawBody: Buffer.from(JSON.stringify(payload)),
        receivedAtMs: 1,
        nextId,
      });
    };
    record("github-1", 20);
    record("github-2", 20);
    record("github-3", 99);
    const clock = { now: 0 };
    const queue = consumer(repository, clock);
    assert.deepEqual(queue.poll(), { claimed: 2, ignored: 1 });
    clock.now = 1_000;
    for (const wake of queue.takeDue()) queue.settle(wake);
    assert.deepEqual(repository.listPendingDeliveries(), []);
  } finally {
    await repository.close();
  }
  const db = new Database(database, { readonly: true });
  try {
    assert.deepEqual(
      db
        .prepare(
          `SELECT github_delivery_id AS githubDeliveryId, disposition, reason_code AS reasonCode
          FROM queue_deliveries ORDER BY github_delivery_id`,
        )
        .all(),
      [
        { githubDeliveryId: "github-1", disposition: "processed", reasonCode: "wake_triggered" },
        { githubDeliveryId: "github-2", disposition: "processed", reasonCode: "wake_coalesced" },
        {
          githubDeliveryId: "github-3",
          disposition: "ignored",
          reasonCode: "repository_not_served",
        },
      ],
    );
  } finally {
    db.close();
  }
});

test("settle and settleSome forward settlement headSha to markDeliveryProcessed", () => {
  const { repository, add, marked } = ledger();
  const payloadJson = JSON.stringify({
    comment: {
      id: 1,
      body: "/grom queue",
      created_at: "2026-12-08T10:00:00.000Z",
      user: { id: 2, login: "maintainer", type: "User" },
    },
  });
  const id1 = add({ eventName: "issue_comment", action: "created", headSha: null, payloadJson });
  const id2 = add({ eventName: "issue_comment", action: "created", headSha: null, payloadJson });
  const clock = { now: 0 };
  const queue = consumer(repository, clock);
  assert.deepEqual(queue.poll(), { claimed: 2, ignored: 0 });
  clock.now = 1_000;
  const [wake] = queue.takeDue();
  assert.ok(wake);
  queue.settleSome(
    new Map([
      [
        id1,
        {
          disposition: "processed",
          reasonCode: "command_authorized",
          headSha: headA,
        },
      ],
    ]),
  );
  queue.settle(
    wake,
    new Map([
      [
        id2,
        {
          disposition: "processed",
          reasonCode: "command_authorized",
          headSha: headB,
        },
      ],
    ]),
  );
  assert.deepEqual(marked, [
    { id: id1, disposition: "processed", reasonCode: "command_authorized", headSha: headA },
    { id: id2, disposition: "processed", reasonCode: "command_authorized", headSha: headB },
  ]);
});

test("consumer parses check_run requested_action requeue commands and ignores malformed ones", () => {
  const clock = { now: 0 };
  const { repository, add, marked } = ledger();
  const queue = consumer(repository, clock);
  const { invalidPayload } = queueDeliveryReasonCodes;

  const valid = add({
    eventName: "check_run",
    action: "requested_action",
    subjectNumber: 7,
    receivedAtMs: 42_000,
    payloadJson: JSON.stringify({
      check_run: {
        id: 801,
        external_id: `grom-queue:20:7:${headA}`,
        head_sha: headA,
        app: { id: 99 },
      },
      requested_action: { identifier: "requeue" },
      sender: { id: 30003, login: "maintainer", type: "User" },
    }),
  });
  const malformed = add({
    eventName: "check_run",
    action: "requested_action",
    subjectNumber: 7,
    receivedAtMs: 42_000,
    payloadJson: JSON.stringify({
      check_run: { id: 802, external_id: "x", head_sha: "bad", app: { id: 99 } },
      requested_action: { identifier: "requeue" },
      sender: { id: 30003, login: "maintainer", type: "User" },
    }),
  });
  // Non-command check_run actions are not validated as command payloads.
  add({
    eventName: "check_run",
    action: "completed",
    subjectNumber: 7,
    payloadJson: "{}",
  });

  assert.deepEqual(queue.poll(), { claimed: 2, ignored: 1 });
  assert.deepEqual(marked, [{ id: malformed, disposition: "ignored", reasonCode: invalidPayload }]);
  clock.now = 1_000;
  const [wake] = queue.takeDue();
  assert.deepEqual(wake?.commands, [
    {
      source: "check_run",
      deliveryId: valid,
      repositoryId: "20",
      prNumber: 7,
      command: "enqueue",
      checkRunId: "801",
      checkRunExternalId: `grom-queue:20:7:${headA}`,
      checkRunHeadSha: headA,
      checkRunAppId: "99",
      actorId: "30003",
      actorLogin: "maintainer",
      actorType: "User",
      commentCreatedAtMs: 42_000,
      headBeforeCommand: null,
      headChangedAfterCommand: false,
      headsAfterCommand: [],
    },
  ]);
});

test("wakes deduplicate subjectNumbers and flag null-subject deliveries as ambiguous", () => {
  const clock = { now: 0 };
  const { repository, add } = ledger();
  const queue = consumer(repository, clock);
  add({ subjectNumber: 7, action: "synchronize" });
  add({ subjectNumber: 12, eventName: "check_run", action: "completed", headSha: headB });
  add({ subjectNumber: 7, action: "labeled" });
  queue.poll();
  clock.now = 1_000;
  const [targeted] = queue.takeDue();
  assert.ok(targeted);
  assert.deepEqual(targeted.subjectNumbers, [7, 12]);
  assert.equal(targeted.hasAmbiguousEvent, false);
  queue.settle(targeted);

  add({ subjectNumber: 15, action: "opened" });
  add({ eventName: "push", action: null, subjectNumber: null, headSha: headB });
  queue.poll();
  clock.now = 2_000;
  const [ambiguous] = queue.takeDue();
  assert.ok(ambiguous);
  assert.deepEqual(ambiguous.subjectNumbers, [15]);
  assert.equal(ambiguous.hasAmbiguousEvent, true);
});
