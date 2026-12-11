import { createHash } from "node:crypto";
import type { GitDiffStoreDescriptor } from "../git-review-source.js";
import type { TrustedEvidenceObservation } from "../review-policy.js";
import {
  assertReconsiderationIdentity,
  type ReviewReconsideration,
} from "../review-reconsideration.js";

export const engineAdapterProtocolVersion = "engine-adapter.v1" as const;
export const reviewContractVersion = "review.v5" as const;
export const reviewSchemaId = "urn:grom:schema:review:v5" as const;
export const triageContractVersion = "issue-analysis.v1" as const;
export const triageSchemaId = "urn:grom:schema:issue-analysis:v1" as const;
export const issueSpecificationContractVersion = "issue-specification.v2" as const;
export const issueSpecificationSchemaId = "urn:grom:schema:issue-specification:v2" as const;
export const planReviewContractVersion = "plan-review.v1" as const;
export const planReviewSchemaId = "urn:grom:schema:plan-review:v1" as const;
export type EngineWorkflow =
  | "pull_request_review"
  | "issue_triage"
  | "issue_specification"
  | "plan_review";

export const engineEfforts = ["low", "medium", "high", "xhigh"] as const;
export type EngineEffort = (typeof engineEfforts)[number];

export function isEngineEffort(value: unknown): value is EngineEffort {
  return engineEfforts.some((effort) => effort === value);
}

type EngineOutputSchemaId =
  | typeof reviewSchemaId
  | typeof triageSchemaId
  | typeof issueSpecificationSchemaId
  | typeof planReviewSchemaId;

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

export type EngineFailureCode =
  | "cancelled"
  | "timeout"
  | "budget_exhausted"
  | "rate_limited"
  | "transient_capacity"
  | "provider_unavailable"
  | "invalid_output"
  | "process_failed"
  | "unsupported_contract";

export const engineFailureCodes: ReadonlySet<string> = new Set<EngineFailureCode>([
  "cancelled",
  "timeout",
  "budget_exhausted",
  "rate_limited",
  "transient_capacity",
  "provider_unavailable",
  "invalid_output",
  "process_failed",
  "unsupported_contract",
]);

export function isEngineFailureCode(value: unknown): value is EngineFailureCode {
  return typeof value === "string" && engineFailureCodes.has(value);
}

export type DegradedEngineFailureCode = Extract<
  EngineFailureCode,
  "budget_exhausted" | "provider_unavailable" | "rate_limited" | "transient_capacity"
>;

export const degradedEngineFailureCodes: ReadonlySet<DegradedEngineFailureCode> =
  new Set<DegradedEngineFailureCode>([
    "budget_exhausted",
    "provider_unavailable",
    "rate_limited",
    "transient_capacity",
  ]);

export function isDegradedEngineFailureCode(value: unknown): value is DegradedEngineFailureCode {
  return (
    typeof value === "string" && degradedEngineFailureCodes.has(value as DegradedEngineFailureCode)
  );
}

export class EngineExecutionError extends Error {
  readonly code: EngineFailureCode;
  readonly retryAfterMs: number | null;
  readonly operatorDiagnostic: string | null;
  readonly measuredUsage: {
    readonly weightedTokens: number;
    readonly toolCalls: number;
    readonly costMicrounits: number;
    readonly cacheWriteInputTokens?: number;
    readonly cacheReadInputTokens?: number;
  } | null;
  readonly durableRetryAllowed: boolean;

  constructor(
    message: string,
    code: EngineFailureCode,
    retryAfterMs: number | null = null,
    operatorDiagnostic: string | null = null,
    measuredUsage: EngineExecutionError["measuredUsage"] = null,
    durableRetryAllowed = true,
    cause?: unknown,
  ) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "EngineExecutionError";
    this.code = code;
    this.retryAfterMs = retryAfterMs;
    this.operatorDiagnostic = operatorDiagnostic;
    this.measuredUsage = measuredUsage;
    this.durableRetryAllowed = durableRetryAllowed;
  }
}

// A retried attempt must reserve its own invocation row while staying under the original idempotency key.
export function attemptScopedRequest<
  T extends {
    readonly invocationId: string;
    readonly attemptId: string;
    readonly attemptNumber: number;
    readonly budgets?: { readonly deadlineAtMs: number };
  },
>(
  request: T,
  attempt: { readonly attemptId: string; readonly attemptNumber: number },
  // A durable retry is a fresh inference: the operation window is re-armed per attempt, otherwise
  // the retry consumes the tail of the previous window and dies of a timeout midway.
  window?: { readonly nowMs: number; readonly windowMs: number },
): T {
  if (attempt.attemptNumber === 1) return request;
  return {
    ...request,
    invocationId: `${request.invocationId}:attempt:${String(attempt.attemptNumber)}`,
    attemptId: attempt.attemptId,
    attemptNumber: attempt.attemptNumber,
    ...(window === undefined || request.budgets === undefined
      ? {}
      : { budgets: { ...request.budgets, deadlineAtMs: window.nowMs + window.windowMs } }),
  };
}

// Unavailable usage is never zero: only an explicit provider measurement proves a free attempt.
export function isZeroMeasuredUsage(error: EngineExecutionError): boolean {
  return (
    error.measuredUsage !== null &&
    error.measuredUsage.weightedTokens === 0 &&
    error.measuredUsage.toolCalls === 0 &&
    error.measuredUsage.costMicrounits === 0 &&
    error.measuredUsage.cacheWriteInputTokens === 0 &&
    (error.measuredUsage.cacheReadInputTokens ?? 0) === 0
  );
}

export interface EngineDescriptor {
  readonly protocolVersion: typeof engineAdapterProtocolVersion;
  readonly adapterId: string;
  readonly adapterVersion: string;
  readonly model: string;
  readonly credentialMode: string;
  readonly quotaVisibility: "readable" | "unreadable" | "not_applicable";
  readonly workflows: readonly [EngineWorkflow, ...EngineWorkflow[]];
  readonly outputSchemaIds: readonly [EngineOutputSchemaId, ...EngineOutputSchemaId[]];
  readonly requiredEnvironmentNames: readonly string[];
  readonly delegatedResultIdentity?: boolean;
  readonly reviewProtocol?: "repo_tools_v1";
}

interface EngineRoutingAssignment {
  readonly mode: "fixed" | "weighted";
  readonly provider: "codex" | "claude";
  readonly model: string;
  readonly effort: EngineEffort;
  readonly weights: { readonly codex: number; readonly claude: number };
  readonly role: "primary" | "fallback";
  readonly primaryInvocationId?: string;
  readonly fallbackReason?: "rate_limited" | "transient_capacity" | "provider_unavailable";
}

export interface ReviewEngineRequest {
  readonly reconsideration?: ReviewReconsideration;
  readonly reviewPass?: { readonly number: number; readonly of: number };
  readonly protocolVersion: typeof engineAdapterProtocolVersion;
  readonly workflow: "pull_request_review";
  readonly outputContractVersion: typeof reviewContractVersion;
  readonly outputSchemaId: typeof reviewSchemaId;
  readonly invocationId: string;
  readonly runId: string;
  readonly attemptId: string;
  readonly attemptNumber: number;
  readonly idempotencyKey: string;
  readonly installationId: string;
  readonly repository: {
    readonly id: string;
    readonly owner: string;
    readonly name: string;
  };
  readonly pullRequestNumber: number;
  readonly baseSha: string;
  readonly headSha: string;
  readonly mergeBaseSha: string;
  // Present only for a stacked layer: the trunk merge base whose policy governs the review.
  readonly policyBaseSha?: string;
  readonly policyHash: string;
  readonly configurationHash: string;
  readonly outputLanguage?: "en" | "ru";
  readonly contextManifestDigest: string;
  readonly contextManifest: JsonValue;
  readonly prompt: {
    readonly content: string;
    readonly digest: string;
  };
  readonly snapshot: {
    readonly kind: "read_only_checkout";
    readonly path: string;
    readonly controllerRepositoryPath?: string;
    readonly reviewArtifacts: GitDiffStoreDescriptor;
  };
  readonly requestedEngine: {
    readonly adapterId: string;
    readonly model: string;
    readonly credentialMode: string;
  };
  readonly routingAssignment?: EngineRoutingAssignment;
  readonly budgets: {
    readonly deadlineAtMs: number;
    readonly maxOutputBytes: number;
    readonly maxWeightedTokens: number | "unlimited";
    readonly maxCostMicrounits: number;
  };
}

export interface TriageEngineRequest {
  readonly protocolVersion: typeof engineAdapterProtocolVersion;
  readonly workflow: "issue_triage";
  readonly outputContractVersion: typeof triageContractVersion;
  readonly outputSchemaId: typeof triageSchemaId;
  readonly invocationId: string;
  readonly runId: string;
  readonly attemptId: string;
  readonly attemptNumber: number;
  readonly idempotencyKey: string;
  readonly installationId: string;
  readonly repository: { readonly id: string; readonly owner: string; readonly name: string };
  readonly issueNumber: number;
  readonly baseSha: string;
  readonly policyHash: string;
  readonly configurationHash: string;
  readonly outputLanguage?: "en" | "ru";
  readonly contextManifestDigest: string;
  readonly contextManifest: JsonValue;
  readonly prompt: { readonly content: string; readonly digest: string };
  readonly snapshot: { readonly kind: "read_only_checkout"; readonly path: string };
  readonly requestedEngine: {
    readonly adapterId: string;
    readonly model: string;
    readonly credentialMode: string;
  };
  readonly routingAssignment?: EngineRoutingAssignment;
  readonly budgets: ReviewEngineRequest["budgets"];
}

export interface IssueSpecificationEngineRequest {
  readonly protocolVersion: typeof engineAdapterProtocolVersion;
  readonly workflow: "issue_specification";
  readonly outputContractVersion: typeof issueSpecificationContractVersion;
  readonly outputSchemaId: typeof issueSpecificationSchemaId;
  readonly invocationId: string;
  readonly runId: string;
  readonly attemptId: string;
  readonly attemptNumber: number;
  readonly idempotencyKey: string;
  readonly installationId: string;
  readonly repository: { readonly id: string; readonly owner: string; readonly name: string };
  readonly issueNumber: number;
  readonly baseSha: string;
  readonly policyHash: string;
  readonly configurationHash: string;
  readonly outputLanguage?: "en" | "ru";
  readonly contextManifestDigest: string;
  readonly contextManifest: JsonValue;
  readonly prompt: { readonly content: string; readonly digest: string };
  readonly snapshot: { readonly kind: "read_only_checkout"; readonly path: string };
  readonly requestedEngine: TriageEngineRequest["requestedEngine"];
  readonly routingAssignment?: EngineRoutingAssignment;
  readonly budgets: ReviewEngineRequest["budgets"];
}

export interface PlanReviewEngineRequest
  extends Omit<
    TriageEngineRequest,
    | "workflow"
    | "outputContractVersion"
    | "outputSchemaId"
    | "installationId"
    | "repository"
    | "issueNumber"
    | "routingAssignment"
  > {
  readonly workflow: "plan_review";
  readonly outputContractVersion: typeof planReviewContractVersion;
  readonly outputSchemaId: typeof planReviewSchemaId;
}

export type HostedEngineRequest =
  | ReviewEngineRequest
  | TriageEngineRequest
  | IssueSpecificationEngineRequest;

export type EngineRequest = HostedEngineRequest | PlanReviewEngineRequest;

export interface EngineUsage {
  readonly weightedTokens: number;
  readonly toolCalls: number;
  readonly costMicrounits: number;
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
}

// A prefix cache write is processed and billed in the same request. For codex it is already inside
// input_tokens; for Anthropic it is reported alongside, so the caller adds it to the count there.
export function billedInputTokens(
  provider: "codex" | "claude",
  uncached: number,
  cacheWrite: number | null | undefined,
): number {
  return uncached + (provider === "claude" ? (cacheWrite ?? 0) : 0);
}

export function cacheHitRatio(
  provider: "codex" | "claude",
  uncached: number | null | undefined,
  cacheRead: number | null | undefined,
  cacheWrite: number | null | undefined,
): number | null {
  if (uncached === undefined || uncached === null) return null;
  if (cacheRead === undefined || cacheRead === null) return null;
  const total = billedInputTokens(provider, uncached, cacheWrite) + cacheRead;
  return total === 0 ? null : cacheRead / total;
}

// The single rule for deriving the provider from the adapter: routing delegates to a specific
// provider adapter, so its identity is the run's trusted provider.
export function engineProvider(adapterId: string): "codex" | "claude" {
  return adapterId.startsWith("claude") ? "claude" : "codex";
}

export interface DeliveredRepositoryRange {
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly evidenceId: string;
  readonly contentDigest: string;
  readonly lines: readonly string[];
}

export interface EngineAdapterResult {
  readonly protocolVersion: typeof engineAdapterProtocolVersion;
  readonly workflow: EngineWorkflow;
  readonly outputContractVersion:
    | typeof reviewContractVersion
    | typeof triageContractVersion
    | typeof issueSpecificationContractVersion
    | typeof planReviewContractVersion;
  readonly outputSchemaId: EngineOutputSchemaId;
  readonly engine: {
    readonly adapterId: string;
    readonly adapterVersion: string;
    readonly model: string;
    readonly credentialMode: string;
    readonly quotaVisibility: EngineDescriptor["quotaVisibility"];
    readonly effort?: EngineEffort;
  };
  readonly usage: EngineUsage;
  readonly responseDigest: string;
  readonly rawOutput: unknown;
  readonly evidenceObservations?: readonly TrustedEvidenceObservation[];
  readonly deliveredRanges?: readonly DeliveredRepositoryRange[];
  readonly toolTrace?: readonly JsonValue[];
  readonly toolTraceDigest?: string;
  readonly analysisCondition?: "complete" | "budget_exhausted";
  readonly providerPromptDigest?: string;
}

// Bedrock's 5 MB base64 limit is satisfied even when MB is interpreted as decimal.
export const localArtifactMaxBytes = 3_750_000;

export interface PngToolImage {
  readonly mimeType: "image/png";
  readonly data: string;
}

export interface LocalReviewArtifact {
  readonly id: string;
  readonly name: string;
  readonly width: number;
  readonly height: number;
  readonly byteLength: number;
  readonly contentDigest: string;
  readonly image: PngToolImage;
}

// The single runtime registry of tool event names: writers and the storage boundary check against it,
// while SQLite stores only structural constraints on the name.
export const AGENTIC_TOOL_REGISTRY = [
  "repo_tree",
  "repo_changes",
  "repo_read",
  "repo_search",
  "repo_diff",
  "repo_shell",
  "artifact_view",
  "web_search",
  "web_open",
  "web_unsupported",
  "submit_finding",
  "withdraw_finding",
  "request_review_completion",
] as const;

export type AgenticToolName = (typeof AGENTIC_TOOL_REGISTRY)[number];

export function isRegisteredAgenticTool(tool: string): tool is AgenticToolName {
  return (AGENTIC_TOOL_REGISTRY as readonly string[]).includes(tool);
}

export interface AgenticToolEventV1 {
  readonly version: "agentic-tool-event.v1";
  readonly invocationId: string;
  readonly runId: string;
  readonly headSha: string;
  readonly ordinal: number;
  readonly callId: string;
  readonly tool: AgenticToolName;
  readonly argumentsDigest: string;
  // The digest is computed over raw arguments; the visible copy is stored after redaction and truncation.
  readonly visibleArguments?: Readonly<Record<string, string>>;
  readonly responseDigest: string;
  readonly success: boolean;
  readonly failureCode?: "tool_failed";
  readonly observation?: TrustedEvidenceObservation;
  readonly observationDigest?: string;
  readonly startedAtMs: number;
  readonly finishedAtMs: number;
}

export interface EngineAdapter<R extends EngineRequest = ReviewEngineRequest> {
  readonly descriptor: EngineDescriptor;
  observeQuota?(request: R, signal: AbortSignal): Promise<EngineQuotaObservation>;
  execute(request: R, signal: AbortSignal): Promise<EngineAdapterResult>;
}

export interface EngineQuotaObservation {
  readonly visibility: "readable";
  readonly limitReached: boolean;
  readonly usedPercent: number;
  readonly resetsAtMs: number | null;
}

const forbiddenCredentialKey =
  /^(?:api[_-]?key|authorization|credential|credentials|password|pat|private[_-]?key|secret|token|github[_-]?(?:pat|token)|gh[_-]?(?:pat|token)|github[_-]?app[_-]?private[_-]?key|(?:access|refresh|api|oauth)[_-]?token)$/i;

function isGitHubCredentialEnvironment(name: string): boolean {
  const normalized = name.toUpperCase().replace(/[^A-Z0-9]/g, "");
  return (
    (normalized.startsWith("GITHUB") || normalized.startsWith("GH")) &&
    isCredentialEnvironment(name)
  );
}

function isCredentialEnvironment(name: string): boolean {
  const parts = name.toUpperCase().split(/[^A-Z0-9]+/);
  const normalized = parts.join("");
  return (
    parts.some((part) =>
      ["TOKEN", "PAT", "SECRET", "CREDENTIAL", "CREDENTIALS", "PASSWORD"].includes(part),
    ) ||
    parts.some(
      (part, index) => ["PRIVATE", "APP", "API"].includes(part) && parts[index + 1] === "KEY",
    ) ||
    [
      "TOKEN",
      "PAT",
      "PRIVATEKEY",
      "APPKEY",
      "APIKEY",
      "SECRET",
      "CREDENTIAL",
      "CREDENTIALS",
      "PASSWORD",
    ].some((suffix) => normalized.endsWith(suffix))
  );
}

function isCredentialLocatorEnvironment(name: string): boolean {
  const parts = name
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .filter(Boolean);
  return ["PATH", "FILE", "DIR", "DIRECTORY"].includes(parts.at(-1) ?? "");
}

function credentialEnvironmentValues(): readonly string[] {
  return Object.entries(process.env)
    .filter(([name]) => isCredentialEnvironment(name) && !isCredentialLocatorEnvironment(name))
    .map(([, value]) => value)
    .filter((value): value is string => value !== undefined && value.length >= 8);
}

function deepFreeze<T>(value: T, seen: WeakSet<object> = new WeakSet()): T {
  if (value !== null && typeof value === "object") {
    if (seen.has(value)) return value;
    seen.add(value);
    for (const child of Object.values(value)) deepFreeze(child, seen);
    Object.freeze(value);
  }
  return value;
}

function assertCredentialFree(
  value: unknown,
  path: string = "request",
  forbiddenValues: readonly string[] = credentialEnvironmentValues(),
  seen: WeakSet<object> = new WeakSet(),
): void {
  if (typeof value === "string") {
    if (forbiddenValues.some((secret) => value.includes(secret))) {
      throw new EngineExecutionError(
        `${path} contains forbidden GitHub credential material`,
        "unsupported_contract",
      );
    }
    return;
  }
  if (value === null || typeof value !== "object") return;
  if (seen.has(value)) {
    throw new EngineExecutionError(`${path} must not contain cycles`, "unsupported_contract");
  }
  seen.add(value);
  if (Array.isArray(value)) {
    value.forEach((child, index) => {
      assertCredentialFree(child, `${path}[${String(index)}]`, forbiddenValues, seen);
    });
    seen.delete(value);
    return;
  }
  for (const [key, child] of Object.entries(value)) {
    if (forbiddenCredentialKey.test(key)) {
      throw new EngineExecutionError(
        `${path}.${key} is forbidden in the credential-free engine request`,
        "unsupported_contract",
      );
    }
    assertCredentialFree(child, `${path}.${key}`, forbiddenValues, seen);
  }
  seen.delete(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function requireNonNegativeSafeInteger(
  value: number,
  name: string,
  code: EngineFailureCode = "unsupported_contract",
): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new EngineExecutionError(`${name} must be a non-negative safe integer`, code);
  }
}

function assertExactKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
  name: string,
  code: EngineFailureCode = "invalid_output",
): void {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    throw new EngineExecutionError(`${name} has unsupported fields`, code);
  }
}

function assertJsonValue(
  value: unknown,
  seen: WeakSet<object> = new WeakSet(),
  code: EngineFailureCode = "invalid_output",
): asserts value is JsonValue {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  ) {
    return;
  }
  if (typeof value !== "object") {
    throw new EngineExecutionError("value must contain only JSON values", code);
  }
  if (seen.has(value)) {
    throw new EngineExecutionError("value must not contain cycles", code);
  }
  seen.add(value);
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      if (!Object.hasOwn(value, index)) {
        throw new EngineExecutionError("value must not contain sparse arrays", code);
      }
      assertJsonValue(value[index], seen, code);
    }
    seen.delete(value);
    return;
  }
  if (Object.getPrototypeOf(value) !== Object.prototype) {
    throw new EngineExecutionError("value must contain plain JSON objects", code);
  }
  for (const child of Object.values(value)) assertJsonValue(child, seen, code);
  seen.delete(value);
}

function assertDescriptorShape(value: unknown): asserts value is EngineDescriptor {
  if (!isRecord(value)) {
    throw new EngineExecutionError("engine descriptor must be an object", "unsupported_contract");
  }
  assertExactKeys(
    value,
    [
      "protocolVersion",
      "adapterId",
      "adapterVersion",
      "model",
      "credentialMode",
      "quotaVisibility",
      "workflows",
      "outputSchemaIds",
      "requiredEnvironmentNames",
      ...(value.delegatedResultIdentity === undefined ? [] : ["delegatedResultIdentity"]),
      ...(value.reviewProtocol === undefined ? [] : ["reviewProtocol"]),
    ],
    "engine descriptor",
    "unsupported_contract",
  );
  if (
    typeof value.protocolVersion !== "string" ||
    typeof value.adapterId !== "string" ||
    typeof value.adapterVersion !== "string" ||
    typeof value.model !== "string" ||
    typeof value.credentialMode !== "string" ||
    !["readable", "unreadable", "not_applicable"].includes(String(value.quotaVisibility)) ||
    !Array.isArray(value.workflows) ||
    value.workflows.length === 0 ||
    !value.workflows.every(
      (workflow) =>
        workflow === "pull_request_review" ||
        workflow === "issue_triage" ||
        workflow === "issue_specification" ||
        workflow === "plan_review",
    ) ||
    !Array.isArray(value.outputSchemaIds) ||
    value.outputSchemaIds.length === 0 ||
    !value.outputSchemaIds.every(
      (schema) =>
        schema === reviewSchemaId ||
        schema === triageSchemaId ||
        schema === issueSpecificationSchemaId ||
        schema === planReviewSchemaId,
    ) ||
    !Array.isArray(value.requiredEnvironmentNames) ||
    !value.requiredEnvironmentNames.every((name) => typeof name === "string") ||
    (value.delegatedResultIdentity !== undefined &&
      typeof value.delegatedResultIdentity !== "boolean") ||
    (value.reviewProtocol !== undefined && value.reviewProtocol !== "repo_tools_v1")
  ) {
    throw new EngineExecutionError(
      "engine descriptor has an invalid shape",
      "unsupported_contract",
    );
  }
}

function assertRequestShape(value: unknown): asserts value is EngineRequest {
  if (!isRecord(value)) {
    throw new EngineExecutionError("engine request must be an object", "unsupported_contract");
  }
  const workflowKeys =
    value.workflow === "pull_request_review"
      ? ["pullRequestNumber", "baseSha", "headSha", "mergeBaseSha"]
      : value.workflow === "issue_triage" || value.workflow === "issue_specification"
        ? ["issueNumber", "baseSha"]
        : ["baseSha"];
  assertExactKeys(
    value,
    [
      "protocolVersion",
      "workflow",
      "outputContractVersion",
      "outputSchemaId",
      "invocationId",
      "runId",
      "attemptId",
      "attemptNumber",
      "idempotencyKey",
      ...(value.workflow === "plan_review" ? [] : ["installationId", "repository"]),
      ...workflowKeys,
      ...(value.workflow === "pull_request_review" && value.policyBaseSha !== undefined
        ? ["policyBaseSha"]
        : []),
      "policyHash",
      "configurationHash",
      ...(value.outputLanguage === undefined ? [] : ["outputLanguage"]),
      "contextManifestDigest",
      "contextManifest",
      "prompt",
      "snapshot",
      "requestedEngine",
      ...(value.routingAssignment === undefined ? [] : ["routingAssignment"]),
      ...(value.reconsideration === undefined ? [] : ["reconsideration"]),
      ...(value.reviewPass === undefined ? [] : ["reviewPass"]),
      "budgets",
    ],
    "engine request",
    "unsupported_contract",
  );
  if (
    (value.workflow !== "plan_review" && !isRecord(value.repository)) ||
    !isRecord(value.prompt) ||
    !isRecord(value.snapshot) ||
    !isRecord(value.requestedEngine) ||
    !isRecord(value.budgets)
  ) {
    throw new EngineExecutionError(
      "engine request has an invalid envelope",
      "unsupported_contract",
    );
  }
  if (isRecord(value.repository)) {
    assertExactKeys(
      value.repository,
      ["id", "owner", "name"],
      "request repository",
      "unsupported_contract",
    );
  }
  assertExactKeys(value.prompt, ["content", "digest"], "request prompt", "unsupported_contract");
  assertExactKeys(
    value.snapshot,
    value.workflow === "pull_request_review"
      ? value.snapshot.controllerRepositoryPath === undefined
        ? ["kind", "path", "reviewArtifacts"]
        : ["kind", "path", "controllerRepositoryPath", "reviewArtifacts"]
      : ["kind", "path"],
    "request snapshot",
    "unsupported_contract",
  );
  assertExactKeys(
    value.requestedEngine,
    ["adapterId", "model", "credentialMode"],
    "requested engine",
    "unsupported_contract",
  );
  if (value.routingAssignment !== undefined) {
    if (!isRecord(value.routingAssignment)) {
      throw new EngineExecutionError(
        "routing assignment has an invalid envelope",
        "unsupported_contract",
      );
    }
    assertExactKeys(
      value.routingAssignment,
      [
        "mode",
        "provider",
        "model",
        "effort",
        "weights",
        "role",
        ...(value.routingAssignment.primaryInvocationId === undefined
          ? []
          : ["primaryInvocationId"]),
        ...(value.routingAssignment.fallbackReason === undefined ? [] : ["fallbackReason"]),
      ],
      "routing assignment",
      "unsupported_contract",
    );
    if (
      !["fixed", "weighted"].includes(String(value.routingAssignment.mode)) ||
      !["codex", "claude"].includes(String(value.routingAssignment.provider)) ||
      typeof value.routingAssignment.model !== "string" ||
      value.routingAssignment.model.length === 0 ||
      !isEngineEffort(value.routingAssignment.effort) ||
      !isRecord(value.routingAssignment.weights) ||
      Object.keys(value.routingAssignment.weights).sort().join(",") !== "claude,codex" ||
      !Number.isSafeInteger(value.routingAssignment.weights.codex) ||
      Number(value.routingAssignment.weights.codex) < 0 ||
      !Number.isSafeInteger(value.routingAssignment.weights.claude) ||
      Number(value.routingAssignment.weights.claude) < 0 ||
      !["primary", "fallback"].includes(String(value.routingAssignment.role)) ||
      (value.routingAssignment.role === "fallback" &&
        (typeof value.routingAssignment.primaryInvocationId !== "string" ||
          value.routingAssignment.primaryInvocationId.length === 0)) ||
      (value.routingAssignment.fallbackReason !== undefined &&
        !["rate_limited", "transient_capacity", "provider_unavailable"].includes(
          String(value.routingAssignment.fallbackReason),
        ))
    ) {
      throw new EngineExecutionError(
        "routing assignment has invalid identity data",
        "unsupported_contract",
      );
    }
  }
  assertExactKeys(
    value.budgets,
    ["deadlineAtMs", "maxOutputBytes", "maxWeightedTokens", "maxCostMicrounits"],
    "request budgets",
    "unsupported_contract",
  );
  if (value.reviewPass !== undefined) {
    if (value.workflow !== "pull_request_review" || !isRecord(value.reviewPass)) {
      throw new EngineExecutionError("review pass has an invalid envelope", "unsupported_contract");
    }
    assertExactKeys(value.reviewPass, ["number", "of"], "review pass", "unsupported_contract");
    const { number, of } = value.reviewPass;
    if (
      !Number.isSafeInteger(number) ||
      !Number.isSafeInteger(of) ||
      Number(of) < 2 ||
      Number(number) < 1 ||
      Number(number) > Number(of)
    ) {
      throw new EngineExecutionError("review pass has invalid numbering", "unsupported_contract");
    }
  }
  const subjectNumber =
    value.workflow === "pull_request_review" ? value.pullRequestNumber : value.issueNumber;
  const strings = [
    value.invocationId,
    value.runId,
    value.attemptId,
    value.idempotencyKey,
    ...(isRecord(value.repository)
      ? [value.installationId, value.repository.id, value.repository.owner, value.repository.name]
      : []),
    value.baseSha,
    value.policyHash,
    value.configurationHash,
    value.contextManifestDigest,
    value.prompt.content,
    value.prompt.digest,
    value.snapshot.path,
    ...(value.workflow === "pull_request_review" &&
    value.snapshot.controllerRepositoryPath !== undefined
      ? [value.snapshot.controllerRepositoryPath]
      : []),
    value.requestedEngine.adapterId,
    value.requestedEngine.model,
    value.requestedEngine.credentialMode,
  ];
  if (
    strings.some((item) => typeof item !== "string" || item.length === 0) ||
    value.snapshot.kind !== "read_only_checkout" ||
    !Number.isSafeInteger(value.attemptNumber) ||
    Number(value.attemptNumber) < 1 ||
    (value.workflow !== "plan_review" &&
      (!Number.isSafeInteger(subjectNumber) || Number(subjectNumber) < 1)) ||
    (value.workflow === "plan_review" &&
      (value.routingAssignment !== undefined ||
        !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u.test(String(value.baseSha)))) ||
    (value.workflow === "pull_request_review" &&
      (typeof value.headSha !== "string" ||
        value.headSha.length === 0 ||
        typeof value.mergeBaseSha !== "string" ||
        value.mergeBaseSha.length === 0 ||
        (value.policyBaseSha !== undefined &&
          (typeof value.policyBaseSha !== "string" ||
            !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u.test(value.policyBaseSha))) ||
        !isGitDiffStoreDescriptor(value.snapshot.reviewArtifacts))) ||
    (value.outputLanguage !== undefined &&
      value.outputLanguage !== "en" &&
      value.outputLanguage !== "ru")
  ) {
    throw new EngineExecutionError(
      "engine request has invalid identity data",
      "unsupported_contract",
    );
  }
  assertJsonValue(value.contextManifest, new WeakSet(), "unsupported_contract");
}

function isGitDiffStoreDescriptor(value: unknown): value is GitDiffStoreDescriptor {
  if (
    !isRecord(value) ||
    typeof value.path !== "string" ||
    typeof value.digest !== "string" ||
    !Number.isSafeInteger(value.byteLength) ||
    Number(value.byteLength) < 0 ||
    typeof value.inventoryDigest !== "string" ||
    !Array.isArray(value.inventory) ||
    !Array.isArray(value.sections) ||
    !Array.isArray(value.anchorRanges)
  ) {
    return false;
  }
  return (
    /^sha256:[0-9a-f]{64}$/u.test(value.digest) &&
    /^sha256:[0-9a-f]{64}$/u.test(value.inventoryDigest) &&
    value.inventory.every(
      (file) =>
        isRecord(file) &&
        typeof file.path === "string" &&
        ["added", "modified", "removed", "renamed", "copied"].includes(String(file.status)) &&
        Number.isSafeInteger(file.additions) &&
        Number(file.additions) >= 0 &&
        Number.isSafeInteger(file.deletions) &&
        Number(file.deletions) >= 0 &&
        (file.previousPath === undefined || typeof file.previousPath === "string"),
    ) &&
    value.sections.every(
      (section) =>
        isRecord(section) &&
        typeof section.path === "string" &&
        Number.isSafeInteger(section.start) &&
        Number(section.start) >= 0 &&
        Number.isSafeInteger(section.end) &&
        Number(section.end) >= Number(section.start),
    ) &&
    value.anchorRanges.every(
      (range) =>
        isRecord(range) &&
        typeof range.path === "string" &&
        (range.side === "LEFT" || range.side === "RIGHT") &&
        Number.isSafeInteger(range.startLine) &&
        Number(range.startLine) > 0 &&
        Number.isSafeInteger(range.endLine) &&
        Number(range.endLine) >= Number(range.startLine),
    )
  );
}

export function digestJson(value: unknown): string {
  const serialized = serializeJson(value);
  return `sha256:${createHash("sha256").update(serialized).digest("hex")}`;
}

function serializeJson(value: unknown): string {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value);
  } catch {
    throw new EngineExecutionError("engine output must be JSON-serializable", "invalid_output");
  }
  if (serialized === undefined) {
    throw new EngineExecutionError("engine output must be JSON-serializable", "invalid_output");
  }
  return serialized;
}

function assertDescriptorMatchesRequest(
  descriptor: EngineDescriptor,
  request: EngineRequest,
): void {
  if (
    descriptor.protocolVersion !== engineAdapterProtocolVersion ||
    request.protocolVersion !== engineAdapterProtocolVersion ||
    (request.workflow === "pull_request_review" &&
      (request.outputContractVersion !== reviewContractVersion ||
        request.outputSchemaId !== reviewSchemaId)) ||
    (request.workflow === "issue_triage" &&
      (request.outputContractVersion !== triageContractVersion ||
        request.outputSchemaId !== triageSchemaId)) ||
    (request.workflow === "issue_specification" &&
      (request.outputContractVersion !== issueSpecificationContractVersion ||
        request.outputSchemaId !== issueSpecificationSchemaId)) ||
    (request.workflow === "plan_review" &&
      (request.outputContractVersion !== planReviewContractVersion ||
        request.outputSchemaId !== planReviewSchemaId)) ||
    !descriptor.workflows.includes(request.workflow) ||
    !descriptor.outputSchemaIds.includes(request.outputSchemaId) ||
    descriptor.adapterId !== request.requestedEngine.adapterId ||
    descriptor.model !== request.requestedEngine.model ||
    descriptor.credentialMode !== request.requestedEngine.credentialMode
  ) {
    throw new EngineExecutionError(
      "engine request does not match its versioned adapter",
      "unsupported_contract",
    );
  }
  if (descriptor.requiredEnvironmentNames.some(isGitHubCredentialEnvironment)) {
    throw new EngineExecutionError(
      "engine adapter must not receive GitHub write credentials",
      "unsupported_contract",
    );
  }
  if (request.workflow === "pull_request_review" && descriptor.reviewProtocol !== "repo_tools_v1") {
    throw new EngineExecutionError(
      "pull request review requires the repo_tools_v1 agentic protocol",
      "unsupported_contract",
    );
  }
}

export function assertEngineAdapterResult(
  descriptor: EngineDescriptor,
  request: EngineRequest,
  result: unknown,
): asserts result is EngineAdapterResult {
  if (!isRecord(result) || !isRecord(result.engine) || !isRecord(result.usage)) {
    throw new EngineExecutionError("engine result has an invalid envelope", "invalid_output");
  }
  assertExactKeys(
    result,
    [
      "protocolVersion",
      "workflow",
      "outputContractVersion",
      "outputSchemaId",
      "engine",
      "usage",
      "responseDigest",
      "rawOutput",
      ...(result.evidenceObservations === undefined ? [] : ["evidenceObservations"]),
      ...(result.deliveredRanges === undefined ? [] : ["deliveredRanges"]),
      ...(result.toolTrace === undefined ? [] : ["toolTrace"]),
      ...(result.toolTraceDigest === undefined ? [] : ["toolTraceDigest"]),
      ...(result.analysisCondition === undefined ? [] : ["analysisCondition"]),
      ...(result.providerPromptDigest === undefined ? [] : ["providerPromptDigest"]),
    ],
    "engine result",
  );
  assertExactKeys(
    result.engine,
    [
      "adapterId",
      "adapterVersion",
      "model",
      "credentialMode",
      "quotaVisibility",
      ...(result.engine.effort === undefined ? [] : ["effort"]),
    ],
    "engine result identity",
  );
  const usageFields = new Set([
    "weightedTokens",
    "toolCalls",
    "costMicrounits",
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
  ]);
  if (Object.keys(result.usage).some((field) => !usageFields.has(field))) {
    throw new EngineExecutionError("engine result usage has unsupported fields", "invalid_output");
  }
  if (
    result.protocolVersion !== engineAdapterProtocolVersion ||
    result.workflow !== request.workflow ||
    result.outputContractVersion !== request.outputContractVersion ||
    result.outputSchemaId !== request.outputSchemaId ||
    (result.engine.effort !== undefined && !isEngineEffort(result.engine.effort)) ||
    (!descriptor.delegatedResultIdentity &&
      (result.engine.adapterId !== descriptor.adapterId ||
        result.engine.adapterVersion !== descriptor.adapterVersion ||
        result.engine.model !== descriptor.model ||
        result.engine.credentialMode !== descriptor.credentialMode ||
        result.engine.quotaVisibility !== descriptor.quotaVisibility))
  ) {
    throw new EngineExecutionError(
      "engine result metadata does not match its adapter",
      "invalid_output",
    );
  }
  if (
    request.workflow === "pull_request_review" &&
    (result.toolTrace === undefined ||
      result.toolTraceDigest === undefined ||
      result.analysisCondition === undefined ||
      result.providerPromptDigest === undefined)
  ) {
    throw new EngineExecutionError(
      "pull request review result lacks agentic evidence",
      "invalid_output",
    );
  }
  if (
    result.analysisCondition !== undefined &&
    result.analysisCondition !== "complete" &&
    result.analysisCondition !== "budget_exhausted"
  ) {
    throw new EngineExecutionError("engine result analysis condition is invalid", "invalid_output");
  }
  if (
    result.providerPromptDigest !== undefined &&
    (typeof result.providerPromptDigest !== "string" ||
      !/^sha256:[a-f0-9]{64}$/u.test(result.providerPromptDigest))
  ) {
    throw new EngineExecutionError("engine provider prompt digest is invalid", "invalid_output");
  }
  if (
    typeof result.usage.weightedTokens !== "number" ||
    typeof result.usage.toolCalls !== "number" ||
    typeof result.usage.costMicrounits !== "number"
  ) {
    throw new EngineExecutionError("engine result has invalid usage metadata", "invalid_output");
  }
  requireNonNegativeSafeInteger(
    result.usage.weightedTokens,
    "usage.weightedTokens",
    "invalid_output",
  );
  requireNonNegativeSafeInteger(result.usage.toolCalls, "usage.toolCalls", "invalid_output");
  requireNonNegativeSafeInteger(
    result.usage.costMicrounits,
    "usage.costMicrounits",
    "invalid_output",
  );
  for (const field of [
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
  ] as const) {
    const value = result.usage[field];
    if (value !== undefined) {
      if (typeof value !== "number") {
        throw new EngineExecutionError(
          "engine result has invalid usage metadata",
          "invalid_output",
        );
      }
      requireNonNegativeSafeInteger(value, `usage.${field}`, "invalid_output");
    }
  }
  assertJsonValue(result.rawOutput);
  if (result.evidenceObservations !== undefined) {
    if (!Array.isArray(result.evidenceObservations)) {
      throw new EngineExecutionError(
        "engine result evidence observations are invalid",
        "invalid_output",
      );
    }
    for (const observation of result.evidenceObservations) assertJsonValue(observation);
  }
  if (result.toolTrace !== undefined) {
    if (!Array.isArray(result.toolTrace)) {
      throw new EngineExecutionError("engine result tool trace is invalid", "invalid_output");
    }
    for (const item of result.toolTrace) assertJsonValue(item);
  }
  if (
    result.toolTraceDigest !== undefined &&
    (typeof result.toolTraceDigest !== "string" ||
      !/^sha256:[a-f0-9]{64}$/u.test(result.toolTraceDigest))
  ) {
    throw new EngineExecutionError("engine result tool trace digest is invalid", "invalid_output");
  }
  if ((result.toolTrace === undefined) !== (result.toolTraceDigest === undefined)) {
    throw new EngineExecutionError("engine result tool trace is incomplete", "invalid_output");
  }
  if (
    result.toolTrace !== undefined &&
    (result.toolTrace.length !== result.usage.toolCalls ||
      result.toolTraceDigest !== digestJson(result.toolTrace))
  ) {
    throw new EngineExecutionError(
      "engine result tool trace does not match usage",
      "invalid_output",
    );
  }
  if (
    request.workflow === "pull_request_review" &&
    result.usage.toolCalls === 0 &&
    result.analysisCondition === "complete"
  ) {
    throw new EngineExecutionError(
      "zero-tool pull request review cannot claim complete analysis",
      "invalid_output",
    );
  }
  const incompleteReviewBudget =
    request.workflow === "pull_request_review" && result.analysisCondition === "budget_exhausted";
  const tokenBudgetExceeded =
    request.budgets.maxWeightedTokens !== "unlimited" &&
    !incompleteReviewBudget &&
    result.usage.weightedTokens > request.budgets.maxWeightedTokens;
  if (tokenBudgetExceeded || result.usage.costMicrounits > request.budgets.maxCostMicrounits) {
    throw new EngineExecutionError(
      "engine usage exceeds its hard budget",
      "budget_exhausted",
      null,
      `weighted_tokens=${String(result.usage.weightedTokens)} limit_tokens=${String(request.budgets.maxWeightedTokens)} cost_microunits=${String(result.usage.costMicrounits)} cost_limit=${String(request.budgets.maxCostMicrounits)}`,
      {
        weightedTokens: result.usage.weightedTokens,
        toolCalls: result.usage.toolCalls,
        costMicrounits: result.usage.costMicrounits,
      },
    );
  }
  if (
    typeof result.responseDigest !== "string" ||
    result.responseDigest !== digestJson(result.rawOutput)
  ) {
    throw new EngineExecutionError(
      "engine response digest does not match raw output",
      "invalid_output",
    );
  }
  const serialized = serializeJson(result.rawOutput);
  const outputBytes = Buffer.byteLength(serialized, "utf8");
  if (outputBytes > request.budgets.maxOutputBytes) {
    throw new EngineExecutionError(
      "engine output exceeds its byte budget",
      "budget_exhausted",
      null,
      `output_bytes=${String(outputBytes)} limit_bytes=${String(request.budgets.maxOutputBytes)}`,
      {
        weightedTokens: result.usage.weightedTokens,
        toolCalls: result.usage.toolCalls,
        costMicrounits: result.usage.costMicrounits,
      },
    );
  }
}

function normalizeEngineFailure(error: unknown): EngineExecutionError {
  const retryAfterAllowed = new Set<EngineFailureCode>([
    "budget_exhausted",
    "rate_limited",
    "transient_capacity",
    "provider_unavailable",
  ]);
  if (
    error instanceof EngineExecutionError &&
    engineFailureCodes.has(error.code) &&
    (error.retryAfterMs === null ||
      (retryAfterAllowed.has(error.code) &&
        Number.isSafeInteger(error.retryAfterMs) &&
        error.retryAfterMs >= 0))
  ) {
    return new EngineExecutionError(
      `engine execution failed: ${error.code}`,
      error.code,
      error.retryAfterMs,
      // The message is replaced by a code here; without its own diagnostic the failure would reach
      // the attempt silently, so the controller-authored message is moved into the diagnostic.
      error.operatorDiagnostic ?? error.message,
      error.measuredUsage,
      error.durableRetryAllowed,
      error.cause,
    );
  }
  // Without the original message, an unknown adapter failure is indistinguishable from any other during triage.
  return new EngineExecutionError("engine adapter failed", "process_failed");
}

export async function executeEngine<R extends EngineRequest>(
  adapter: EngineAdapter<R>,
  request: R,
  signal: AbortSignal,
  now: () => number = Date.now,
): Promise<EngineAdapterResult> {
  if (signal.aborted) throw new EngineExecutionError("engine execution was cancelled", "cancelled");
  let descriptor: EngineDescriptor;
  let immutableRequest: EngineRequest;
  try {
    const descriptorClone: unknown = structuredClone(adapter.descriptor);
    assertDescriptorShape(descriptorClone);
    descriptor = deepFreeze(descriptorClone);
    const requestClone: unknown = structuredClone(request);
    assertRequestShape(requestClone);
    if (requestClone.workflow === "pull_request_review")
      assertReconsiderationIdentity(requestClone);
    assertCredentialFree(requestClone);
    immutableRequest = deepFreeze(requestClone);
    assertDescriptorMatchesRequest(descriptor, immutableRequest);
    for (const [name, value] of Object.entries(immutableRequest.budgets)) {
      if (value === "unlimited") {
        if (name !== "maxWeightedTokens") {
          throw new EngineExecutionError(
            `budgets.${name} cannot be unlimited`,
            "unsupported_contract",
          );
        }
        continue;
      }
      requireNonNegativeSafeInteger(value, `budgets.${name}`);
    }
  } catch (error) {
    const detail =
      error instanceof EngineExecutionError ? error.message : "request validation failed";
    throw new EngineExecutionError(
      `engine request contract was rejected: ${detail}`,
      "unsupported_contract",
    );
  }
  if (immutableRequest.budgets.deadlineAtMs <= now()) {
    throw new EngineExecutionError("engine deadline has expired", "timeout");
  }
  const remainingMs = immutableRequest.budgets.deadlineAtMs - now();
  const executionController = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let cancel: (() => void) | undefined;
  const interrupted = new Promise<never>((_resolve, reject) => {
    cancel = () => {
      executionController.abort();
      reject(new EngineExecutionError("engine execution was cancelled", "cancelled"));
    };
    signal.addEventListener("abort", cancel, { once: true });
    timeout = setTimeout(() => {
      executionController.abort();
      reject(new EngineExecutionError("engine deadline has expired", "timeout"));
    }, remainingMs);
  });
  let returned: unknown;
  try {
    returned = await Promise.race([
      adapter.execute(immutableRequest as R, executionController.signal),
      interrupted,
    ]);
  } catch (error) {
    throw normalizeEngineFailure(error);
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
    if (cancel !== undefined) signal.removeEventListener("abort", cancel);
  }
  let result: unknown;
  try {
    result = structuredClone(returned);
  } catch {
    throw new EngineExecutionError("engine result must be structured-clone-safe", "invalid_output");
  }
  assertEngineAdapterResult(descriptor, immutableRequest, result);
  return deepFreeze(result);
}
