import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { digestJson } from "./engines/contract.js";
import { parseConfiguredActor, parseGromCommand } from "./github-command-routing.js";
import {
  InvalidQueueWebhookPayloadError,
  isQueueCommandWebhook,
  type QueueWebhookEventName,
  queueWebhookEvents,
  recordQueueWebhookDelivery,
} from "./queue-webhook.js";
import type { RepositoryRegistration } from "./repository-registry.js";
import { type QueueRepository, queueDeliveryDispositions } from "./storage/queue-repository.js";
import type { CoordinatorRepository, JsonObject, RecordDelivery } from "./storage/repository.js";
import { issueSemanticActions } from "./storage/repository.js";

export const maxGitHubWebhookBodyBytes = 25 * 1024 * 1024;
export const webhookMaxBodyBytesEnvVar = "GROM_WEBHOOK_MAX_BODY_BYTES";

export function loadGitHubWebhookMaxBodyBytes(
  environment: NodeJS.ProcessEnv = process.env,
): number {
  const raw = environment[webhookMaxBodyBytesEnvVar];
  if (raw === undefined) return maxGitHubWebhookBodyBytes;
  if (!/^[1-9][0-9]*$/.test(raw)) {
    throw new Error(`${webhookMaxBodyBytesEnvVar} must be a positive integer`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${webhookMaxBodyBytesEnvVar} must be a positive integer`);
  }
  return value;
}

interface GitHubWebhookServerOptions {
  readonly repository: CoordinatorRepository;
  readonly queueRepository?: QueueRepository;
  readonly servedRepositoryIds?: ReadonlySet<string>;
  readonly webhookSecret: string;
  readonly installationId: string;
  readonly repositoryId: string;
  readonly repositories?: readonly RepositoryRegistration[];
  readonly maxBodyBytes?: number;
  readonly nowMs?: () => number;
  readonly nextId?: () => string;
  readonly appSlug?: string;
  readonly commandActors?: readonly string[];
  readonly onError?: (error: unknown) => void;
  readonly onEligiblePullRequestDelivery?: () => void | Promise<void>;
  readonly onEligibleIssueDelivery?: () => void | Promise<void>;
  readonly onReviewCommandDelivery?: () => void | Promise<void>;
  readonly onQueueDelivery?: (repositoryId: string) => void | Promise<void>;
  readonly onLifecycleEvent?: (event: GitHubWebhookLifecycleEvent) => void;
}

interface GitHubWebhookLifecycleEvent {
  readonly event: "webhook.accepted" | "webhook.ignored" | "webhook.rejected";
  readonly repositoryId?: string;
  readonly subject?: string;
  readonly deliveryId?: string;
  readonly reasonCode?: string;
}

class RequestFailure extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = "RequestFailure";
    this.statusCode = statusCode;
  }
}

function sendJson(response: ServerResponse, statusCode: number, value: unknown): void {
  const body = JSON.stringify(value);
  response.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  response.end(body);
}

function sendEmpty(response: ServerResponse, statusCode: number): void {
  response.writeHead(statusCode, { "cache-control": "no-store" });
  response.end();
}

function header(request: IncomingMessage, name: string): string | undefined {
  const value = request.headers[name];
  return Array.isArray(value) ? undefined : value;
}

async function readRawBody(request: IncomingMessage, maximumBytes: number): Promise<Buffer> {
  const declaredLength = header(request, "content-length");
  if (declaredLength !== undefined) {
    const length = Number(declaredLength);
    if (!Number.isSafeInteger(length) || length < 0) {
      throw new RequestFailure(400, "invalid content length");
    }
    if (length > maximumBytes) {
      request.resume();
      throw new RequestFailure(413, "webhook body is too large");
    }
  }
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += bytes.length;
    if (length > maximumBytes) {
      request.resume();
      throw new RequestFailure(413, "webhook body is too large");
    }
    chunks.push(bytes);
  }
  return Buffer.concat(chunks, length);
}

function hasValidSignature(body: Buffer, signature: string | undefined, secret: string): boolean {
  if (signature === undefined || !/^sha256=[0-9a-f]{64}$/.test(signature)) return false;
  const expected = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
  return timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && !Array.isArray(value) && typeof value === "object";
}

function decimalId(value: unknown, name: string): string {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  if (typeof value === "string" && /^[1-9][0-9]*$/.test(value)) return value;
  throw new RequestFailure(400, `invalid ${name}`);
}

function positiveInteger(value: unknown, name: string): number {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value;
  throw new RequestFailure(400, `invalid ${name}`);
}

function parseJsonObject(body: Buffer): JsonObject {
  let value: unknown;
  try {
    value = JSON.parse(body.toString("utf8"));
  } catch (error) {
    throw new RequestFailure(400, error instanceof Error ? "invalid JSON body" : "invalid body");
  }
  if (!isObject(value)) throw new RequestFailure(400, "webhook body must be an object");
  return value;
}

function requireDeliveryId(request: IncomingMessage): string {
  const deliveryId = header(request, "x-github-delivery");
  if (deliveryId === undefined || !/^[A-Za-z0-9-]{1,128}$/.test(deliveryId)) {
    throw new RequestFailure(400, "invalid GitHub delivery ID");
  }
  return deliveryId;
}

function requireRepositoryAuthority(
  installation: JsonObject,
  repository: JsonObject,
  registrations: readonly RepositoryRegistration[],
): { installationId: string; repositoryId: string } {
  const installationId = decimalId(installation.id, "installation ID");
  const repositoryId = decimalId(repository.id, "repository ID");
  const registration = registrations.find(
    (candidate) =>
      candidate.installationId === installationId && candidate.repositoryId === repositoryId,
  );
  if (registration === undefined) {
    throw new RequestFailure(403, "delivery is outside the configured authority");
  }
  if (
    registration.owner !== "*" &&
    (typeof repository.full_name !== "string" ||
      repository.full_name.toLocaleLowerCase("en-US") !==
        `${registration.owner}/${registration.name}`.toLocaleLowerCase("en-US"))
  ) {
    throw new RequestFailure(403, "delivery repository name conflicts with configured authority");
  }
  return { installationId, repositoryId };
}

function isQueueWebhookEvent(eventName: string | undefined): eventName is QueueWebhookEventName {
  return queueWebhookEvents.some((event) => event === eventName);
}

async function handleWebhook(
  request: IncomingMessage,
  response: ServerResponse,
  options: Required<
    Pick<
      GitHubWebhookServerOptions,
      | "repository"
      | "webhookSecret"
      | "installationId"
      | "repositoryId"
      | "repositories"
      | "maxBodyBytes"
      | "nowMs"
      | "nextId"
      | "appSlug"
      | "commandActors"
    >
  > &
    Pick<GitHubWebhookServerOptions, "queueRepository" | "servedRepositoryIds" | "onQueueDelivery">,
  onLifecycleEvent: (event: GitHubWebhookLifecycleEvent) => void,
  onError: (error: unknown) => void,
): Promise<"pull_request" | "issue" | "review_command" | null> {
  const body = await readRawBody(request, options.maxBodyBytes);
  if (!hasValidSignature(body, header(request, "x-hub-signature-256"), options.webhookSecret)) {
    throw new RequestFailure(401, "invalid webhook signature");
  }
  const payload = parseJsonObject(body);
  const eventName = header(request, "x-github-event");
  const deliveryId = requireDeliveryId(request);
  if (eventName === "ping") {
    onLifecycleEvent({ event: "webhook.accepted", deliveryId });
    sendJson(response, 200, { status: "ok" });
    return null;
  }
  const supportedEvents = new Set<RecordDelivery["eventName"]>([
    "pull_request",
    "issues",
    "issue_comment",
    "sub_issues",
    "issue_dependencies",
  ]);
  const installation = payload.installation;
  const repository = payload.repository;
  const { queueRepository, servedRepositoryIds, onQueueDelivery } = options;
  const isQueueServed = (repositoryId: string): boolean =>
    servedRepositoryIds?.has(repositoryId) ?? repositoryId === options.repositoryId;
  const recordForQueue = (
    queueLedger: QueueRepository,
    repositoryId: string,
    eventName: QueueWebhookEventName,
    receivedAtMs: number,
  ) => {
    const result = recordQueueWebhookDelivery({
      repository: queueLedger,
      deliveryId,
      eventName,
      payload,
      rawBody: body,
      receivedAtMs,
      nextId: options.nextId,
    });
    if (result.disposition === queueDeliveryDispositions.pending && onQueueDelivery !== undefined) {
      void Promise.resolve()
        .then(() => onQueueDelivery(repositoryId))
        .catch(onError);
    }
    return result;
  };
  if (!supportedEvents.has(eventName as RecordDelivery["eventName"])) {
    if (queueRepository !== undefined && isQueueWebhookEvent(eventName)) {
      if (!isObject(installation) || !isObject(repository)) {
        throw new RequestFailure(400, "invalid GitHub queue delivery");
      }
      const { repositoryId } = requireRepositoryAuthority(
        installation,
        repository,
        options.repositories,
      );
      if (!isQueueServed(repositoryId)) {
        sendEmpty(response, 204);
        return null;
      }
      const result = recordForQueue(queueRepository, repositoryId, eventName, options.nowMs());
      const pending = result.disposition === queueDeliveryDispositions.pending;
      onLifecycleEvent({
        event: pending ? "webhook.accepted" : "webhook.ignored",
        repositoryId,
        deliveryId: result.id,
        ...(pending ? {} : { reasonCode: "queue_delivery_not_pending" }),
      });
      sendEmpty(response, 202);
      return null;
    }
    onLifecycleEvent({ event: "webhook.ignored", deliveryId, reasonCode: "unsupported_event" });
    sendEmpty(response, 204);
    return null;
  }
  const typedEventName = eventName as RecordDelivery["eventName"];
  const action = payload.action;
  const subIssueActions = [
    "parent_issue_added",
    "parent_issue_removed",
    "sub_issue_added",
    "sub_issue_removed",
  ] as const;
  const dependencyActions = [
    "blocked_by_added",
    "blocked_by_removed",
    "blocking_added",
    "blocking_removed",
  ] as const;
  const subject =
    typedEventName === "issues" || typedEventName === "issue_comment"
      ? payload.issue
      : typedEventName === "sub_issues"
        ? typeof action === "string" && action.startsWith("parent_issue_")
          ? payload.sub_issue
          : payload.parent_issue
        : typedEventName === "issue_dependencies"
          ? typeof action === "string" && action.startsWith("blocked_by_")
            ? payload.blocked_issue
            : payload.blocking_issue
          : payload.pull_request;
  if (
    typeof action !== "string" ||
    !isObject(installation) ||
    !isObject(repository) ||
    !isObject(subject)
  ) {
    throw new RequestFailure(400, "invalid GitHub subject delivery");
  }
  const { installationId, repositoryId } = requireRepositoryAuthority(
    installation,
    repository,
    options.repositories,
  );
  const subjectType =
    typedEventName === "issues" ||
    typedEventName === "sub_issues" ||
    typedEventName === "issue_dependencies" ||
    (typedEventName === "issue_comment" && !Object.hasOwn(subject, "pull_request"))
      ? ("issue" as const)
      : ("pull_request" as const);
  const subjectLabel = subjectType === "pull_request" ? "pull request number" : "issue number";
  const subjectNumber = positiveInteger(
    typedEventName === "pull_request" ? payload.number : subject.number,
    subjectLabel,
  );
  if (positiveInteger(subject.number, subjectLabel) !== subjectNumber) {
    throw new RequestFailure(400, `${subjectLabel} conflicts with payload`);
  }
  if (eventName === "issues" && Object.hasOwn(subject, "pull_request")) {
    throw new RequestFailure(400, "issue delivery refers to a pull request");
  }
  const commandComment = eventName === "issue_comment" ? payload.comment : undefined;
  const eventActor = isObject(payload.sender) ? payload.sender : undefined;
  const eventActorLogin =
    eventActor !== undefined && typeof eventActor.login === "string" ? eventActor.login : undefined;
  const commandActor = eventName === "issue_comment" ? eventActor : undefined;
  if (
    eventName === "issue_comment" &&
    (!isObject(commandComment) ||
      !isObject(commandActor) ||
      typeof commandComment.body !== "string")
  ) {
    throw new RequestFailure(400, "invalid GitHub comment delivery");
  }
  const commandActorRecord = commandActor as Record<string, unknown> | undefined;
  const commandCommentRecord = commandComment as Record<string, unknown> | undefined;
  const actorId =
    commandActorRecord === undefined ? undefined : decimalId(commandActorRecord.id, "actor ID");
  const actorLogin =
    commandActorRecord === undefined ||
    typeof commandActorRecord.login !== "string" ||
    commandActorRecord.login.length === 0
      ? undefined
      : commandActorRecord.login;
  if (commandActorRecord !== undefined && actorLogin === undefined) {
    throw new RequestFailure(400, "invalid actor login");
  }
  const recordId = options.nextId();
  const rawCommand = commandCommentRecord?.body as string | undefined;
  const parsedRoute = rawCommand === undefined ? undefined : parseGromCommand(rawCommand);
  const authorIsBot =
    eventActor?.type === "Bot" ||
    (typeof commandActorRecord?.login === "string" && commandActorRecord.login.endsWith("[bot]"));
  const currentAnalysisDisposition =
    parsedRoute === "unrecognized" &&
    action === "created" &&
    !authorIsBot &&
    !Object.hasOwn(subject, "pull_request")
      ? options.repository.getCurrentIssueAnalysisDisposition({
          installationId,
          repositoryId,
          issueNumber: subjectNumber,
        })
      : null;
  const currentSpecification =
    currentAnalysisDisposition === "ready_for_specification"
      ? options.repository.getCurrentIssueSpecification({
          installationId,
          repositoryId,
          issueNumber: subjectNumber,
        })
      : null;
  const route =
    parsedRoute === "unrecognized" &&
    action === "created" &&
    !authorIsBot &&
    !Object.hasOwn(subject, "pull_request") &&
    (currentAnalysisDisposition === "needs_clarification" ||
      currentAnalysisDisposition === "needs_human" ||
      currentSpecification?.readiness === "DECISION_REQUIRED")
      ? ("triage" as const)
      : parsedRoute;
  const commentId =
    commandCommentRecord === undefined
      ? undefined
      : decimalId(commandCommentRecord.id, "comment ID");
  const actorType = eventActor?.type;
  const deliveryRecord = {
    id: recordId,
    githubDeliveryId: deliveryId,
    installationId,
    repositoryId,
    eventName: typedEventName,
    action,
    subjectNumber,
    subjectType,
    ...(actorId === undefined ? {} : { actorId }),
    ...(actorLogin === undefined ? {} : { actorLogin }),
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: options.nowMs(),
  } as const;
  const commandRoute =
    route === undefined || commentId === undefined
      ? undefined
      : {
          id: options.nextId(),
          deliveryId: recordId,
          installationId,
          repositoryId,
          subjectType: Object.hasOwn(subject, "pull_request")
            ? ("pull_request" as const)
            : ("issue" as const),
          subjectNumber,
          commentId,
          actorId: actorId as string,
          actorLogin: actorLogin as string,
          rawCommandDigest: digestJson(rawCommand as string),
          route,
          createdAtMs: options.nowMs(),
        };
  const result = options.repository.recordDelivery(deliveryRecord, commandRoute);
  if (
    queueRepository !== undefined &&
    isQueueServed(repositoryId) &&
    (eventName === "pull_request" || eventName === "issue_comment")
  ) {
    try {
      recordForQueue(queueRepository, repositoryId, eventName, deliveryRecord.receivedAtMs);
    } catch (error) {
      if (isQueueCommandWebhook(eventName, payload)) throw error;
      // Periodic reconciliation recovers observation events from GitHub.
      onError(error);
    }
  }
  if (eventName === "issue_comment") {
    const configuredActor =
      authorIsBot &&
      parsedRoute !== "unrecognized" &&
      (options.commandActors ?? []).some((entry) => {
        const configured = parseConfiguredActor(entry);
        return configured.actorId !== null && configured.login === actorLogin;
      }) &&
      (route === "review" || route === "triage");
    const executableCommand =
      action === "created" &&
      ((route === "review" && Object.hasOwn(subject, "pull_request")) ||
        (route === "triage" && !Object.hasOwn(subject, "pull_request"))) &&
      (configuredActor || !authorIsBot);
    if (result.disposition === "pending" && !executableCommand) {
      options.repository.decideDelivery({
        deliveryId: recordId,
        disposition: "ignored",
        reasonCode:
          action !== "created"
            ? "command_event_not_created"
            : authorIsBot
              ? "bot_authored_command"
              : route === "unrecognized"
                ? "unrecognized_command"
                : "command_surface_unsupported",
      });
      if (route === "review" || route === "triage") {
        options.repository.authorizeCommandRoute({
          deliveryId: recordId,
          authorization: "not_applicable",
          permission: null,
          authorizedAtMs: options.nowMs(),
        });
      }
    }
    onLifecycleEvent({
      event:
        result.disposition === "pending" && executableCommand
          ? "webhook.accepted"
          : "webhook.ignored",
      repositoryId,
      subject: `${deliveryRecord.subjectType}#${String(subjectNumber)}`,
      deliveryId: recordId,
      ...(result.disposition === "pending" && executableCommand
        ? {}
        : {
            reasonCode:
              result.disposition === "duplicate" ? "duplicate_delivery" : "command_not_executable",
          }),
    });
    sendEmpty(response, 202);
    return executableCommand ? "review_command" : null;
  }
  const relationshipEvent =
    ((typedEventName === "sub_issues" && subIssueActions.includes(action as never)) ||
      (typedEventName === "issue_dependencies" && dependencyActions.includes(action as never))) &&
    (actorType !== "Bot" || eventActorLogin !== `${options.appSlug}[bot]`);
  if (relationshipEvent) {
    const specification = options.repository.getCurrentIssueSpecification({
      installationId,
      repositoryId,
      issueNumber: subjectNumber,
    });
    if (specification !== null) {
      options.repository.staleIssueSpecification({
        installationId,
        repositoryId,
        issueNumber: subjectNumber,
        specificationId: specification.specificationId,
        eventId: options.nextId(),
        reasonCode: "issue_relationship_changed",
        atMs: options.nowMs(),
      });
    }
    onLifecycleEvent({
      event: "webhook.accepted",
      repositoryId,
      subject: `issue#${String(subjectNumber)}`,
      deliveryId: recordId,
      reasonCode: "issue_relationship_changed",
    });
    sendEmpty(response, 202);
    return "issue";
  }
  if (eventName !== "pull_request" && eventName !== "issues") {
    if (result.disposition === "pending") {
      options.repository.decideDelivery({
        deliveryId: recordId,
        disposition: "ignored",
        reasonCode: "lifecycle_event_recorded",
      });
    }
    onLifecycleEvent({
      event: "webhook.ignored",
      repositoryId,
      subject: `${subjectType}#${String(subjectNumber)}`,
      deliveryId: recordId,
      reasonCode:
        result.disposition === "duplicate" ? "duplicate_delivery" : "lifecycle_event_recorded",
    });
    sendEmpty(response, 202);
    return null;
  }
  const eligibleActions =
    eventName === "pull_request"
      ? ([
          "opened",
          "edited",
          "reopened",
          "ready_for_review",
          "converted_to_draft",
          "synchronize",
          "closed",
        ] as const)
      : issueSemanticActions;
  const selfAuthoredMetadataAction =
    typedEventName === "issues" &&
    actorType === "Bot" &&
    eventActorLogin === `${options.appSlug}[bot]` &&
    (
      ["assigned", "unassigned", "labeled", "unlabeled", "milestoned", "demilestoned"] as const
    ).includes(action as never);
  if (result.disposition === "pending" && selfAuthoredMetadataAction) {
    options.repository.decideDelivery({
      deliveryId: recordId,
      disposition: "ignored",
      reasonCode: "self_authored_metadata",
    });
  } else if (result.disposition === "pending" && !eligibleActions.includes(action as never)) {
    options.repository.decideDelivery({
      deliveryId: recordId,
      disposition: "ignored",
      reasonCode:
        eventName === "pull_request"
          ? "unsupported_pull_request_action"
          : "unsupported_issue_action",
    });
  }
  const accepted =
    result.disposition === "pending" &&
    !selfAuthoredMetadataAction &&
    eligibleActions.includes(action as never);
  onLifecycleEvent({
    event: accepted ? "webhook.accepted" : "webhook.ignored",
    repositoryId,
    subject: `${deliveryRecord.subjectType}#${String(subjectNumber)}`,
    deliveryId: recordId,
    ...(accepted
      ? {}
      : {
          reasonCode:
            result.disposition === "duplicate"
              ? "duplicate_delivery"
              : eventName === "pull_request"
                ? "unsupported_pull_request_action"
                : "unsupported_issue_action",
        }),
  });
  sendEmpty(response, 202);
  if (!accepted) return null;
  return eventName === "pull_request" ? "pull_request" : "issue";
}

export function createGitHubWebhookServer(options: GitHubWebhookServerOptions): Server {
  if (options.webhookSecret.length === 0) throw new Error("webhook secret must not be empty");
  const configured = {
    repository: options.repository,
    ...(options.queueRepository === undefined ? {} : { queueRepository: options.queueRepository }),
    ...(options.servedRepositoryIds === undefined
      ? {}
      : { servedRepositoryIds: options.servedRepositoryIds }),
    ...(options.onQueueDelivery === undefined ? {} : { onQueueDelivery: options.onQueueDelivery }),
    webhookSecret: options.webhookSecret,
    installationId: options.installationId,
    repositoryId: options.repositoryId,
    repositories: options.repositories ?? [
      {
        installationId: options.installationId,
        repositoryId: options.repositoryId,
        owner: "*",
        name: "*",
      },
    ],
    maxBodyBytes: options.maxBodyBytes ?? loadGitHubWebhookMaxBodyBytes(),
    nowMs: options.nowMs ?? Date.now,
    nextId: options.nextId ?? randomUUID,
    appSlug: options.appSlug ?? "grom",
    commandActors: options.commandActors ?? [],
  };
  const onError =
    options.onError ?? ((error: unknown) => console.error("Webhook request failed", error));
  const onLifecycleEvent = options.onLifecycleEvent ?? (() => undefined);
  return createServer((request, response) => {
    if (request.method === "GET" && request.url === "/healthz") {
      sendJson(response, 200, { status: "ok" });
      return;
    }
    if (request.url !== "/webhooks/github") {
      sendEmpty(response, 404);
      return;
    }
    if (request.method !== "POST") {
      sendEmpty(response, 405);
      return;
    }
    void handleWebhook(request, response, configured, onLifecycleEvent, onError)
      .then((eligible) => {
        const callback =
          eligible === "pull_request"
            ? options.onEligiblePullRequestDelivery
            : eligible === "issue"
              ? options.onEligibleIssueDelivery
              : eligible === "review_command"
                ? options.onReviewCommandDelivery
                : undefined;
        if (callback === undefined) return;
        queueMicrotask(() => {
          void Promise.resolve(callback()).catch(onError);
        });
      })
      .catch((error: unknown) => {
        const requestFailure =
          error instanceof InvalidQueueWebhookPayloadError
            ? new RequestFailure(400, error.message)
            : error;
        onLifecycleEvent({
          event: "webhook.rejected",
          ...(requestFailure instanceof RequestFailure
            ? { reasonCode: requestFailure.message }
            : { reasonCode: "commit_failed" }),
        });
        if (requestFailure instanceof RequestFailure) {
          sendJson(response, requestFailure.statusCode, { error: requestFailure.message });
          return;
        }
        onError(error);
        sendJson(response, 503, { error: "webhook delivery was not committed" });
      });
  });
}
