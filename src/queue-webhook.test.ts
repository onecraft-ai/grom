import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  InvalidQueueWebhookPayloadError,
  type QueueWebhookEventName,
  recordQueueWebhookDelivery,
} from "./queue-webhook.js";
import type { RecordQueueDeliveryInput } from "./storage/queue-repository.js";
import type { JsonObject } from "./storage/repository.js";

const scope = { installation: { id: 100 }, repository: { id: "200" } };
const head = "a".repeat(40);

function record(eventName: QueueWebhookEventName, payload: JsonObject): RecordQueueDeliveryInput {
  const rows: RecordQueueDeliveryInput[] = [];
  const rawBody = Buffer.from(JSON.stringify(payload, null, 2));
  const result = recordQueueWebhookDelivery({
    repository: {
      recordDelivery(input) {
        rows.push(input);
        return { status: "recorded", id: input.id, disposition: input.disposition };
      },
    },
    deliveryId: "github-id",
    eventName,
    payload,
    rawBody,
    receivedAtMs: 1000,
    nextId: () => "queue-id",
  });
  assert.equal(rows.length, 1);
  const [row] = rows;
  assert.ok(row);
  assert.deepEqual(result, { status: "recorded", id: row.id, disposition: row.disposition });
  assert.deepEqual(
    {
      id: row.id,
      githubDeliveryId: row.githubDeliveryId,
      eventName: row.eventName,
      payloadDigest: row.payloadDigest,
      receivedAtMs: row.receivedAtMs,
    },
    {
      id: "queue-id",
      githubDeliveryId: "github-id",
      eventName,
      payloadDigest: `sha256:${createHash("sha256").update(rawBody).digest("hex")}`,
      receivedAtMs: 1000,
    },
  );
  return row;
}

test("queue webhook extracts the identity, subject and SHA for each supported event", () => {
  const pr = { number: 42, head: { sha: head } };
  const check = { pull_requests: [{ number: 42 }], head_sha: head };
  const deliveries = [
    ["pull_request", { action: "opened", pull_request: pr }, 42, head],
    ["pull_request_review", { action: "submitted", pull_request: pr }, 42, head],
    ["check_run", { action: "completed", check_run: check }, 42, head],
    ["check_suite", { action: "rerequested", check_suite: check }, 42, head],
    ["status", { sha: head }, null, head],
    ["push", { after: head }, null, head],
    [
      "issue_comment",
      {
        action: "created",
        issue: { number: 42, pull_request: {} },
        comment: { body: "/grom queue" },
      },
      42,
      null,
    ],
  ] as const;
  for (const [event, fields, number, sha] of deliveries) {
    const row = record(event, { ...scope, ...fields });
    assert.equal(row.installationId, "100");
    assert.equal(row.repositoryId, "200");
    assert.equal(row.subjectNumber, number);
    assert.equal(row.headSha, sha);
    assert.equal(row.action, "action" in fields ? fields.action : null);
    assert.equal(row.disposition, "pending");
    assert.equal(row.reasonCode, null);
    assert.equal(row.processedAtMs, null);
    assert.deepEqual(
      JSON.parse(row.payloadJson),
      event === "issue_comment" ? { comment: { body: "/grom queue", user: {} } } : {},
    );
  }
});

test("queue webhook classifies all configured actions and retains ignored deliveries", () => {
  const relevantActions = [
    [
      "pull_request",
      [
        "opened",
        "edited",
        "reopened",
        "ready_for_review",
        "converted_to_draft",
        "synchronize",
        "closed",
        "labeled",
        "unlabeled",
      ],
    ],
    ["pull_request_review", ["submitted", "edited", "dismissed"]],
    ["check_run", ["completed", "rerequested", "created"]],
    ["check_suite", ["completed", "rerequested", "created"]],
    ["issue_comment", ["created"]],
  ] as const;
  for (const [event, actions] of relevantActions) {
    const payload =
      event === "issue_comment"
        ? {
            ...scope,
            issue: { number: 42, pull_request: {} },
            comment: { body: "/grom queue status" },
          }
        : scope;
    for (const action of actions) {
      assert.equal(
        record(event, { ...payload, action }).disposition,
        "pending",
        `${event}:${action}`,
      );
    }
    const ignored = record(event, { ...payload, action: "future_action" });
    assert.equal(ignored.disposition, "ignored");
    assert.equal(ignored.reasonCode, "unsupported_action");
    assert.equal(ignored.processedAtMs, 1000);
    assert.equal(record(event, payload).disposition, "ignored");
  }
});

test("queue webhook ignores plain issue comments and branch deletions", () => {
  const comment = record("issue_comment", {
    ...scope,
    action: "created",
    issue: { number: 42 },
  });
  assert.equal(comment.disposition, "ignored");
  assert.equal(comment.reasonCode, "not_pull_request");
  assert.equal(comment.subjectNumber, 42);
  assert.equal(comment.processedAtMs, 1000);
  assert.equal(comment.payloadJson, "{}");

  const deletion = record("push", { ...scope, after: "0".repeat(40), ref: "refs/heads/main" });
  assert.equal(deletion.disposition, "ignored");
  assert.equal(deletion.reasonCode, "branch_deleted");
  assert.equal(deletion.headSha, null);
  assert.equal(deletion.processedAtMs, 1000);
  assert.equal(deletion.payloadJson, "{}");

  const sync = record("pull_request", {
    ...scope,
    action: "synchronize",
    number: 42,
    pull_request: { number: 42, head: { sha: "a".repeat(40) } },
    sender: { id: 30003 },
  });
  assert.equal(sync.disposition, "pending");
  assert.deepEqual(JSON.parse(sync.payloadJson), { sender: { id: 30003 } });
});

test("queue webhook keeps only exact queue command comments", () => {
  const issue = { number: 42, pull_request: {} };
  const validSha = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
  for (const body of [
    "/grom queue",
    `/grom queue ${validSha}`,
    `/grom queue ${validSha.toUpperCase()}`,
    "/grom queue remove\n",
    " /grom queue cancel",
    "/grom queue status",
  ]) {
    const row = record("issue_comment", { ...scope, action: "created", issue, comment: { body } });
    assert.equal(row.disposition, "pending", body);
    assert.equal(row.reasonCode, null, body);
  }
  for (const comment of [
    { body: "/grom review" },
    { body: "please /grom queue" },
    { body: `/grom queue ${"a".repeat(7)}` },
    { body: `/grom queue ${"a".repeat(39)}` },
    { body: `/grom queue ${"a".repeat(41)}` },
    { body: `/grom queue ${"g".repeat(40)}` },
    { body: "/grom queue\nthanks" },
    { body: 42 },
    {},
    undefined,
  ]) {
    const row = record("issue_comment", {
      ...scope,
      action: "created",
      issue,
      ...(comment === undefined ? {} : { comment }),
    });
    assert.equal(row.disposition, "ignored", JSON.stringify(comment));
    assert.equal(row.reasonCode, "not_queue_command", JSON.stringify(comment));
    assert.equal(row.subjectNumber, 42);
    assert.equal(row.processedAtMs, 1000);
    assert.equal(row.payloadJson, "{}");
  }
});

test("queue webhook ignores its own grom/queue check run", () => {
  const own = record("check_run", {
    ...scope,
    action: "completed",
    check_run: { name: "grom/queue", head_sha: head, pull_requests: [{ number: 42 }] },
  });
  assert.equal(own.disposition, "ignored");
  assert.equal(own.reasonCode, "own_check_run");
  assert.equal(own.headSha, head);
  const ci = record("check_run", {
    ...scope,
    action: "completed",
    check_run: { name: "ci/test", head_sha: head, pull_requests: [{ number: 42 }] },
  });
  assert.equal(ci.disposition, "pending");
  assert.equal(ci.reasonCode, null);
});

test("a check associated with multiple pull requests keeps its SHA as metadata", () => {
  const check = {
    head_sha: head,
    pull_requests: [{ number: 42 }, { number: 43 }],
  };
  const row = record("check_run", { ...scope, action: "completed", check_run: check });
  assert.equal(row.subjectNumber, null);
  assert.equal(row.headSha, head);
  assert.equal(row.disposition, "pending");
  assert.equal(row.payloadJson, "{}");
});

test("queue webhook retains only typed command and push fields", () => {
  const extra = "unneeded webhook data".repeat(1_000);
  const push = record("push", { ...scope, ref: "refs/heads/main", after: head, extra });
  assert.deepEqual(JSON.parse(push.payloadJson), { ref: "refs/heads/main" });
  const command = record("issue_comment", {
    ...scope,
    action: "created",
    issue: { number: 42, pull_request: {}, extra },
    comment: {
      id: 901,
      body: "/grom dequeue\n",
      created_at: "2026-01-01T00:00:00Z",
      user: { id: "200", login: "maintainer", type: "User", extra },
      extra,
    },
  });
  assert.deepEqual(JSON.parse(command.payloadJson), {
    comment: {
      id: 901,
      body: "/grom dequeue\n",
      created_at: "2026-01-01T00:00:00Z",
      user: { id: "200", login: "maintainer", type: "User" },
    },
  });
  const invalid = record("issue_comment", {
    ...scope,
    action: "created",
    issue: { number: 42, pull_request: {} },
    comment: { body: "/grom queue", id: { extra }, created_at: [extra], user: { login: [extra] } },
  });
  assert.deepEqual(JSON.parse(invalid.payloadJson), { comment: { body: "/grom queue", user: {} } });
});

test("queue webhook rejects malformed identity and extracted fields before writing", () => {
  for (const fields of [
    { installation: {} },
    { installation: { id: "1\n" } },
    { installation: { id: 0 } },
    { repository: { id: "0" } },
    { repository: { id: "0200" } },
    { repository: { id: Number.MAX_SAFE_INTEGER + 1 } },
    { repository: [] },
    { action: "bad-action" },
    { action: 123 },
    { pull_request: { number: 0 } },
    { pull_request: { head: { sha: "A".repeat(40) } } },
  ]) {
    assert.throws(
      () =>
        recordQueueWebhookDelivery({
          repository: { recordDelivery: () => assert.fail("recorded an invalid payload") },
          deliveryId: "invalid",
          eventName: "pull_request",
          payload: { ...scope, ...fields },
          rawBody: Buffer.from(JSON.stringify({ ...scope, ...fields })),
          receivedAtMs: 1000,
          nextId: () => assert.fail("allocated an ID for an invalid payload"),
        }),
      InvalidQueueWebhookPayloadError,
    );
  }
});

test("queue webhook accepts grom/queue check_run requested_action requeue and rejects others", () => {
  const valid = record("check_run", {
    ...scope,
    action: "requested_action",
    check_run: {
      id: 7001,
      name: "grom/queue",
      external_id: `grom-queue:200:42:${head}`,
      head_sha: head,
      app: { id: 99 },
      pull_requests: [{ number: 42 }],
    },
    requested_action: { identifier: "requeue" },
    sender: { id: 30003, login: "maintainer", type: "User" },
  });
  assert.equal(valid.disposition, "pending");
  assert.equal(valid.reasonCode, null);
  assert.equal(valid.subjectNumber, 42);
  assert.equal(valid.headSha, head);
  assert.deepEqual(JSON.parse(valid.payloadJson), {
    check_run: {
      id: 7001,
      external_id: `grom-queue:200:42:${head}`,
      head_sha: head,
      app: { id: 99 },
    },
    requested_action: { identifier: "requeue" },
    sender: { id: 30003, login: "maintainer", type: "User" },
  });

  // Falls back to external_id when pull_requests is empty or ambiguous.
  const fromExternalId = record("check_run", {
    ...scope,
    action: "requested_action",
    check_run: {
      id: 7002,
      name: "grom/queue",
      external_id: `grom-queue:200:55:${head}`,
      head_sha: head,
      app: { id: 99 },
      pull_requests: [],
    },
    requested_action: { identifier: "requeue" },
    sender: { id: 30003, login: "maintainer", type: "User" },
  });
  assert.equal(fromExternalId.disposition, "pending");
  assert.equal(fromExternalId.subjectNumber, 55);

  // Foreign repositoryId in external_id with empty pull_requests is not resolved.
  const foreignRepo = record("check_run", {
    ...scope,
    action: "requested_action",
    check_run: {
      id: 7003,
      name: "grom/queue",
      external_id: `grom-queue:999:55:${head}`,
      head_sha: head,
      app: { id: 99 },
      pull_requests: [],
    },
    requested_action: { identifier: "requeue" },
    sender: { id: 30003, login: "maintainer", type: "User" },
  });
  assert.equal(foreignRepo.disposition, "ignored");
  assert.equal(foreignRepo.reasonCode, "not_pull_request");

  // Wrong check_run name or wrong requested_action identifier is ignored.
  const wrongName = record("check_run", {
    ...scope,
    action: "requested_action",
    check_run: { id: 7004, name: "other/check", head_sha: head, pull_requests: [{ number: 42 }] },
    requested_action: { identifier: "requeue" },
  });
  assert.equal(wrongName.disposition, "ignored");
  assert.equal(wrongName.reasonCode, "unsupported_action");

  const wrongIdentifier = record("check_run", {
    ...scope,
    action: "requested_action",
    check_run: { id: 7005, name: "grom/queue", head_sha: head, pull_requests: [{ number: 42 }] },
    requested_action: { identifier: "other" },
  });
  assert.equal(wrongIdentifier.disposition, "ignored");
  assert.equal(wrongIdentifier.reasonCode, "unsupported_action");

  // check_suite must NOT allow requested_action.
  const suiteAction = record("check_suite", {
    ...scope,
    action: "requested_action",
    check_suite: { head_sha: head, pull_requests: [{ number: 42 }] },
  });
  assert.equal(suiteAction.disposition, "ignored");
  assert.equal(suiteAction.reasonCode, "unsupported_action");
});
