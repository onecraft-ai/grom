import { rmSync } from "node:fs";
import Ajv2020Module, { type ValidateFunction } from "ajv/dist/2020.js";
import {
  AnalysisContainerNotStartedError,
  type AnalysisContainerResources,
  type AnalysisContainerResult,
  type AnalysisContainerSession,
  type AnalysisContainerSessionRequest,
  openAnalysisContainerSession,
} from "../analysis-container.js";
import { createAnalysisSnapshotDirectory } from "../runtime-paths.js";
import {
  type AgenticTurnDriver,
  type AgenticTurnResult,
  measuredAgenticUsage,
} from "./agentic-review-runner.js";
import type { CodexDynamicToolTrace } from "./codex-app-server-client.js";
import {
  type EngineEffort,
  digestJson,
  EngineExecutionError,
  isEngineFailureCode,
  type JsonValue,
} from "./contract.js";

const stopHookBlockCapEnvironment = "CLAUDE_CODE_STOP_HOOK_BLOCK_CAP";

interface ClaudeAgentTurnOptions {
  readonly providerImage: string;
  readonly claudeHomePath?: string;
  readonly credential?: ClaudeCredentialMode;
  readonly runtime?: ClaudeRuntimeMode;
  readonly gatewayCaPath?: string;
  readonly model: string;
  readonly effort: EngineEffort;
  readonly forbiddenCredentialValues: readonly string[];
  readonly sandboxResources?: AnalysisContainerResources;
  readonly localOwnerPid?: number;
  readonly openSession?: typeof openAnalysisContainerSession;
  readonly now?: () => number;
}

// The Messages client reads only these three; the other two names configure the Claude Code CLI.
const messagesGatewayEnvironmentNames: readonly string[] = Object.freeze([
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_CUSTOM_HEADERS",
  "ANTHROPIC_AUTH_TOKEN",
]);

const gatewayEnvironmentNames: readonly string[] = Object.freeze([
  ...messagesGatewayEnvironmentNames,
  "CLAUDE_CODE_OAUTH_TOKEN",
  "_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL",
]);

const providerProxyEnvironmentNames: readonly string[] = Object.freeze([
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "https_proxy",
  "http_proxy",
  "NODE_USE_ENV_PROXY",
]);

const gatewayPassthroughNames: readonly string[] = Object.freeze([
  ...gatewayEnvironmentNames,
  ...providerProxyEnvironmentNames,
]);

const messagesGatewayPassthroughNames: readonly string[] = Object.freeze([
  ...messagesGatewayEnvironmentNames,
  ...providerProxyEnvironmentNames,
]);

const apiKeyEnvironmentNames: readonly string[] = Object.freeze(["ANTHROPIC_API_KEY"]);

const apiKeyPassthroughNames: readonly string[] = Object.freeze([
  ...apiKeyEnvironmentNames,
  ...providerProxyEnvironmentNames,
]);

export type ClaudeCredentialMode = "subscription" | "gateway" | "api_key";

export type ClaudeRuntimeMode = "agent_sdk" | "messages_api";

export interface ClaudeProviderAccess {
  readonly credentialMode: string;
  readonly passthroughNames: readonly string[];
  readonly requiredEnvironmentNames: readonly string[];
  readonly controlPlane: NonNullable<AnalysisContainerSessionRequest["providerControlPlane"]>;
}

// An omitted credential is the API key: the subscription home is required and mounted only when
// the subscription is named explicitly.
export function claudeProviderAccess(
  credential: ClaudeCredentialMode | undefined,
  claudeHomePath: string | undefined,
  gatewayCaPath?: string,
  runtime: ClaudeRuntimeMode = "agent_sdk",
): ClaudeProviderAccess {
  if (runtime === "messages_api" && credential === "subscription") {
    throw new Error("Claude messages_api runtime does not support the subscription credential");
  }
  if (credential === "subscription") {
    if (claudeHomePath === undefined) {
      throw new Error("Claude subscription mode requires a credential directory");
    }
    return Object.freeze({
      credentialMode: "claude_subscription_oauth",
      passthroughNames: Object.freeze([]),
      requiredEnvironmentNames: Object.freeze(["CLAUDE_CONFIG_DIR"]),
      controlPlane: { kind: "claude" as const, credentialDirectory: claudeHomePath },
    });
  }
  if (credential === "gateway") {
    const messages = runtime === "messages_api";
    return Object.freeze({
      credentialMode: "claude_gateway",
      passthroughNames: messages ? messagesGatewayPassthroughNames : gatewayPassthroughNames,
      requiredEnvironmentNames: messages
        ? messagesGatewayEnvironmentNames
        : gatewayEnvironmentNames,
      controlPlane: {
        kind: "claude_gateway" as const,
        ...(gatewayCaPath === undefined ? {} : { caCertificatePath: gatewayCaPath }),
      },
    });
  }
  return Object.freeze({
    credentialMode: "claude_api_key",
    passthroughNames: apiKeyPassthroughNames,
    requiredEnvironmentNames: apiKeyEnvironmentNames,
    controlPlane: { kind: "claude_api_key" as const },
  });
}

function record(value: unknown, what: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${what} must be a JSON object`);
  }
  return value as Record<string, unknown>;
}

function completedUsage(value: unknown): AgenticTurnResult["usage"] | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const usage = value as Record<string, unknown>;
  const fields = [
    "inputTokens",
    "cachedInputTokens",
    "cacheWriteInputTokens",
    "outputTokens",
  ] as const;
  if (fields.some((field) => !Number.isSafeInteger(usage[field]) || Number(usage[field]) < 0)) {
    return null;
  }
  if (
    usage.reasoningTokens !== undefined &&
    (!Number.isSafeInteger(usage.reasoningTokens) || Number(usage.reasoningTokens) < 0)
  ) {
    return null;
  }
  return {
    inputTokens: Number(usage.inputTokens),
    cachedInputTokens: Number(usage.cachedInputTokens),
    cacheWriteInputTokens: Number(usage.cacheWriteInputTokens),
    outputTokens: Number(usage.outputTokens),
    ...(usage.reasoningTokens === undefined
      ? {}
      : { reasoningTokens: Number(usage.reasoningTokens) }),
  };
}

function containerDiagnostics(
  outcome: string,
  exitCode: number | null,
  stderr: string,
  oomKilled = false,
): string {
  return (
    `Claude review container ended as ${outcome}; ` +
    `exit_code=${String(exitCode)}; ${oomKilled ? "oom_killed=true; " : ""}` +
    `stderr_bytes=${String(Buffer.byteLength(stderr))}; ` +
    `stderr_digest=${digestJson(stderr)}`
  );
}

type MeasuredClaudeUsage = NonNullable<ReturnType<typeof completedUsage>>;

function hasNonZeroTokens(usage: MeasuredClaudeUsage): boolean {
  return (
    usage.inputTokens > 0 ||
    usage.cachedInputTokens > 0 ||
    usage.cacheWriteInputTokens > 0 ||
    usage.outputTokens > 0 ||
    (usage.reasoningTokens ?? 0) > 0
  );
}

// The request line is already out when the container stops, so an unknown share of inference may
// have run: an interrupted Messages turn stays unmeasured unless prior responses measured every
// dispatched request, and never reports zero so retry cannot re-run inference.
function messagesInterruption(
  completion: AnalysisContainerResult | undefined,
  toolCalls = 0,
  usage: MeasuredClaudeUsage | undefined = undefined,
  requestInFlight = false,
): EngineExecutionError | undefined {
  if (completion?.outcome !== "timed_out" && completion?.outcome !== "cancelled") return undefined;
  const timedOut = completion.outcome === "timed_out";
  const fullMeasured = !requestInFlight && usage !== undefined && hasNonZeroTokens(usage);
  const partialSuffix =
    requestInFlight && usage !== undefined
      ? `; partial_measured_input_tokens=${String(usage.inputTokens)}; partial_measured_output_tokens=${String(usage.outputTokens)}`
      : "";
  return new EngineExecutionError(
    timedOut ? "Claude review turn deadline elapsed" : "Claude review turn was cancelled",
    timedOut ? "timeout" : "cancelled",
    null,
    `${containerDiagnostics(completion.outcome, completion.exitCode, completion.stderr, completion.oomKilled === true)}${partialSuffix}`,
    fullMeasured ? measuredAgenticUsage(usage, toolCalls, "claude") : null,
  );
}

const outputValidators = new WeakMap<object, ValidateFunction>();

// The agent_sdk channel enforces the schema inside the provider; the Messages runner receives the
// terminal object as plain tool input, so the coordinator checks it before assembly. One validator
// per schema object, each in its own Ajv instance so schemas sharing an $id never collide.
function outputValidator(schema: JsonValue): ValidateFunction {
  const key = record(schema, "Claude output schema");
  const cached = outputValidators.get(key);
  if (cached !== undefined) return cached;
  const validate = new Ajv2020Module.default({ allErrors: true, strict: true }).compile(key);
  outputValidators.set(key, validate);
  return validate;
}

function messagesTimeoutReserveMs(timeoutMs: number): number {
  // Leave a short margin before the outer review deadline so the runner can flush its terminal
  // diagnostic and any pending web_unsupported events before the coordinator aborts the turn.
  if (timeoutMs <= 1) return 0;
  return Math.min(2_000, Math.floor(timeoutMs / 4));
}

export class ClaudeTurnDriver implements AgenticTurnDriver {
  readonly cacheSemantics = "claude" as const;
  readonly #options: ClaudeAgentTurnOptions;
  readonly #openSession: typeof openAnalysisContainerSession;
  readonly #now: () => number;
  readonly #access: ClaudeProviderAccess;
  readonly #credential: ClaudeCredentialMode;
  readonly #runtime: ClaudeRuntimeMode;

  constructor(options: ClaudeAgentTurnOptions) {
    this.#options = options;
    this.#openSession = options.openSession ?? openAnalysisContainerSession;
    this.#now = options.now ?? Date.now;
    this.#credential = options.credential ?? "api_key";
    this.#runtime = options.runtime ?? "agent_sdk";
    this.#access = claudeProviderAccess(
      this.#credential,
      options.claudeHomePath,
      options.gatewayCaPath,
      this.#runtime,
    );
  }

  async runTurn(input: Parameters<AgenticTurnDriver["runTurn"]>[0]): Promise<AgenticTurnResult> {
    const providerSnapshot = createAnalysisSnapshotDirectory("grom-claude-control-");
    try {
      return await this.#turn(input, providerSnapshot);
    } finally {
      rmSync(providerSnapshot, { recursive: true, force: true });
    }
  }

  async #turn(
    input: Parameters<AgenticTurnDriver["runTurn"]>[0],
    providerSnapshot: string,
  ): Promise<AgenticTurnResult> {
    const messages = this.#runtime === "messages_api";
    const validateOutput = messages ? outputValidator(input.outputSchema) : undefined;
    const timeoutMs = input.budgets.deadlineAtMs - this.#now();
    const runtimeSession: Pick<
      AnalysisContainerSessionRequest,
      "command" | "environmentSource" | "allowedEnvironmentNames"
    > = messages
      ? {
          command: [
            "node",
            "--use-env-proxy",
            "/opt/grom/dist/engines/claude-messages-entry.js",
            this.#credential,
          ],
          environmentSource: process.env,
          allowedEnvironmentNames: [...this.#access.passthroughNames],
        }
      : {
          command: ["node", "/opt/grom/dist/engines/claude-review-entry.js"],
          environmentSource: { ...process.env, [stopHookBlockCapEnvironment]: "0" },
          allowedEnvironmentNames: [...this.#access.passthroughNames, stopHookBlockCapEnvironment],
        };
    const sessionRequest: AnalysisContainerSessionRequest = {
      image: this.#options.providerImage,
      snapshotPath: providerSnapshot,
      ...runtimeSession,
      forbiddenCredentialValues: this.#options.forbiddenCredentialValues,
      timeoutMs,
      maxOutputBytes: Math.max(4 * 1024 * 1024, input.budgets.maxOutputBytes * 4),
      maxInputBytes: 16 * 1024 * 1024,
      ...(input.tools.some(({ name }) => name === "artifact_view")
        ? { disableContainerLogging: true }
        : {}),
      ...(this.#options.sandboxResources === undefined
        ? {}
        : { resources: this.#options.sandboxResources }),
      ...(this.#options.localOwnerPid === undefined
        ? {}
        : { localOwnerPid: this.#options.localOwnerPid }),
      signal: input.signal,
      providerControlPlane: this.#access.controlPlane,
    };
    let session: AnalysisContainerSession;
    try {
      session = this.#openSession(sessionRequest);
    } catch (error) {
      if (
        messages &&
        error instanceof AnalysisContainerNotStartedError &&
        error.reason === "image_missing"
      ) {
        throw new EngineExecutionError(
          "Claude container image is missing",
          "provider_unavailable",
          null,
          error.message,
          measuredAgenticUsage(
            {
              inputTokens: 0,
              cachedInputTokens: 0,
              cacheWriteInputTokens: 0,
              outputTokens: 0,
              reasoningTokens: 0,
            },
            0,
            "claude",
          ),
        );
      }
      throw error;
    }
    const afterOpenMs = this.#now();
    const requestDeadlineAtMs = input.budgets.deadlineAtMs - messagesTimeoutReserveMs(timeoutMs);
    const requestTimeoutMs = Math.max(1, requestDeadlineAtMs - afterOpenMs);
    const trace: CodexDynamicToolTrace[] = [];
    const hostedWebChunks = new Map<string, string[]>();
    let hostedWebOrdinal = 0;
    let terminal: Record<string, unknown> | undefined;
    let latestUsage: MeasuredClaudeUsage | undefined;
    let requestInFlight = false;
    try {
      session.send(
        JSON.stringify({
          type: "request",
          prompt: input.prompt,
          baseInstructions: input.baseInstructions,
          model: this.#options.model,
          effort: this.#options.effort,
          outputSchema: input.outputSchema,
          tools: input.tools,
          ...(input.disableHostedWeb === true ? { disableHostedWeb: true } : {}),
          review_completion_authorized: input.canCompleteReview(),
          ...(messages
            ? {
                requestTimeoutMs,
                requestDeadlineAtMs,
              }
            : {}),
        }),
      );
      for await (const line of session.lines) {
        if (line.trim().length === 0) continue;
        const message = record(JSON.parse(line), "claude session message");
        if (message.type === "terminal") {
          terminal = message;
          break;
        }
        if (message.type === "request_dispatched") {
          requestInFlight = true;
          continue;
        }
        if (message.type === "usage_update") {
          const parsed = completedUsage(message.usage);
          if (parsed !== null) {
            latestUsage = parsed;
            requestInFlight = false;
          }
          continue;
        }
        if (message.type === "hosted_web_chunk") {
          const callId = String(message.id ?? "");
          const index = message.index;
          const total = message.total;
          const chunk = message.chunk;
          if (
            callId.length === 0 ||
            typeof index !== "number" ||
            !Number.isSafeInteger(index) ||
            index < 0 ||
            typeof total !== "number" ||
            !Number.isSafeInteger(total) ||
            total < 1 ||
            index >= total ||
            typeof chunk !== "string"
          ) {
            throw new Error("Claude hosted web chunk is invalid");
          }
          const parts = hostedWebChunks.get(callId) ?? [];
          parts[index] = chunk;
          hostedWebChunks.set(callId, parts);
          continue;
        }
        if (message.type === "hosted_web_event") {
          const providerEventId = String(message.id ?? "");
          const tool = message.tool;
          if (
            providerEventId.length === 0 ||
            (tool !== "web_search" && tool !== "web_open" && tool !== "web_unsupported") ||
            (message.success !== true && message.success !== false)
          ) {
            throw new Error("Claude hosted web event is invalid");
          }
          let argumentsValue = (message.arguments ?? null) as JsonValue;
          if (message.chunked === true) {
            const parts = hostedWebChunks.get(providerEventId);
            hostedWebChunks.delete(providerEventId);
            if (parts === undefined || parts.some((part) => typeof part !== "string")) {
              throw new Error("Claude hosted web event chunks are incomplete");
            }
            argumentsValue = JSON.parse(parts.join("")) as JsonValue;
          }
          hostedWebOrdinal += 1;
          const callId = `hosted-web:${String(hostedWebOrdinal)}`;
          const startedAtMs = this.#now();
          if (tool === "web_unsupported") {
            // An unsupported signal never passes through observeHostedWeb (the only path to a
            // trusted observation), so it never becomes evidence.
            const content =
              "GROM received a hosted web signal whose shape it could not parse; the signal was not observed and produced no evidence.";
            trace.push({
              ordinal: trace.length + 1,
              callId,
              tool,
              arguments: argumentsValue,
              responseDigest: digestJson(content),
              success: false,
            });
            await input.onToolResult?.({
              ordinal: trace.length,
              callId,
              tool,
              arguments: argumentsValue,
              result: { content, success: false },
              startedAtMs,
              finishedAtMs: this.#now(),
            });
            continue;
          }
          const result = await input.observeHostedWeb({
            callId,
            tool,
            arguments: argumentsValue,
            success: message.success,
          });
          const finishedAtMs = this.#now();
          trace.push({
            ordinal: trace.length + 1,
            callId,
            tool,
            arguments: argumentsValue,
            responseDigest: digestJson(result.content),
            success: result.success,
            ...(result.observation === undefined ? {} : { observation: result.observation }),
          });
          await input.onToolResult?.({
            ordinal: trace.length,
            callId,
            tool,
            arguments: argumentsValue,
            result,
            startedAtMs,
            finishedAtMs,
          });
          continue;
        }
        if (message.type !== "tool_call") continue;
        const callId = String(message.id);
        const tool = String(message.tool);
        const argumentsValue = (message.arguments ?? null) as JsonValue;
        const startedAtMs = this.#now();
        const result = await input.executeTool({ callId, tool, arguments: argumentsValue });
        const finishedAtMs = this.#now();
        trace.push({
          ordinal: trace.length + 1,
          callId,
          tool,
          arguments: argumentsValue,
          responseDigest: digestJson(result.content),
          success: result.success,
          ...(result.observation === undefined ? {} : { observation: result.observation }),
        });
        await input.onToolResult?.({
          ordinal: trace.length,
          callId,
          tool,
          arguments: argumentsValue,
          result,
          startedAtMs,
          finishedAtMs,
        });
        session.send(
          JSON.stringify({
            type: "tool_result",
            id: callId,
            content: result.content,
            ...(result.image === undefined ? {} : { image: result.image }),
            success: result.success,
            review_completion_authorized: input.canCompleteReview(),
          }),
        );
      }
    } catch (error) {
      // A deadline or cancellation kills the container mid-loop; the loop then fails on a closed
      // session, so the container's own outcome names the cause.
      if (messages && !(error instanceof EngineExecutionError)) {
        session.stop();
        const interruption = messagesInterruption(
          await session.completion.catch(() => undefined),
          trace.length,
          latestUsage,
          requestInFlight,
        );
        if (interruption !== undefined) throw interruption;
      }
      throw error;
    } finally {
      session.stop();
    }
    const completion = await session.completion;
    if (completion.outcome !== "completed") {
      const interruption = messages
        ? messagesInterruption(completion, trace.length, latestUsage, requestInFlight)
        : undefined;
      if (interruption !== undefined) throw interruption;
      throw new Error(
        containerDiagnostics(
          completion.outcome,
          completion.exitCode,
          completion.stderr,
          completion.oomKilled === true,
        ),
      );
    }
    if (terminal === undefined) throw new Error("Claude review container returned no terminal");
    if (terminal.outcome !== "completed") {
      const failureCode = isEngineFailureCode(terminal.failureCode)
        ? terminal.failureCode
        : "process_failed";
      const usage = completedUsage(terminal.usage);
      throw new EngineExecutionError(
        `Claude review turn failed: ${failureCode}`,
        failureCode,
        null,
        `outcome=${String(terminal.outcome)}; ` +
          `failure_code=${String(terminal.failureCode ?? "unknown")}; ` +
          `diagnostic=${String(terminal.diagnostic ?? "absent")}`,
        usage === null ? null : measuredAgenticUsage(usage, trace.length, "claude"),
      );
    }
    const completed = completedUsage(terminal.usage);
    if (completed === null) {
      throw new EngineExecutionError(
        "Claude completed without full measured usage",
        "invalid_output",
      );
    }
    const rawOutput = (terminal.rawOutput ?? null) as JsonValue;
    if (validateOutput !== undefined && !validateOutput(rawOutput)) {
      // Instance paths and keywords locate the violation without echoing model-authored values.
      throw new EngineExecutionError(
        "Claude output does not match the requested schema",
        "invalid_output",
        null,
        `schema_violations=${(validateOutput.errors ?? [])
          .map(({ instancePath, keyword }) => `${instancePath || "/"}:${keyword}`)
          .join(",")}`,
        measuredAgenticUsage(completed, trace.length, "claude"),
      );
    }
    return Object.freeze({
      rawOutput,
      toolTrace: Object.freeze(trace),
      usage: completed,
    });
  }
}
