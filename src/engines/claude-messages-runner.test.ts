import assert from "node:assert/strict";
import test from "node:test";
import {
  Anthropic,
  APIConnectionError,
  APIConnectionTimeoutError,
  APIError,
  APIUserAbortError,
  BadRequestError,
  InternalServerError,
  OverloadedError,
  RateLimitError,
} from "@anthropic-ai/sdk";
import {
  anthropicOutputSchema,
  type ClaudeMessagesClient,
  claudeMessagesClientOptions,
  modelRequestConfig,
  runClaudeMessagesTurn,
  serveClaudeMessagesSession,
} from "./claude-messages-runner.js";
import {
  type ClaudeReviewRequest,
  type ClaudeReviewTerminal,
  completionRefusalMessage,
  readUtf8Lines,
  ToolBridge,
  zeroTurnUsage,
} from "./claude-tool-bridge.js";
import type { JsonValue } from "./contract.js";
import {
  canonicalAgenticReviewTurnOutputSchema,
  canonicalIssueAnalysisOutputSchema,
  canonicalIssueSpecificationOutputSchema,
} from "./review-schemas.js";

type Params = Anthropic.MessageCreateParamsStreaming;
type CallOptions = { readonly signal: AbortSignal; readonly timeout: number };
type Step = Anthropic.Message | Error | ((options: CallOptions) => Promise<Anthropic.Message>);

const outputSchema: JsonValue = {
  type: "object",
  additionalProperties: false,
  required: ["schema_version"],
  properties: { schema_version: { const: "review.v5" }, summary: { type: "string", minLength: 1 } },
};

const request: ClaudeReviewRequest = {
  type: "request",
  prompt: "Review the change.",
  baseInstructions: "controller owns policy",
  model: "claude-opus-5-5",
  effort: "high",
  outputSchema,
  tools: [
    {
      name: "repo_read",
      description: "Read a repository file.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["path"],
        properties: { path: { type: "string", minLength: 1 } },
      },
    },
    {
      name: "request_review_completion",
      description: "Ask GROM to authorize completion.",
      inputSchema: { type: "object", additionalProperties: false, properties: {} },
    },
  ],
  review_completion_authorized: false,
  requestTimeoutMs: 60_000,
};

const usage = {
  input_tokens: 10,
  output_tokens: 5,
  cache_read_input_tokens: 3,
  cache_creation_input_tokens: 1,
  server_tool_use: null,
};

function message(
  stopReason: string | null,
  content: readonly unknown[],
  measured: unknown = usage,
): Anthropic.Message {
  return {
    id: "msg_placeholder",
    type: "message",
    role: "assistant",
    model: "claude-opus-5-5",
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: measured,
  } as unknown as Anthropic.Message;
}

function toolUse(name: string, input: unknown, id = `toolu_${name}`): Record<string, unknown> {
  return { type: "tool_use", id, name, input };
}

const authorizeCompletion = toolUse("request_review_completion", {});
const finalOutput = { schema_version: "review.v5", summary: "No blocking defects." };

async function* eventsFromMessage(
  msg: Anthropic.Message,
): AsyncIterable<Anthropic.MessageStreamEvent> {
  yield {
    type: "message_start",
    message: {
      ...msg,
      content: [],
      stop_reason: null,
      stop_sequence: null,
    },
  };
  for (const [index, block] of msg.content.entries()) {
    yield { type: "content_block_start", index, content_block: block };
    yield { type: "content_block_stop", index };
  }
  yield {
    type: "message_delta",
    delta: {
      container: null,
      stop_reason: msg.stop_reason,
      stop_sequence: msg.stop_sequence,
      stop_details: null,
    },
    usage: {
      output_tokens: msg.usage.output_tokens,
      output_tokens_details: msg.usage.output_tokens_details ?? null,
      input_tokens: msg.usage.input_tokens,
      cache_creation_input_tokens: msg.usage.cache_creation_input_tokens,
      cache_read_input_tokens: msg.usage.cache_read_input_tokens,
      server_tool_use: msg.usage.server_tool_use,
    },
  };
  yield { type: "message_stop" };
}

function stubClient(steps: Step[]): {
  readonly client: ClaudeMessagesClient;
  readonly calls: { readonly params: Params; readonly options: CallOptions }[];
} {
  const calls: { params: Params; options: CallOptions }[] = [];
  const client: ClaudeMessagesClient = {
    messages: {
      async create(params, options) {
        calls.push({ params: structuredClone(params), options });
        const step = steps.shift();
        if (step === undefined) throw new Error("the stub received an unexpected request");
        if (step instanceof Error) throw step;
        const msg = typeof step === "function" ? await step(options) : step;
        if (msg === undefined) throw new Error("stub returned no message");
        return eventsFromMessage(msg);
      },
    },
  };
  return { client, calls };
}

interface ToolAnswer {
  readonly content: string;
  readonly success: boolean;
  readonly authorize?: boolean;
  readonly image?: { readonly mimeType: "image/png"; readonly data: string };
}

function harness(
  options: {
    readonly authorized?: boolean;
    readonly answer?: (tool: string, argumentsValue: unknown) => ToolAnswer | undefined;
  } = {},
): { readonly bridge: ToolBridge; readonly sent: Record<string, unknown>[] } {
  const sent: Record<string, unknown>[] = [];
  const answer =
    options.answer ??
    ((tool: string): ToolAnswer => ({
      content: `${tool} result`,
      success: true,
      ...(tool === "request_review_completion" ? { authorize: true } : {}),
    }));
  const bridge: ToolBridge = new ToolBridge((line) => {
    const sentMessage = JSON.parse(line) as Record<string, unknown>;
    sent.push(sentMessage);
    if (sentMessage.type !== "tool_call") return;
    const result = answer(String(sentMessage.tool), sentMessage.arguments);
    if (result === undefined) return;
    queueMicrotask(() =>
      bridge.settle({
        type: "tool_result",
        id: String(sentMessage.id),
        content: result.content,
        ...(result.image === undefined ? {} : { image: result.image }),
        success: result.success,
        review_completion_authorized: result.authorize ?? bridge.reviewCompletionAuthorized(),
      }),
    );
  }, options.authorized ?? false);
  return { bridge, sent };
}

function webEvents(sent: readonly Record<string, unknown>[]): Record<string, unknown>[] {
  return sent
    .filter((entry) => entry.type === "hosted_web_event")
    .map(({ type: _type, ...event }) => event);
}

async function run(
  steps: Step[],
  options: {
    readonly authorized?: boolean;
    readonly request?: ClaudeReviewRequest;
    readonly answer?: (tool: string, argumentsValue: unknown) => ToolAnswer | undefined;
    readonly signal?: AbortSignal;
    readonly now?: () => number;
  } = {},
) {
  const { client, calls } = stubClient(steps);
  const { bridge, sent } = harness({
    ...(options.authorized === undefined ? {} : { authorized: options.authorized }),
    ...(options.answer === undefined ? {} : { answer: options.answer }),
  });
  const terminal = await runClaudeMessagesTurn({
    request: options.request ?? request,
    bridge,
    client,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  return { terminal, calls, sent };
}

function lastMessage(params: Params): Anthropic.MessageParam {
  const last = params.messages.at(-1);
  assert.ok(last !== undefined);
  return last;
}

function withoutCacheControl(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutCacheControl);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== "cache_control")
      .map(([key, item]) => [key, withoutCacheControl(item)]),
  );
}

const placeholderBaseUrl = "https://gateway.example.test";

test("the api_key client passes the key explicitly with no retries and the turn timeout", () => {
  assert.deepEqual(
    claudeMessagesClientOptions({
      mode: "api_key",
      environment: { ANTHROPIC_API_KEY: "placeholder-key", ANTHROPIC_AUTH_TOKEN: "ignored" },
      timeoutMs: 1234,
    }),
    {
      apiKey: "placeholder-key",
      authToken: null,
      maxRetries: 0,
      logLevel: "off",
      timeout: 1234,
      fetchOptions: { redirect: "error" },
    },
  );
});

test("the gateway client with a token passes the base URL, token and custom headers", () => {
  assert.deepEqual(
    claudeMessagesClientOptions({
      mode: "gateway",
      environment: {
        ANTHROPIC_BASE_URL: placeholderBaseUrl,
        ANTHROPIC_AUTH_TOKEN: "placeholder-token",
        ANTHROPIC_CUSTOM_HEADERS: "X-Team: reviewers",
        CLAUDE_CODE_OAUTH_TOKEN: "ignored",
      },
      timeoutMs: 5000,
    }),
    {
      baseURL: placeholderBaseUrl,
      authToken: "placeholder-token",
      apiKey: null,
      defaultHeaders: { "X-Team": "reviewers" },
      maxRetries: 0,
      logLevel: "off",
      timeout: 5000,
      fetchOptions: { redirect: "error" },
    },
  );
});

test("the header-only gateway client sets both SDK credentials to null", () => {
  assert.deepEqual(
    claudeMessagesClientOptions({
      mode: "gateway",
      environment: {
        ANTHROPIC_BASE_URL: placeholderBaseUrl,
        ANTHROPIC_CUSTOM_HEADERS: "x-api-key: placeholder-key",
      },
      timeoutMs: 7,
    }),
    {
      baseURL: placeholderBaseUrl,
      apiKey: null,
      authToken: null,
      defaultHeaders: { "x-api-key": "placeholder-key" },
      maxRetries: 0,
      logLevel: "off",
      timeout: 7,
      fetchOptions: { redirect: "error" },
    },
  );
});

test("client options reject a missing credential before any request", () => {
  for (const [mode, environment] of [
    ["api_key", {}],
    ["api_key", { ANTHROPIC_API_KEY: "  " }],
    ["gateway", { ANTHROPIC_AUTH_TOKEN: "placeholder-token" }],
    ["gateway", { ANTHROPIC_BASE_URL: placeholderBaseUrl }],
    ["gateway", { ANTHROPIC_BASE_URL: placeholderBaseUrl, CLAUDE_CODE_OAUTH_TOKEN: "p" }],
    [
      "gateway",
      {
        ANTHROPIC_BASE_URL: placeholderBaseUrl,
        ANTHROPIC_AUTH_TOKEN: "placeholder-token",
        ANTHROPIC_CUSTOM_HEADERS: "malformed placeholder-secret",
      },
    ],
    [
      "gateway",
      {
        ANTHROPIC_BASE_URL: placeholderBaseUrl,
        ANTHROPIC_AUTH_TOKEN: "placeholder-token",
        ANTHROPIC_CUSTOM_HEADERS: "Authorization:",
      },
    ],
  ] as const) {
    assert.throws(
      () => claudeMessagesClientOptions({ mode, environment, timeoutMs: 1 }),
      (error: unknown) => error instanceof Error && !error.message.includes("placeholder-secret"),
    );
  }
});

test("each request declares the repository tools, the pinned hosted web tools and StructuredOutput", async () => {
  const { terminal, calls } = await run(
    [message("tool_use", [toolUse("StructuredOutput", finalOutput)])],
    {
      authorized: true,
    },
  );
  assert.equal(terminal.outcome, "completed");
  const params = calls[0]?.params;
  assert.ok(params !== undefined);
  assert.equal(params.model, "claude-opus-5-5");
  assert.equal(params.max_tokens, 128_000);
  assert.deepEqual(params.thinking, { type: "adaptive" });
  assert.deepEqual(params.output_config, { effort: "high" });
  assert.equal("format" in (params.output_config ?? {}), false);
  assert.equal("tool_choice" in params, false);
  const structured = params.tools?.[4] as Anthropic.Tool | undefined;
  assert.ok(structured !== undefined);
  assert.equal(typeof structured.description, "string");
  assert.deepEqual(params.tools, [
    {
      name: "repo_read",
      description: "Read a repository file.",
      input_schema: request.tools[0]?.inputSchema,
    },
    {
      name: "request_review_completion",
      description: "Ask GROM to authorize completion.",
      input_schema: request.tools[1]?.inputSchema,
    },
    { type: "web_search_20250305", name: "web_search" },
    { type: "web_fetch_20250910", name: "web_fetch" },
    {
      name: "StructuredOutput",
      description: structured.description,
      input_schema: anthropicOutputSchema(outputSchema),
    },
  ]);
  const summarySchema = (
    structured.input_schema as { properties?: Record<string, Record<string, unknown>> }
  ).properties?.summary;
  assert.equal(summarySchema !== undefined && "minLength" in summarySchema, false);
  assert.match(String(summarySchema?.description ?? ""), /minLength.*1/u);
  const system = params.system;
  assert.ok(Array.isArray(system));
  assert.equal(system.length, 1);
  assert.deepEqual(system[0]?.cache_control, { type: "ephemeral" });
  const prefix = JSON.parse(String(system[0]?.text)) as Record<string, unknown>;
  assert.equal(prefix.instructions, "controller owns policy");
  assert.equal(terminal.stablePrefixChars, String(system[0]?.text).length);
  assert.deepEqual(withoutCacheControl(params.messages), [
    { role: "user", content: [{ type: "text", text: "Review the change." }] },
  ]);
});

test("the per-call timeout is the remaining turn time and the call carries the abort signal", async () => {
  let clock = 1_000;
  const { calls } = await run(
    [
      message("tool_use", [toolUse("repo_read", { path: "a.ts" })]),
      message("tool_use", [toolUse("StructuredOutput", finalOutput)]),
    ],
    {
      authorized: true,
      now: () => {
        clock += 250;
        return clock;
      },
    },
  );
  assert.equal(calls.length, 2);
  assert.equal(calls[0]?.options.timeout, 60_000 - 250);
  assert.equal(calls[1]?.options.timeout, 60_000 - 500);
  assert.ok(calls[0]?.options.signal instanceof AbortSignal);
});

test("a connection timeout makes exactly one attempt and ends as timeout", async () => {
  const { terminal, calls } = await run([new APIConnectionTimeoutError()]);
  assert.equal(calls.length, 1);
  assert.equal(terminal.outcome, "failed");
  assert.equal(terminal.failureCode, "timeout");
  assert.equal(terminal.usage, undefined);
});

function apiError(status: number, type: string, text: string): APIError {
  return APIError.generate(
    status,
    { type: "error", error: { type, message: text } },
    undefined,
    new Headers(),
  );
}

function streamError(type: string): APIError {
  return new APIError(
    undefined,
    { type: "error", error: { type, message: "stream interrupted" } },
    undefined,
    new Headers(),
    type as never,
  );
}

test("SDK errors map to engine failure codes with one attempt and no measured usage", async () => {
  const overloaded = apiError(529, "overloaded_error", "Overloaded");
  assert.ok(overloaded instanceof OverloadedError);
  assert.ok(overloaded instanceof InternalServerError);
  assert.ok(apiError(429, "rate_limit_error", "slow down") instanceof RateLimitError);
  assert.ok(apiError(400, "invalid_request_error", "bad") instanceof BadRequestError);
  assert.ok(new APIConnectionTimeoutError() instanceof APIConnectionError);
  const cases: readonly (readonly [Error, string])[] = [
    [new APIUserAbortError(), "cancelled"],
    [new APIConnectionTimeoutError(), "timeout"],
    [new APIConnectionError({ message: "socket hang up" }), "provider_unavailable"],
    [apiError(429, "rate_limit_error", "rate limited"), "rate_limited"],
    [overloaded, "transient_capacity"],
    [apiError(500, "api_error", "Internal server error"), "transient_capacity"],
    [apiError(503, "api_error", "Unavailable"), "transient_capacity"],
    [apiError(502, "api_error", "Bad gateway"), "transient_capacity"],
    [streamError("overloaded_error"), "transient_capacity"],
    [streamError("api_error"), "transient_capacity"],
    [streamError("invalid_request_error"), "provider_unavailable"],
    [
      apiError(
        400,
        "invalid_request_error",
        "prompt is too long: 1000001 tokens > 1000000 maximum",
      ),
      "budget_exhausted",
    ],
    [
      apiError(400, "invalid_request_error", "input length and `max_tokens` exceed context limit"),
      "budget_exhausted",
    ],
    [apiError(400, "invalid_request_error", "tools.4: unknown field"), "provider_unavailable"],
    [apiError(401, "authentication_error", "invalid x-api-key"), "provider_unavailable"],
    [apiError(403, "permission_error", "forbidden"), "provider_unavailable"],
    [apiError(404, "not_found_error", "model not found"), "provider_unavailable"],
    [apiError(413, "request_too_large", "too large"), "provider_unavailable"],
    [new Error("unexpected stream shape"), "process_failed"],
  ];
  for (const [error, expected] of cases) {
    const { terminal, calls } = await run([error]);
    assert.equal(calls.length, 1, `${error.name} attempts`);
    assert.equal(terminal.outcome, "failed");
    assert.equal(terminal.failureCode, expected, `${error.name}: ${error.message}`);
    assert.equal(terminal.usage, undefined, `${error.name} usage`);
    assert.ok(terminal.diagnostic?.includes("dispatched_requests=1"));
  }
});

test("prose, fenced JSON or empty content at end_turn after authorization is invalid output", async () => {
  for (const content of [
    [{ type: "text", text: "The review found no blocking defects." }],
    [{ type: "text", text: '```json\n{"schema_version":"review.v5"}\n```' }],
    [{ type: "text", text: '{"schema_version":"review.v5"}' }],
    [],
  ]) {
    const { terminal, calls } = await run([message("end_turn", content)], { authorized: true });
    assert.equal(calls.length, 1);
    assert.equal(terminal.outcome, "failed");
    assert.equal(terminal.failureCode, "invalid_output");
    assert.equal(terminal.rawOutput, undefined);
    assert.deepEqual(terminal.usage, {
      inputTokens: 10,
      cachedInputTokens: 3,
      cacheWriteInputTokens: 1,
      outputTokens: 5,
    });
  }
});

test("a refusal stop is invalid output", async () => {
  const { terminal } = await run([message("refusal", [])], { authorized: true });
  assert.equal(terminal.failureCode, "invalid_output");
  assert.ok(terminal.usage !== undefined);
});

test("an unknown or unexpected stop reason is a process failure", async () => {
  for (const stopReason of ["stop_sequence", "compaction", null]) {
    const { terminal } = await run([message(stopReason, [])], { authorized: true });
    assert.equal(terminal.failureCode, "process_failed", String(stopReason));
  }
});

test("max_tokens and context window stops exhaust the budget instead of truncating", async () => {
  for (const stopReason of ["max_tokens", "model_context_window_exceeded"]) {
    const { terminal } = await run(
      [message(stopReason, [{ type: "text", text: '{"schema_version":' }])],
      { authorized: true },
    );
    assert.equal(terminal.outcome, "failed");
    assert.equal(terminal.failureCode, "budget_exhausted");
    assert.equal(terminal.rawOutput, undefined);
    assert.ok(terminal.usage !== undefined);
  }
});

test("an unknown client tool is invalid output and never reaches the bridge", async () => {
  const { terminal, sent } = await run([
    message("tool_use", [
      toolUse("repo_read", { path: "a.ts" }),
      toolUse("Bash_short_secret", { command: "ls" }),
    ]),
  ]);
  assert.equal(terminal.failureCode, "invalid_output");
  assert.equal(terminal.diagnostic?.includes("Bash_short_secret"), false);
  assert.equal(sent.filter(({ type }) => type === "tool_call").length, 0);
});

test("a tool_use stop without a client tool call is a process failure", async () => {
  const { terminal } = await run([message("tool_use", [{ type: "text", text: "thinking aloud" }])]);
  assert.equal(terminal.failureCode, "process_failed");
});

test("Claude Messages includes an attached PNG as a base64 tool result block", async () => {
  const data = "iVBORw0KGgo+/fixture";
  const { terminal, calls, sent } = await run(
    [
      message("tool_use", [toolUse("artifact_view", { id: "artifact-1" })]),
      message("tool_use", [toolUse("StructuredOutput", finalOutput)]),
    ],
    {
      request: {
        ...request,
        tools: [
          { name: "artifact_view", description: "View PNG", inputSchema: { type: "object" } },
        ],
      },
      authorized: true,
      answer: () => ({
        content: "PNG metadata",
        success: true,
        image: { mimeType: "image/png", data },
      }),
    },
  );
  assert.equal(terminal.outcome, "completed");
  assert.deepEqual(withoutCacheControl(lastMessage(calls[1]?.params as Params)), {
    role: "user",
    content: [
      {
        type: "tool_result",
        tool_use_id: "toolu_artifact_view",
        is_error: false,
        content: [
          { type: "text", text: "PNG metadata" },
          { type: "image", source: { type: "base64", media_type: "image/png", data } },
        ],
      },
    ],
  });
  assert.ok(!JSON.stringify({ terminal, sent }).includes(data));
});

test("client tools run in order and return one user message of tool results", async () => {
  const { terminal, calls, sent } = await run(
    [
      message("tool_use", [
        { type: "thinking", thinking: "", signature: "sig-placeholder" },
        toolUse("repo_read", { path: "a.ts" }, "toolu_1"),
        toolUse("repo_read", { path: "missing.ts" }, "toolu_2"),
      ]),
      message("tool_use", [toolUse("StructuredOutput", finalOutput)]),
    ],
    {
      authorized: true,
      answer: (_tool, argumentsValue) => {
        const path = (argumentsValue as { path: string }).path;
        return path === "a.ts"
          ? { content: "a.ts:1 export const a = 1;", success: true }
          : { content: "missing.ts does not exist", success: false };
      },
    },
  );
  assert.equal(terminal.outcome, "completed");
  assert.deepEqual(
    sent.filter(({ type }) => type === "tool_call").map((call) => call.arguments),
    [{ path: "a.ts" }, { path: "missing.ts" }],
  );
  assert.deepEqual(withoutCacheControl(lastMessage(calls[1]?.params as Params)), {
    role: "user",
    content: [
      {
        type: "tool_result",
        tool_use_id: "toolu_1",
        content: "a.ts:1 export const a = 1;",
        is_error: false,
      },
      {
        type: "tool_result",
        tool_use_id: "toolu_2",
        content: "missing.ts does not exist",
        is_error: true,
      },
    ],
  });
});

test("an unauthorized StructuredOutput call gets an error result and the turn continues", async () => {
  const { terminal, calls } = await run([
    message("tool_use", [toolUse("StructuredOutput", { schema_version: "early" }, "toolu_early")]),
    message("tool_use", [authorizeCompletion]),
    message("tool_use", [toolUse("StructuredOutput", finalOutput, "toolu_final")]),
  ]);
  assert.equal(calls.length, 3);
  assert.deepEqual(withoutCacheControl(lastMessage(calls[1]?.params as Params)), {
    role: "user",
    content: [
      {
        type: "tool_result",
        tool_use_id: "toolu_early",
        content: completionRefusalMessage,
        is_error: true,
      },
    ],
  });
  assert.equal(terminal.outcome, "completed");
  assert.deepEqual(terminal.rawOutput, finalOutput);
});

test("an authorized StructuredOutput call alone completes with its input as the raw output", async () => {
  const { terminal, calls } = await run(
    [
      message("tool_use", [
        { type: "thinking", thinking: "", signature: "s" },
        toolUse("StructuredOutput", finalOutput),
      ]),
    ],
    { authorized: true },
  );
  assert.equal(calls.length, 1);
  assert.equal(terminal.outcome, "completed");
  assert.deepEqual(terminal.rawOutput, finalOutput);
  assert.deepEqual(terminal.usage, {
    inputTokens: 10,
    cachedInputTokens: 3,
    cacheWriteInputTokens: 1,
    outputTokens: 5,
  });
});

test("an authorized StructuredOutput call mixed with another client tool runs the sibling and retries solo", async () => {
  const { terminal, calls, sent } = await run(
    [
      message("tool_use", [
        toolUse("repo_read", { path: "a.ts" }, "toolu_read_1"),
        toolUse("StructuredOutput", finalOutput, "toolu_struct_1"),
      ]),
      message("tool_use", [toolUse("StructuredOutput", finalOutput, "toolu_struct_2")]),
    ],
    { authorized: true },
  );
  assert.equal(terminal.outcome, "completed");
  assert.deepEqual(terminal.rawOutput, finalOutput);
  assert.equal(sent.filter(({ type }) => type === "tool_call").length, 1);
  assert.equal(calls.length, 2);
  const continuation = withoutCacheControl(calls[1]?.params.messages.at(-1)?.content);
  assert.deepEqual(continuation, [
    {
      type: "tool_result",
      tool_use_id: "toolu_read_1",
      content: "repo_read result",
      is_error: false,
    },
    {
      type: "tool_result",
      tool_use_id: "toolu_struct_1",
      content:
        "StructuredOutput must be called alone after all other client tools finish; call StructuredOutput by itself in the next step.",
      is_error: true,
    },
  ]);
});

test("an authorized StructuredOutput input that is not a JSON object is invalid output", async () => {
  for (const input of [null, [finalOutput], "review", 7, true]) {
    const { terminal } = await run([message("tool_use", [toolUse("StructuredOutput", input)])], {
      authorized: true,
    });
    assert.equal(terminal.failureCode, "invalid_output", JSON.stringify(input));
    assert.equal(terminal.rawOutput, undefined);
  }
});

test("end_turn before authorization sends the refusal text and the gate loop completes", async () => {
  const { terminal, calls } = await run([
    message("end_turn", [{ type: "text", text: "Done." }]),
    message("tool_use", [authorizeCompletion]),
    message("tool_use", [toolUse("StructuredOutput", finalOutput)], {
      input_tokens: 7,
      output_tokens: 11,
      cache_read_input_tokens: null,
      cache_creation_input_tokens: 2,
      server_tool_use: { web_search_requests: 2, web_fetch_requests: 1 },
    }),
  ]);
  assert.equal(calls.length, 3);
  const second = calls[1]?.params as Params;
  assert.deepEqual(withoutCacheControl(second.messages.slice(1)), [
    { role: "assistant", content: [{ type: "text", text: "Done." }] },
    { role: "user", content: [{ type: "text", text: completionRefusalMessage }] },
  ]);
  assert.equal(terminal.outcome, "completed");
  assert.deepEqual(terminal.usage, {
    inputTokens: 27,
    cachedInputTokens: 6,
    cacheWriteInputTokens: 4,
    outputTokens: 21,
  });
  assert.match(String(terminal.diagnostic), /web_search_requests=2; web_fetch_requests=1/u);
});

test("pause_turn re-sends the unchanged conversation without a new user message", async () => {
  const paused = [
    { type: "thinking", thinking: "", signature: "sig-placeholder" },
    { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: { query: "x" } },
  ];
  const { calls } = await run(
    [
      message("pause_turn", paused),
      message("tool_use", [toolUse("StructuredOutput", finalOutput)]),
    ],
    { authorized: true },
  );
  assert.equal(calls.length, 2);
  const second = calls[1]?.params as Params;
  assert.equal(second.messages.length, 2);
  assert.deepEqual(withoutCacheControl(second.messages), [
    { role: "user", content: [{ type: "text", text: "Review the change." }] },
    { role: "assistant", content: paused },
  ]);
  assert.deepEqual(second.tools, calls[0]?.params.tools);
});

test("a mixed server and client tool response continues with the assistant content unchanged", async () => {
  const mixed = [
    { type: "thinking", thinking: "", signature: "sig-placeholder" },
    { type: "redacted_thinking", data: "opaque-placeholder" },
    { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: { query: "q" } },
    { type: "web_search_tool_result", tool_use_id: "srvtoolu_1", content: [] },
    { type: "text", text: "Checking the caller." },
    toolUse("repo_read", { path: "a.ts" }, "toolu_1"),
  ];
  const { calls } = await run(
    [message("tool_use", mixed), message("tool_use", [toolUse("StructuredOutput", finalOutput)])],
    { authorized: true },
  );
  const second = calls[1]?.params as Params;
  assert.deepEqual(withoutCacheControl(second.messages[1]), { role: "assistant", content: mixed });
  const last = lastMessage(second);
  assert.equal(last.role, "user");
  assert.ok(Array.isArray(last.content));
  assert.deepEqual(
    last.content.map((block) => block.type),
    ["tool_result"],
  );
});

test("prompt caching marks the system prefix and exactly one transient message breakpoint", async () => {
  const first = message("tool_use", [
    { type: "text", text: "Reading." },
    toolUse("repo_read", { path: "a.ts" }, "toolu_1"),
  ]);
  const second = message("pause_turn", [
    {
      type: "server_tool_use",
      id: "srvtoolu_1",
      name: "web_fetch",
      input: { url: "https://a.example/" },
    },
    { type: "thinking", thinking: "", signature: "sig-placeholder" },
  ]);
  const third = message("tool_use", [toolUse("StructuredOutput", finalOutput)]);
  const before = structuredClone([first.content, second.content]);
  const { client, calls } = stubClient([first, second, third]);
  const { bridge } = harness({ authorized: true });
  const retained: Params[] = [];
  const recording: ClaudeMessagesClient = {
    messages: {
      create(params, options) {
        retained.push(params);
        return client.messages.create(params, options);
      },
    },
  };
  const terminal = await runClaudeMessagesTurn({ request, bridge, client: recording });
  assert.equal(terminal.outcome, "completed");
  assert.deepEqual([first.content, second.content], before);
  assert.equal(calls.length, 3);
  for (const call of calls) {
    const marked = call.params.messages.flatMap((entry, messageIndex) =>
      Array.isArray(entry.content)
        ? entry.content.flatMap((block, blockIndex) =>
            "cache_control" in block && block.cache_control !== undefined
              ? [[messageIndex, blockIndex]]
              : [],
          )
        : [],
    );
    assert.equal(marked.length, 1);
    assert.equal(marked[0]?.[0], call.params.messages.length - 1);
  }
  // The paused assistant message ends with a thinking block, which cannot carry a breakpoint.
  assert.deepEqual(calls[2]?.params.messages.at(-1), {
    role: "assistant",
    content: [
      { ...(second.content[0] as object), cache_control: { type: "ephemeral" } },
      second.content[1],
    ],
  });
  for (const params of retained) {
    for (const entry of params.messages.slice(0, -1)) {
      assert.equal(JSON.stringify(entry).includes("cache_control"), false);
    }
  }
});

test("a failure before any dispatch reports explicit zero usage", async () => {
  const { requestTimeoutMs: _omitted, ...withoutTimeout } = request;
  for (const variant of [
    withoutTimeout,
    { ...request, requestTimeoutMs: 0 },
    { ...request, requestTimeoutMs: -5 },
    { ...request, requestTimeoutMs: 1.5 },
    { ...request, requestTimeoutMs: "60000" as unknown as number },
  ]) {
    const { terminal, calls } = await run([], { request: variant });
    assert.equal(calls.length, 0);
    assert.equal(terminal.failureCode, "process_failed");
    assert.deepEqual(terminal.usage, zeroTurnUsage);
  }
  const unschematic = await run([], {
    request: { ...request, outputSchema: ["not", "a", "schema"] },
  });
  assert.equal(unschematic.calls.length, 0);
  assert.deepEqual(unschematic.terminal.usage, zeroTurnUsage);
  const cancelled = new AbortController();
  cancelled.abort();
  const early = await run([], { signal: cancelled.signal });
  assert.equal(early.calls.length, 0);
  assert.equal(early.terminal.failureCode, "cancelled");
  assert.deepEqual(early.terminal.usage, zeroTurnUsage);
  const expired = await run([], {
    now: (() => {
      let first = true;
      return () => {
        const value = first ? 0 : 60_000;
        first = false;
        return value;
      };
    })(),
  });
  assert.equal(expired.calls.length, 0);
  assert.equal(expired.terminal.failureCode, "timeout");
  assert.deepEqual(expired.terminal.usage, zeroTurnUsage);
});

test("usage is omitted when a dispatched request ends without a measured response", async () => {
  const controller = new AbortController();
  const { terminal, calls } = await run(
    [
      message("tool_use", [toolUse("repo_read", { path: "a.ts" })]),
      (options) =>
        new Promise((_resolve, reject) => {
          options.signal.addEventListener("abort", () => reject(new APIUserAbortError()));
          controller.abort();
        }),
    ],
    { signal: controller.signal },
  );
  assert.equal(calls.length, 2);
  assert.equal(terminal.failureCode, "cancelled");
  assert.equal(terminal.usage, undefined);
  assert.match(String(terminal.diagnostic), /measured_input_tokens=10; measured_output_tokens=5/u);
  const unmeasured = await run([message("tool_use", [toolUse("repo_read", { path: "a.ts" })], {})]);
  assert.equal(unmeasured.terminal.failureCode, "process_failed");
  assert.equal(unmeasured.terminal.usage, undefined);
});

test("the turn deadline during an SDK call ends as timeout", async () => {
  const short = { ...request, requestTimeoutMs: 20 };
  const honouring = await run(
    [
      (options) =>
        new Promise((_resolve, reject) => {
          options.signal.addEventListener("abort", () => reject(new APIUserAbortError()));
        }),
    ],
    { request: short },
  );
  assert.equal(honouring.terminal.failureCode, "timeout");
  assert.equal(honouring.terminal.usage, undefined);
  const ignoring = await run([() => new Promise(() => undefined)], { request: short });
  assert.equal(ignoring.terminal.failureCode, "timeout");
});

test("the turn deadline during a bridge call ends as timeout with measured usage", async () => {
  const { terminal, calls } = await run(
    [message("tool_use", [toolUse("repo_read", { path: "a.ts" })])],
    { request: { ...request, requestTimeoutMs: 20 }, answer: () => undefined },
  );
  assert.equal(calls.length, 1);
  assert.equal(terminal.failureCode, "timeout");
  assert.deepEqual(terminal.usage, {
    inputTokens: 10,
    cachedInputTokens: 3,
    cacheWriteInputTokens: 1,
    outputTokens: 5,
  });
});

test("an expired deadline is detected before the next dispatch", async () => {
  let clock = 0;
  const { terminal, calls } = await run(
    [message("tool_use", [toolUse("repo_read", { path: "a.ts" })])],
    {
      now: () => clock,
      answer: () => {
        clock = 60_000;
        return { content: "ok", success: true };
      },
    },
  );
  assert.equal(calls.length, 1);
  assert.equal(terminal.failureCode, "timeout");
  assert.ok(terminal.usage !== undefined);
});

test("a user abort during a bridge call ends as cancelled", async () => {
  const controller = new AbortController();
  const { terminal } = await run([message("tool_use", [toolUse("repo_read", { path: "a.ts" })])], {
    signal: controller.signal,
    answer: () => {
      queueMicrotask(() => controller.abort());
      return undefined;
    },
  });
  assert.equal(terminal.failureCode, "cancelled");
  assert.ok(terminal.usage !== undefined);
});

function searchCall(id: string | undefined, query: unknown): Record<string, unknown> {
  return {
    type: "server_tool_use",
    ...(id === undefined ? {} : { id }),
    name: "web_search",
    input: { query },
  };
}

function fetchCall(id: string, url: unknown): Record<string, unknown> {
  return { type: "server_tool_use", id, name: "web_fetch", input: { url } };
}

function fetchResult(id: string, url: unknown): Record<string, unknown> {
  return {
    type: "web_fetch_tool_result",
    tool_use_id: id,
    content: {
      type: "web_fetch_result",
      url,
      retrieved_at: null,
      content: { type: "document", source: { type: "text", media_type: "text/plain", data: "x" } },
    },
  };
}

async function hostedRun(responses: readonly (readonly unknown[])[]) {
  const steps: Step[] = responses.map((content) => message("pause_turn", content));
  steps.push(message("tool_use", [toolUse("StructuredOutput", finalOutput)]));
  const { terminal, sent } = await run(steps, { authorized: true });
  assert.equal(terminal.outcome, "completed");
  return webEvents(sent);
}

test("a web search with a list result emits web_search, including an empty list", async () => {
  const events = await hostedRun([
    [
      searchCall("srv_1", "grom review"),
      {
        type: "web_search_tool_result",
        tool_use_id: "srv_1",
        content: [
          {
            type: "web_search_result",
            url: "https://a.example/",
            title: "A",
            encrypted_content: "enc-placeholder",
          },
        ],
      },
      searchCall("srv_2", "nothing matches"),
      { type: "web_search_tool_result", tool_use_id: "srv_2", content: [] },
    ],
  ]);
  assert.deepEqual(events, [
    { id: "srv_1", tool: "web_search", arguments: { query: "grom review" }, success: true },
    { id: "srv_2", tool: "web_search", arguments: { query: "nothing matches" }, success: true },
  ]);
});

test("a web fetch with HTTP URLs emits web_open with the final URL", async () => {
  const events = await hostedRun([
    [fetchCall("srv_1", "http://a.example/doc"), fetchResult("srv_1", "https://a.example/doc/")],
  ]);
  assert.deepEqual(events, [
    {
      id: "srv_1",
      tool: "web_open",
      arguments: { url: "http://a.example/doc", finalUrl: "https://a.example/doc/" },
      success: true,
    },
  ]);
});

test("a hosted result arriving in a later response is paired by its tool use ID", async () => {
  const steps: Step[] = [
    message("pause_turn", [searchCall("srv_1", "deferred")]),
    message("pause_turn", [{ type: "web_search_tool_result", tool_use_id: "srv_1", content: [] }]),
    message("tool_use", [toolUse("StructuredOutput", finalOutput)]),
  ];
  const observedAt: number[] = [];
  const { client } = stubClient(steps);
  const { bridge, sent } = harness({ authorized: true });
  const counting: ClaudeMessagesClient = {
    messages: {
      create(params, options) {
        observedAt.push(webEvents(sent).length);
        return client.messages.create(params, options);
      },
    },
  };
  await runClaudeMessagesTurn({ request, bridge, client: counting });
  assert.deepEqual(observedAt, [0, 0, 1]);
  assert.deepEqual(webEvents(sent), [
    { id: "srv_1", tool: "web_search", arguments: { query: "deferred" }, success: true },
  ]);
});

test("malformed, failed or unknown hosted web signals become web_unsupported without failing", async () => {
  const searchError = {
    type: "web_search_tool_result",
    tool_use_id: "srv_err",
    content: { type: "web_search_tool_result_error", error_code: "max_uses_exceeded" },
  };
  const fetchError = {
    type: "web_fetch_tool_result",
    tool_use_id: "srv_ferr",
    content: { type: "web_fetch_tool_result_error", error_code: "url_not_accessible" },
  };
  const codeExecution = {
    type: "server_tool_use",
    id: "srv_code",
    name: "code_execution",
    input: { code: "print(1)" },
  };
  const missingId = searchCall(undefined, "no id");
  const unmatched = { type: "web_search_tool_result", tool_use_id: "srv_unknown", content: [] };
  const emptySearchResult = {
    type: "web_search_tool_result",
    tool_use_id: "srv_empty",
    content: [],
  };
  const ftpFetchResult = fetchResult("srv_ftp", "ftp://a.example/file");
  const events = await hostedRun([
    [
      searchCall("srv_err", "q"),
      searchError,
      fetchCall("srv_ferr", "https://a.example/"),
      fetchError,
      codeExecution,
      missingId,
      unmatched,
      searchCall("srv_empty", ""),
      emptySearchResult,
      fetchCall("srv_ftp", "ftp://a.example/file"),
      ftpFetchResult,
      fetchCall("srv_final", "https://a.example/"),
      fetchResult("srv_final", "javascript:alert(1)"),
      searchCall("srv_kind", "q"),
      fetchResult("srv_kind", "https://a.example/"),
    ],
  ]);
  const unsupported = events.filter((event) => event.tool === "web_unsupported");
  assert.equal(unsupported.length, events.length);
  assert.ok(events.every((event) => event.success === false));
  assert.ok(events.every((event) => typeof event.id === "string" && event.id.length > 0));
  const byId = new Map(events.map((event) => [event.id, event.arguments]));
  assert.deepEqual(byId.get("srv_err"), {
    server_tool_use: searchCall("srv_err", "q"),
    result: searchError,
  });
  assert.deepEqual(byId.get("srv_ferr"), {
    server_tool_use: fetchCall("srv_ferr", "https://a.example/"),
    result: fetchError,
  });
  assert.deepEqual(byId.get("srv_code"), codeExecution);
  assert.ok(byId.has("srv_empty"));
  assert.ok(byId.has("srv_ftp"));
  assert.ok(byId.has("srv_final"));
  assert.ok(byId.has("srv_kind"));
  const synthesized = events.filter((event) => String(event.id).startsWith("web-unsupported:"));
  assert.deepEqual(
    synthesized.map((event) => event.arguments),
    [missingId, unmatched, emptySearchResult, ftpFetchResult],
  );
  assert.equal(new Set(events.map((event) => event.id)).size, events.length);
});

test("a duplicate hosted call ID is unsupported and leaves the first call intact", async () => {
  const duplicate = searchCall("srv_1", "second");
  const events = await hostedRun([
    [
      searchCall("srv_1", "first"),
      duplicate,
      { type: "web_search_tool_result", tool_use_id: "srv_1", content: [] },
      { type: "web_search_tool_result", tool_use_id: "srv_1", content: [] },
    ],
  ]);
  assert.equal(events.length, 3);
  assert.deepEqual(events[0], {
    id: "web-unsupported:1",
    tool: "web_unsupported",
    arguments: duplicate,
    success: false,
  });
  assert.deepEqual(events[1], {
    id: "srv_1",
    tool: "web_search",
    arguments: { query: "first" },
    success: true,
  });
  assert.equal(events[2]?.tool, "web_unsupported");
});

test("a hosted call still unresolved when the turn ends is web_unsupported", async () => {
  const pending = fetchCall("srv_open", "https://a.example/");
  const events = await hostedRun([[pending]]);
  assert.deepEqual(events, [
    { id: "srv_open", tool: "web_unsupported", arguments: pending, success: false },
  ]);
  const { sent, terminal } = await run(
    [message("pause_turn", [pending]), new APIConnectionError({ message: "reset" })],
    { authorized: true },
  );
  assert.equal(terminal.failureCode, "provider_unavailable");
  assert.deepEqual(webEvents(sent), [
    { id: "srv_open", tool: "web_unsupported", arguments: pending, success: false },
  ]);
});

const strippedKeywords = [
  "minLength",
  "maxLength",
  "uniqueItems",
  "maxItems",
  "minimum",
  "maximum",
  "multipleOf",
  "not",
  "$schema",
  "$id",
  "$defs",
];

type SchemaVisitor = (schema: Record<string, JsonValue>, path: string) => void;

function visitSchemas(value: JsonValue, path: string, visit: SchemaVisitor): void {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return;
  const schema = value as Record<string, JsonValue>;
  visit(schema, path);
  for (const [key, item] of Object.entries(schema)) {
    if (
      (key === "properties" || key === "patternProperties") &&
      item !== null &&
      typeof item === "object"
    ) {
      for (const [name, child] of Object.entries(item as Record<string, JsonValue>)) {
        visitSchemas(child, `${path}/${key}/${name}`, visit);
      }
    } else if (["anyOf", "oneOf", "allOf", "prefixItems"].includes(key) && Array.isArray(item)) {
      for (const [index, child] of item.entries()) {
        visitSchemas(child, `${path}/${key}/${String(index)}`, visit);
      }
    } else if (
      ["items", "additionalProperties", "contains", "if", "then", "else", "not"].includes(key)
    ) {
      visitSchemas(item, `${path}/${key}`, visit);
    }
  }
}

function schemaNodes(value: JsonValue): Map<string, Record<string, JsonValue>> {
  const nodes = new Map<string, Record<string, JsonValue>>();
  visitSchemas(value, "", (schema, path) => nodes.set(path, schema));
  return nodes;
}

test("the provider output schema keeps the canonical contract and drops only unsupported keywords", () => {
  for (const [name, canonical] of [
    ["review", canonicalAgenticReviewTurnOutputSchema],
    ["issue analysis", canonicalIssueAnalysisOutputSchema],
    ["issue specification", canonicalIssueSpecificationOutputSchema],
  ] as const) {
    const before = structuredClone(canonical);
    const projected = anthropicOutputSchema(canonical);
    assert.deepEqual(canonical, before, `${name} was mutated`);
    const original = schemaNodes(canonical);
    const kept = schemaNodes(projected);
    assert.deepEqual(
      [...kept.keys()],
      [...original.keys()].filter((path) => !path.includes("/not")),
      name,
    );
    let strippedSomething = false;
    for (const [path, schema] of original) {
      if (path.includes("/not")) continue;
      const result = kept.get(path);
      assert.ok(result !== undefined, `${name} lost ${path}`);
      for (const keyword of strippedKeywords) {
        assert.equal(keyword in result, false, `${name} kept ${keyword} at ${path}`);
        if (keyword in schema) strippedSomething = true;
      }
      if (typeof schema.minItems === "number" && schema.minItems > 1) {
        assert.equal("minItems" in result, false, `${name} kept minItems at ${path}`);
      }
      for (const keyword of ["required", "enum", "const", "type", "pattern", "title"]) {
        assert.deepEqual(result[keyword], schema[keyword], `${name} changed ${keyword} at ${path}`);
      }
      const hadConstraint =
        [
          "minLength",
          "maxLength",
          "uniqueItems",
          "maxItems",
          "minimum",
          "maximum",
          "multipleOf",
          "not",
        ].some((keyword) => keyword in schema) ||
        (typeof schema.minItems === "number" && schema.minItems > 1);
      if (hadConstraint) {
        assert.equal(typeof result.description, "string", `${name} constraint note at ${path}`);
        if (typeof schema.description === "string") {
          assert.equal(
            String(result.description).startsWith(schema.description),
            true,
            `${name} kept description prefix at ${path}`,
          );
        }
      } else {
        assert.deepEqual(
          result.description,
          schema.description,
          `${name} changed description at ${path}`,
        );
      }
      if (typeof schema.additionalProperties === "boolean") {
        assert.equal(
          result.additionalProperties,
          schema.additionalProperties,
          `${name} at ${path}`,
        );
      }
      if (schema.properties !== undefined) {
        assert.deepEqual(
          Object.keys(result.properties as object),
          Object.keys(schema.properties as object),
          `${name} property names at ${path}`,
        );
      }
    }
    assert.ok(strippedSomething, `${name} exercised no stripped keyword`);
  }
});

test("the provider output schema inlines local references and keeps keyword-named properties", () => {
  const schema: JsonValue = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: "urn:example:schema",
    type: "object",
    additionalProperties: false,
    required: ["minimum", "items"],
    properties: {
      minimum: { type: "integer", minimum: 0, maximum: 9, multipleOf: 1 },
      items: {
        type: "array",
        minItems: 2,
        maxItems: 4,
        uniqueItems: true,
        items: { $ref: "#/$defs/entry", description: "an entry" },
      },
      single: { type: "array", minItems: 1, items: { type: "string", not: { const: "" } } },
    },
    $defs: {
      entry: {
        type: "object",
        additionalProperties: false,
        required: ["kind"],
        properties: { kind: { enum: ["a", "b"], maxLength: 1 } },
      },
    },
  };
  const before = structuredClone(schema);
  assert.deepEqual(anthropicOutputSchema(schema), {
    type: "object",
    additionalProperties: false,
    required: ["minimum", "items"],
    properties: {
      minimum: {
        type: "integer",
        description: 'Schema constraints: {"minimum":0,"maximum":9,"multipleOf":1}',
      },
      items: {
        type: "array",
        description: 'Schema constraints: {"minItems":2,"maxItems":4,"uniqueItems":true}',
        items: {
          type: "object",
          additionalProperties: false,
          required: ["kind"],
          properties: {
            kind: { enum: ["a", "b"], description: 'Schema constraints: {"maxLength":1}' },
          },
          description: "an entry",
        },
      },
      single: {
        type: "array",
        minItems: 1,
        items: { type: "string", description: 'Schema constraints: {"not":{"const":""}}' },
      },
    },
  });
  assert.deepEqual(schema, before);
  assert.throws(() => anthropicOutputSchema({ $ref: "https://example.test/schema" }));
  assert.throws(() =>
    anthropicOutputSchema({ $ref: "#/$defs/self", $defs: { self: { $ref: "#/$defs/self" } } }),
  );
});

class LineQueue implements AsyncIterable<string> {
  readonly #items: string[] = [];
  #wake: (() => void) | undefined;
  #closed = false;

  push(line: string): void {
    this.#items.push(line);
    this.#wake?.();
  }

  close(): void {
    this.#closed = true;
    this.#wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncIterator<string> {
    for (;;) {
      const item = this.#items.shift();
      if (item !== undefined) {
        yield item;
        continue;
      }
      if (this.#closed) return;
      await new Promise<void>((resolve) => {
        this.#wake = resolve;
      });
      this.#wake = undefined;
    }
  }
}

async function serve(
  lines: LineQueue,
  createClient: (timeoutMs: number) => ClaudeMessagesClient,
  respond?: (sentMessage: Record<string, unknown>) => void,
): Promise<Record<string, unknown>[]> {
  const sent: Record<string, unknown>[] = [];
  await serveClaudeMessagesSession({
    lines,
    createClient,
    send: (line) => {
      const sentMessage = JSON.parse(line) as Record<string, unknown>;
      sent.push(sentMessage);
      respond?.(sentMessage);
    },
  });
  lines.close();
  return sent;
}

test("the session answers an invalid first line with invalid_input", async () => {
  const lines = new LineQueue();
  lines.push("");
  lines.push("not json");
  let created = false;
  const sent = await serve(lines, () => {
    created = true;
    return stubClient([]).client;
  });
  assert.equal(created, false);
  assert.deepEqual(sent, [{ type: "terminal", outcome: "invalid_input" }]);
});

test("the session settles tool results from the coordinator and ends with one terminal", async () => {
  const lines = new LineQueue();
  lines.push(JSON.stringify(request));
  const { client, calls } = stubClient([
    message("tool_use", [toolUse("request_review_completion", {})]),
    message("tool_use", [toolUse("StructuredOutput", finalOutput)]),
  ]);
  const timeouts: number[] = [];
  const sent = await serve(
    lines,
    (timeoutMs) => {
      timeouts.push(timeoutMs);
      return client;
    },
    (sentMessage) => {
      if (sentMessage.type !== "tool_call") return;
      lines.push(
        JSON.stringify({
          type: "tool_result",
          id: sentMessage.id,
          content: "completion authorized",
          success: true,
          review_completion_authorized: true,
        }),
      );
    },
  );
  assert.deepEqual(timeouts, [60_000]);
  assert.equal(calls.length, 2);
  assert.deepEqual(
    sent.map(({ type }) => type),
    [
      "request_dispatched",
      "usage_update",
      "tool_call",
      "request_dispatched",
      "usage_update",
      "terminal",
    ],
  );
  const terminal = sent.at(-1) as unknown as ClaudeReviewTerminal;
  assert.equal(terminal.outcome, "completed");
  assert.deepEqual(terminal.rawOutput, finalOutput);
});

test("the session fails before dispatch without a timeout or with a rejected client", async () => {
  const { requestTimeoutMs: _omitted, ...withoutTimeout } = request;
  const missing = new LineQueue();
  missing.push(JSON.stringify(withoutTimeout));
  let created = false;
  const first = await serve(missing, () => {
    created = true;
    return stubClient([]).client;
  });
  assert.equal(created, false);
  assert.equal(first.length, 1);
  assert.equal(first[0]?.failureCode, "process_failed");
  assert.deepEqual(first[0]?.usage, zeroTurnUsage);

  const rejected = new LineQueue();
  rejected.push(JSON.stringify(request));
  const second = await serve(rejected, () => {
    throw new Error("ANTHROPIC_API_KEY is required for api_key");
  });
  assert.equal(second.length, 1);
  assert.equal(second[0]?.outcome, "failed");
  assert.equal(second[0]?.failureCode, "provider_unavailable");
  assert.deepEqual(second[0]?.usage, zeroTurnUsage);
  assert.equal(typeof second[0]?.stablePrefixChars, "number");
});

test("errorDiagnostic never echoes short secrets in message, requestID, type, or errorCode", async () => {
  const shortKey = "sk-short-123";
  const authError = apiError(401, "authentication_error", `bad key ${shortKey}`);
  Object.assign(authError, {
    requestID: `req part2 ${shortKey}`,
    type: `bad ${shortKey}`,
    errorCode: `code ${shortKey}`,
  });
  const authFailure = await run([authError]);
  assert.equal(authFailure.terminal.failureCode, "provider_unavailable");
  assert.equal(authFailure.terminal.diagnostic?.includes(shortKey), false);
  assert.equal(authFailure.terminal.diagnostic?.includes("status=401"), true);
  assert.equal(authFailure.terminal.diagnostic?.includes("type=unclassified"), true);

  const genericFailure = await run([new Error(`connect failed https://user:${shortKey}@gw`)]);
  assert.equal(genericFailure.terminal.failureCode, "process_failed");
  assert.equal(genericFailure.terminal.diagnostic?.includes(shortKey), false);
});

test("truncated StructuredOutput JSON from a real MessageStream fails as invalid_output", async () => {
  const sseLines = [
    `event: message_start\ndata: ${JSON.stringify({
      type: "message_start",
      message: {
        id: "msg_stream_trunc",
        type: "message",
        role: "assistant",
        model: "claude-opus-5-5",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage,
      },
    })}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({
      type: "content_block_start",
      index: 0,
      content_block: { type: "tool_use", id: "toolu_trunc", name: "StructuredOutput", input: {} },
    })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({
      type: "content_block_delta",
      index: 0,
      delta: { type: "input_json_delta", partial_json: '{"schema_version":"review.v5"' },
    })}\n\n`,
    `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
    `event: message_delta\ndata: ${JSON.stringify({
      type: "message_delta",
      delta: { stop_reason: "tool_use", stop_sequence: null },
      usage: { output_tokens: 5 },
    })}\n\n`,
    `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
  ];
  const encoder = new TextEncoder();
  const bodyStream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of sseLines) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  const client = new Anthropic({
    apiKey: "placeholder-key",
    maxRetries: 0,
    fetch: async () =>
      new Response(bodyStream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      }),
  });
  const { bridge } = harness({ authorized: true });
  const terminal = await runClaudeMessagesTurn({ request, bridge, client });
  assert.equal(terminal.outcome, "failed");
  assert.equal(terminal.failureCode, "invalid_output");
});

test("modelRequestConfig adapts max_tokens and thinking across Claude model families", () => {
  assert.deepEqual(modelRequestConfig("claude-opus-5-5", "high"), {
    maxTokens: 128_000,
    thinking: { type: "adaptive" },
    outputConfig: { effort: "high" },
  });
  assert.deepEqual(modelRequestConfig("claude-sonnet-4-6", "high"), {
    maxTokens: 128_000,
    thinking: { type: "adaptive" },
    outputConfig: { effort: "high" },
  });
  assert.deepEqual(modelRequestConfig("claude-haiku-4-5-20251001", "high"), {
    maxTokens: 64_000,
    thinking: { type: "enabled", budget_tokens: 16_000 },
  });
  assert.throws(() => modelRequestConfig("claude-sonnet-4-6", "xhigh"), /effort=xhigh/u);
  assert.throws(() => modelRequestConfig("claude-opus-4-6", "xhigh"), /effort=xhigh/u);
});

test("unsupported effort for Claude 4.6 fails pre-inference with zero usage", async () => {
  let called = false;
  const client: ClaudeMessagesClient = {
    messages: {
      create: () => {
        called = true;
        throw new Error("should not call API");
      },
    },
  };
  const { bridge } = harness({ authorized: true });
  const terminal = await runClaudeMessagesTurn({
    request: { ...request, model: "claude-sonnet-4-6", effort: "xhigh" },
    bridge,
    client,
  });
  assert.equal(called, false);
  assert.equal(terminal.outcome, "failed");
  assert.equal(terminal.failureCode, "unsupported_contract");
  assert.match(String(terminal.diagnostic), /effort=xhigh/u);
  assert.deepEqual(terminal.usage, zeroTurnUsage);
});

test("Claude Messages sends a distinct low budget to 4.5 and native low effort to adaptive models", async () => {
  for (const [model, thinking, outputConfig] of [
    ["claude-haiku-4-5-20251001", { type: "enabled", budget_tokens: 4_000 }, undefined],
    ["claude-opus-5-5", { type: "adaptive" }, { effort: "low" }],
  ] as const) {
    const { calls, terminal } = await run(
      [message("tool_use", [toolUse("StructuredOutput", finalOutput)])],
      {
        authorized: true,
        request: { ...request, model, effort: "low" },
      },
    );
    assert.equal(terminal.outcome, "completed");
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0]?.params.thinking, thinking);
    assert.deepEqual(calls[0]?.params.output_config, outputConfig);
  }
  assert.deepEqual(modelRequestConfig("claude-haiku-4-5", "medium").thinking, {
    type: "enabled",
    budget_tokens: 8_000,
  });
});

test("corrupted streamed server_tool_use JSON becomes web_unsupported rather than web_open", async () => {
  const sseLines = [
    `event: message_start\ndata: ${JSON.stringify({
      type: "message_start",
      message: {
        id: "msg_srv_corrupt",
        type: "message",
        role: "assistant",
        model: "claude-opus-5-5",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage,
      },
    })}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({
      type: "content_block_start",
      index: 0,
      content_block: { type: "server_tool_use", id: "srv_bad", name: "web_fetch", input: {} },
    })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({
      type: "content_block_delta",
      index: 0,
      delta: { type: "input_json_delta", partial_json: '{"url":"https://a.example/' },
    })}\n\n`,
    `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({
      type: "content_block_start",
      index: 1,
      content_block: {
        type: "web_fetch_tool_result",
        tool_use_id: "srv_bad",
        content: {
          type: "web_fetch_result",
          url: "https://a.example/",
          retrieved_at: null,
          content: {
            type: "document",
            source: { type: "text", media_type: "text/plain", data: "ok" },
          },
        },
      },
    })}\n\n`,
    `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 1 })}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({
      type: "content_block_start",
      index: 2,
      content_block: {
        type: "tool_use",
        id: "toolu_done",
        name: "StructuredOutput",
        input: { schema_version: "review.v5", summary: "done" },
      },
    })}\n\n`,
    `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 2 })}\n\n`,
    `event: message_delta\ndata: ${JSON.stringify({
      type: "message_delta",
      delta: { stop_reason: "tool_use", stop_sequence: null },
      usage: { output_tokens: 5 },
    })}\n\n`,
    `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
  ];
  const encoder = new TextEncoder();
  const bodyStream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of sseLines) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  const client = new Anthropic({
    apiKey: "placeholder-key",
    maxRetries: 0,
    fetch: async () =>
      new Response(bodyStream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      }),
  });
  const { bridge, sent } = harness({ authorized: true });
  const terminal = await runClaudeMessagesTurn({ request, bridge, client });
  assert.equal(terminal.outcome, "completed");
  const events = webEvents(sent);
  assert.equal(
    events.some((event) => event.tool === "web_open"),
    false,
  );
  assert.equal(events.filter((event) => event.tool === "web_unsupported").length, 2);
});

test("truncated client tool JSON at max_tokens fails as budget_exhausted rather than invalid_output", async () => {
  const sseLines = [
    `event: message_start\ndata: ${JSON.stringify({
      type: "message_start",
      message: {
        id: "msg_max_tokens_trunc",
        type: "message",
        role: "assistant",
        model: "claude-opus-5-5",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage,
      },
    })}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({
      type: "content_block_start",
      index: 0,
      content_block: { type: "tool_use", id: "toolu_trunc", name: "StructuredOutput", input: {} },
    })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({
      type: "content_block_delta",
      index: 0,
      delta: { type: "input_json_delta", partial_json: '{"schema_version":"review.v5"' },
    })}\n\n`,
    `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
    `event: message_delta\ndata: ${JSON.stringify({
      type: "message_delta",
      delta: { stop_reason: "max_tokens", stop_sequence: null },
      usage: { output_tokens: 5 },
    })}\n\n`,
    `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
  ];
  const encoder = new TextEncoder();
  const bodyStream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of sseLines) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  const client = new Anthropic({
    apiKey: "placeholder-key",
    maxRetries: 0,
    fetch: async () =>
      new Response(bodyStream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      }),
  });
  const { bridge } = harness({ authorized: true });
  const terminal = await runClaudeMessagesTurn({ request, bridge, client });
  assert.equal(terminal.outcome, "failed");
  assert.equal(terminal.failureCode, "budget_exhausted");
});

test("web_fetch_result without a valid compatible document or web_search with non-result items becomes web_unsupported", async () => {
  const incomplete = {
    type: "web_fetch_tool_result",
    tool_use_id: "srv_nodoc",
    content: { type: "web_fetch_result", url: "https://a.example/doc", retrieved_at: null },
  };
  const incompatible = {
    type: "web_fetch_tool_result",
    tool_use_id: "srv_badmime",
    content: {
      type: "web_fetch_result",
      url: "https://a.example/doc",
      retrieved_at: null,
      content: {
        type: "document",
        source: { type: "base64", media_type: "text/plain", data: "x" },
      },
    },
  };
  const badSearch = {
    type: "web_search_tool_result",
    tool_use_id: "srv_nullsearch",
    content: [null],
  };
  const events = await hostedRun([
    [
      { type: "text", text: "checking" },
      fetchCall("srv_nodoc", "https://a.example/doc"),
      incomplete,
      fetchCall("srv_badmime", "https://a.example/doc"),
      incompatible,
      searchCall("srv_nullsearch", "query"),
      badSearch,
    ],
  ]);
  assert.equal(events.length, 3);
  assert.equal(
    events.every((event) => event.tool === "web_unsupported" && event.success === false),
    true,
  );
});

test("unparseable input_json_delta in server_tool_use becomes web_unsupported while turn completes", async () => {
  const sseLines = [
    `event: message_start\ndata: ${JSON.stringify({
      type: "message_start",
      message: {
        id: "msg_srv_unparseable",
        type: "message",
        role: "assistant",
        model: "claude-opus-5-5",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage,
      },
    })}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({
      type: "content_block_start",
      index: 0,
      content_block: { type: "server_tool_use", id: "srv_broken", name: "web_search", input: {} },
    })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({
      type: "content_block_delta",
      index: 0,
      delta: { type: "input_json_delta", partial_json: "{invalid" },
    })}\n\n`,
    `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({
      type: "content_block_start",
      index: 1,
      content_block: {
        type: "tool_use",
        id: "toolu_done",
        name: "StructuredOutput",
        input: { schema_version: "review.v5", summary: "done" },
      },
    })}\n\n`,
    `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 1 })}\n\n`,
    `event: message_delta\ndata: ${JSON.stringify({
      type: "message_delta",
      delta: { stop_reason: "tool_use", stop_sequence: null },
      usage: { output_tokens: 5 },
    })}\n\n`,
    `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
  ];
  const encoder = new TextEncoder();
  const bodyStream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of sseLines) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  const client = new Anthropic({
    apiKey: "placeholder-key",
    maxRetries: 0,
    fetch: async () =>
      new Response(bodyStream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      }),
  });
  const { bridge, sent } = harness({ authorized: true });
  const terminal = await runClaudeMessagesTurn({ request, bridge, client });
  assert.equal(terminal.outcome, "completed");
  assert.deepEqual(terminal.rawOutput, { schema_version: "review.v5", summary: "done" });
  const events = webEvents(sent);
  assert.equal(events.length, 1);
  assert.equal(events[0]?.tool, "web_unsupported");
  assert.equal(events[0]?.success, false);
});

test("unparseable input_json_delta in client tool_use fails as invalid_output", async () => {
  const sseLines = [
    `event: message_start\ndata: ${JSON.stringify({
      type: "message_start",
      message: {
        id: "msg_tool_unparseable",
        type: "message",
        role: "assistant",
        model: "claude-opus-5-5",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage,
      },
    })}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({
      type: "content_block_start",
      index: 0,
      content_block: { type: "tool_use", id: "toolu_bad", name: "StructuredOutput", input: {} },
    })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({
      type: "content_block_delta",
      index: 0,
      delta: { type: "input_json_delta", partial_json: "{invalid" },
    })}\n\n`,
    `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
    `event: message_delta\ndata: ${JSON.stringify({
      type: "message_delta",
      delta: { stop_reason: "tool_use", stop_sequence: null },
      usage: { output_tokens: 5 },
    })}\n\n`,
    `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
  ];
  const encoder = new TextEncoder();
  const bodyStream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of sseLines) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  const client = new Anthropic({
    apiKey: "placeholder-key",
    maxRetries: 0,
    fetch: async () =>
      new Response(bodyStream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      }),
  });
  const { bridge } = harness({ authorized: true });
  const terminal = await runClaudeMessagesTurn({ request, bridge, client });
  assert.equal(terminal.outcome, "failed");
  assert.equal(terminal.failureCode, "invalid_output");
});

test("a failed response after request dispatch with zero token counters omits usage", async () => {
  const zeroUsage = {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
    server_tool_use: null,
  };
  const { client } = stubClient([message("stop_sequence", [], zeroUsage)]);
  const { bridge } = harness({ authorized: true });
  const terminal = await runClaudeMessagesTurn({ request, bridge, client });
  assert.equal(terminal.outcome, "failed");
  assert.equal(terminal.failureCode, "process_failed");
  assert.equal(terminal.usage, undefined);
});

test("claudeMessagesClientOptions disallows redirects in fetchOptions", async () => {
  const options = claudeMessagesClientOptions({
    mode: "gateway",
    environment: {
      ANTHROPIC_BASE_URL: placeholderBaseUrl,
      ANTHROPIC_CUSTOM_HEADERS: "x-api-key: placeholder-key",
    },
    timeoutMs: 1000,
  });
  const seenRedirects: (RequestRedirect | undefined)[] = [];
  const client = new Anthropic({
    ...options,
    fetch: async (_url, init) => {
      seenRedirects.push(init?.redirect);
      return new Response(null, { status: 500 });
    },
  });
  await assert.rejects(async () =>
    client.messages.create({
      model: "claude-opus-5-5",
      max_tokens: 64,
      stream: true,
      messages: [{ role: "user", content: "hi" }],
    }),
  );
  assert.deepEqual(seenRedirects, ["error"]);
});

test("a zero-argument tool call receiving empty partial_json deltas completes with empty object input", async () => {
  const sseLines = [
    `event: message_start\ndata: ${JSON.stringify({
      type: "message_start",
      message: {
        id: "msg_empty_partial",
        type: "message",
        role: "assistant",
        model: "claude-opus-5-5",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage,
      },
    })}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({
      type: "content_block_start",
      index: 0,
      content_block: {
        type: "tool_use",
        id: "toolu_auth",
        name: "request_review_completion",
        input: {},
      },
    })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({
      type: "content_block_delta",
      index: 0,
      delta: { type: "input_json_delta", partial_json: "" },
    })}\n\n`,
    `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
    `event: message_delta\ndata: ${JSON.stringify({
      type: "message_delta",
      delta: { stop_reason: "tool_use", stop_sequence: null },
      usage: { output_tokens: 5 },
    })}\n\n`,
    `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
  ];
  let callIndex = 0;
  const encoder = new TextEncoder();
  const secondStep = [
    `event: message_start\ndata: ${JSON.stringify({
      type: "message_start",
      message: {
        id: "msg_empty_partial_done",
        type: "message",
        role: "assistant",
        model: "claude-opus-5-5",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage,
      },
    })}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({
      type: "content_block_start",
      index: 0,
      content_block: {
        type: "tool_use",
        id: "toolu_done",
        name: "StructuredOutput",
        input: { schema_version: "review.v5", summary: "done" },
      },
    })}\n\n`,
    `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
    `event: message_delta\ndata: ${JSON.stringify({
      type: "message_delta",
      delta: { stop_reason: "tool_use", stop_sequence: null },
      usage: { output_tokens: 5 },
    })}\n\n`,
    `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
  ];
  const makeResponse = (lines: readonly string[]): Response => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of lines) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    });
    return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const client = new Anthropic({
    apiKey: "placeholder-key",
    maxRetries: 0,
    fetch: async () => {
      callIndex += 1;
      return makeResponse(callIndex === 1 ? sseLines : secondStep);
    },
  });
  const { bridge } = harness({ authorized: false });
  const terminal = await runClaudeMessagesTurn({ request, bridge, client });
  assert.equal(terminal.outcome, "completed");
  assert.deepEqual(terminal.rawOutput, { schema_version: "review.v5", summary: "done" });
});

test("invalid server_tool_use blocks without id are omitted from continuation history", async () => {
  const missingId = { type: "server_tool_use", name: "web_search", input: { query: "q" } };
  const validText = { type: "text", text: "continuing" };
  const { client, calls } = stubClient([
    message("pause_turn", [validText, missingId]),
    message("tool_use", [toolUse("StructuredOutput", finalOutput)]),
  ]);
  const { bridge, sent } = harness({ authorized: true });
  const terminal = await runClaudeMessagesTurn({ request, bridge, client });
  assert.equal(terminal.outcome, "completed");
  assert.deepEqual(webEvents(sent), [
    {
      id: "web-unsupported:1",
      tool: "web_unsupported",
      arguments: missingId as unknown as JsonValue,
      success: false,
    },
  ]);
  const continuedAssistant = calls[1]?.params.messages.at(-2);
  assert.equal(continuedAssistant?.role, "assistant");
  assert.deepEqual(continuedAssistant?.content, [validText]);
  assert.equal(calls[1]?.params.messages.at(-1)?.role, "user");
});

test("corrupted server_tool_use delta preserves raw_input_json in web_unsupported", async () => {
  const sseLines = [
    `event: message_start\ndata: ${JSON.stringify({
      type: "message_start",
      message: {
        id: "msg_raw_json",
        type: "message",
        role: "assistant",
        model: "claude-opus-5-5",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage,
      },
    })}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({
      type: "content_block_start",
      index: 0,
      content_block: { type: "server_tool_use", id: "srv_raw", name: "web_search", input: {} },
    })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({
      type: "content_block_delta",
      index: 0,
      delta: { type: "input_json_delta", partial_json: '{"query":"unclosed' },
    })}\n\n`,
    `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({
      type: "content_block_start",
      index: 1,
      content_block: {
        type: "tool_use",
        id: "toolu_done",
        name: "StructuredOutput",
        input: { schema_version: "review.v5", summary: "done" },
      },
    })}\n\n`,
    `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 1 })}\n\n`,
    `event: message_delta\ndata: ${JSON.stringify({
      type: "message_delta",
      delta: { stop_reason: "tool_use", stop_sequence: null },
      usage: { output_tokens: 5 },
    })}\n\n`,
    `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
  ];
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of sseLines) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  const client = new Anthropic({
    apiKey: "placeholder-key",
    maxRetries: 0,
    logLevel: "off",
    fetch: async () =>
      new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }),
  });
  const { bridge, sent } = harness({ authorized: true });
  const terminal = await runClaudeMessagesTurn({ request, bridge, client });
  assert.equal(terminal.outcome, "completed");
  const unsupported = webEvents(sent).find((event) => event.id === "srv_raw");
  assert.equal(unsupported?.tool, "web_unsupported");
  assert.equal(unsupported?.success, false);
  assert.equal(
    (unsupported?.arguments as Record<string, unknown> | undefined)?.raw_input_json,
    '{"query":"unclosed',
  );
});

test("malformed SSE frames do not leak raw chunks to console with logLevel off", async () => {
  const options = claudeMessagesClientOptions({
    mode: "api_key",
    environment: { ANTHROPIC_API_KEY: "placeholder-key" },
    timeoutMs: 1000,
  });
  assert.equal(options.logLevel, "off");
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode("event: message_start\ndata: {SECRET_LEAK_TOKEN\n\n"));
      controller.close();
    },
  });
  const client = new Anthropic({
    ...options,
    fetch: async () =>
      new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }),
  });
  const originalError = console.error;
  const logged: string[] = [];
  console.error = (...args: unknown[]) => {
    logged.push(args.map((value) => String(value)).join(" "));
  };
  try {
    const { bridge } = harness({ authorized: true });
    const terminal = await runClaudeMessagesTurn({ request, bridge, client });
    assert.equal(terminal.outcome, "failed");
    assert.equal(terminal.diagnostic?.includes("SECRET_LEAK_TOKEN"), false);
  } finally {
    console.error = originalError;
  }
  assert.equal(
    logged.some((line) => line.includes("SECRET_LEAK_TOKEN")),
    false,
  );
});

test("paired malformed web_fetch_tool_result is omitted from history and empty pause_turn stops", async () => {
  const validText = { type: "text", text: "after malformed fetch" };
  const badFetchResult = {
    type: "web_fetch_tool_result",
    tool_use_id: "srv_badfetch",
    content: { type: "web_fetch_result", url: "https://a.example/doc", retrieved_at: null },
  };
  const { client, calls } = stubClient([
    message("pause_turn", [
      validText,
      fetchCall("srv_badfetch", "https://a.example/doc"),
      badFetchResult,
    ]),
    message("tool_use", [toolUse("StructuredOutput", finalOutput)]),
  ]);
  const { bridge } = harness({ authorized: true });
  const terminal = await runClaudeMessagesTurn({ request, bridge, client });
  assert.equal(terminal.outcome, "completed");
  assert.deepEqual(calls[1]?.params.messages.at(-2)?.content, [validText]);
  assert.equal(calls[1]?.params.messages.at(-1)?.role, "user");

  const missingOnly = stubClient([
    message("pause_turn", [{ type: "server_tool_use", name: "web_search", input: { query: "q" } }]),
    message("tool_use", [toolUse("StructuredOutput", finalOutput)]),
  ]);
  const continuedHarness = harness({ authorized: true });
  const continued = await runClaudeMessagesTurn({
    request,
    bridge: continuedHarness.bridge,
    client: missingOnly.client,
  });
  assert.equal(continued.outcome, "completed");
  assert.equal(missingOnly.calls.length, 2);
  assert.equal(webEvents(continuedHarness.sent)[0]?.tool, "web_unsupported");
  assert.match(
    JSON.stringify(missingOnly.calls[1]?.params.messages),
    /discarded a malformed hosted web signal/u,
  );

  const genuinelyEmpty = stubClient([message("pause_turn", [])]);
  const stopped = await runClaudeMessagesTurn({
    request,
    bridge: harness({ authorized: true }).bridge,
    client: genuinelyEmpty.client,
  });
  assert.equal(stopped.outcome, "failed");
  assert.equal(stopped.failureCode, "invalid_output");
  assert.equal(genuinelyEmpty.calls.length, 1);
});

test("web_search_result without encrypted_content becomes web_unsupported and leaves history", async () => {
  const missingEncrypted = {
    type: "web_search_tool_result",
    tool_use_id: "srv_noenc",
    content: [{ type: "web_search_result", url: "https://a.example/", title: "A" }],
  };
  const validText = { type: "text", text: "after incomplete search" };
  const { client, calls } = stubClient([
    message("pause_turn", [validText, searchCall("srv_noenc", "q"), missingEncrypted]),
    message("tool_use", [toolUse("StructuredOutput", finalOutput)]),
  ]);
  const { bridge, sent } = harness({ authorized: true });
  const terminal = await runClaudeMessagesTurn({ request, bridge, client });
  assert.equal(terminal.outcome, "completed");
  assert.deepEqual(calls[1]?.params.messages.at(-2)?.content, [validText]);
  assert.equal(calls[1]?.params.messages.at(-1)?.role, "user");
  const events = webEvents(sent);
  assert.equal(events.length, 1);
  assert.equal(events[0]?.tool, "web_unsupported");
  assert.equal(events[0]?.success, false);
});

test("statusless SSE rate_limit_error and timeout_error map to rate_limited and timeout", async () => {
  const rateError = new APIError(
    undefined,
    { type: "error", error: { type: "rate_limit_error", message: "rate" } },
    "rate",
    new Headers(),
  );
  const { terminal: rateTerminal } = await run([rateError]);
  assert.equal(rateTerminal.outcome, "failed");
  assert.equal(rateTerminal.failureCode, "rate_limited");

  const timeoutError = new APIError(
    undefined,
    { type: "error", error: { type: "timeout_error", message: "timeout" } },
    "timeout",
    new Headers(),
  );
  const { terminal: timeoutTerminal } = await run([timeoutError]);
  assert.equal(timeoutTerminal.outcome, "failed");
  assert.equal(timeoutTerminal.failureCode, "timeout");
});

test("oversized hosted web_unsupported payloads split into bounded hosted_web_chunk lines", () => {
  const lines: string[] = [];
  const bridge = new ToolBridge((line) => lines.push(line));
  const largeData = "A".repeat(700_000);
  bridge.observeHostedWeb({
    id: "srv_huge",
    tool: "web_unsupported",
    arguments: { data: largeData },
    success: false,
  });
  assert.ok(lines.length > 2);
  for (const line of lines) {
    assert.ok(Buffer.byteLength(line) < 512 * 1024);
  }
  const last = JSON.parse(lines.at(-1) ?? "{}") as Record<string, unknown>;
  assert.equal(last.type, "hosted_web_event");
  assert.equal(last.chunked, true);
});

test("deferred malformed hosted result also prunes its earlier server_tool_use from history", async () => {
  const validText = { type: "text", text: "searching" };
  const malformedDeferred = {
    type: "web_fetch_tool_result",
    tool_use_id: "srv_deferred_bad",
    content: { type: "web_fetch_result", url: "https://a.example/doc", retrieved_at: null },
  };
  const { client, calls } = stubClient([
    message("pause_turn", [validText, fetchCall("srv_deferred_bad", "https://a.example/doc")]),
    message("pause_turn", [malformedDeferred]),
    message("tool_use", [toolUse("StructuredOutput", finalOutput)]),
  ]);
  const { bridge, sent } = harness({ authorized: true });
  const terminal = await runClaudeMessagesTurn({ request, bridge, client });
  assert.equal(terminal.outcome, "completed");
  assert.equal(calls.length, 3);
  const thirdMessages = withoutCacheControl(calls[2]?.params.messages ?? []);
  assert.equal(JSON.stringify(thirdMessages).includes("srv_deferred_bad"), false);
  assert.equal(
    webEvents(sent).some((event) => event.tool === "web_unsupported"),
    true,
  );
});

test("StructuredOutput mixed with an unfinished server_tool_use fails as invalid_output", async () => {
  const { terminal } = await run(
    [
      message("tool_use", [
        fetchCall("srv_mix", "https://a.example/doc"),
        toolUse("StructuredOutput", finalOutput),
      ]),
    ],
    { authorized: true },
  );
  assert.equal(terminal.outcome, "failed");
  assert.equal(terminal.failureCode, "invalid_output");
});

test("base64 application/pdf web_fetch results require a valid %PDF header", async () => {
  const validPdfB64 = Buffer.from("%PDF-1.4\n1 0 obj\n", "latin1").toString("base64");
  const notPdfB64 = Buffer.from("<html>hello</html>", "latin1").toString("base64");
  const validFetch = {
    type: "web_fetch_tool_result",
    tool_use_id: "srv_pdf_ok",
    content: {
      type: "web_fetch_result",
      url: "https://a.example/ok.pdf",
      retrieved_at: null,
      content: {
        type: "document",
        source: { type: "base64", media_type: "application/pdf", data: validPdfB64 },
      },
    },
  };
  const badFetch = {
    type: "web_fetch_tool_result",
    tool_use_id: "srv_pdf_bad",
    content: {
      type: "web_fetch_result",
      url: "https://a.example/bad.pdf",
      retrieved_at: null,
      content: {
        type: "document",
        source: { type: "base64", media_type: "application/pdf", data: notPdfB64 },
      },
    },
  };
  const events = await hostedRun([
    [
      { type: "text", text: "fetched" },
      fetchCall("srv_pdf_ok", "https://a.example/ok.pdf"),
      validFetch,
      fetchCall("srv_pdf_bad", "https://a.example/bad.pdf"),
      badFetch,
    ],
  ]);
  assert.equal(events.length, 2);
  assert.equal(events[0]?.tool, "web_open");
  assert.equal(events[0]?.success, true);
  assert.equal(events[1]?.tool, "web_unsupported");
  assert.equal(events[1]?.success, false);
});

test("thinking_tokens stays in diagnostics so outputTokens preserves uniform semantics", async () => {
  const withThinking = {
    input_tokens: 10,
    output_tokens: 505,
    cache_read_input_tokens: 3,
    cache_creation_input_tokens: 1,
    output_tokens_details: { thinking_tokens: 500 },
    server_tool_use: null,
  };
  const { terminal: measuredTerminal } = await run(
    [message("tool_use", [toolUse("StructuredOutput", finalOutput)], withThinking)],
    { authorized: true },
  );
  assert.equal(measuredTerminal.outcome, "completed");
  assert.deepEqual(measuredTerminal.usage, {
    inputTokens: 10,
    cachedInputTokens: 3,
    cacheWriteInputTokens: 1,
    outputTokens: 505,
  });
  assert.equal("reasoningTokens" in (measuredTerminal.usage ?? {}), false);
  assert.match(String(measuredTerminal.diagnostic), /thinking_tokens=500/u);

  const { terminal: unreportedTerminal } = await run(
    [message("tool_use", [toolUse("StructuredOutput", finalOutput)])],
    { authorized: true },
  );
  assert.match(String(unreportedTerminal.diagnostic), /thinking_tokens=unreported/u);
  assert.equal("reasoningTokens" in (unreportedTerminal.usage ?? {}), false);

  const withoutThinking = {
    input_tokens: 10,
    output_tokens: 20,
    cache_read_input_tokens: 3,
    cache_creation_input_tokens: 1,
    server_tool_use: null,
  };
  const { terminal: mixedTerminal } = await run(
    [
      message("pause_turn", [{ type: "text", text: "continuing" }], withThinking),
      message("tool_use", [toolUse("StructuredOutput", finalOutput)], withoutThinking),
    ],
    { authorized: true },
  );
  assert.equal(mixedTerminal.outcome, "completed");
  assert.deepEqual(mixedTerminal.usage, {
    inputTokens: 20,
    cachedInputTokens: 6,
    cacheWriteInputTokens: 2,
    outputTokens: 525,
  });
  assert.equal("reasoningTokens" in (mixedTerminal.usage ?? {}), false);
  assert.match(String(mixedTerminal.diagnostic), /thinking_tokens=unreported/u);
});

test("malformed server_tool_use or unknown paired result does not block StructuredOutput", async () => {
  const malformedCall = searchCall("srv_bad_final", "");
  const { terminal: malformedTerminal, sent: malformedSent } = await run(
    [message("tool_use", [malformedCall, toolUse("StructuredOutput", finalOutput)])],
    { authorized: true },
  );
  assert.equal(malformedTerminal.outcome, "completed");
  assert.deepEqual(webEvents(malformedSent), [
    {
      id: "srv_bad_final",
      tool: "web_unsupported",
      arguments: malformedCall,
      success: false,
    },
  ]);

  const futureCall = searchCall("srv_future", "future web");
  const futureResult = {
    type: "web_future_tool_result",
    tool_use_id: "srv_future",
    content: { summary: "unsupported shape" },
  };
  const { terminal: futureTerminal, sent: futureSent } = await run(
    [message("tool_use", [futureCall, futureResult, toolUse("StructuredOutput", finalOutput)])],
    { authorized: true },
  );
  assert.equal(futureTerminal.outcome, "completed");
  assert.deepEqual(webEvents(futureSent), [
    {
      id: "srv_future",
      tool: "web_unsupported",
      arguments: { server_tool_use: futureCall, result: futureResult },
      success: false,
    },
  ]);
});

test("unknown web error_code is pruned from history alongside its server_tool_use", async () => {
  const unknownSearchCall = searchCall("srv_bad_err", "q");
  const unknownSearchErr = {
    type: "web_search_tool_result",
    tool_use_id: "srv_bad_err",
    content: { type: "web_search_tool_result_error", error_code: "gateway_custom_err" },
  };
  const emptyFetchCall = fetchCall("srv_empty_ferr", "https://a.example/");
  const emptyFetchErr = {
    type: "web_fetch_tool_result",
    tool_use_id: "srv_empty_ferr",
    content: { type: "web_fetch_tool_result_error", error_code: "" },
  };
  const validText = { type: "text", text: "continuing without bad errors" };
  const { client, calls } = stubClient([
    message("pause_turn", [
      validText,
      unknownSearchCall,
      unknownSearchErr,
      emptyFetchCall,
      emptyFetchErr,
    ]),
    message("tool_use", [toolUse("StructuredOutput", finalOutput)]),
  ]);
  const { bridge, sent } = harness({ authorized: true });
  const terminal = await runClaudeMessagesTurn({ request, bridge, client });
  assert.equal(terminal.outcome, "completed");
  assert.deepEqual(calls[1]?.params.messages.at(-2)?.content, [validText]);
  assert.equal(calls[1]?.params.messages.at(-1)?.role, "user");
  const events = webEvents(sent);
  assert.deepEqual(
    events.map((event) => event.id),
    ["srv_bad_err", "srv_empty_ferr"],
  );
  assert.ok(events.every((event) => event.tool === "web_unsupported" && event.success === false));
});

test("unrecognized assistant block without tool_use_id is logged as web_unsupported and stripped from history", async () => {
  const unknownBlock = { type: "web_future_result", url: "https://a.example/" };
  const validText = { type: "text", text: "continuing after unknown block" };
  const { client, calls } = stubClient([
    message("pause_turn", [validText, unknownBlock]),
    message("tool_use", [toolUse("StructuredOutput", finalOutput)]),
  ]);
  const { bridge, sent } = harness({ authorized: true });
  const terminal = await runClaudeMessagesTurn({ request, bridge, client });
  assert.equal(terminal.outcome, "completed");
  assert.deepEqual(calls[1]?.params.messages.at(-2)?.content, [validText]);
  assert.equal(calls[1]?.params.messages.at(-1)?.role, "user");
  const events = webEvents(sent);
  assert.equal(events.length, 1);
  assert.equal(events[0]?.tool, "web_unsupported");
  assert.equal(events[0]?.success, false);
  assert.deepEqual(events[0]?.arguments, unknownBlock);
});

test("requestDeadlineAtMs elapsed before runner entry ends cleanly with timeout", async () => {
  let apiCalls = 0;
  const { bridge } = harness({ authorized: false });
  const terminal = await runClaudeMessagesTurn({
    request: { ...request, requestTimeoutMs: 60_000, requestDeadlineAtMs: 5_000 },
    bridge,
    client: {
      messages: {
        create: async () => {
          apiCalls += 1;
          throw new Error("should not dispatch past requestDeadlineAtMs");
        },
      },
    } as never,
    now: () => 5_500,
  });
  assert.equal(terminal.outcome, "failed");
  assert.equal(terminal.failureCode, "timeout");
  assert.equal(apiCalls, 0);
});

test("duplicate web_search_tool_result keeps original server_tool_use and first result in history", async () => {
  const firstCall = searchCall("srv_dup_hist", "first query");
  const firstResult = {
    type: "web_search_tool_result",
    tool_use_id: "srv_dup_hist",
    content: [
      {
        type: "web_search_result",
        url: "https://a.example/",
        title: "A",
        encrypted_content: "enc-1",
      },
    ],
  };
  const duplicateResult = {
    type: "web_search_tool_result",
    tool_use_id: "srv_dup_hist",
    content: [
      {
        type: "web_search_result",
        url: "https://b.example/",
        title: "B",
        encrypted_content: "enc-2",
      },
    ],
  };
  const { client, calls } = stubClient([
    message("pause_turn", [firstCall, firstResult, duplicateResult]),
    message("tool_use", [toolUse("StructuredOutput", finalOutput)]),
  ]);
  const { bridge, sent } = harness({ authorized: true });
  const terminal = await runClaudeMessagesTurn({ request, bridge, client });
  assert.equal(terminal.outcome, "completed");
  assert.deepEqual(calls[1]?.params.messages.at(-2)?.content, [firstCall, firstResult]);
  assert.equal(calls[1]?.params.messages.at(-1)?.role, "user");
  const events = webEvents(sent);
  assert.deepEqual(
    events.map((event) => ({ id: event.id, tool: event.tool, success: event.success })),
    [
      { id: "srv_dup_hist", tool: "web_search", success: true },
      { id: "web-unsupported:1", tool: "web_unsupported", success: false },
    ],
  );
});

test("SSE stream skipping index 0 keeps invalid_output aligned with client tool_use", async () => {
  const sseLines = [
    `event: message_start\ndata: ${JSON.stringify({
      type: "message_start",
      message: {
        id: "msg_skip_idx",
        type: "message",
        role: "assistant",
        model: "claude-opus-5-5",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage,
      },
    })}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({
      type: "content_block_start",
      index: 1,
      content_block: {
        type: "tool_use",
        id: "toolu_bad_skip",
        name: "repo_read",
        input: {},
      },
    })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({
      type: "content_block_delta",
      index: 1,
      delta: { type: "input_json_delta", partial_json: "{not-json" },
    })}\n\n`,
    `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 1 })}\n\n`,
    `event: message_delta\ndata: ${JSON.stringify({
      type: "message_delta",
      delta: { stop_reason: "tool_use", stop_sequence: null },
      usage: { output_tokens: 5 },
    })}\n\n`,
    `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
  ];
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of sseLines) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  const client = new Anthropic({
    apiKey: "placeholder-key",
    maxRetries: 0,
    fetch: async () =>
      new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }),
  });
  const { bridge } = harness({ authorized: false });
  const terminal = await runClaudeMessagesTurn({ request, bridge, client });
  assert.equal(terminal.outcome, "failed");
  assert.equal(terminal.failureCode, "invalid_output");
});

test("readUtf8Lines decodes multi-byte UTF-8 characters split across chunks", async () => {
  const payload = `${JSON.stringify({ text: "caf\u00e9 \u{1f680}" })}\n`;
  const bytes = new TextEncoder().encode(payload);
  const emojiStart = bytes.indexOf(0xf0);
  assert.ok(emojiStart > 0);
  const splitAt = emojiStart + 2;
  async function* chunks(): AsyncIterable<Uint8Array> {
    yield bytes.slice(0, splitAt);
    yield bytes.slice(splitAt);
  }
  const lines: string[] = [];
  for await (const line of readUtf8Lines(chunks())) lines.push(line);
  assert.deepEqual(lines, [payload.slice(0, -1)]);
  assert.equal(lines[0]?.includes("\uFFFD"), false);
});
