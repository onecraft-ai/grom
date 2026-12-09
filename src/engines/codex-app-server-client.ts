import { GROM_VERSION } from "../version.js";
import {
  digestJson,
  type EngineEffort,
  type EngineFailureCode,
  type JsonValue,
  type PngToolImage,
} from "./contract.js";

export interface CodexAppServerTransport {
  readonly messages: AsyncIterable<unknown>;
  send(message: JsonValue): void;
  stop(): void;
}

export interface CodexDynamicToolSpec {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JsonValue;
}

export interface CodexDynamicToolResult {
  readonly content: string;
  readonly image?: PngToolImage;
  readonly success: boolean;
  readonly observation?: JsonValue;
  readonly completionEvidenceIdentity?: string;
}

export interface CodexDynamicToolTrace {
  readonly ordinal: number;
  readonly callId: string;
  readonly tool: string;
  readonly arguments: JsonValue;
  readonly responseDigest: string;
  readonly success: boolean;
  readonly observation?: JsonValue;
}

export interface CodexAppServerTurnResult {
  readonly rawOutput: JsonValue;
  readonly toolTrace: readonly CodexDynamicToolTrace[];
  readonly usage: {
    readonly inputTokens: number;
    readonly cachedInputTokens: number;
    readonly cacheWriteInputTokens: number;
    readonly outputTokens: number;
    readonly reasoningTokens: number;
  };
}

const noInferenceUsage: CodexAppServerTurnResult["usage"] = Object.freeze({
  inputTokens: 0,
  cachedInputTokens: 0,
  cacheWriteInputTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
});

export class CodexAppServerProtocolError extends Error {
  readonly failureCode: EngineFailureCode;
  readonly usage: CodexAppServerTurnResult["usage"] | null;
  readonly toolCalls: number;

  constructor(
    message: string,
    failureCode: EngineFailureCode = "process_failed",
    usage: CodexAppServerTurnResult["usage"] | null = null,
    toolCalls = 0,
  ) {
    super(message);
    this.name = "CodexAppServerProtocolError";
    this.failureCode = failureCode;
    this.usage = usage;
    this.toolCalls = toolCalls;
  }
}

function responseFailureStatus(value: unknown): number | null {
  if (value === null || Array.isArray(value) || typeof value !== "object") return null;
  const info = (value as Record<string, unknown>).responseTooManyFailedAttempts;
  if (info === null || Array.isArray(info) || typeof info !== "object") return null;
  const status = (info as Record<string, unknown>).httpStatusCode;
  return typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599
    ? status
    : null;
}

function terminalFailureCode(value: unknown): EngineFailureCode {
  if (value === null || Array.isArray(value) || typeof value !== "object") {
    return "process_failed";
  }
  const error = value as Record<string, unknown>;
  const status = responseFailureStatus(error.codexErrorInfo);
  if (status === 429) return "rate_limited";
  if (status !== null && (status === 408 || status === 425 || status >= 500)) {
    return "transient_capacity";
  }
  if (status === 401 || status === 403) return "provider_unavailable";
  return "process_failed";
}

function safeFailureDetail(value: unknown): string {
  return (value instanceof Error ? value.message : String(value))
    .replaceAll(/[A-Za-z0-9_=-]{40,}/gu, "[opaque]")
    .replaceAll(/\s+/gu, " ")
    .slice(0, 160);
}

async function activeTurnOperation<T>(phase: string, operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    throw new CodexAppServerProtocolError(`${phase} failed: ${safeFailureDetail(error)}`);
  }
}

function record(value: unknown, name: string): Record<string, unknown> {
  if (value === null || Array.isArray(value) || typeof value !== "object") {
    throw new CodexAppServerProtocolError(`${name} must be an object`);
  }
  return value as Record<string, unknown>;
}

function string(value: unknown, name: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new CodexAppServerProtocolError(`${name} must be a non-empty string`);
  }
  return value;
}

function integer(value: unknown, name: string): number {
  if (!Number.isSafeInteger(value) || Number(value) < 0) {
    throw new CodexAppServerProtocolError(`${name} must be a non-negative integer`);
  }
  return Number(value);
}

function json(value: unknown, name: string): JsonValue {
  try {
    const clone = structuredClone(value);
    JSON.stringify(clone);
    return clone as JsonValue;
  } catch {
    throw new CodexAppServerProtocolError(`${name} must be JSON`);
  }
}

function responseId(value: unknown): string | number | null {
  return typeof value === "string" || typeof value === "number" ? value : null;
}

function finalAgentText(turn: Record<string, unknown>, observed: readonly string[]): string {
  const items = Array.isArray(turn.items) ? turn.items : [];
  const texts = items
    .map((item) => record(item, "turn item"))
    .filter((item) => item.type === "agentMessage")
    .map((item) => string(item.text, "agent message"));
  const text = texts.at(-1) ?? observed.at(-1);
  if (text === undefined) throw new CodexAppServerProtocolError("turn has no final agent message");
  return text;
}

function parseOutput(text: string): JsonValue {
  try {
    return json(JSON.parse(text), "final agent output");
  } catch (error) {
    if (error instanceof CodexAppServerProtocolError) throw error;
    throw new CodexAppServerProtocolError("final agent output must be JSON");
  }
}

export async function runCodexAppServerTurn(input: {
  readonly transport: CodexAppServerTransport;
  readonly model: string;
  readonly cwd: string;
  readonly baseInstructions: string;
  readonly prompt: string;
  readonly outputSchema: JsonValue;
  readonly tools: readonly CodexDynamicToolSpec[];
  readonly disableHostedWeb?: boolean;
  readonly effort: EngineEffort;
  readonly signal: AbortSignal;
  readonly executeTool: (input: {
    readonly callId: string;
    readonly tool: string;
    readonly arguments: JsonValue;
  }) => Promise<CodexDynamicToolResult>;
  readonly observeHostedWeb: (input: {
    readonly callId: string;
    readonly tool: "web_search" | "web_open";
    readonly arguments: JsonValue;
    readonly success: boolean;
  }) => Promise<CodexDynamicToolResult>;
  readonly onToolResult?: (input: {
    readonly ordinal: number;
    readonly callId: string;
    readonly tool: string;
    readonly arguments: JsonValue;
    readonly result: CodexDynamicToolResult;
    readonly startedAtMs: number;
    readonly finishedAtMs: number;
  }) => Promise<void>;
  readonly now?: () => number;
}): Promise<CodexAppServerTurnResult> {
  const toolNames = new Set(input.tools.map(({ name }) => name));
  if (toolNames.size !== input.tools.length) {
    throw new CodexAppServerProtocolError("dynamic tool names must be unique");
  }
  const trace: CodexDynamicToolTrace[] = [];
  const agentMessages: string[] = [];
  let threadId: string | null = null;
  let turnId: string | null = null;
  let phase: "initialize" | "models" | "thread" | "turn" | "running" = "initialize";
  const modelCursors = new Set<string>();
  let lastOpenedUrl: string | null = null;
  let usage: CodexAppServerTurnResult["usage"] | null = null;
  let completed: CodexAppServerTurnResult | null = null;
  const abort = (): void => input.transport.stop();
  input.signal.addEventListener("abort", abort, { once: true });
  input.transport.send({
    id: 1,
    method: "initialize",
    params: {
      clientInfo: { name: "grom", title: "GROM", version: GROM_VERSION },
      capabilities: { experimentalApi: true, requestAttestation: false },
    },
  });
  try {
    for await (const rawMessage of input.transport.messages) {
      if (input.signal.aborted) throw new CodexAppServerProtocolError("turn was cancelled");
      const message = record(rawMessage, "app-server message");
      if (message.id === 1 && phase === "initialize") {
        if (message.error !== undefined) {
          throw new CodexAppServerProtocolError("app-server initialize failed");
        }
        input.transport.send({ method: "initialized" });
        phase = "models";
        input.transport.send({ id: 4, method: "model/list", params: { includeHidden: true } });
        continue;
      }
      if (message.id === 4 && phase === "models") {
        const catalog = record(message.result, "model/list result");
        if (!Array.isArray(catalog.data)) {
          throw new CodexAppServerProtocolError("app-server model catalog has no data");
        }
        const model = catalog.data
          .map((item) => record(item, "model/list entry"))
          .find((item) => item.model === input.model);
        if (model === undefined && catalog.nextCursor !== null) {
          const cursor = string(catalog.nextCursor, "model/list cursor");
          if (modelCursors.has(cursor)) {
            throw new CodexAppServerProtocolError("app-server model catalog cursor was reused");
          }
          modelCursors.add(cursor);
          input.transport.send({
            id: 4,
            method: "model/list",
            params: { includeHidden: true, cursor },
          });
          continue;
        }
        const efforts = model?.supportedReasoningEfforts;
        if (model !== undefined && !Array.isArray(efforts)) {
          throw new CodexAppServerProtocolError("app-server model catalog has no effort levels");
        }
        if (
          model !== undefined &&
          (!Array.isArray(efforts) ||
            !efforts.some(
              (item) => record(item, "model/list effort").reasoningEffort === input.effort,
            ))
        ) {
          throw new CodexAppServerProtocolError(
            `Codex catalog does not advertise effort=${input.effort} for model ${input.model}`,
            "unsupported_contract",
            noInferenceUsage,
          );
        }
        phase = "thread";
        input.transport.send({
          id: 2,
          method: "thread/start",
          params: {
            model: input.model,
            cwd: input.cwd,
            config: { web_search: input.disableHostedWeb === true ? "disabled" : "live" },
            approvalPolicy: "never",
            permissions: "grom-provider-control-plane",
            ephemeral: true,
            baseInstructions: input.baseInstructions,
            dynamicTools: input.tools.map((tool) => ({
              type: "function",
              name: tool.name,
              description: tool.description,
              inputSchema: tool.inputSchema,
            })),
          },
        });
        continue;
      }
      if (message.id === 2 && phase === "thread") {
        const result = record(message.result, "thread/start result");
        threadId = string(record(result.thread, "thread").id, "thread id");
        phase = "turn";
        input.transport.send({
          id: 3,
          method: "turn/start",
          params: {
            threadId,
            input: [{ type: "text", text: input.prompt }],
            effort: input.effort,
            summary: "none",
            outputSchema: input.outputSchema,
          },
        });
        continue;
      }
      if (message.id === 3 && phase === "turn") {
        const result = record(message.result, "turn/start result");
        turnId = string(record(result.turn, "turn").id, "turn id");
        phase = "running";
        continue;
      }
      if (message.method === "item/tool/call") {
        if (responseId(message.id) === null) {
          throw new CodexAppServerProtocolError("dynamic tool call has no response id");
        }
        if (phase !== "running" || turnId === null) {
          throw new CodexAppServerProtocolError("dynamic tool call arrived before turn start");
        }
        const params = record(message.params, "dynamic tool params");
        const callId = string(params.callId, "dynamic tool call id");
        if (trace.some((item) => item.callId === callId)) {
          throw new CodexAppServerProtocolError("dynamic tool call id was reused");
        }
        const tool = string(params.tool, "dynamic tool name");
        if (!toolNames.has(tool)) {
          throw new CodexAppServerProtocolError(`unknown dynamic tool: ${tool}`);
        }
        if (threadId === null || params.threadId !== threadId || params.turnId !== turnId) {
          throw new CodexAppServerProtocolError("dynamic tool target identity mismatch");
        }
        const argumentsValue = json(params.arguments, "dynamic tool arguments");
        const startedAtMs = input.now?.() ?? Date.now();
        let result: CodexDynamicToolResult;
        try {
          result = await input.executeTool({ callId, tool, arguments: argumentsValue });
        } catch {
          result = {
            content:
              "GROM tool call failed because the requested path, arguments, command or bounded runtime was unavailable. Revise the hypothesis or use another repository tool.",
            success: false,
          };
        }
        const item: CodexDynamicToolTrace = {
          ordinal: trace.length,
          callId,
          tool,
          arguments: argumentsValue,
          responseDigest: digestJson(result.content),
          success: result.success,
          ...(result.observation === undefined ? {} : { observation: result.observation }),
        };
        trace.push(Object.freeze(item));
        await activeTurnOperation("dynamic tool journal callback", async () => {
          await input.onToolResult?.({
            ordinal: item.ordinal,
            callId,
            tool,
            arguments: argumentsValue,
            result,
            startedAtMs,
            finishedAtMs: input.now?.() ?? Date.now(),
          });
        });
        input.transport.send({
          id: message.id as string | number,
          result: {
            contentItems: [
              { type: "inputText", text: result.content },
              ...(result.image === undefined
                ? []
                : [
                    {
                      type: "inputImage",
                      imageUrl: `data:${result.image.mimeType};base64,${result.image.data}`,
                    },
                  ]),
            ],
            success: result.success,
          },
        });
        continue;
      }
      if (message.id !== undefined && message.method !== undefined) {
        throw new CodexAppServerProtocolError(
          `unsupported server request: ${String(message.method)}`,
        );
      }
      if (message.id !== undefined) {
        throw new CodexAppServerProtocolError("unexpected app-server response");
      }
      if (message.method === "item/completed") {
        const item = record(record(message.params, "item params").item, "completed item");
        if (item.type === "agentMessage") {
          agentMessages.push(string(item.text, "agent message"));
        } else if (item.type === "webSearch") {
          const itemId = string(item.id, "web search item id");
          const action =
            item.action === null || item.action === undefined
              ? null
              : !Array.isArray(item.action) && typeof item.action === "object"
                ? (item.action as Record<string, unknown>)
                : undefined;
          const actionType =
            action === null
              ? "search"
              : action !== undefined && typeof action.type === "string" && action.type.length > 0
                ? action.type
                : undefined;
          const events: {
            readonly callId: string;
            readonly tool: "web_search" | "web_open";
            readonly arguments: JsonValue;
          }[] = [];
          const knownActionType =
            actionType === "search" || actionType === "openPage" || actionType === "findInPage";
          let unparseablePayload = false;
          if (actionType === "search") {
            const rawQueries = Array.isArray(action?.queries) ? action.queries : [];
            const actionQueries = rawQueries.filter(
              (query): query is string => typeof query === "string" && query.length > 0,
            );
            const actionQuery =
              typeof action?.query === "string" && action.query.length > 0
                ? action.query
                : undefined;
            const itemQuery =
              typeof item.query === "string" && item.query.length > 0 ? item.query : undefined;
            const fallbackQuery = actionQuery ?? itemQuery;
            const queries =
              actionQueries.length > 0
                ? actionQueries
                : fallbackQuery === undefined
                  ? []
                  : [fallbackQuery];
            if (actionQueries.length !== rawQueries.length || queries.length === 0) {
              unparseablePayload = true;
            } else {
              for (const [index, query] of queries.entries()) {
                events.push({
                  callId: queries.length === 1 ? itemId : `${itemId}:${String(index)}`,
                  tool: "web_search",
                  arguments: { query },
                });
              }
            }
          } else if (actionType === "openPage") {
            const url =
              typeof action?.url === "string" && action.url.length > 0 ? action.url : undefined;
            if (url === undefined) {
              unparseablePayload = true;
            } else {
              lastOpenedUrl = url;
              events.push({
                callId: itemId,
                tool: "web_open",
                arguments: { url },
              });
            }
          } else if (actionType === "findInPage") {
            const pattern =
              typeof action?.pattern === "string" && action.pattern.length > 0
                ? action.pattern
                : undefined;
            const providedUrl =
              typeof action?.url === "string" && action.url.length > 0 ? action.url : undefined;
            const url = providedUrl ?? (lastOpenedUrl === null ? undefined : lastOpenedUrl);
            if (url === undefined) {
              unparseablePayload = true;
            } else {
              events.push({
                callId: itemId,
                tool: "web_open",
                arguments: {
                  url,
                  ...(pattern === undefined ? {} : { query: pattern }),
                },
              });
            }
          }
          if (!knownActionType || unparseablePayload) {
            // An unrecognized action may have changed the provider's page: the "current URL" is no
            // longer known, and the next findInPage must not attribute an observation to the old address.
            lastOpenedUrl = null;
            // Unrecognized or malformed action must not fail the turn: it is journaled as-is and
            // never passes through observeHostedWeb (the only path to evidence), so it can never
            // become a TrustedEvidenceObservation under any circumstances.
            if (trace.some(({ callId }) => callId === itemId)) {
              throw new CodexAppServerProtocolError("hosted web item id was reused");
            }
            // A missing action is a legacy search without a query: the journal gets null, not undefined.
            const rawAction =
              item.action === undefined || item.action === null
                ? null
                : json(item.action, "web search action");
            const content =
              actionType === undefined
                ? 'GROM received a hosted web action whose shape it could not parse (not an object, or missing a non-empty "type"); the action was not observed and produced no evidence.'
                : knownActionType
                  ? `GROM could not parse the payload of the hosted web action "${actionType}"; the action was not observed and produced no evidence.`
                  : `GROM does not recognize the hosted web action type "${actionType}" reported by the provider; the action was not observed and produced no evidence.`;
            const ordinal = trace.length;
            const startedAtMs = input.now?.() ?? Date.now();
            trace.push(
              Object.freeze({
                ordinal,
                callId: itemId,
                tool: "web_unsupported",
                arguments: rawAction,
                responseDigest: digestJson(content),
                success: false,
              }),
            );
            await activeTurnOperation("hosted web journal callback", async () => {
              await input.onToolResult?.({
                ordinal,
                callId: itemId,
                tool: "web_unsupported",
                arguments: rawAction,
                result: { content, success: false },
                startedAtMs,
                finishedAtMs: input.now?.() ?? Date.now(),
              });
            });
            continue;
          }
          for (const event of events) {
            if (trace.some(({ callId }) => callId === event.callId)) {
              throw new CodexAppServerProtocolError("hosted web item id was reused");
            }
            const startedAtMs = input.now?.() ?? Date.now();
            const result = await activeTurnOperation(
              "hosted web observation callback",
              async () => await input.observeHostedWeb({ ...event, success: true }),
            );
            const ordinal = trace.length;
            trace.push(
              Object.freeze({
                ordinal,
                ...event,
                responseDigest: digestJson(result.content),
                success: result.success,
                ...(result.observation === undefined ? {} : { observation: result.observation }),
              }),
            );
            await activeTurnOperation("hosted web journal callback", async () => {
              await input.onToolResult?.({
                ordinal,
                ...event,
                result,
                startedAtMs,
                finishedAtMs: input.now?.() ?? Date.now(),
              });
            });
          }
        } else if (
          item.type === "commandExecution" ||
          item.type === "fileChange" ||
          item.type === "mcpToolCall" ||
          item.type === "collabAgentToolCall"
        ) {
          throw new CodexAppServerProtocolError(
            `forbidden builtin tool item: ${String(item.type)}`,
          );
        }
        continue;
      }
      if (message.method === "thread/tokenUsage/updated") {
        const params = record(message.params, "token usage params");
        const last = record(record(params.tokenUsage, "token usage").last, "last token usage");
        usage = {
          inputTokens: integer(last.inputTokens, "input tokens"),
          cachedInputTokens: integer(last.cachedInputTokens, "cached input tokens"),
          cacheWriteInputTokens: integer(last.cacheWriteInputTokens, "cache write input tokens"),
          outputTokens: integer(last.outputTokens, "output tokens"),
          reasoningTokens: integer(last.reasoningOutputTokens, "reasoning tokens"),
        };
        continue;
      }
      if (message.method === "turn/completed") {
        const params = record(message.params, "turn completed params");
        if (threadId === null || params.threadId !== threadId) {
          throw new CodexAppServerProtocolError("completed turn thread identity mismatch");
        }
        const turn = record(params.turn, "completed turn");
        if (turnId === null || string(turn.id, "turn id") !== turnId) {
          throw new CodexAppServerProtocolError("completed turn identity mismatch");
        }
        if (turn.status !== "completed" || turn.error !== null) {
          throw new CodexAppServerProtocolError(
            "app-server turn did not complete successfully",
            terminalFailureCode(turn.error),
            usage,
            trace.length,
          );
        }
        if (usage === null) throw new CodexAppServerProtocolError("turn usage is missing");
        let rawOutput: JsonValue;
        try {
          rawOutput = parseOutput(finalAgentText(turn, agentMessages));
        } catch (error) {
          throw new CodexAppServerProtocolError(
            error instanceof Error ? error.message : "final agent output is invalid",
            "invalid_output",
            usage,
            trace.length,
          );
        }
        completed = Object.freeze({
          rawOutput,
          toolTrace: Object.freeze(trace),
          usage,
        });
        input.transport.stop();
        break;
      }
      if (message.method === "error") {
        const params =
          message.params !== null &&
          typeof message.params === "object" &&
          !Array.isArray(message.params)
            ? (message.params as Record<string, unknown>)
            : null;
        const error =
          params?.error !== null &&
          typeof params?.error === "object" &&
          !Array.isArray(params.error)
            ? (params.error as Record<string, unknown>)
            : params;
        const code =
          typeof error?.code === "string" || typeof error?.code === "number"
            ? String(error.code).replaceAll(/\s+/gu, " ").slice(0, 80)
            : null;
        const detail = typeof error?.message === "string" ? safeFailureDetail(error.message) : null;
        throw new CodexAppServerProtocolError(
          `app-server emitted an error notification${code === null ? "" : ` code=${code}`}${detail === null ? "" : ` message=${detail}`}`,
          terminalFailureCode(error),
          usage,
          trace.length,
        );
      }
    }
  } catch (error) {
    if (error instanceof CodexAppServerProtocolError) {
      throw new CodexAppServerProtocolError(
        error.message,
        error.failureCode,
        usage ?? error.usage,
        Math.max(trace.length, error.toolCalls),
      );
    }
    throw new CodexAppServerProtocolError(
      input.signal.aborted
        ? "turn was cancelled"
        : `app-server transport failed during the active turn: ${safeFailureDetail(error)}`,
      input.signal.aborted ? "cancelled" : "process_failed",
      usage,
      trace.length,
    );
  } finally {
    input.signal.removeEventListener("abort", abort);
    if (completed === null) input.transport.stop();
  }
  if (completed === null || threadId === null || turnId === null) {
    throw new CodexAppServerProtocolError(
      "app-server stream ended before turn completion",
      "process_failed",
      usage,
      trace.length,
    );
  }
  return completed;
}
