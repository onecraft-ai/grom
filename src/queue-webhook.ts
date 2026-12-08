import { createHash } from "node:crypto";
import { parseGromQueueCommand } from "./queue-authority.js";
import { queueCheckRunName } from "./queue-check-run.js";
import {
  type QueueDeliveryRecordResult,
  type QueueRepository,
  queueDeliveryDispositions,
} from "./storage/queue-repository.js";
import type { JsonObject } from "./storage/repository.js";

export const queueWebhookEvents = [
  "pull_request",
  "pull_request_review",
  "check_run",
  "check_suite",
  "status",
  "push",
  "issue_comment",
] as const;

export type QueueWebhookEventName = (typeof queueWebhookEvents)[number];

const checkActions = ["completed", "rerequested", "created"];
const queueWebhookActions: Readonly<Record<QueueWebhookEventName, readonly string[] | null>> = {
  pull_request: [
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
  pull_request_review: ["submitted", "edited", "dismissed"],
  check_run: [...checkActions, "requested_action"],
  check_suite: checkActions,
  status: null,
  push: null,
  issue_comment: ["created"],
};

interface QueueWebhookDelivery {
  readonly repository: Pick<QueueRepository, "recordDelivery">;
  readonly deliveryId: string;
  readonly eventName: QueueWebhookEventName;
  readonly payload: JsonObject;
  readonly rawBody: Buffer;
  readonly receivedAtMs: number;
  readonly nextId: () => string;
}

export class InvalidQueueWebhookPayloadError extends Error {}

function object(value: unknown): JsonObject | undefined {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as JsonObject;
  }
  return undefined;
}

function decimalId(value: unknown, field: string): string {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  if (typeof value === "string" && /^[1-9][0-9]*$/u.test(value)) return value;
  throw new InvalidQueueWebhookPayloadError(`invalid ${field} ID`);
}

function subjectNumber(value: unknown): number | null {
  if (value === undefined) return null;
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value;
  throw new InvalidQueueWebhookPayloadError("invalid queue webhook subject number");
}

function sha(value: unknown): string | null {
  if (value === undefined) return null;
  if (typeof value === "string" && value.length === 40 && /^[0-9a-f]+$/u.test(value)) return value;
  throw new InvalidQueueWebhookPayloadError("invalid queue webhook head SHA");
}

function parseExternalIdSubject(
  externalId: unknown,
  repositoryId: string,
): { readonly prNumber: number; readonly headSha: string } | null {
  if (typeof externalId !== "string") return null;
  const match = /^grom-queue:([1-9][0-9]*):([1-9][0-9]*):([0-9a-f]{40})$/u.exec(externalId);
  if (match === null || match[1] !== repositoryId) return null;
  const prNumber = Number(match[2]);
  if (!Number.isSafeInteger(prNumber) || prNumber <= 0) return null;
  const headSha = match[3];
  return headSha === undefined ? null : { prNumber, headSha };
}

function subject(
  eventName: QueueWebhookEventName,
  payload: JsonObject,
  repositoryId: string,
): { subjectNumber: number | null; headSha: string | null } {
  switch (eventName) {
    case "pull_request":
    case "pull_request_review": {
      const pr = object(payload.pull_request);
      return {
        subjectNumber: subjectNumber(pr?.number ?? payload.number),
        headSha: sha(object(pr?.head)?.sha),
      };
    }
    case "issue_comment":
      return { subjectNumber: subjectNumber(object(payload.issue)?.number), headSha: null };
    case "check_run":
    case "check_suite": {
      const check = object(payload[eventName]);
      const pulls: unknown = check?.pull_requests;
      // The SHA can cover multiple PRs, so only bind an unambiguous association.
      const pr = Array.isArray(pulls) && pulls.length === 1 ? object(pulls[0]) : undefined;
      const prNum = subjectNumber(pr?.number);
      const headSha = sha(check?.head_sha);
      if (eventName === "check_run" && payload.action === "requested_action" && prNum === null) {
        const fromExternalId = parseExternalIdSubject(check?.external_id, repositoryId);
        if (fromExternalId !== null) {
          return {
            subjectNumber: fromExternalId.prNumber,
            headSha: headSha ?? fromExternalId.headSha,
          };
        }
      }
      return { subjectNumber: prNum, headSha };
    }
    case "status":
      return { subjectNumber: null, headSha: sha(payload.sha) };
    case "push":
      return { subjectNumber: null, headSha: sha(payload.after) };
  }
}

function isQueueCommandComment(body: unknown): boolean {
  return typeof body === "string" && parseGromQueueCommand(body) !== "unrecognized";
}

function string(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function commentId(value: unknown): number | string | undefined {
  return typeof value === "number" ? value : string(value);
}

function commandPayload(payload: JsonObject) {
  const comment = object(payload.comment);
  const user = object(comment?.user);
  return {
    comment: {
      id: commentId(comment?.id),
      body: string(comment?.body),
      created_at: string(comment?.created_at),
      user: { id: commentId(user?.id), login: string(user?.login), type: string(user?.type) },
    },
  };
}

function checkRunCommandPayload(payload: JsonObject) {
  const checkRun = object(payload.check_run);
  const app = object(checkRun?.app);
  const requestedAction = object(payload.requested_action);
  const sender = object(payload.sender);
  return {
    check_run: {
      id: commentId(checkRun?.id),
      external_id: string(checkRun?.external_id),
      head_sha: string(checkRun?.head_sha),
      app: { id: commentId(app?.id) },
    },
    requested_action: {
      identifier: string(requestedAction?.identifier),
    },
    sender: {
      id: commentId(sender?.id),
      login: string(sender?.login),
      type: string(sender?.type),
    },
  };
}

type StoredQueueWebhookPayload =
  | ReturnType<typeof commandPayload>
  | ReturnType<typeof checkRunCommandPayload>
  | { readonly ref: string }
  | { readonly sender: { readonly id: number | string } }
  | Record<string, never>;

function storedPayload(
  eventName: QueueWebhookEventName,
  payload: JsonObject,
  pending: boolean,
): StoredQueueWebhookPayload {
  if (pending && eventName === "issue_comment") return commandPayload(payload);
  if (pending && eventName === "check_run" && payload.action === "requested_action") {
    return checkRunCommandPayload(payload);
  }
  if (pending && eventName === "push" && typeof payload.ref === "string") {
    return { ref: payload.ref };
  }
  if (pending && eventName === "pull_request" && payload.action === "synchronize") {
    const senderId = commentId(object(payload.sender)?.id);
    if (senderId !== undefined) return { sender: { id: senderId } };
  }
  return {};
}

function digest(body: Buffer | string): string {
  return `sha256:${createHash("sha256").update(body).digest("hex")}`;
}

export function isQueueCommandWebhook(eventName: string | undefined, payload: JsonObject): boolean {
  if (
    eventName === "issue_comment" &&
    payload.action === "created" &&
    Object.hasOwn(object(payload.issue) ?? {}, "pull_request") &&
    isQueueCommandComment(object(payload.comment)?.body)
  ) {
    return true;
  }
  return (
    eventName === "check_run" &&
    payload.action === "requested_action" &&
    object(payload.check_run)?.name === queueCheckRunName &&
    object(payload.requested_action)?.identifier === "requeue"
  );
}

export function recordQueueWebhookDelivery({
  repository,
  deliveryId,
  eventName,
  payload,
  rawBody,
  receivedAtMs,
  nextId,
}: QueueWebhookDelivery): QueueDeliveryRecordResult {
  const installationId = decimalId(object(payload.installation)?.id, "installation");
  const repositoryId = decimalId(object(payload.repository)?.id, "repository");
  const action = payload.action === undefined ? null : payload.action;
  if (
    action !== null &&
    (typeof action !== "string" ||
      action.length === 0 ||
      action.length > 64 ||
      /[^a-z0-9_]/u.test(action))
  ) {
    throw new InvalidQueueWebhookPayloadError("invalid queue webhook action");
  }
  const target = subject(eventName, payload, repositoryId);
  const branchDeleted = eventName === "push" && /^0{40}$/u.test(target.headSha ?? "");
  const allowedActions = queueWebhookActions[eventName];
  let reasonCode: string | null = null;
  if (branchDeleted) {
    reasonCode = "branch_deleted";
  } else if (
    eventName === "issue_comment" &&
    !Object.hasOwn(object(payload.issue) ?? {}, "pull_request")
  ) {
    reasonCode = "not_pull_request";
  } else if (allowedActions !== null && (action === null || !allowedActions.includes(action))) {
    reasonCode = "unsupported_action";
  } else if (
    eventName === "issue_comment" &&
    !isQueueCommandComment(object(payload.comment)?.body)
  ) {
    // Labels and exact command lines are the only opt-in channels; other comments carry no
    // queue facts.
    reasonCode = "not_queue_command";
  } else if (eventName === "check_run" && action === "requested_action") {
    if (
      object(payload.check_run)?.name !== queueCheckRunName ||
      object(payload.requested_action)?.identifier !== "requeue"
    ) {
      reasonCode = "unsupported_action";
    } else if (target.subjectNumber === null) {
      reasonCode = "not_pull_request";
    }
  } else if (eventName === "check_run" && object(payload.check_run)?.name === queueCheckRunName) {
    // The queue's own check run reports its state; it is never a readiness signal for the queue.
    reasonCode = "own_check_run";
  }
  const pending = reasonCode === null;
  const payloadDigest = digest(rawBody);
  const payloadJson = JSON.stringify(storedPayload(eventName, payload, pending));
  return repository.recordDelivery(
    {
      id: nextId(),
      githubDeliveryId: deliveryId,
      installationId,
      repositoryId,
      eventName,
      action,
      subjectNumber: target.subjectNumber,
      headSha: branchDeleted ? null : target.headSha,
      payloadDigest,
      payloadJson,
      disposition: pending ? queueDeliveryDispositions.pending : queueDeliveryDispositions.ignored,
      reasonCode,
      receivedAtMs,
      processedAtMs: pending ? null : receivedAtMs,
    },
    () => digest(JSON.stringify(payload)),
  );
}
