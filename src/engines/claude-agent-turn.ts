import { rmSync } from "node:fs";
import {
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
  readonly gatewayCaPath?: string;
  readonly model: string;
  readonly effort: "medium" | "high" | "xhigh";
  readonly forbiddenCredentialValues: readonly string[];
  readonly openSession?: typeof openAnalysisContainerSession;
  readonly now?: () => number;
}

const gatewayEnvironmentNames: readonly string[] = Object.freeze([
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_CUSTOM_HEADERS",
  "ANTHROPIC_AUTH_TOKEN",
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

const apiKeyEnvironmentNames: readonly string[] = Object.freeze(["ANTHROPIC_API_KEY"]);

const apiKeyPassthroughNames: readonly string[] = Object.freeze([
  ...apiKeyEnvironmentNames,
  ...providerProxyEnvironmentNames,
]);

export type ClaudeCredentialMode = "subscription" | "gateway" | "api_key";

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
): ClaudeProviderAccess {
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
    return Object.freeze({
      credentialMode: "claude_gateway",
      passthroughNames: gatewayPassthroughNames,
      requiredEnvironmentNames: gatewayEnvironmentNames,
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
    "reasoningTokens",
  ] as const;
  if (fields.some((field) => !Number.isSafeInteger(usage[field]) || Number(usage[field]) < 0)) {
    return null;
  }
  return {
    inputTokens: Number(usage.inputTokens),
    cachedInputTokens: Number(usage.cachedInputTokens),
    cacheWriteInputTokens: Number(usage.cacheWriteInputTokens),
    outputTokens: Number(usage.outputTokens),
    reasoningTokens: Number(usage.reasoningTokens),
  };
}

function containerDiagnostics(outcome: string, exitCode: number | null, stderr: string): string {
  return (
    `Claude review container ended as ${outcome}; ` +
    `exit_code=${String(exitCode)}; stderr_bytes=${String(Buffer.byteLength(stderr))}; ` +
    `stderr_digest=${digestJson(stderr)}`
  );
}

export class ClaudeTurnDriver implements AgenticTurnDriver {
  readonly cacheSemantics = "claude" as const;
  readonly #options: ClaudeAgentTurnOptions;
  readonly #openSession: typeof openAnalysisContainerSession;
  readonly #now: () => number;
  readonly #access: ClaudeProviderAccess;

  constructor(options: ClaudeAgentTurnOptions) {
    this.#options = options;
    this.#openSession = options.openSession ?? openAnalysisContainerSession;
    this.#now = options.now ?? Date.now;
    this.#access = claudeProviderAccess(
      options.credential ?? "api_key",
      options.claudeHomePath,
      options.gatewayCaPath,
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
    const sessionRequest: AnalysisContainerSessionRequest = {
      image: this.#options.providerImage,
      snapshotPath: providerSnapshot,
      command: ["node", "/opt/grom/dist/engines/claude-review-entry.js"],
      environmentSource: { ...process.env, [stopHookBlockCapEnvironment]: "0" },
      allowedEnvironmentNames: [...this.#access.passthroughNames, stopHookBlockCapEnvironment],
      forbiddenCredentialValues: this.#options.forbiddenCredentialValues,
      timeoutMs: input.budgets.deadlineAtMs - this.#now(),
      maxOutputBytes: Math.max(4 * 1024 * 1024, input.budgets.maxOutputBytes * 4),
      maxInputBytes: 16 * 1024 * 1024,
      signal: input.signal,
      providerControlPlane: this.#access.controlPlane,
    };
    const session = this.#openSession(sessionRequest);
    const trace: CodexDynamicToolTrace[] = [];
    let terminal: Record<string, unknown> | undefined;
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
          review_completion_authorized: input.canCompleteReview(),
        }),
      );
      for await (const line of session.lines) {
        if (line.trim().length === 0) continue;
        const message = record(JSON.parse(line), "claude session message");
        if (message.type === "terminal") {
          terminal = message;
          break;
        }
        if (message.type === "hosted_web_event") {
          const callId = String(message.id ?? "");
          const tool = message.tool;
          if (
            callId.length === 0 ||
            (tool !== "web_search" && tool !== "web_open" && tool !== "web_unsupported") ||
            (message.success !== true && message.success !== false)
          ) {
            throw new Error("Claude hosted web event is invalid");
          }
          const argumentsValue = (message.arguments ?? null) as JsonValue;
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
            success: result.success,
            review_completion_authorized: input.canCompleteReview(),
          }),
        );
      }
    } finally {
      session.stop();
    }
    const completion = await session.completion;
    if (completion.outcome !== "completed") {
      throw new Error(
        containerDiagnostics(completion.outcome, completion.exitCode, completion.stderr),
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
    return Object.freeze({
      rawOutput: (terminal.rawOutput ?? null) as JsonValue,
      toolTrace: Object.freeze(trace),
      usage: completed,
    });
  }
}
