import type { EngineEffort } from "./engines/contract.js";
import { terminalReasons } from "./state-machines.js";

export type LogLevel = "debug" | "info" | "warn" | "error";

type LogEvent =
  | "server.start"
  | "server.stop"
  | "webhook.accepted"
  | "webhook.ignored"
  | "webhook.rejected"
  | "admission.queued"
  | "admission.slot_waited"
  | "batch.opened"
  | "batch.extended"
  | "batch.selected"
  | "delivery.coalesced"
  | "manual.flush_pending"
  | "manual.joined_active"
  | "manual.rejected"
  | "authority.checked"
  | "project.authority"
  | "project.shadow_plan"
  | "inference.routing"
  | "inference.usage"
  | "inference.budget_resolved"
  | "inference.validation_failed"
  | "inference.skipped"
  | "publication.blocked"
  | "run.superseded"
  | "run.cancel_requested"
  | "run.start"
  | "run.terminal"
  | "inference.terminal"
  | "publication.success"
  | "publication.failure"
  | "queue.flight_recorder_failed"
  | "queue.config_deprecated"
  | "queue.poll_incomplete"
  | "queue.webhook_gap"
  | "queue.runtime_stopped"
  | "queue.repository_stopped"
  | "queue.landing"
  | "queue.landing_degraded"
  | "queue.command_rejected"
  | "queue.command_rejection_notify_failed"
  | "queue.storage_maintained"
  | "queue.storage_maintenance_failed"
  | "queue.command_rejection_fallback_published"
  | "queue.command_rejection_fallback_skipped"
  | "queue.command_rejection_fallback_failed"
  | "runtime.error"
  | "state.transition"
  | "specification.publication_recovered"
  | "snapshots.swept";

interface LogFields {
  readonly instance?: string;
  readonly repository?: string;
  readonly workflow?: "pull_request_review" | "issue_triage" | "issue_specification";
  readonly subject?: string;
  readonly deliveryId?: string;
  readonly runId?: string;
  readonly invocationId?: string;
  readonly publicationId?: string;
  readonly exactHead?: string;
  readonly landingPath?: string;
  readonly state?: string;
  readonly reasonCode?: string;
  readonly verdict?: string;
  readonly analysisDisposition?: string;
  readonly durationMs?: number;
  readonly weightedTokens?: number;
  readonly uncachedInputTokens?: number;
  readonly cacheReadInputTokens?: number;
  readonly cacheWriteInputTokens?: number;
  readonly outputTokens?: number;
  readonly reasoningTokens?: number;
  readonly ttftMs?: number;
  readonly providerDurationMs?: number;
  readonly wallDurationMs?: number;
  readonly promptChars?: number;
  readonly stablePrefixChars?: number;
  readonly cacheRatio?: number;
  readonly provider?: "codex" | "claude";
  readonly model?: string;
  readonly effort?: EngineEffort;
  readonly fallback?: boolean;
  readonly timeoutMs?: number;
  readonly maxWeightedTokens?: number | "unlimited";
  readonly maxOutputBytes?: number;
  readonly toolCalls?: number;
  readonly publicationAttempts?: number;
  readonly githubEvent?: string;
  readonly githubAction?: string;
  readonly triggerKind?: "automatic" | "manual";
  readonly batchId?: string;
  readonly targetState?: string;
  readonly phase?: string;
  readonly debounceMs?: number;
  readonly batchSize?: number;
  readonly queueWaitMs?: number;
  readonly invocationStarted?: boolean;
  readonly usageStatus?: string;
  readonly wasteClass?: string;
  readonly supersededByDeliveryId?: string;
  readonly itemCount?: number;
  readonly candidateCount?: number;
  readonly suppressedCount?: number;
  readonly omittedCount?: number;
  readonly projectKey?: string;
  readonly ownershipReason?: string;
  readonly sourceSha?: string;
  readonly schemaDigest?: string;
  readonly manifestDigest?: string;
  readonly resolutionDigest?: string;
  readonly intendedActionCount?: number;
  readonly unresolvedRecommendationCount?: number;
  readonly metadataMutationCount?: number;
  readonly quotaVisibility?: "readable" | "unreadable" | "not_applicable";
  readonly usedPercent?: number;
  readonly limitReached?: boolean;
  readonly taskId?: string;
  readonly status?: string;
  readonly error?: unknown;
}

export interface Logger {
  info(event: LogEvent, fields?: LogFields): void;
  debug(event: LogEvent, fields?: LogFields): void;
  warn(event: LogEvent, fields?: LogFields): void;
  error(event: LogEvent, fields?: LogFields): void;
}

export function writeLog(
  logger: Logger,
  level: LogLevel,
  event: LogEvent,
  fields: LogFields = {},
): void {
  logger[level](event, fields);
}

const levelOrder: Readonly<Record<LogLevel, number>> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

const fieldNames = new Set([
  "projectKey",
  "ownershipReason",
  "sourceSha",
  "schemaDigest",
  "manifestDigest",
  "resolutionDigest",
  "intendedActionCount",
  "unresolvedRecommendationCount",
  "metadataMutationCount",
  "instance",
  "repository",
  "workflow",
  "subject",
  "deliveryId",
  "runId",
  "invocationId",
  "publicationId",
  "exactHead",
  "landingPath",
  "state",
  "reasonCode",
  "verdict",
  "analysisDisposition",
  "durationMs",
  "weightedTokens",
  "uncachedInputTokens",
  "cacheReadInputTokens",
  "cacheWriteInputTokens",
  "outputTokens",
  "reasoningTokens",
  "ttftMs",
  "providerDurationMs",
  "wallDurationMs",
  "promptChars",
  "stablePrefixChars",
  "cacheRatio",
  "provider",
  "model",
  "effort",
  "fallback",
  "timeoutMs",
  "maxWeightedTokens",
  "maxOutputBytes",
  "toolCalls",
  "publicationAttempts",
  "error",
  "githubEvent",
  "githubAction",
  "triggerKind",
  "batchId",
  "targetState",
  "phase",
  "debounceMs",
  "batchSize",
  "queueWaitMs",
  "invocationStarted",
  "usageStatus",
  "wasteClass",
  "supersededByDeliveryId",
  "itemCount",
  "candidateCount",
  "suppressedCount",
  "omittedCount",
  "quotaVisibility",
  "usedPercent",
  "limitReached",
  "taskId",
  "status",
]);

const allowedErrorNames = new Set([
  "Error",
  "AbortError",
  "EngineExecutionError",
  "GitHubRestError",
  "GromConfigError",
  "RequestFailure",
  "SqliteError",
]);
const allowedLowercaseErrorCodes = new Set([
  "budget_exhausted",
  "cancelled",
  "checkout_unavailable",
  "context_selection_unavailable",
  "invalid_output",
  "phase_event_unrecorded",
  "process_failed",
  "provider_unavailable",
  "rate_limited",
  "repository_configuration_invalid",
  "review_superseded_without_successor",
  "transient_capacity",
  "triage_superseded_without_successor",
  "timeout",
  "unsupported_contract",
  "workspace_content_rejected",
]);

function sanitizeText(value: string, knownSecrets: readonly string[]): string {
  let sanitized = value;
  for (const secret of knownSecrets) {
    if (secret.length > 0) sanitized = sanitized.replaceAll(secret, "[REDACTED]");
  }
  sanitized = sanitized
    .replace(/-----BEGIN [^-]+-----[\s\S]*?-----END [^-]+-----/g, "[REDACTED]")
    // The whole line and its continuations: the value carries its own commas, and a folded header carries line breaks.
    .replace(/\b(authorization|bearer|token)\b[^\n]*(?:\n[ \t][^\n]*)*/gi, "$1 [REDACTED]")
    .replace(/\b(?:gh[opsu]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, "[REDACTED]");
  sanitized = [...sanitized]
    .map((character) => {
      const code = character.codePointAt(0) ?? 0;
      return code <= 0x1f || code === 0x7f ? " " : character;
    })
    .join("");
  return sanitized.slice(0, 256);
}

function sanitizeError(
  error: unknown,
  knownSecrets: readonly string[],
): {
  readonly name: string;
  readonly code?: string;
  readonly message: string;
  readonly diagnostic?: string;
} {
  const record =
    error instanceof Error
      ? (error as Error & { code?: unknown; operatorDiagnostic?: unknown })
      : undefined;
  const candidateName = record?.name ?? "Error";
  const name = allowedErrorNames.has(candidateName) ? candidateName : "Error";
  const code =
    typeof record?.code === "string" &&
    (/^[A-Z0-9_]{1,64}$/.test(record.code) || allowedLowercaseErrorCodes.has(record.code))
      ? record.code
      : undefined;
  return {
    name,
    ...(code === undefined ? {} : { code }),
    message: sanitizeText(record?.message ?? "unknown error", knownSecrets),
    ...(typeof record?.operatorDiagnostic === "string"
      ? { diagnostic: sanitizeText(record.operatorDiagnostic, knownSecrets) }
      : {}),
  };
}

// The level of the terminal record is set by the run outcome, not by the path that led to it:
// otherwise a routine supersession would be logged sometimes as info and sometimes as error.
export function terminalRunLogLevel(state: string | undefined): LogLevel {
  if (state === "degraded") return "warn";
  return state === "completed" || state === "superseded" || state === "cancelled"
    ? "info"
    : "error";
}

const routineTerminalCodes = new Set<string>([
  ...terminalReasons.superseded,
  ...terminalReasons.cancelled,
]);

// Routine supersession and cancellation arrive here as a synthetic processor error, and their level is
// set by the outcome. A caught exception stays error even if the run is already terminal by then.
function routineTerminalFailure(error: unknown): boolean {
  if (error === null || typeof error !== "object" || !("code" in error)) return false;
  const code = (error as { readonly code?: unknown }).code;
  return typeof code === "string" && routineTerminalCodes.has(code);
}

export function logWorkflowFailure(logger: Logger, fields: LogFields, terminal = true): void {
  if (!terminal) {
    writeLog(logger, "error", "runtime.error", fields);
    return;
  }
  const level = routineTerminalFailure(fields.error)
    ? terminalRunLogLevel(fields.state)
    : fields.state === "degraded"
      ? "warn"
      : "error";
  writeLog(logger, level, "inference.terminal", fields);
  writeLog(logger, level, "run.terminal", fields);
}

export function loadLogLevel(environment: NodeJS.ProcessEnv = process.env): LogLevel {
  const value = environment.GROM_LOG_LEVEL ?? "info";
  if (value === "debug" || value === "info" || value === "warn" || value === "error") return value;
  throw new Error("GROM_LOG_LEVEL must be debug, info, warn or error");
}

export function createLogger(
  options: {
    readonly level?: LogLevel;
    readonly sink?: (line: string) => void;
    readonly now?: () => Date;
    readonly knownSecrets?: readonly string[];
    readonly instanceId?: string;
  } = {},
): Logger {
  const level = options.level ?? "info";
  const sink = options.sink ?? ((line: string) => process.stdout.write(`${line}\n`));
  const now = options.now ?? (() => new Date());
  const knownSecrets = options.knownSecrets ?? [];
  const instanceId = options.instanceId ?? "default";

  const write = (recordLevel: LogLevel, event: LogEvent, fields: LogFields): void => {
    if (levelOrder[recordLevel] < levelOrder[level]) return;
    for (const name of Object.keys(fields)) {
      if (!fieldNames.has(name)) throw new Error(`unsupported grom-log field: ${name}`);
    }
    const { error, ...safeFields } = fields;
    sink(
      JSON.stringify({
        schema_version: "grom-log.v7",
        timestamp: now().toISOString(),
        level: recordLevel,
        event,
        instance: safeFields.instance ?? instanceId,
        ...safeFields,
        ...(error === undefined ? {} : { error: sanitizeError(error, knownSecrets) }),
      }),
    );
  };
  return Object.freeze({
    info: (event: LogEvent, fields: LogFields = {}) => write("info", event, fields),
    debug: (event: LogEvent, fields: LogFields = {}) => write("debug", event, fields),
    warn: (event: LogEvent, fields: LogFields = {}) => write("warn", event, fields),
    error: (event: LogEvent, fields: LogFields = {}) => write("error", event, fields),
  });
}
