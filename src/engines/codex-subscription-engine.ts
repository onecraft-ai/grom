import type {
  AnalysisContainerRequest,
  AnalysisContainerResources,
  AnalysisContainerResult,
} from "../analysis-container.js";
import {
  issueAnalysisInstructions,
  issueSpecificationInstructions,
  planReviewInstructions,
  leadReviewInstructions,
} from "./agentic-review-runner.js";
import {
  type CodexAgenticReviewResult,
  CodexAgenticReviewRunner,
  type CodexCredentialMode,
} from "./codex-agentic-review.js";
import { CodexQuotaObserver } from "./codex-quota-observer.js";
import {
  type EngineEffort,
  type AgenticToolEventV1,
  digestJson,
  type EngineAdapter,
  type EngineAdapterResult,
  type EngineDescriptor,
  EngineExecutionError,
  type EngineQuotaObservation,
  type EngineRequest,
  engineAdapterProtocolVersion,
  issueSpecificationSchemaId,
  planReviewSchemaId,
  type JsonValue,
  type LocalReviewArtifact,
  reviewSchemaId,
  triageSchemaId,
} from "./contract.js";
import {
  canonicalAgenticReviewTurnOutputSchema,
  canonicalFindingLocationSchema,
  canonicalIssueAnalysisOutputSchema,
  canonicalIssueSpecificationOutputSchema,
  extractPriorFindingFingerprints,
  planReviewTurnOutputSchema,
  canonicalIssueSpecificationSchema,
  canonicalTriageSchema,
  modelReviewSchema,
  withPriorFindingFingerprintEnum,
} from "./review-schemas.js";

export interface AnalysisContainerRunner {
  run(request: AnalysisContainerRequest): Promise<AnalysisContainerResult>;
}

interface CodexSubscriptionEngineOptions {
  readonly image: string;
  readonly codexHomePath?: string;
  readonly credential?: CodexCredentialMode;
  readonly model: string;
  readonly effort: EngineEffort;
  readonly forbiddenCredentialValues: readonly string[];
  readonly computeForbiddenCredentialValues?: readonly string[];
  readonly operatorArtifacts?: readonly LocalReviewArtifact[];
  readonly runner?: AnalysisContainerRunner;
  readonly now?: () => number;
  readonly computeImage?: string;
  readonly sandboxResources?: AnalysisContainerResources;
  readonly localOwnerPid?: number;
  readonly profileLockOwner?: string;
  readonly inputCharacterLimit?: number | "unlimited";
  readonly agenticReviewRunner?: Pick<CodexAgenticReviewRunner, "run">;
  readonly onToolEvent?: (event: AgenticToolEventV1) => Promise<void>;
}

function withoutUnsupportedUniqueItems(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map(withoutUnsupportedUniqueItems);
  if (value === null || typeof value !== "object") return value;
  const normalized = Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== "uniqueItems")
      .map(([key, item]) => [key, withoutUnsupportedUniqueItems(item)]),
  ) as JsonValue;
  if (
    normalized !== null &&
    typeof normalized === "object" &&
    !Array.isArray(normalized) &&
    "const" in normalized &&
    !("type" in normalized)
  ) {
    const constant = normalized.const;
    const type =
      typeof constant === "string"
        ? "string"
        : typeof constant === "number"
          ? "number"
          : typeof constant === "boolean"
            ? "boolean"
            : null;
    if (type !== null) return { type, ...normalized };
  }
  return normalized;
}

function withCodexReviewUnionKeyword(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map(withCodexReviewUnionKeyword);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key === "oneOf" ? "anyOf" : key,
      withCodexReviewUnionKeyword(item),
    ]),
  ) as JsonValue;
}

function withoutUnsupportedRegexLookaround(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map(withoutUnsupportedRegexLookaround);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(
        ([key, item]) => key !== "pattern" || typeof item !== "string" || !/\(\?[=!<]/u.test(item),
      )
      .map(([key, item]) => [key, withoutUnsupportedRegexLookaround(item)]),
  ) as JsonValue;
}

function codexReviewObjectVariants(
  value: JsonValue,
  optionalProperties: readonly string[],
): JsonValue {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Codex Review object schema is invalid");
  }
  const schema = value as Record<string, JsonValue>;
  const properties = schema.properties;
  const required = schema.required;
  if (
    schema.type !== "object" ||
    properties === null ||
    typeof properties !== "object" ||
    Array.isArray(properties) ||
    !Array.isArray(required) ||
    !required.every((name) => typeof name === "string")
  ) {
    throw new Error("Codex Review object schema is invalid");
  }
  const propertyNames = Object.keys(properties);
  const requiredNames = required as string[];
  const requiredSet = new Set(requiredNames);
  const actualOptional = propertyNames.filter((name) => !requiredSet.has(name));
  if (
    actualOptional.length !== optionalProperties.length ||
    actualOptional.some((name) => !optionalProperties.includes(name))
  ) {
    throw new Error("Codex Review optional properties changed");
  }
  const variants: JsonValue[] = [];
  for (let mask = 0; mask < 2 ** optionalProperties.length; mask += 1) {
    const included = optionalProperties.filter((_, index) => (mask & (1 << index)) !== 0);
    const includedSet = new Set([...requiredNames, ...included]);
    variants.push({
      ...schema,
      properties: Object.fromEntries(
        Object.entries(properties).filter(([name]) => includedSet.has(name)),
      ) as JsonValue,
      required: [...requiredNames, ...included],
    });
  }
  return { anyOf: variants };
}

function requiredSchemaProperty(properties: Record<string, JsonValue>, name: string): JsonValue {
  const value = properties[name];
  if (value === undefined) throw new Error(`Codex Review schema property is missing: ${name}`);
  return value;
}

function codexReviewSchema(): JsonValue {
  const schema = structuredClone(canonicalAgenticReviewTurnOutputSchema) as Record<
    string,
    JsonValue
  >;
  const properties = schema.properties as Record<string, JsonValue>;
  properties.engine = codexReviewObjectVariants(requiredSchemaProperty(properties, "engine"), [
    "effort",
    "provider",
  ]);
  const checks = requiredSchemaProperty(properties, "checks") as Record<string, JsonValue>;
  const checkItems = requiredSchemaProperty(checks, "items") as Record<string, JsonValue>;
  const checkProperties = checkItems.properties as Record<string, JsonValue>;
  const checkEvidence = requiredSchemaProperty(checkProperties, "evidence") as Record<
    string,
    JsonValue
  >;
  checkEvidence.items = codexReviewObjectVariants(requiredSchemaProperty(checkEvidence, "items"), [
    "version",
    "retrieved_at",
    "exit_status",
  ]);
  checks.items = codexReviewObjectVariants(checkItems as JsonValue, ["obligation_id", "evidence"]);
  // OpenAI structured output requires every root property to be required, and the root cannot be
  // anyOf: Codex always sends a status array, empty when there are no prior findings.
  const priorStatuses = requiredSchemaProperty(properties, "prior_finding_statuses") as Record<
    string,
    JsonValue
  >;
  const priorItems = requiredSchemaProperty(priorStatuses, "items") as Record<string, JsonValue>;
  const priorProperties = priorItems.properties as Record<string, JsonValue>;
  const priorEvidence = requiredSchemaProperty(priorProperties, "evidence") as Record<
    string,
    JsonValue
  >;
  priorEvidence.items = codexReviewObjectVariants(requiredSchemaProperty(priorEvidence, "items"), [
    "version",
    "retrieved_at",
    "exit_status",
  ]);
  priorStatuses.items = codexReviewObjectVariants(priorItems as JsonValue, ["reason", "evidence"]);
  const required = schema.required;
  if (!Array.isArray(required) || !required.every((name) => typeof name === "string")) {
    throw new Error("Codex Review schema required list is invalid");
  }
  schema.required = [...(required as string[]), "prior_finding_statuses"];
  return withCodexReviewUnionKeyword(
    withoutUnsupportedRegexLookaround(withoutUnsupportedUniqueItems(schema)),
  );
}

export const codexAgenticReviewOutputSchema = codexReviewSchema();

function codexIssueAnalysisSchema(): JsonValue {
  const schema = structuredClone(canonicalIssueAnalysisOutputSchema) as Record<string, JsonValue>;
  const properties = schema.properties as Record<string, JsonValue>;
  const metadata = properties.metadata as Record<string, JsonValue>;
  const required = metadata.required;
  if (!Array.isArray(required) || required.some((name) => typeof name !== "string")) {
    throw new Error("Codex Issue analysis metadata schema is invalid");
  }
  metadata.required = [...required, "size"];
  return withoutUnsupportedUniqueItems(schema);
}

export const codexIssueAnalysisOutputSchema = codexIssueAnalysisSchema();
export const codexIssueSpecificationOutputSchema = withoutUnsupportedUniqueItems(
  canonicalIssueSpecificationOutputSchema,
);
export const codexPlanReviewOutputSchema = withCodexReviewUnionKeyword(
  withoutUnsupportedRegexLookaround(withoutUnsupportedUniqueItems(planReviewTurnOutputSchema)),
);

// The provider cache works on a shared prefix, so content stable across runs goes first, and the
// run identity, context manifest, and diff go last. Keys missing from the list are kept and moved
// to the tail: a field must never be dropped silently.
function ordered(
  value: Record<string, unknown>,
  stable: readonly string[],
  volatileFirst: readonly string[] = [],
): Record<string, unknown> {
  // Object.create(null) instead of a literal: in a plain object a `__proto__` key does not become
  // an own property, and such a key would silently vanish from the prompt.
  const ordered = Object.create(null) as Record<string, unknown>;
  const put = (key: string): void => {
    Object.defineProperty(ordered, key, {
      value: value[key],
      enumerable: true,
      writable: true,
      configurable: true,
    });
  };
  for (const key of stable) if (key in value) put(key);
  for (const key of Object.keys(value)) {
    if (stable.includes(key) || volatileFirst.includes(key)) continue;
    put(key);
  }
  for (const key of volatileFirst) if (key in value) put(key);
  return ordered;
}

const stablePromptKeys = [
  "instruction",
  "instruction_conflict_policy",
  "policy_citation_policy",
  "assumption_claim_policy",
  "conversation_policy",
  "mentioned_issues_policy",
  "maintainer_obligation_policy",
  "specification_review_policy",
  "repository_prompt",
  "sources_advisory",
  "repository_context_files",
  "diff_access",
  // Instructions go last among the stable keys: they contain base_sha, which changes on every
  // push, and everything after it falls out of the prefix shared by two runs.
  "authoritative_instructions",
] as const;

const stableRequestKeys = [
  "protocolVersion",
  "workflow",
  "outputContractVersion",
  "outputSchemaId",
  "outputLanguage",
  "installationId",
  "repository",
  "policyHash",
  "configurationHash",
  "prompt",
] as const;

const volatileRequestKeys = [
  // routingAssignment contains primaryInvocationId: for a fallback run it carries the first
  // attempt's identifier and changes from run to run.
  "routingAssignment",
  "pullRequestNumber",
  "issueNumber",
  "baseSha",
  "headSha",
  "mergeBaseSha",
  "contextManifestDigest",
  "contextManifest",
  "invocationId",
  "reviewPass",
  "runId",
  "attemptId",
  "attemptNumber",
  "idempotencyKey",
] as const;

// The stable prefix length is the position of the first volatile key in the final envelope.
// It can no longer be computed via indexOf(',"request":'): the stable start of the request is now
// inside the prefix, and that metric would underestimate it by an order of magnitude. The search
// starts at `request`: `base_sha` also appears in the canonical output schema, which is stable and
// comes earlier, and a boundary there would cut the prefix long before the first volatile byte.
function stablePrefixLength(envelope: string): number {
  const requestAt = envelope.indexOf('"request":');
  const from = Math.max(requestAt, 0);
  let boundary = envelope.length;
  for (const key of [...volatileRequestKeys, "base_sha", "exact_output_identity"]) {
    const at = envelope.indexOf(`"${key}":`, from);
    if (at >= 0 && at < boundary) boundary = at;
  }
  return boundary;
}

// In the instruction manifest, `base_sha` changes on every push and breaks the prefix before the
// parser reaches the instructions themselves. The prompt gets a projection with it at the tail; the
// original is left untouched because it feeds instructionManifestDigest.
function instructionsWithTrailingBaseSha(value: unknown): unknown {
  if (value === null || Array.isArray(value) || typeof value !== "object") return value;
  const manifest = value as Record<string, unknown>;
  if (!("base_sha" in manifest)) return value;
  return ordered(manifest, ["schema_version"], ["base_sha"]);
}

function modelOwnedWritingInstruction(workflow: EngineRequest["workflow"]): string {
  const common =
    "Write for an engineer who must act on the result. Lead with the outcome, name concrete code entities, keep each fact in the one field where it is most useful, and omit generic framing, praise, throat-clearing, and repeated restatements. Preserve every material fact; concision is a writing standard, never a semantic cap.";
  if (workflow === "pull_request_review") {
    return `${common} In overview.purpose give one cohesive account of what the pull request changes and why. In overview.changes use the smallest useful set of material change groups, ordered for the reviewer, and explain their effect instead of inventorying syntax or repeating purpose. In overview.files include only changed files that materially help navigation and describe each file's role without restating overview.changes. Use summary only for the review outcome, decision-changing risk, or consequence; never recap the pull request there. For every finding, make the title name the exact defect; make body state the triggering fact and concrete consequence without repeating the diff location; add suggestion only when the correct fix is supported. Do not force prose headings such as WHAT, WHY, HOW, location, failure, or priority into model-owned text.`;
  }
  if (workflow === "issue_triage") {
    return `${common} Make summary a precise statement of the requested outcome. Use direction for concrete next work, evidence_refs for repository support, and unknowns only for material uncertainty. Do not write a specification in the analysis.`;
  }
  if (workflow === "issue_specification") {
    return `${common} Keep goal as the outcome, plan as the code path, acceptance as observable proof, and validation as evidence. Do not repeat the same fact across fields. Leave risks and open_decisions empty when there is no material content; never invent ceremony to fill a section.`;
  }
  return common;
}

export function promptFor(
  request: EngineRequest,
  engine: Pick<EngineDescriptor, "adapterId" | "adapterVersion" | "model" | "credentialMode">,
  effort?: EngineEffort,
): string {
  const modelRequest = structuredClone(request) as unknown as Record<string, unknown>;
  delete modelRequest.snapshot;
  delete modelRequest.requestedEngine;
  delete modelRequest.budgets;
  delete modelRequest.reconsideration;
  let promptContent: unknown = request.prompt.content;
  try {
    promptContent = JSON.parse(request.prompt.content);
  } catch {}
  if (
    promptContent !== null &&
    !Array.isArray(promptContent) &&
    typeof promptContent === "object"
  ) {
    const projectedPrompt = { ...(promptContent as Record<string, unknown>) };
    const identity = projectedPrompt.exact_output_identity;
    if (identity !== null && !Array.isArray(identity) && typeof identity === "object") {
      projectedPrompt.exact_output_identity = {
        ...(identity as Record<string, unknown>),
        engine: {
          adapter: engine.adapterId,
          adapter_version: engine.adapterVersion,
          model: engine.model,
          credential_mode: engine.credentialMode,
          ...(effort === undefined ? {} : { effort }),
        },
      };
      promptContent = projectedPrompt;
    }
  }
  if (
    request.workflow === "pull_request_review" &&
    promptContent !== null &&
    !Array.isArray(promptContent) &&
    typeof promptContent === "object"
  ) {
    const compactPrompt = { ...(promptContent as Record<string, unknown>) };
    delete compactPrompt.conversation;
    delete compactPrompt.changed_files;
    delete compactPrompt.pull_request;
    if ("full_diff" in compactPrompt) {
      throw new EngineExecutionError(
        "embedded full_diff is not supported for pull request review",
        "unsupported_contract",
      );
    }
    compactPrompt.diff_access =
      request.reconsideration === undefined
        ? "The controller holds the complete changed-file inventory and diff. Page repo_changes until next_cursor is null, then page each material repo_diff section until its next_cursor is null."
        : "The previous full review covers this exact diff. Use repository tools to verify the new discussion and any affected conclusions.";
    promptContent = compactPrompt;
    const manifest = modelRequest.contextManifest;
    if (manifest !== null && !Array.isArray(manifest) && typeof manifest === "object") {
      const compactManifest = { ...(manifest as Record<string, unknown>) };
      delete compactManifest.changed_files;
      if (Array.isArray(compactManifest.sources)) {
        compactManifest.sources = compactManifest.sources.flatMap((source) => {
          if (source === null || Array.isArray(source) || typeof source !== "object")
            return [source];
          if ((source as Record<string, unknown>).kind === "changed_file") return [];
          const compactSource = { ...(source as Record<string, unknown>) };
          delete compactSource.provenance;
          return [compactSource];
        });
      }
      compactManifest.change_inventory = (
        promptContent as Record<string, unknown>
      ).change_inventory;
      modelRequest.contextManifest = compactManifest;
    }
  }
  if (
    promptContent !== null &&
    !Array.isArray(promptContent) &&
    typeof promptContent === "object"
  ) {
    const shaped = { ...(promptContent as Record<string, unknown>) };
    if ("authoritative_instructions" in shaped) {
      shaped.authoritative_instructions = instructionsWithTrailingBaseSha(
        shaped.authoritative_instructions,
      );
    }
    promptContent = ordered(shaped, stablePromptKeys, ["exact_output_identity"]);
  }
  modelRequest.prompt = promptContent;
  return JSON.stringify({
    instruction: `Submit the complete ${request.outputContractVersion} object directly through the typed output schema. Do not JSON-encode it inside a string. ${
      request.outputLanguage === "ru"
        ? "Write every user-facing prose field in Russian. Paths, identifiers, enum values, commands and code remain unchanged."
        : request.outputLanguage === "en"
          ? "Write every user-facing prose field in English. Paths, identifiers, enum values, commands and code remain unchanged."
          : ""
    }${
      request.workflow === "pull_request_review"
        ? " Map each tool observation evidence_id to evidence[].id, copy its provenance_class, source, content_digest and available exit_status exactly, write the supported claim, and omit tool-only fields absent from the review schema. Do not run or recommend CI-owned validation; builds, full tests, linters, formatters and typecheckers belong to hooks and CI. Use shell only for source investigation or a focused runtime reproduction tied to a concrete hypothesis. Git history and .git are intentionally outside scope and their absence is not a review gap."
        : ""
    }${
      request.workflow === "pull_request_review"
        ? " The controller derives coverage counts and digests from successful repo_changes and repo_diff calls. Do not use overview.files as a coverage ledger or enumerate paths merely to prove completeness; an unsupported completeness claim becomes INSUFFICIENT_EVIDENCE."
        : ""
    } ${modelOwnedWritingInstruction(request.workflow)}${
      request.workflow === "pull_request_review" && request.reviewPass !== undefined
        ? " This run makes several independent passes over the same change; request.reviewPass names this one. Only pass 1 writes overview.changes; every later pass returns overview.changes as an empty array and fills every other field completely."
        : ""
    }`,
    canonicalOutputContract:
      request.workflow === "pull_request_review"
        ? {
            review: modelReviewSchema,
            findingLocation: canonicalFindingLocationSchema,
          }
        : request.workflow === "issue_specification"
          ? { issueSpecification: canonicalIssueSpecificationSchema }
          : request.workflow === "plan_review"
            ? { planReview: planReviewTurnOutputSchema }
            : { triage: canonicalTriageSchema },
    requiredOutputLanguage: request.outputLanguage ?? null,
    request: ordered(modelRequest, stableRequestKeys, volatileRequestKeys),
  });
}

function redactedDiagnostic(value: string, forbiddenValues: readonly string[]): string {
  let diagnostic = value;
  for (const value of forbiddenValues) {
    if (value.length >= 8) diagnostic = diagnostic.replaceAll(value, "[redacted]");
  }
  diagnostic = diagnostic.replace(/[A-Za-z0-9_=-]{40,}/g, "[opaque]").slice(0, 1_024);
  return diagnostic.length === 0 ? "no process diagnostic" : diagnostic;
}

export class CodexSubscriptionEngine implements EngineAdapter<EngineRequest> {
  readonly descriptor: EngineDescriptor;
  // An instance property rather than a method: the quota-aware wrapper treats any defined
  // observeQuota as readable quota, so API-key mode must leave it absent. `declare` keeps the
  // class field semantics from defining it as an own `undefined` property.
  declare readonly observeQuota?: (
    request: EngineRequest,
    signal: AbortSignal,
  ) => Promise<EngineQuotaObservation>;

  readonly #diagnosticSecrets: readonly string[];
  readonly #now: () => number;
  readonly #effort: EngineEffort;
  readonly #inputCharacterLimit: number | "unlimited";
  readonly #agenticReview: Pick<CodexAgenticReviewRunner, "run">;

  constructor(options: CodexSubscriptionEngineOptions) {
    const credential = options.credential ?? "api_key";
    const codexHomePath = options.codexHomePath;
    if (credential === "subscription" && codexHomePath === undefined) {
      throw new Error("Codex subscription mode requires a credential directory");
    }
    this.#effort = options.effort;
    this.#inputCharacterLimit = options.inputCharacterLimit ?? "unlimited";
    this.descriptor = Object.freeze({
      protocolVersion: engineAdapterProtocolVersion,
      adapterId: "codex-subscription",
      adapterVersion: "0.174.0",
      model: options.model,
      credentialMode: credential === "api_key" ? "openai_api_key" : "chatgpt_subscription",
      quotaVisibility: credential === "api_key" ? "unreadable" : "readable",
      workflows: Object.freeze([
        "pull_request_review",
        "issue_triage",
        "issue_specification",
        "plan_review",
      ] as const),
      outputSchemaIds: Object.freeze([
        reviewSchemaId,
        triageSchemaId,
        issueSpecificationSchemaId,
        planReviewSchemaId,
      ] as const),
      requiredEnvironmentNames: Object.freeze([
        credential === "api_key" ? "OPENAI_API_KEY" : "CODEX_HOME",
      ]),
      reviewProtocol: "repo_tools_v1",
    });
    this.#diagnosticSecrets = [
      ...(options.computeForbiddenCredentialValues ?? options.forbiddenCredentialValues),
    ];
    this.#now = options.now ?? Date.now;
    this.#agenticReview =
      options.agenticReviewRunner ??
      new CodexAgenticReviewRunner({
        providerImage: options.image,
        ...(options.computeImage === undefined ? {} : { computeImage: options.computeImage }),
        ...(codexHomePath === undefined || credential === "api_key" ? {} : { codexHomePath }),
        credential,
        model: this.descriptor.model,
        effort: this.#effort,
        forbiddenCredentialValues: options.forbiddenCredentialValues,
        ...(options.computeForbiddenCredentialValues === undefined
          ? {}
          : { computeForbiddenCredentialValues: options.computeForbiddenCredentialValues }),
        ...(options.operatorArtifacts === undefined
          ? {}
          : { operatorArtifacts: options.operatorArtifacts }),
        outputSchema: codexAgenticReviewOutputSchema,
        ...(options.sandboxResources === undefined
          ? {}
          : { sandboxResources: options.sandboxResources }),
        ...(options.localOwnerPid === undefined ? {} : { localOwnerPid: options.localOwnerPid }),
        ...(options.profileLockOwner === undefined
          ? {}
          : { profileLockOwner: options.profileLockOwner }),
        now: this.#now,
        ...(options.onToolEvent === undefined ? {} : { onToolEvent: options.onToolEvent }),
      });
    if (credential === "subscription" && codexHomePath !== undefined) {
      const quotaObserver = new CodexQuotaObserver({
        image: options.image,
        codexHomePath,
        forbiddenCredentialValues: options.forbiddenCredentialValues,
        ...(options.runner === undefined ? {} : { runner: options.runner }),
      });
      this.observeQuota = async (request, signal) =>
        await quotaObserver.observe(request.snapshot.path, signal);
    }
  }

  async execute(request: EngineRequest, signal: AbortSignal): Promise<EngineAdapterResult> {
    if (signal.aborted)
      throw new EngineExecutionError("Codex execution was cancelled", "cancelled");
    const timeoutMs = request.budgets.deadlineAtMs - this.#now();
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100) {
      throw new EngineExecutionError("Codex execution deadline elapsed", "timeout");
    }
    const prompt = promptFor(request, this.descriptor, this.#effort);
    const providerPromptDigest = digestJson(prompt);
    const stablePrefixChars = stablePrefixLength(prompt);
    if (this.#inputCharacterLimit !== "unlimited" && prompt.length > this.#inputCharacterLimit) {
      throw new EngineExecutionError(
        "Codex input budget was exhausted",
        "budget_exhausted",
        null,
        `input_chars=${String(prompt.length)} limit_chars=${String(this.#inputCharacterLimit)}`,
      );
    }
    const startedAtMs = this.#now();
    let result: CodexAgenticReviewResult;
    try {
      result = await this.#agenticReview.run(request, prompt, signal, {
        baseInstructions:
          request.workflow === "pull_request_review"
            ? leadReviewInstructions
            : request.workflow === "issue_triage"
              ? issueAnalysisInstructions
              : request.workflow === "plan_review"
                ? planReviewInstructions
                : issueSpecificationInstructions,
        outputSchema:
          request.workflow === "pull_request_review"
            ? withPriorFindingFingerprintEnum(
                codexAgenticReviewOutputSchema,
                extractPriorFindingFingerprints(request.prompt.content),
              )
            : request.workflow === "issue_triage"
              ? codexIssueAnalysisOutputSchema
              : request.workflow === "plan_review"
                ? codexPlanReviewOutputSchema
                : codexIssueSpecificationOutputSchema,
      });
    } catch (error) {
      if (error instanceof EngineExecutionError) throw error;
      throw new EngineExecutionError(
        "Codex agentic workflow failed",
        signal.aborted ? "cancelled" : "process_failed",
        null,
        redactedDiagnostic(
          error instanceof Error ? error.message : "unknown agentic review failure",
          this.#diagnosticSecrets,
        ),
      );
    }
    const rawOutput = result.rawOutput;
    const weightedTokens =
      result.usage.inputTokens -
      Math.min(result.usage.inputTokens, result.usage.cachedInputTokens) +
      result.usage.outputTokens +
      (result.usage.reasoningTokens ?? 0);
    const budgetExhausted =
      request.budgets.maxWeightedTokens !== "unlimited" &&
      weightedTokens > request.budgets.maxWeightedTokens;
    return {
      protocolVersion: engineAdapterProtocolVersion,
      workflow: request.workflow,
      outputContractVersion: request.outputContractVersion,
      outputSchemaId: request.outputSchemaId,
      engine: {
        adapterId: this.descriptor.adapterId,
        adapterVersion: this.descriptor.adapterVersion,
        model: this.descriptor.model,
        credentialMode: this.descriptor.credentialMode,
        quotaVisibility: this.descriptor.quotaVisibility,
        effort: this.#effort,
      },
      usage: {
        weightedTokens,
        toolCalls: result.toolCalls,
        costMicrounits: 0,
        uncachedInputTokens:
          result.usage.inputTokens -
          Math.min(result.usage.inputTokens, result.usage.cachedInputTokens),
        cacheReadInputTokens: Math.min(result.usage.inputTokens, result.usage.cachedInputTokens),
        cacheWriteInputTokens: result.usage.cacheWriteInputTokens,
        outputTokens: result.usage.outputTokens,
        ...(result.usage.reasoningTokens === undefined
          ? {}
          : { reasoningTokens: result.usage.reasoningTokens }),
        wallDurationMs: Math.max(0, this.#now() - startedAtMs),
        promptChars: prompt.length,
        stablePrefixChars,
      },
      responseDigest: digestJson(rawOutput),
      rawOutput,
      evidenceObservations: result.observations,
      toolTrace: result.toolTrace,
      toolTraceDigest: result.toolTraceDigest,
      analysisCondition: budgetExhausted ? "budget_exhausted" : "complete",
      providerPromptDigest,
    };
  }
}
