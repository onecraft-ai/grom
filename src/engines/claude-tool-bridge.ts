import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { EngineEffort, JsonValue, PngToolImage } from "./contract.js";

export interface ToolBridgeResult {
  readonly content: string;
  readonly image?: PngToolImage;
  readonly success: boolean;
  readonly review_completion_authorized: boolean;
}

export interface ToolResultMessage extends ToolBridgeResult {
  readonly type: "tool_result";
  readonly id: string;
}

export function mcpToolResult(result: ToolBridgeResult): CallToolResult {
  return {
    content: [
      { type: "text", text: result.content },
      ...(result.image === undefined
        ? []
        : [{ type: "image" as const, data: result.image.data, mimeType: result.image.mimeType }]),
    ],
    isError: !result.success,
  };
}

const defaultHostedWebChunkLimit = 512 * 1024;
const hostedWebChunkChars = 256 * 1024;

function splitJsonChunks(text: string, maxChars: number): string[] {
  const chunks: string[] = [];
  let offset = 0;
  while (offset < text.length) {
    let end = Math.min(text.length, offset + maxChars);
    if (end < text.length) {
      const code = text.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) end -= 1;
    }
    if (end <= offset) end = Math.min(text.length, offset + 1);
    chunks.push(text.slice(offset, end));
    offset = end;
  }
  return chunks;
}

// The broker lives in the controller, while provider handlers run inside the container. A call goes
// out as a line and awaits its response by identifier: each side owns its end of the protocol.
export class ToolBridge {
  readonly #send: (line: string) => void;
  readonly #pending = new Map<string, (result: ToolBridgeResult) => void>();
  #ordinal = 0;
  #reviewCompletionAuthorized: boolean;

  constructor(send: (line: string) => void, reviewCompletionAuthorized = false) {
    this.#send = send;
    this.#reviewCompletionAuthorized = reviewCompletionAuthorized;
  }

  async call(tool: string, argumentsValue: JsonValue): Promise<ToolBridgeResult> {
    this.#ordinal += 1;
    const id = `call-${String(this.#ordinal)}`;
    const settled = new Promise<ToolBridgeResult>((resolve) => this.#pending.set(id, resolve));
    this.#send(JSON.stringify({ type: "tool_call", id, tool, arguments: argumentsValue }));
    return await settled;
  }

  observeHostedWeb(input: {
    readonly id: string;
    readonly tool: "web_search" | "web_open" | "web_unsupported";
    readonly arguments: JsonValue;
    readonly success: boolean;
  }): void {
    const singleLine = JSON.stringify({ type: "hosted_web_event", ...input });
    if (Buffer.byteLength(singleLine) <= defaultHostedWebChunkLimit) {
      this.#send(singleLine);
      return;
    }
    // Oversized unsupported payloads (for example unparsed base64 documents) exceed the single
    // session line cap if sent inline, so stream them across bounded chunk lines before the event.
    const serializedArgs = JSON.stringify(input.arguments);
    const chunks = splitJsonChunks(serializedArgs, hostedWebChunkChars);
    for (const [index, chunk] of chunks.entries()) {
      this.#send(
        JSON.stringify({
          type: "hosted_web_chunk",
          id: input.id,
          index,
          total: chunks.length,
          chunk,
        }),
      );
    }
    this.#send(
      JSON.stringify({
        type: "hosted_web_event",
        id: input.id,
        tool: input.tool,
        success: input.success,
        chunked: true,
      }),
    );
  }

  reportRequestDispatched(): void {
    this.#send(JSON.stringify({ type: "request_dispatched" }));
  }

  reportUsage(usage: ClaudeTurnUsage): void {
    this.#send(JSON.stringify({ type: "usage_update", usage }));
  }

  reviewCompletionAuthorized(): boolean {
    return this.#reviewCompletionAuthorized;
  }

  settle(message: ToolResultMessage): void {
    const resolve = this.#pending.get(message.id);
    if (resolve === undefined) return;
    if (typeof message.review_completion_authorized !== "boolean") {
      throw new Error("tool result completion authority must be boolean");
    }
    this.#pending.delete(message.id);
    this.#reviewCompletionAuthorized = message.review_completion_authorized;
    resolve({
      content: message.content,
      ...(message.image === undefined ? {} : { image: message.image }),
      success: message.success,
      review_completion_authorized: message.review_completion_authorized,
    });
  }
}

export interface ClaudeReviewToolSpec {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JsonValue;
}

export interface ClaudeReviewRequest {
  readonly type: "request";
  readonly prompt: string;
  readonly baseInstructions: string;
  readonly model: string;
  readonly effort: EngineEffort;
  readonly outputSchema: JsonValue;
  readonly tools: readonly ClaudeReviewToolSpec[];
  readonly disableHostedWeb?: boolean;
  readonly review_completion_authorized: boolean;
  // Milliseconds left until the coordinator's turn deadline when the request was sent.
  readonly requestTimeoutMs?: number;
  // Host epoch millisecond deadline (computed against container start) for runner timeout flush.
  readonly requestDeadlineAtMs?: number;
}

const manualThinkingModel = /^claude-(?:opus|sonnet|haiku)-4-5(?:$|@|-[0-9]{8}$)/u;
const thinkingBudget: Record<EngineEffort, number> = {
  low: 4_000,
  medium: 8_000,
  high: 16_000,
  xhigh: 32_000,
};

export function claudeManualThinkingBudget(
  model: string,
  effort: EngineEffort,
): number | undefined {
  return manualThinkingModel.test(model.trim().toLowerCase()) ? thinkingBudget[effort] : undefined;
}

export interface ClaudeTurnUsage {
  readonly inputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheWriteInputTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens?: number;
}

export interface ClaudeReviewTerminal {
  readonly type: "terminal";
  readonly outcome: "completed" | "failed";
  readonly rawOutput?: JsonValue;
  readonly usage?: ClaudeTurnUsage;
  readonly failureCode?: string;
  readonly diagnostic?: string;
  readonly stablePrefixChars: number;
}

export const zeroTurnUsage: ClaudeTurnUsage = Object.freeze({
  inputTokens: 0,
  cachedInputTokens: 0,
  cacheWriteInputTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
});

export const completionRefusalMessage =
  "GROM has not authorized completion. Call request_review_completion, follow its residual challenge with the required fresh repository evidence, evaluate that evidence, and only then return the typed Review.";

// Diagnostics leave the container, so long opaque strings are stripped.
export function redact(value: string): string {
  const text = value
    .replace(/iVBORw0KGgo[A-Za-z0-9+/=]*/gu, "[image redacted]")
    .replace(/[A-Za-z0-9_=-]{40,}/gu, "[opaque]")
    .slice(0, 512);
  return text.length === 0 ? "no provider diagnostic" : text;
}

export function parsedRequest(line: string): ClaudeReviewRequest | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const message = parsed as Record<string, unknown>;
  if (
    message.type !== "request" ||
    typeof message.prompt !== "string" ||
    typeof message.review_completion_authorized !== "boolean" ||
    (message.disableHostedWeb !== undefined && typeof message.disableHostedWeb !== "boolean")
  )
    return undefined;
  if (!Array.isArray(message.tools) || message.tools.length === 0) return undefined;
  return message as unknown as ClaudeReviewRequest;
}

export async function* readUtf8Lines(
  chunks: AsyncIterable<Uint8Array | string>,
): AsyncIterable<string> {
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  for await (const chunk of chunks) {
    buffer += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
    let index = buffer.indexOf("\n");
    while (index >= 0) {
      yield buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      index = buffer.indexOf("\n");
    }
  }
  buffer += decoder.decode();
  if (buffer.trim().length > 0) yield buffer;
}
