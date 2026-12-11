import { readFileSync } from "node:fs";
import Ajv2020Module, { type ErrorObject } from "ajv/dist/2020.js";
import { parse } from "yaml";
import {
  type AnalysisContainerResources,
  analysisContainerProcessFloorBytes,
  defaultAnalysisContainerResources,
} from "./analysis-container.js";
import { type EngineEffort, digestJson } from "./engines/contract.js";
import { parseConfiguredActor } from "./github-command-routing.js";

const schemaV1 = JSON.parse(
  readFileSync(new URL("../schemas/grom-config.v1.schema.json", import.meta.url), "utf8"),
);
const ajv = new Ajv2020Module.default({ allErrors: true, strict: true });
const validateConfigInput = ajv.compile(schemaV1);

export type ClaudeRuntimeMode = "agent_sdk" | "messages_api";

export interface GromConfig {
  readonly version: 1;
  readonly engine: {
    readonly routing: {
      readonly mode: "fixed" | "weighted";
      readonly provider: "codex" | "claude";
      readonly weights: Readonly<Record<"codex" | "claude", number>>;
      readonly sticky: {
        readonly enabled: boolean;
        readonly rebindWhenUnavailable: boolean;
      };
    };
    readonly fallback: {
      readonly enabled: boolean;
      readonly provider: "codex" | "claude";
      readonly on: readonly ("rate_limited" | "transient_capacity" | "provider_unavailable")[];
    };
    readonly providers: {
      readonly codex: {
        readonly enabled: boolean;
        readonly credential: "subscription" | "api_key";
        readonly models: Readonly<Record<"triage" | "specification" | "review", string>>;
        readonly effort: Readonly<Record<"triage" | "specification" | "review", EngineEffort>>;
      };
      readonly claude: {
        readonly enabled: boolean;
        readonly credential: "subscription" | "gateway" | "api_key";
        readonly runtime: ClaudeRuntimeMode;
        readonly models: Readonly<Record<"triage" | "specification" | "review", string>>;
        readonly effort: Readonly<Record<"triage" | "specification" | "review", EngineEffort>>;
      };
    };
  };
  readonly output: {
    readonly language: "en" | "ru" | "auto";
    readonly visualStyle: "plain" | "restrained" | "expressive";
    readonly acknowledgementReaction: "eyes" | "none";
  };
  readonly review: {
    readonly enabled: boolean;
    readonly failureCheckConclusion: "neutral" | "failure" | "action_required";
    readonly publicationMode: "shadow" | "enforce";
    readonly sections: {
      readonly status: boolean;
      readonly context: boolean;
      readonly delta: boolean;
    };
    readonly conversation: {
      readonly includeIssueComments: boolean;
      readonly includeReviewSummaries: boolean;
      readonly includeReviewThreads: boolean;
      readonly includeLinkedIssueComments: boolean;
    };
    readonly feedback: {
      readonly includePriorThreads: boolean;
    };
    readonly budgets: {
      readonly timeoutMs: number;
      readonly maxWeightedTokens: number | "unlimited";
      readonly maxOutputBytes: number;
    };
    // Independent model passes per admitted run. 1 is the historical single pass.
    readonly passes: number;
  };
  readonly instructions: {
    readonly roots: readonly string[];
  };
  readonly admission: {
    readonly debounceMs: number;
    readonly reviewDebounceMs: number;
    readonly triageDebounceMs: number;
    readonly maxDebounceMs: number;
    readonly manualSettleMs: number;
    readonly reviewTitleEdits: boolean;
    readonly maxConcurrentRuns: number;
    readonly maxConcurrentRunsPerRepository: number;
    readonly maxModelAttempts: number;
    readonly maxRetryBackoffMs: number;
    readonly commandActors: readonly string[];
    readonly filters: readonly AdmissionFilter[];
  };
  readonly quota: {
    readonly unreadable: {
      readonly windowMs: number;
      readonly maxInvocationsPerRepository: number | "unlimited";
      readonly maxInvocationsPerInstance: number | "unlimited";
    };
  };
  readonly triage: {
    readonly enabled: boolean;
    readonly budgets: {
      readonly deep: {
        readonly timeoutMs: number;
        readonly maxWeightedTokens: number | "unlimited";
        readonly maxOutputBytes: number;
      };
    };
  };
  readonly queue: {
    readonly enabled: boolean;
    readonly mode: QueueMode;
    readonly optIn: {
      readonly commands: boolean;
      readonly label: string;
    };
    readonly batch: {
      readonly minSize: number;
      readonly maxSize: number;
      /** Ceiling on how long a batch below `minSize` waits; `0` waits without one. */
      readonly minWaitSeconds: number;
      readonly maxBypass: number;
      readonly agingStepMs: number;
    };
    readonly lanes: {
      readonly depth: number;
      readonly barrierGlobs: readonly string[];
      readonly includeDefaultBarriers: boolean;
    };
    readonly checkRun: {
      readonly enabled: boolean;
    };
    readonly speculation: {
      readonly confirmFailedSingleton: boolean;
      readonly cancelSupersededRuns: boolean;
      readonly detectRunnerShutdown: boolean;
      readonly maxWaitMs: number;
      readonly missingCheckWaitMs: number;
      readonly siblingTransitionGraceMs: number;
      readonly speculativeAttempts: number;
    };
    readonly landing: {
      readonly fastPathAttempts: number;
    };
    /**
     * `block` refuses pull requests that change `.github/workflows/` in canary and active mode.
     * `isolated` lets active mode land each alone on the fast path with a workflow-capable token.
     */
    readonly workflowChanges: "block" | "isolated";
    readonly poller: {
      readonly maxPages: number;
    };
    readonly advisor: {
      readonly enabled: boolean;
      readonly publish: boolean;
      readonly model: string;
      readonly timeoutMs: number;
      readonly maxConcurrent: number;
      readonly maxPerDay: number;
    };
  };
  readonly sandbox: AnalysisContainerResources;
}

export interface AdmissionFilter {
  readonly id: string;
  readonly reason: string;
  readonly titles?: readonly string[];
  readonly headRefs?: readonly string[];
  readonly labels?: readonly string[];
  readonly authorTypes?: readonly string[];
  readonly eventReasons?: readonly string[];
}

export const defaultGromConfig: GromConfig = Object.freeze({
  version: 1,
  engine: Object.freeze({
    routing: Object.freeze({
      mode: "fixed",
      provider: "codex",
      weights: Object.freeze({ codex: 100, claude: 0 }),
      sticky: Object.freeze({ enabled: true, rebindWhenUnavailable: true }),
    }),
    fallback: Object.freeze({
      enabled: false,
      provider: "claude",
      on: Object.freeze(["rate_limited", "transient_capacity", "provider_unavailable"] as const),
    }),
    providers: Object.freeze({
      codex: Object.freeze({
        enabled: true,
        credential: "api_key",
        models: Object.freeze({
          triage: "gpt-6.2-sol",
          specification: "gpt-6.2-sol",
          review: "gpt-6.2-sol",
        }),
        effort: Object.freeze({
          triage: "high",
          specification: "high",
          review: "high",
        }),
      }),
      claude: Object.freeze({
        enabled: false,
        credential: "api_key",
        runtime: "agent_sdk",
        models: Object.freeze({
          triage: "claude-opus-5-5",
          specification: "claude-opus-5-5",
          review: "claude-opus-5-5",
        }),
        effort: Object.freeze({
          triage: "high",
          specification: "high",
          review: "high",
        }),
      }),
    }),
  }),
  output: Object.freeze({
    language: "en",
    visualStyle: "expressive",
    acknowledgementReaction: "eyes",
  }),
  review: Object.freeze({
    enabled: true,
    failureCheckConclusion: "neutral",
    publicationMode: "shadow",
    sections: Object.freeze({ status: true, context: true, delta: true }),
    conversation: Object.freeze({
      includeIssueComments: true,
      includeReviewSummaries: true,
      includeReviewThreads: true,
      includeLinkedIssueComments: true,
    }),
    feedback: Object.freeze({
      includePriorThreads: true,
    }),
    budgets: Object.freeze({
      timeoutMs: 30 * 60_000,
      // The usage count includes prefix cache writes; in production a single review pass reached 671,385
      // weighted tokens, so the former 512,000 would cut an ordinary run short with an incomplete report.
      maxWeightedTokens: 1_000_000,
      maxOutputBytes: 256 * 1024,
    }),
    passes: 1,
  }),
  instructions: Object.freeze({
    roots: Object.freeze([]),
  }),
  admission: Object.freeze({
    debounceMs: 30_000,
    reviewDebounceMs: 30_000,
    triageDebounceMs: 15_000,
    maxDebounceMs: 120_000,
    manualSettleMs: 2_000,
    reviewTitleEdits: false,
    maxConcurrentRuns: 2,
    maxConcurrentRunsPerRepository: 2,
    maxModelAttempts: 1,
    maxRetryBackoffMs: 1_000,
    commandActors: Object.freeze([]),
    filters: Object.freeze([]),
  }),
  quota: Object.freeze({
    unreadable: Object.freeze({
      windowMs: 86_400_000,
      maxInvocationsPerRepository: 12,
      maxInvocationsPerInstance: 12,
    }),
  }),
  triage: Object.freeze({
    enabled: true,
    budgets: Object.freeze({
      deep: Object.freeze({
        timeoutMs: 30 * 60_000,
        maxWeightedTokens: 512_000,
        maxOutputBytes: 131_072,
      }),
    }),
  }),
  queue: Object.freeze({
    enabled: false,
    mode: "shadow",
    optIn: Object.freeze({ commands: true, label: "queue" }),
    batch: Object.freeze({
      minSize: 1,
      maxSize: 3,
      minWaitSeconds: 0,
      maxBypass: 3,
      agingStepMs: 60_000,
    }),
    lanes: Object.freeze({
      depth: 2,
      barrierGlobs: Object.freeze([]),
      includeDefaultBarriers: true,
    }),
    checkRun: Object.freeze({ enabled: false }),
    speculation: Object.freeze({
      confirmFailedSingleton: false,
      cancelSupersededRuns: false,
      detectRunnerShutdown: false,
      maxWaitMs: 60 * 60_000,
      missingCheckWaitMs: 10 * 60_000,
      siblingTransitionGraceMs: 2 * 60_000,
      speculativeAttempts: 3,
    }),
    landing: Object.freeze({ fastPathAttempts: 3 }),
    workflowChanges: "block",
    poller: Object.freeze({ maxPages: 100 }),
    advisor: Object.freeze({
      enabled: false,
      publish: false,
      model: "claude-haiku-4-5",
      timeoutMs: 90_000,
      maxConcurrent: 1,
      maxPerDay: 30,
    }),
  }),
  sandbox: defaultAnalysisContainerResources,
});

function record(value: unknown): Record<string, unknown> {
  return value !== null && !Array.isArray(value) && typeof value === "object"
    ? (value as Record<string, unknown>)
    : {};
}

function freeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

/**
 * One login with two identifiers is neither a narrowing nor a widening but an ambiguity:
 * the webhook admits a command on any login match, while the trust processor stores one
 * identifier per login. Such a config must fail `validate`.
 */
function uniqueCommandActors(entries: readonly string[]): string[] {
  const byLogin = new Map<string, string>();
  for (const entry of entries) {
    const login = parseConfiguredActor(entry).login;
    const seen = byLogin.get(login);
    if (seen !== undefined && seen !== entry) {
      throw new GromConfigError([
        `/admission/commandActors names ${login} twice with different identifiers`,
      ]);
    }
    byLogin.set(login, entry);
  }
  return [...new Set(entries)];
}

function resolveLimit(
  instanceValue: number | "unlimited",
  repositoryValue: unknown,
  path: string,
): number | "unlimited" {
  if (repositoryValue === undefined) return instanceValue;
  if (repositoryValue === "unlimited") {
    if (instanceValue !== "unlimited") {
      throw new GromConfigError([`${path} repository cannot widen instance limit to unlimited`]);
    }
    return "unlimited";
  }
  const repositoryNumber = Number(repositoryValue);
  return instanceValue === "unlimited"
    ? repositoryNumber
    : Math.min(instanceValue, repositoryNumber);
}

function assertResolvedConfigInvariants(merged: GromConfig): void {
  const selectedProvider = merged.engine.routing.provider;
  if (!merged.engine.providers[selectedProvider].enabled) {
    throw new GromConfigError(["/engine/routing/provider selected provider is disabled"]);
  }
  if (
    merged.engine.routing.mode === "weighted" &&
    (Object.entries(merged.engine.routing.weights) as ["codex" | "claude", number][]).every(
      ([provider, weight]) => weight === 0 || !merged.engine.providers[provider].enabled,
    )
  ) {
    throw new GromConfigError(["/engine/routing/weights no enabled provider has positive weight"]);
  }
  if (merged.engine.routing.mode === "weighted") {
    for (const provider of ["codex", "claude"] as const) {
      if (
        !merged.engine.providers[provider].enabled &&
        merged.engine.routing.weights[provider] !== 0
      ) {
        throw new GromConfigError([
          `/engine/routing/weights/${provider} disabled provider must have zero weight`,
        ]);
      }
    }
  }
  if (
    merged.engine.fallback.enabled &&
    (!merged.engine.providers[merged.engine.fallback.provider].enabled ||
      merged.engine.fallback.provider === selectedProvider)
  ) {
    throw new GromConfigError(["/engine/fallback/provider fallback provider is invalid"]);
  }
  if (merged.queue.batch.minSize > merged.queue.batch.maxSize) {
    throw new GromConfigError([
      `/queue/batch/minSize ${String(merged.queue.batch.minSize)} exceeds /queue/batch/maxSize ${String(merged.queue.batch.maxSize)}`,
    ]);
  }
  if (
    merged.sandbox.workspaceBytes + merged.sandbox.tmpBytes + analysisContainerProcessFloorBytes >
    merged.sandbox.memoryBytes
  ) {
    throw new GromConfigError([
      "/sandbox/workspaceBytes + /sandbox/tmpBytes + process floor exceeds /sandbox/memoryBytes",
    ]);
  }
}

export class GromConfigError extends Error {
  readonly code = "repository_configuration_invalid";

  constructor(readonly issues: string[]) {
    super(`invalid GROM configuration: ${issues.join("; ")}`);
    this.name = "GromConfigError";
  }
}

const queueModeRank = { shadow: 0, canary: 1, active: 2 } as const;
type QueueMode = keyof typeof queueModeRank;

function queueModeOrShadow(value: unknown): QueueMode {
  return typeof value === "string" && Object.hasOwn(queueModeRank, value)
    ? (value as QueueMode)
    : "shadow";
}

/**
 * Either side can disable the queue, cap the mode at the safer level, or disable check-run
 * publication, the extra CI run that confirms a failed singleton, and isolated workflow landings.
 * The instance pays for the work and grants the App permissions; the repository owns its branch.
 */
function resolveQueue(
  instanceRecord: Record<string, unknown>,
  repositoryRecord: Record<string, unknown>,
): GromConfig["queue"] {
  const defaults = defaultGromConfig.queue;
  const instanceQueue = record(instanceRecord.queue);
  const repositoryQueue = record(repositoryRecord.queue);
  const instanceOptIn = record(instanceQueue.optIn);
  const repositoryOptIn = record(repositoryQueue.optIn);
  const instanceBatch = record(instanceQueue.batch);
  const repositoryBatch = record(repositoryQueue.batch);
  const instanceLanes = record(instanceQueue.lanes);
  const repositoryLanes = record(repositoryQueue.lanes);
  const instanceSpeculation = record(instanceQueue.speculation);
  const repositorySpeculation = record(repositoryQueue.speculation);
  const instanceLanding = record(instanceQueue.landing);
  const repositoryLanding = record(repositoryQueue.landing);
  const instancePoller = record(instanceQueue.poller);
  const repositoryPoller = record(repositoryQueue.poller);
  const instanceAdvisor = record(instanceQueue.advisor);
  const repositoryAdvisor = record(repositoryQueue.advisor);
  const minSize = Math.max(
    Number(instanceBatch.minSize ?? defaults.batch.minSize),
    Number(repositoryBatch.minSize ?? 1),
  );
  const maxSize = Math.min(
    Number(instanceBatch.maxSize ?? defaults.batch.maxSize),
    Number(repositoryBatch.maxSize ?? Number.POSITIVE_INFINITY),
  );
  if (minSize > maxSize) {
    throw new GromConfigError([
      `/queue/batch/minSize ${String(minSize)} exceeds /queue/batch/maxSize ${String(maxSize)}`,
    ]);
  }
  // Zero or an omission places no ceiling from that side. When both sides set one, the longer
  // wait applies, in line with `minSize`: the side asking for fuller batches wins.
  const minWaitSeconds = Math.max(
    Number(instanceBatch.minWaitSeconds ?? defaults.batch.minWaitSeconds),
    Number(repositoryBatch.minWaitSeconds ?? 0),
  );
  const instanceMode = queueModeOrShadow(instanceQueue.mode);
  const repositoryMode = queueModeOrShadow(repositoryQueue.mode);
  const mode =
    queueModeRank[instanceMode] <= queueModeRank[repositoryMode] ? instanceMode : repositoryMode;
  return {
    enabled: instanceQueue.enabled === true && repositoryQueue.enabled === true,
    mode,
    optIn: {
      commands: instanceOptIn.commands !== false && repositoryOptIn.commands !== false,
      label: String(repositoryOptIn.label ?? instanceOptIn.label ?? defaults.optIn.label),
    },
    batch: {
      minSize,
      maxSize,
      minWaitSeconds,
      maxBypass: Math.min(
        Number(instanceBatch.maxBypass ?? defaults.batch.maxBypass),
        Number(repositoryBatch.maxBypass ?? Number.MAX_SAFE_INTEGER),
      ),
      agingStepMs: Number(
        repositoryBatch.agingStepMs ?? instanceBatch.agingStepMs ?? defaults.batch.agingStepMs,
      ),
    },
    lanes: {
      depth: Math.min(
        Number(instanceLanes.depth ?? defaults.lanes.depth),
        Number(repositoryLanes.depth ?? Number.MAX_SAFE_INTEGER),
      ),
      barrierGlobs: [
        ...new Set([
          ...((instanceLanes.barrierGlobs ?? []) as string[]),
          ...((repositoryLanes.barrierGlobs ?? []) as string[]),
        ]),
      ],
      includeDefaultBarriers:
        typeof repositoryLanes.includeDefaultBarriers === "boolean"
          ? repositoryLanes.includeDefaultBarriers
          : typeof instanceLanes.includeDefaultBarriers === "boolean"
            ? instanceLanes.includeDefaultBarriers
            : defaults.lanes.includeDefaultBarriers,
    },
    checkRun: {
      enabled:
        record(instanceQueue.checkRun).enabled === true &&
        record(repositoryQueue.checkRun).enabled === true,
    },
    speculation: {
      confirmFailedSingleton:
        instanceSpeculation.confirmFailedSingleton === true &&
        repositorySpeculation.confirmFailedSingleton === true,
      cancelSupersededRuns:
        instanceSpeculation.cancelSupersededRuns === true &&
        repositorySpeculation.cancelSupersededRuns === true,
      detectRunnerShutdown:
        instanceSpeculation.detectRunnerShutdown === true &&
        repositorySpeculation.detectRunnerShutdown === true,
      maxWaitMs: Math.min(
        Number(instanceSpeculation.maxWaitMs ?? defaults.speculation.maxWaitMs),
        Number(repositorySpeculation.maxWaitMs ?? Number.MAX_SAFE_INTEGER),
      ),
      missingCheckWaitMs: Math.min(
        Number(instanceSpeculation.missingCheckWaitMs ?? defaults.speculation.missingCheckWaitMs),
        Number(repositorySpeculation.missingCheckWaitMs ?? Number.MAX_SAFE_INTEGER),
      ),
      siblingTransitionGraceMs: Math.min(
        Number(
          instanceSpeculation.siblingTransitionGraceMs ??
            defaults.speculation.siblingTransitionGraceMs,
        ),
        Number(repositorySpeculation.siblingTransitionGraceMs ?? Number.MAX_SAFE_INTEGER),
      ),
      speculativeAttempts: Math.min(
        Number(instanceSpeculation.speculativeAttempts ?? defaults.speculation.speculativeAttempts),
        Number(repositorySpeculation.speculativeAttempts ?? Number.MAX_SAFE_INTEGER),
      ),
    },
    landing: {
      fastPathAttempts: Math.min(
        Number(instanceLanding.fastPathAttempts ?? defaults.landing.fastPathAttempts),
        Number(repositoryLanding.fastPathAttempts ?? Number.MAX_SAFE_INTEGER),
      ),
    },
    workflowChanges:
      instanceQueue.workflowChanges === "isolated" && repositoryQueue.workflowChanges === "isolated"
        ? "isolated"
        : "block",
    poller: {
      maxPages: Number(
        repositoryPoller.maxPages ?? instancePoller.maxPages ?? defaults.poller.maxPages,
      ),
    },
    advisor: {
      enabled: instanceAdvisor.enabled === true && repositoryAdvisor.enabled === true,
      publish: instanceAdvisor.publish === true && repositoryAdvisor.publish === true,
      model: String(instanceAdvisor.model ?? defaults.advisor.model),
      timeoutMs: Math.min(
        Number(instanceAdvisor.timeoutMs ?? defaults.advisor.timeoutMs),
        Number(repositoryAdvisor.timeoutMs ?? Number.MAX_SAFE_INTEGER),
      ),
      maxConcurrent: Math.min(
        Number(instanceAdvisor.maxConcurrent ?? defaults.advisor.maxConcurrent),
        Number(repositoryAdvisor.maxConcurrent ?? Number.MAX_SAFE_INTEGER),
      ),
      maxPerDay: Math.min(
        Number(instanceAdvisor.maxPerDay ?? defaults.advisor.maxPerDay),
        Number(repositoryAdvisor.maxPerDay ?? Number.MAX_SAFE_INTEGER),
      ),
    },
  };
}

function isDefaultSandbox(sandbox: GromConfig["sandbox"]): boolean {
  return (
    sandbox.memoryBytes === defaultGromConfig.sandbox.memoryBytes &&
    sandbox.cpus === defaultGromConfig.sandbox.cpus &&
    sandbox.pidsLimit === defaultGromConfig.sandbox.pidsLimit &&
    sandbox.tmpBytes === defaultGromConfig.sandbox.tmpBytes &&
    sandbox.workspaceBytes === defaultGromConfig.sandbox.workspaceBytes &&
    sandbox.maxStdoutBufferBytes === defaultGromConfig.sandbox.maxStdoutBufferBytes
  );
}

function resolveSandbox(
  instanceRecord: Record<string, unknown>,
  repositoryRecord: Record<string, unknown>,
): GromConfig["sandbox"] {
  const instanceSandbox = record(instanceRecord.sandbox);
  const repositorySandbox = record(repositoryRecord.sandbox);
  const defaults = defaultGromConfig.sandbox;
  const resolved: GromConfig["sandbox"] = {
    memoryBytes: Number(instanceSandbox.memoryBytes ?? defaults.memoryBytes),
    cpus: Number(instanceSandbox.cpus ?? defaults.cpus),
    pidsLimit: Number(instanceSandbox.pidsLimit ?? defaults.pidsLimit),
    tmpBytes: Number(instanceSandbox.tmpBytes ?? defaults.tmpBytes),
    workspaceBytes: Number(instanceSandbox.workspaceBytes ?? defaults.workspaceBytes),
    maxStdoutBufferBytes: Number(
      instanceSandbox.maxStdoutBufferBytes ?? defaults.maxStdoutBufferBytes,
    ),
  };
  for (const key of [
    "memoryBytes",
    "cpus",
    "pidsLimit",
    "tmpBytes",
    "workspaceBytes",
    "maxStdoutBufferBytes",
  ] as const) {
    if (repositorySandbox[key] !== undefined && Number(repositorySandbox[key]) !== resolved[key]) {
      throw new GromConfigError([
        `/sandbox/${key} repository sandbox setting cannot override instance`,
      ]);
    }
  }
  return resolved;
}

function isDefaultQueue(queue: GromConfig["queue"]): boolean {
  return digestJson(queue) === digestJson(defaultGromConfig.queue);
}

export function parseGromConfig(text: string): Partial<GromConfig> & { readonly version: 1 } {
  let value: unknown;
  try {
    value = parse(text, { uniqueKeys: true, maxAliasCount: 0 });
  } catch (error) {
    throw new GromConfigError([error instanceof Error ? error.message : "invalid YAML"]);
  }
  if (!validateConfigInput(value)) {
    throw new GromConfigError(
      (validateConfigInput.errors ?? []).map(
        ({ instancePath, message }: ErrorObject) =>
          `${instancePath || "/"} ${message ?? "is invalid"}`,
      ),
    );
  }
  return freeze(structuredClone(value)) as Partial<GromConfig> & { readonly version: 1 };
}

export function resolveGromConfig(
  instance: Partial<GromConfig> | undefined,
  repository: Partial<GromConfig> | undefined,
): { readonly config: GromConfig; readonly digest: string } {
  const instanceRecord = record(instance);
  const repositoryRecord = record(repository);
  const instanceInstructions = record(instanceRecord.instructions);
  const repositoryInstructions = record(repositoryRecord.instructions);
  const instanceReview = record(instanceRecord.review);
  const repositoryReview = record(repositoryRecord.review);
  const instanceReviewBudgets = record(instanceReview.budgets);
  const repositoryReviewBudgets = record(repositoryReview.budgets);
  const instanceReviewConversation = record(instanceReview.conversation);
  const repositoryReviewConversation = record(repositoryReview.conversation);
  const instanceReviewFeedback = record(instanceReview.feedback);
  const repositoryReviewFeedback = record(repositoryReview.feedback);
  const instanceReviewSections = record(instanceReview.sections);
  const repositoryReviewSections = record(repositoryReview.sections);
  const instanceAdmission = record(instanceRecord.admission);
  const repositoryAdmission = record(repositoryRecord.admission);
  const instanceQuota = record(record(instanceRecord.quota).unreadable);
  const repositoryQuota = record(record(repositoryRecord.quota).unreadable);
  const instanceTriage = record(instanceRecord.triage);
  const repositoryTriage = record(repositoryRecord.triage);
  const instanceTriageBudgets = record(instanceTriage.budgets);
  const repositoryTriageBudgets = record(repositoryTriage.budgets);
  const instanceDeepBudgets = record(instanceTriageBudgets.deep);
  const repositoryDeepBudgets = record(repositoryTriageBudgets.deep);
  const instanceEngine = record(instanceRecord.engine);
  const repositoryEngine = record(repositoryRecord.engine);
  const instanceRouting = record(instanceEngine.routing);
  const repositoryRouting = record(repositoryEngine.routing);
  const instanceFallback = record(instanceEngine.fallback);
  const repositoryFallback = record(repositoryEngine.fallback);
  const instanceProviders = record(instanceEngine.providers);
  const repositoryProviders = record(repositoryEngine.providers);
  const resolveProvider = (
    provider: "codex" | "claude",
    profileKeys: readonly ("triage" | "specification" | "review")[],
  ) => {
    const defaults = defaultGromConfig.engine.providers[provider];
    const defaultModels = record(defaults.models);
    const defaultEffort = record(defaults.effort);
    const instanceProvider = record(instanceProviders[provider]);
    const repositoryProvider = record(repositoryProviders[provider]);
    const instanceModels = record(instanceProvider.models);
    const repositoryModels = record(repositoryProvider.models);
    const instanceEffort = record(instanceProvider.effort);
    const repositoryEffort = record(repositoryProvider.effort);
    const models = Object.fromEntries(
      profileKeys.map((key) => [key, String(instanceModels[key] ?? defaultModels[key])]),
    );
    const effort = Object.fromEntries(
      profileKeys.map((key) => [key, String(instanceEffort[key] ?? defaultEffort[key])]),
    );
    for (const key of profileKeys) {
      if (repositoryModels[key] !== undefined && repositoryModels[key] !== models[key]) {
        throw new GromConfigError([
          `/engine/providers/${provider}/models/${key} repository model cannot override instance`,
        ]);
      }
      if (repositoryEffort[key] !== undefined && repositoryEffort[key] !== effort[key]) {
        throw new GromConfigError([
          `/engine/providers/${provider}/effort/${key} repository effort cannot override instance`,
        ]);
      }
    }
    return {
      enabled:
        (instanceProvider.enabled ?? defaults.enabled) === true &&
        repositoryProvider.enabled !== false,
      models,
      effort,
    };
  };
  const claudeCredential = String(
    record(instanceProviders.claude).credential ??
      defaultGromConfig.engine.providers.claude.credential,
  );
  if (
    claudeCredential !== "subscription" &&
    claudeCredential !== "gateway" &&
    claudeCredential !== "api_key"
  ) {
    throw new GromConfigError(["/engine/providers/claude/credential is invalid"]);
  }
  const repositoryCredential = record(repositoryProviders.claude).credential;
  if (repositoryCredential !== undefined && String(repositoryCredential) !== claudeCredential) {
    throw new GromConfigError([
      "/engine/providers/claude/credential repository credential cannot override instance",
    ]);
  }
  const claudeRuntime = String(
    record(instanceProviders.claude).runtime ?? defaultGromConfig.engine.providers.claude.runtime,
  );
  if (claudeRuntime !== "agent_sdk" && claudeRuntime !== "messages_api") {
    throw new GromConfigError(["/engine/providers/claude/runtime is invalid"]);
  }
  const repositoryRuntime = record(repositoryProviders.claude).runtime;
  if (repositoryRuntime !== undefined && String(repositoryRuntime) !== claudeRuntime) {
    throw new GromConfigError([
      "/engine/providers/claude/runtime repository runtime cannot override instance",
    ]);
  }
  if (claudeRuntime === "messages_api" && claudeCredential === "subscription") {
    throw new GromConfigError([
      "/engine/providers/claude/runtime messages_api does not support the subscription credential",
    ]);
  }
  const codexCredential = String(
    record(instanceProviders.codex).credential ??
      defaultGromConfig.engine.providers.codex.credential,
  );
  if (codexCredential !== "subscription" && codexCredential !== "api_key") {
    throw new GromConfigError(["/engine/providers/codex/credential is invalid"]);
  }
  const repositoryCodexCredential = record(repositoryProviders.codex).credential;
  if (
    repositoryCodexCredential !== undefined &&
    String(repositoryCodexCredential) !== codexCredential
  ) {
    throw new GromConfigError([
      "/engine/providers/codex/credential repository credential cannot override instance",
    ]);
  }
  const resolvedProviders = {
    codex: {
      ...resolveProvider("codex", ["triage", "specification", "review"]),
      credential: codexCredential,
    },
    claude: {
      ...resolveProvider("claude", ["triage", "specification", "review"]),
      credential: claudeCredential,
      runtime: claudeRuntime,
    },
  } as GromConfig["engine"]["providers"];
  const instanceFallbackProvider = String(
    instanceFallback.provider ?? defaultGromConfig.engine.fallback.provider,
  ) as "codex" | "claude";
  const instanceRoutingMode = String(
    instanceRouting.mode ?? defaultGromConfig.engine.routing.mode,
  ) as "fixed" | "weighted";
  const instanceRoutingProvider = String(
    instanceRouting.provider ?? defaultGromConfig.engine.routing.provider,
  ) as "codex" | "claude";
  if (instanceRoutingMode === "fixed" && repositoryRouting.mode === "weighted") {
    throw new GromConfigError(["/engine/routing/mode repository cannot expand fixed routing"]);
  }
  if (
    instanceRoutingMode === "fixed" &&
    repositoryRouting.provider !== undefined &&
    repositoryRouting.provider !== instanceRoutingProvider
  ) {
    throw new GromConfigError(["/engine/routing/provider repository cannot change fixed provider"]);
  }
  if (
    repositoryFallback.provider !== undefined &&
    repositoryFallback.provider !== instanceFallbackProvider
  ) {
    throw new GromConfigError(["/engine/fallback/provider repository cannot change instance"]);
  }
  const instanceOutput = record(instanceRecord.output);
  const repositoryOutput = record(repositoryRecord.output);
  const instanceAcknowledgement = String(
    instanceOutput.acknowledgementReaction ?? defaultGromConfig.output.acknowledgementReaction,
  );
  const repositoryAcknowledgement = String(
    repositoryOutput.acknowledgementReaction ?? instanceAcknowledgement,
  );
  const merged = {
    version: 1,
    engine: {
      routing: {
        mode: String(repositoryRouting.mode ?? instanceRoutingMode),
        provider: String(repositoryRouting.provider ?? instanceRoutingProvider),
        weights: {
          codex: Math.min(
            Number(
              record(instanceRouting.weights).codex ??
                defaultGromConfig.engine.routing.weights.codex,
            ),
            Number(record(repositoryRouting.weights).codex ?? Number.MAX_SAFE_INTEGER),
          ),
          claude: Math.min(
            Number(
              record(instanceRouting.weights).claude ??
                defaultGromConfig.engine.routing.weights.claude,
            ),
            Number(record(repositoryRouting.weights).claude ?? Number.MAX_SAFE_INTEGER),
          ),
        },
        // Stickiness belongs to the instance, which pays for the quota; the reviewed project can
        // only turn it off, as with fallback.
        sticky: {
          enabled:
            (record(instanceRouting.sticky).enabled ??
              defaultGromConfig.engine.routing.sticky.enabled) === true &&
            record(repositoryRouting.sticky).enabled !== false,
          rebindWhenUnavailable:
            (record(instanceRouting.sticky).rebindWhenUnavailable ??
              defaultGromConfig.engine.routing.sticky.rebindWhenUnavailable) === true &&
            record(repositoryRouting.sticky).rebindWhenUnavailable !== false,
        },
      },
      fallback: {
        enabled:
          (instanceFallback.enabled ?? defaultGromConfig.engine.fallback.enabled) === true &&
          repositoryFallback.enabled !== false,
        provider: instanceFallbackProvider,
        on: (
          (repositoryFallback.on ??
            instanceFallback.on ??
            defaultGromConfig.engine.fallback.on) as string[]
        ).filter((reason) =>
          ((instanceFallback.on ?? defaultGromConfig.engine.fallback.on) as string[]).includes(
            reason,
          ),
        ),
      },
      providers: resolvedProviders,
    },
    output: {
      ...defaultGromConfig.output,
      ...instanceOutput,
      ...repositoryOutput,
      acknowledgementReaction:
        instanceAcknowledgement === "none" || repositoryAcknowledgement === "none"
          ? "none"
          : "eyes",
    },
    review: {
      // Either side can disable the workflow; a repository cannot enable one the instance disabled.
      enabled: instanceReview.enabled !== false && repositoryReview.enabled !== false,
      // The instance owner decides whether to block merges; the repository cannot change this.
      failureCheckConclusion: (instanceReview.failureCheckConclusion ??
        defaultGromConfig.review
          .failureCheckConclusion) as GromConfig["review"]["failureCheckConclusion"],
      // Switching to APPROVE / REQUEST_CHANGES requires an explicit exact-base or instance policy.
      publicationMode: (repositoryReview.publicationMode ??
        instanceReview.publicationMode ??
        defaultGromConfig.review.publicationMode) as GromConfig["review"]["publicationMode"],
      sections: {
        status:
          instanceReviewSections.status !== false && repositoryReviewSections.status !== false,
        context:
          instanceReviewSections.context !== false && repositoryReviewSections.context !== false,
        delta: instanceReviewSections.delta !== false && repositoryReviewSections.delta !== false,
      },
      conversation: {
        includeIssueComments:
          instanceReviewConversation.includeIssueComments !== false &&
          repositoryReviewConversation.includeIssueComments !== false,
        includeReviewSummaries:
          instanceReviewConversation.includeReviewSummaries !== false &&
          repositoryReviewConversation.includeReviewSummaries !== false,
        includeReviewThreads:
          instanceReviewConversation.includeReviewThreads !== false &&
          repositoryReviewConversation.includeReviewThreads !== false,
        includeLinkedIssueComments:
          instanceReviewConversation.includeLinkedIssueComments !== false &&
          repositoryReviewConversation.includeLinkedIssueComments !== false,
      },
      feedback: {
        includePriorThreads:
          instanceReviewFeedback.includePriorThreads !== false &&
          repositoryReviewFeedback.includePriorThreads !== false,
      },
      budgets: {
        timeoutMs: Math.min(
          Number(instanceReviewBudgets.timeoutMs ?? defaultGromConfig.review.budgets.timeoutMs),
          Number(repositoryReviewBudgets.timeoutMs ?? Number.MAX_SAFE_INTEGER),
        ),
        maxWeightedTokens: resolveLimit(
          (instanceReviewBudgets.maxWeightedTokens ??
            defaultGromConfig.review.budgets.maxWeightedTokens) as number | "unlimited",
          repositoryReviewBudgets.maxWeightedTokens,
          "/review/budgets/maxWeightedTokens",
        ),
        maxOutputBytes: Math.min(
          Number(
            instanceReviewBudgets.maxOutputBytes ?? defaultGromConfig.review.budgets.maxOutputBytes,
          ),
          Number(repositoryReviewBudgets.maxOutputBytes ?? Number.MAX_SAFE_INTEGER),
        ),
      },
      // A repository can only lower the number of passes: the instance's compute is not its to spend.
      passes: Math.min(
        Number(instanceReview.passes ?? defaultGromConfig.review.passes),
        Number(repositoryReview.passes ?? Number.MAX_SAFE_INTEGER),
      ),
    },
    instructions: {
      roots: [
        ...new Set([
          ...((instanceInstructions.roots ?? []) as string[]),
          ...((repositoryInstructions.roots ?? []) as string[]),
        ]),
      ],
    },
    admission: {
      ...defaultGromConfig.admission,
      ...instanceAdmission,
      ...repositoryAdmission,
      debounceMs: Math.max(
        Number(instanceAdmission.debounceMs ?? defaultGromConfig.admission.debounceMs),
        Number(repositoryAdmission.debounceMs ?? 0),
      ),
      reviewDebounceMs: Math.max(
        Number(
          instanceAdmission.reviewDebounceMs ??
            instanceAdmission.debounceMs ??
            defaultGromConfig.admission.reviewDebounceMs,
        ),
        Number(repositoryAdmission.reviewDebounceMs ?? repositoryAdmission.debounceMs ?? 0),
      ),
      triageDebounceMs: Math.max(
        Number(
          instanceAdmission.triageDebounceMs ??
            instanceAdmission.debounceMs ??
            defaultGromConfig.admission.triageDebounceMs,
        ),
        Number(repositoryAdmission.triageDebounceMs ?? repositoryAdmission.debounceMs ?? 0),
      ),
      maxDebounceMs: Math.max(
        Number(instanceAdmission.maxDebounceMs ?? defaultGromConfig.admission.maxDebounceMs),
        Number(repositoryAdmission.maxDebounceMs ?? 0),
      ),
      manualSettleMs: Math.max(
        Number(instanceAdmission.manualSettleMs ?? defaultGromConfig.admission.manualSettleMs),
        Number(repositoryAdmission.manualSettleMs ?? 0),
      ),
      reviewTitleEdits:
        instanceAdmission.reviewTitleEdits === true ||
        repositoryAdmission.reviewTitleEdits === true,
      maxConcurrentRuns: Math.min(
        Number(
          instanceAdmission.maxConcurrentRuns ?? defaultGromConfig.admission.maxConcurrentRuns,
        ),
        Number(repositoryAdmission.maxConcurrentRuns ?? Number.MAX_SAFE_INTEGER),
      ),
      maxConcurrentRunsPerRepository: Math.min(
        Number(
          instanceAdmission.maxConcurrentRunsPerRepository ??
            defaultGromConfig.admission.maxConcurrentRunsPerRepository,
        ),
        Number(repositoryAdmission.maxConcurrentRunsPerRepository ?? Number.MAX_SAFE_INTEGER),
      ),
      maxModelAttempts: Math.min(
        Number(instanceAdmission.maxModelAttempts ?? defaultGromConfig.admission.maxModelAttempts),
        Number(repositoryAdmission.maxModelAttempts ?? Number.MAX_SAFE_INTEGER),
      ),
      maxRetryBackoffMs: Math.min(
        Number(
          instanceAdmission.maxRetryBackoffMs ?? defaultGromConfig.admission.maxRetryBackoffMs,
        ),
        Number(repositoryAdmission.maxRetryBackoffMs ?? Number.MAX_SAFE_INTEGER),
      ),
      // Command permission is granted by the instance operator; a repository cannot widen it.
      commandActors: uniqueCommandActors(
        (instanceAdmission.commandActors ?? defaultGromConfig.admission.commandActors) as string[],
      ),
      filters: [
        ...((instanceAdmission.filters ??
          defaultGromConfig.admission.filters) as AdmissionFilter[]),
        ...((repositoryAdmission.filters ?? []) as AdmissionFilter[]),
      ],
    },
    quota: {
      unreadable: {
        windowMs: Math.max(
          Number(instanceQuota.windowMs ?? defaultGromConfig.quota.unreadable.windowMs),
          Number(repositoryQuota.windowMs ?? 0),
        ),
        maxInvocationsPerRepository: resolveLimit(
          (instanceQuota.maxInvocationsPerRepository ??
            defaultGromConfig.quota.unreadable.maxInvocationsPerRepository) as number | "unlimited",
          repositoryQuota.maxInvocationsPerRepository,
          "/quota/unreadable/maxInvocationsPerRepository",
        ),
        maxInvocationsPerInstance: resolveLimit(
          (instanceQuota.maxInvocationsPerInstance ??
            defaultGromConfig.quota.unreadable.maxInvocationsPerInstance) as number | "unlimited",
          repositoryQuota.maxInvocationsPerInstance,
          "/quota/unreadable/maxInvocationsPerInstance",
        ),
      },
    },
    triage: {
      enabled: instanceTriage.enabled !== false && repositoryTriage.enabled !== false,
      budgets: {
        deep: {
          timeoutMs: Math.min(
            Number(
              instanceDeepBudgets.timeoutMs ?? defaultGromConfig.triage.budgets.deep.timeoutMs,
            ),
            Number(repositoryDeepBudgets.timeoutMs ?? Number.MAX_SAFE_INTEGER),
          ),
          maxWeightedTokens: resolveLimit(
            (instanceDeepBudgets.maxWeightedTokens ??
              defaultGromConfig.triage.budgets.deep.maxWeightedTokens) as number | "unlimited",
            repositoryDeepBudgets.maxWeightedTokens,
            "/triage/budgets/deep/maxWeightedTokens",
          ),
          maxOutputBytes: Math.min(
            Number(
              instanceDeepBudgets.maxOutputBytes ??
                defaultGromConfig.triage.budgets.deep.maxOutputBytes,
            ),
            Number(repositoryDeepBudgets.maxOutputBytes ?? Number.MAX_SAFE_INTEGER),
          ),
        },
      },
    },
    queue: resolveQueue(instanceRecord, repositoryRecord),
    sandbox: resolveSandbox(instanceRecord, repositoryRecord),
  } as unknown as GromConfig;
  assertResolvedConfigInvariants(merged);
  const config = freeze(structuredClone(merged));
  // Settings that equal their defaults stay out of the digest so that adding them does not change
  // the digest of configurations written before they existed.
  const { runtime: _defaultRuntime, ...claudeWithoutRuntime } = config.engine.providers.claude;
  const {
    queue: _defaultQueue,
    sandbox: _defaultSandbox,
    ...configWithoutOptionalDefaults
  } = config;
  const baseDigestTarget: Record<string, unknown> = {
    ...configWithoutOptionalDefaults,
    ...(isDefaultQueue(config.queue) ? {} : { queue: config.queue }),
    ...(isDefaultSandbox(config.sandbox) ? {} : { sandbox: config.sandbox }),
  };
  const digestTarget =
    config.engine.providers.claude.runtime === "agent_sdk"
      ? {
          ...baseDigestTarget,
          engine: {
            ...config.engine,
            providers: {
              ...config.engine.providers,
              claude: claudeWithoutRuntime,
            },
          },
        }
      : baseDigestTarget;
  return { config, digest: digestJson(digestTarget) };
}

export function loadInstanceConfig(
  environment: NodeJS.ProcessEnv = process.env,
): Partial<GromConfig> {
  const path = environment.GROM_CONFIG_PATH;
  return path === undefined ? { version: 1 } : parseGromConfig(readFileSync(path, "utf8"));
}

export function resolveOutputLanguage(
  language: GromConfig["output"]["language"],
  sourceText: string,
): "en" | "ru" {
  if (language !== "auto") return language;
  const cyrillic = sourceText.match(/[\p{Script=Cyrillic}]/gu)?.length ?? 0;
  const latin = sourceText.match(/[A-Za-z]/g)?.length ?? 0;
  return cyrillic > latin ? "ru" : "en";
}
