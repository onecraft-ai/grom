import assert from "node:assert/strict";
import test from "node:test";
import {
  CodexAppServerProtocolError,
  type CodexAppServerTransport,
  runCodexAppServerTurn,
} from "./codex-app-server-client.js";
import type { JsonValue } from "./contract.js";

class Queue implements AsyncIterable<unknown> {
  readonly #values: unknown[] = [];
  readonly #waiters: Array<{
    readonly resolve: (value: IteratorResult<unknown>) => void;
    readonly reject: (error: Error) => void;
  }> = [];
  #ended = false;
  #failure: Error | null = null;

  push(value: unknown): void {
    const waiter = this.#waiters.shift();
    if (waiter === undefined) this.#values.push(value);
    else waiter.resolve({ done: false, value });
  }

  end(): void {
    this.#ended = true;
    for (const waiter of this.#waiters.splice(0)) {
      waiter.resolve({ done: true, value: undefined });
    }
  }

  fail(error: Error): void {
    this.#failure = error;
    for (const waiter of this.#waiters.splice(0)) waiter.reject(error);
  }

  [Symbol.asyncIterator](): AsyncIterator<unknown> {
    return {
      next: async () => {
        const value = this.#values.shift();
        if (value !== undefined) return { done: false, value };
        if (this.#failure !== null) throw this.#failure;
        if (this.#ended) return { done: true, value: undefined };
        return await new Promise((resolve, reject) => this.#waiters.push({ resolve, reject }));
      },
    };
  }
}

class FakeTransport implements CodexAppServerTransport {
  readonly queue = new Queue();
  readonly messages = this.queue;
  readonly sent: JsonValue[] = [];
  stopped = false;
  models: unknown[] = [
    {
      model: "gpt-5.6-sol",
      supportedReasoningEfforts: [{ reasoningEffort: "xhigh" }, { reasoningEffort: "low" }],
    },
  ];
  onSend: (message: Record<string, unknown>) => void = () => undefined;

  send(message: JsonValue): void {
    this.sent.push(message);
    const request = message as Record<string, unknown>;
    if (request.method === "model/list") {
      this.queue.push({ id: request.id, result: { data: this.models, nextCursor: null } });
    }
    this.onSend(request);
  }

  stop(): void {
    this.stopped = true;
    this.queue.end();
  }
}

const usage = {
  method: "thread/tokenUsage/updated",
  params: {
    threadId: "thread-1",
    turnId: "turn-1",
    tokenUsage: {
      last: {
        totalTokens: 17,
        inputTokens: 10,
        cachedInputTokens: 3,
        cacheWriteInputTokens: 1,
        outputTokens: 5,
        reasoningOutputTokens: 2,
      },
    },
  },
};

function configuredTransport(
  tool = "repo_read",
  args: JsonValue = { path: "src/consumer.ts" },
): FakeTransport {
  const transport = new FakeTransport();
  transport.onSend = (message) => {
    if (message.id === 1) transport.queue.push({ id: 1, result: { userAgent: "codex" } });
    if (message.id === 2) {
      transport.queue.push({ id: 2, result: { thread: { id: "thread-1" } } });
    }
    if (message.id === 3) {
      transport.queue.push({ id: 3, result: { turn: { id: "turn-1" } } });
      transport.queue.push({
        id: "server-1",
        method: "item/tool/call",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          callId: "call-1",
          namespace: null,
          tool,
          arguments: args,
        },
      });
    }
    if (message.id === "server-1") {
      transport.queue.push(usage);
      transport.queue.push({
        method: "turn/completed",
        params: {
          threadId: "thread-1",
          turn: {
            id: "turn-1",
            status: "completed",
            error: null,
            items: [
              {
                type: "agentMessage",
                id: "agent-1",
                text: '{"broken":true,"path":"src/consumer.ts:17"}',
              },
            ],
          },
        },
      });
    }
  };
  return transport;
}

function terminalTransport(turn: Record<string, unknown>): FakeTransport {
  const transport = new FakeTransport();
  transport.onSend = (message) => {
    if (message.id === 1) transport.queue.push({ id: 1, result: { userAgent: "codex" } });
    if (message.id === 2) {
      transport.queue.push({ id: 2, result: { thread: { id: "thread-1" } } });
    }
    if (message.id === 3) {
      transport.queue.push({ id: 3, result: { turn: { id: "turn-1" } } });
      transport.queue.push(usage);
      transport.queue.push({
        method: "turn/completed",
        params: { threadId: "thread-1", turn: { id: "turn-1", ...turn } },
      });
    }
  };
  return transport;
}

function run(
  transport: FakeTransport,
  executeTool: Parameters<typeof runCodexAppServerTurn>[0]["executeTool"] = async ({
    callId,
    tool,
    arguments: argumentsValue,
  }) => ({
    content: "src/consumer.ts:17 calls the changed function.",
    success: true,
    observation: {
      callId,
      tool,
      arguments: argumentsValue,
      source: "src/consumer.ts",
    },
  }),
  onToolResult?: Parameters<typeof runCodexAppServerTurn>[0]["onToolResult"],
  effort: Parameters<typeof runCodexAppServerTurn>[0]["effort"] = "xhigh",
  toolName = "repo_read",
) {
  return runCodexAppServerTurn({
    transport,
    model: "gpt-5.6-sol",
    cwd: "/tmp",
    baseInstructions: "Use only client-controlled repository tools.",
    prompt: "Review the exact head.",
    outputSchema: { type: "object" },
    tools: [
      {
        name: toolName,
        description: "Read one exact-head repository file.",
        inputSchema: { type: "object" },
      },
    ],
    effort,
    signal: new AbortController().signal,
    executeTool,
    observeHostedWeb: async () => ({ content: "hosted web metadata", success: true }),
    ...(onToolResult === undefined ? {} : { onToolResult }),
  });
}

test("app-server sends artifact metadata and inputImage without tracing the PNG", async () => {
  const transport = configuredTransport("artifact_view", { id: "artifact-1" });
  const data = "iVBORw0KGgo+/fixture";
  const observation = {
    provenanceClass: "operator_artifact",
    source: "operator_artifact:artifact-1",
  };
  const turn = await run(
    transport,
    async ({ tool, arguments: args }) => {
      assert.equal(tool, "artifact_view");
      assert.deepEqual(args, { id: "artifact-1" });
      return {
        content: "PNG metadata",
        image: { mimeType: "image/png", data },
        observation,
        success: true,
      };
    },
    undefined,
    undefined,
    "artifact_view",
  );
  assert.deepEqual(
    transport.sent.find((value) => (value as Record<string, unknown>).id === "server-1"),
    {
      id: "server-1",
      result: {
        contentItems: [
          { type: "inputText", text: "PNG metadata" },
          { type: "inputImage", imageUrl: `data:image/png;base64,${data}` },
        ],
        success: true,
      },
    },
  );
  assert.deepEqual(turn.toolTrace[0]?.observation, observation);
  assert.ok(!JSON.stringify(turn.toolTrace).includes(data));
});

test("app-server client sends low effort and retains the dynamic tool trace", async () => {
  const transport = configuredTransport();
  let journaled = false;
  const result = await run(
    transport,
    undefined,
    async (event) => {
      assert.equal(
        transport.sent.some((message) => (message as Record<string, unknown>).id === "server-1"),
        false,
      );
      assert.equal(event.ordinal, 0);
      assert.equal(event.result.success, true);
      journaled = true;
    },
    "low",
  );
  assert.equal(journaled, true);
  assert.deepEqual(result.rawOutput, { broken: true, path: "src/consumer.ts:17" });
  assert.equal(result.toolTrace.length, 1);
  assert.deepEqual(result.usage, {
    inputTokens: 10,
    cachedInputTokens: 3,
    cacheWriteInputTokens: 1,
    outputTokens: 5,
    reasoningTokens: 2,
  });
  assert.equal(transport.stopped, true);
  const threadStart = transport.sent.find(
    (message) => (message as Record<string, unknown>).id === 2,
  ) as Record<string, unknown>;
  const params = threadStart.params as Record<string, unknown>;
  assert.equal(params.permissions, "grom-provider-control-plane");
  assert.equal(params.approvalPolicy, "never");
  assert.deepEqual(params.config, { web_search: "live" });
  assert.deepEqual(params.dynamicTools, [
    {
      type: "function",
      name: "repo_read",
      description: "Read one exact-head repository file.",
      inputSchema: { type: "object" },
    },
  ]);
  const turnStart = transport.sent.find(
    (message) => (message as Record<string, unknown>).id === 3,
  ) as Record<string, unknown>;
  assert.equal((turnStart.params as Record<string, unknown>).effort, "low");
  assert.deepEqual((turnStart.params as Record<string, unknown>).outputSchema, {
    type: "object",
  });
});

test("app-server rejects unadvertised effort before creating a thread or turn", async () => {
  const transport = configuredTransport();
  transport.models = [
    {
      model: "gpt-5.6-sol",
      supportedReasoningEfforts: [{ reasoningEffort: "high" }],
    },
  ];
  await assert.rejects(run(transport, undefined, undefined, "low"), (error: unknown) => {
    assert.ok(error instanceof CodexAppServerProtocolError);
    assert.equal(error.failureCode, "unsupported_contract");
    assert.match(error.message, /effort=low/u);
    assert.equal(error.usage?.inputTokens, 0);
    return true;
  });
  assert.deepEqual(
    transport.sent.map((message) => (message as Record<string, unknown>).method),
    ["initialize", "initialized", "model/list"],
  );
  assert.equal(transport.stopped, true);
});

test("invalid final JSON remains a typed invalid_output with measured usage", async () => {
  const transport = terminalTransport({
    status: "completed",
    error: null,
    items: [{ type: "agentMessage", id: "answer", text: "not JSON" }],
  });
  await assert.rejects(run(transport), (error: unknown) => {
    assert.ok(error instanceof CodexAppServerProtocolError);
    assert.equal(error.failureCode, "invalid_output");
    assert.deepEqual(error.usage, {
      inputTokens: 10,
      cachedInputTokens: 3,
      cacheWriteInputTokens: 1,
      outputTokens: 5,
      reasoningTokens: 2,
    });
    assert.equal(error.toolCalls, 0);
    return true;
  });
});

test("an interrupted app-server stream preserves measured usage and tool calls", async () => {
  const transport = new FakeTransport();
  transport.onSend = (message) => {
    if (message.id === 1) transport.queue.push({ id: 1, result: { userAgent: "codex" } });
    if (message.id === 2) {
      transport.queue.push({ id: 2, result: { thread: { id: "thread-1" } } });
    }
    if (message.id === 3) {
      transport.queue.push({ id: 3, result: { turn: { id: "turn-1" } } });
      transport.queue.push({
        id: "server-1",
        method: "item/tool/call",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          callId: "call-1",
          tool: "repo_read",
          arguments: { path: "src/consumer.ts" },
        },
      });
    }
    if (message.id === "server-1") {
      transport.queue.push(usage);
      transport.queue.end();
    }
  };

  await assert.rejects(run(transport), (error: unknown) => {
    assert.ok(error instanceof CodexAppServerProtocolError);
    assert.match(error.message, /stream ended before turn completion/u);
    assert.deepEqual(error.usage, {
      inputTokens: 10,
      cachedInputTokens: 3,
      cacheWriteInputTokens: 1,
      outputTokens: 5,
      reasoningTokens: 2,
    });
    assert.equal(error.toolCalls, 1);
    return true;
  });
});

test("a transport error after useful work becomes a protocol failure with measured usage", async () => {
  const transport = new FakeTransport();
  transport.onSend = (message) => {
    if (message.id === 1) transport.queue.push({ id: 1, result: { userAgent: "codex" } });
    if (message.id === 2) {
      transport.queue.push({ id: 2, result: { thread: { id: "thread-1" } } });
    }
    if (message.id === 3) {
      transport.queue.push({ id: 3, result: { turn: { id: "turn-1" } } });
      transport.queue.push({
        id: "server-1",
        method: "item/tool/call",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          callId: "call-1",
          tool: "repo_read",
          arguments: { path: "src/consumer.ts" },
        },
      });
    }
    if (message.id === "server-1") {
      transport.queue.push(usage);
      transport.queue.fail(new Error("invalid transport frame"));
    }
  };

  await assert.rejects(run(transport), (error: unknown) => {
    assert.ok(error instanceof CodexAppServerProtocolError);
    assert.match(error.message, /transport failed/u);
    assert.match(error.message, /invalid transport frame/u);
    assert.notEqual(error.usage, null);
    assert.equal(error.toolCalls, 1);
    return true;
  });
});

test("a journal callback error reports its phase and counts the received tool result", async () => {
  for (const [phase, event] of [
    [
      "dynamic tool journal callback",
      {
        id: "server-1",
        method: "item/tool/call",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          callId: "call-1",
          tool: "repo_read",
          arguments: { path: "src/consumer.ts" },
        },
      },
    ],
    [
      "hosted web journal callback",
      {
        method: "item/completed",
        params: {
          item: {
            type: "webSearch",
            id: "web-1",
            action: { type: "search", query: "app-server" },
          },
        },
      },
    ],
  ] as const) {
    const transport = new FakeTransport();
    transport.onSend = (message) => {
      if (message.id === 1) transport.queue.push({ id: 1, result: { userAgent: "codex" } });
      if (message.id === 2) {
        transport.queue.push({ id: 2, result: { thread: { id: "thread-1" } } });
      }
      if (message.id === 3) {
        transport.queue.push({ id: 3, result: { turn: { id: "turn-1" } } });
        transport.queue.push(usage);
        transport.queue.push(event);
      }
    };

    await assert.rejects(
      run(transport, undefined, async () => {
        throw new Error("journal unavailable");
      }),
      (error: unknown) => {
        assert.ok(error instanceof CodexAppServerProtocolError);
        assert.match(error.message, new RegExp(phase, "u"));
        assert.match(error.message, /journal unavailable/u);
        assert.notEqual(error.usage, null);
        assert.equal(error.toolCalls, 1);
        return true;
      },
    );
  }
});

test("ambiguous response retry exhaustion remains a process failure", async () => {
  const transport = terminalTransport({
    status: "failed",
    error: {
      message: "structured output was not accepted",
      codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: null } },
    },
    items: [],
  });
  await assert.rejects(run(transport), (error: unknown) => {
    assert.ok(error instanceof CodexAppServerProtocolError);
    assert.equal(error.failureCode, "process_failed");
    assert.equal(error.toolCalls, 0);
    return true;
  });
});

test("response retry exhaustion preserves structured provider failure status", async () => {
  for (const [httpStatusCode, failureCode] of [
    [429, "rate_limited"],
    [503, "transient_capacity"],
    [401, "provider_unavailable"],
  ] as const) {
    const transport = terminalTransport({
      status: "failed",
      error: {
        message: "response attempts exhausted",
        codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode } },
      },
      items: [],
    });
    await assert.rejects(run(transport), (error: unknown) => {
      assert.ok(error instanceof CodexAppServerProtocolError);
      assert.equal(error.failureCode, failureCode);
      return true;
    });
  }
});

test("app-server client journals only structured hosted search, open and find metadata", async () => {
  const transport = new FakeTransport();
  transport.onSend = (message) => {
    if (message.id === 1) transport.queue.push({ id: 1, result: {} });
    if (message.id === 2) {
      transport.queue.push({ id: 2, result: { thread: { id: "thread-1" } } });
    }
    if (message.id === 3) {
      transport.queue.push({ id: 3, result: { turn: { id: "turn-1" } } });
      for (const item of [
        {
          type: "webSearch",
          id: "web-search",
          query: "fallback query",
          action: { type: "search", query: null, queries: ["first query", "second query"] },
          results: [{ title: "must stay opaque", snippet: "private-looking body" }],
        },
        {
          type: "webSearch",
          id: "web-open",
          query: "",
          action: { type: "openPage", url: "https://docs.example/page" },
        },
        {
          type: "webSearch",
          id: "web-find",
          query: "",
          action: {
            type: "findInPage",
            url: null,
            pattern: "structured event",
          },
        },
      ]) {
        transport.queue.push({ method: "item/completed", params: { item } });
      }
      transport.queue.push(usage);
      transport.queue.push({
        method: "turn/completed",
        params: {
          threadId: "thread-1",
          turn: {
            id: "turn-1",
            status: "completed",
            error: null,
            items: [{ type: "agentMessage", id: "answer", text: '{"ok":true}' }],
          },
        },
      });
    }
  };
  const observed: Record<string, unknown>[] = [];
  const journaled: Record<string, unknown>[] = [];
  const result = await runCodexAppServerTurn({
    transport,
    model: "gpt-5.6-sol",
    cwd: "/tmp",
    baseInstructions: "Use hosted web.",
    prompt: "Review.",
    outputSchema: { type: "object" },
    tools: [],
    effort: "xhigh",
    signal: new AbortController().signal,
    executeTool: async () => ({ content: "unused", success: false }),
    observeHostedWeb: async (event) => {
      observed.push(event);
      return {
        content: JSON.stringify(event.arguments),
        success: event.success,
        observation: { web: event.arguments },
      };
    },
    onToolResult: async (event) => {
      journaled.push(event);
    },
  });

  assert.deepEqual(
    observed.map(({ callId, tool, arguments: argumentsValue }) => ({
      callId,
      tool,
      arguments: argumentsValue,
    })),
    [
      { callId: "web-search:0", tool: "web_search", arguments: { query: "first query" } },
      { callId: "web-search:1", tool: "web_search", arguments: { query: "second query" } },
      {
        callId: "web-open",
        tool: "web_open",
        arguments: { url: "https://docs.example/page" },
      },
      {
        callId: "web-find",
        tool: "web_open",
        arguments: { url: "https://docs.example/page", query: "structured event" },
      },
    ],
  );
  assert.equal(JSON.stringify(observed).includes("private-looking body"), false);
  assert.equal(journaled.length, 4);
  assert.equal(result.toolTrace.length, 4);
});

test("an unrecognized structured hosted web action is journaled, not observed, and does not fail the turn", async () => {
  const transport = new FakeTransport();
  transport.onSend = (message) => {
    if (message.id === 1) transport.queue.push({ id: 1, result: {} });
    if (message.id === 2) {
      transport.queue.push({ id: 2, result: { thread: { id: "thread-1" } } });
    }
    if (message.id === 3) {
      transport.queue.push({ id: 3, result: { turn: { id: "turn-1" } } });
      for (const item of [
        {
          type: "webSearch",
          id: "web-other",
          query: "",
          action: { type: "other", label: "provider-defined field" },
        },
        {
          type: "webSearch",
          id: "web-open",
          query: "",
          action: { type: "openPage", url: "https://docs.example/page" },
        },
      ]) {
        transport.queue.push({ method: "item/completed", params: { item } });
      }
      transport.queue.push(usage);
      transport.queue.push({
        method: "turn/completed",
        params: {
          threadId: "thread-1",
          turn: {
            id: "turn-1",
            status: "completed",
            error: null,
            items: [{ type: "agentMessage", id: "answer", text: '{"ok":true}' }],
          },
        },
      });
    }
  };
  const observed: Record<string, unknown>[] = [];
  const journaled: Record<string, unknown>[] = [];
  const result = await runCodexAppServerTurn({
    transport,
    model: "gpt-5.6-sol",
    cwd: "/tmp",
    baseInstructions: "Use hosted web.",
    prompt: "Review.",
    outputSchema: { type: "object" },
    tools: [],
    effort: "xhigh",
    signal: new AbortController().signal,
    executeTool: async () => ({ content: "unused", success: false }),
    observeHostedWeb: async (event) => {
      observed.push(event);
      return {
        content: JSON.stringify(event.arguments),
        success: event.success,
        observation: { web: event.arguments },
      };
    },
    onToolResult: async (event) => {
      journaled.push(event);
    },
  });

  // observeHostedWeb is the only way to produce a TrustedEvidenceObservation. Unrecognized actions
  // never call it.
  assert.deepEqual(
    observed.map(({ callId }) => callId),
    ["web-open"],
  );
  assert.equal(result.toolTrace.length, 2);
  const unsupportedEntry = result.toolTrace[0];
  assert.equal(unsupportedEntry?.callId, "web-other");
  assert.equal(unsupportedEntry?.success, false);
  assert.equal(unsupportedEntry?.tool, "web_unsupported");
  assert.deepEqual(unsupportedEntry?.arguments, {
    type: "other",
    label: "provider-defined field",
  });
  assert.equal("observation" in (unsupportedEntry ?? {}), false);
  const openEntry = result.toolTrace[1];
  assert.equal(openEntry?.callId, "web-open");
  assert.equal(openEntry?.success, true);
  assert.deepEqual(openEntry?.observation, { web: { url: "https://docs.example/page" } });

  assert.equal(journaled.length, 2);
  assert.equal(journaled[0]?.callId, "web-other");
  assert.equal(journaled[0]?.tool, "web_unsupported");
});

test("a known hosted web action with an unparseable payload is journaled, not fatal", async () => {
  const transport = new FakeTransport();
  transport.onSend = (message) => {
    if (message.id === 1) transport.queue.push({ id: 1, result: {} });
    if (message.id === 2) {
      transport.queue.push({ id: 2, result: { thread: { id: "thread-1" } } });
    }
    if (message.id === 3) {
      transport.queue.push({ id: 3, result: { turn: { id: "turn-1" } } });
      for (const item of [
        { type: "webSearch", id: "web-search-no-action", query: "" },
        { type: "webSearch", id: "web-search-empty", query: "", action: { type: "search" } },
        {
          type: "webSearch",
          id: "web-search-bad-queries",
          query: "",
          action: { type: "search", queries: ["ok", 123] },
        },
        {
          type: "webSearch",
          id: "web-open-good",
          query: "",
          action: { type: "openPage", url: "https://docs.example/known" },
        },
        { type: "webSearch", id: "web-open-no-url", query: "", action: { type: "openPage" } },
        { type: "webSearch", id: "web-find-no-url", query: "", action: { type: "findInPage" } },
        {
          type: "webSearch",
          id: "web-search-alive",
          query: "",
          action: { type: "search", query: "still parsed" },
        },
      ]) {
        transport.queue.push({ method: "item/completed", params: { item } });
      }
      transport.queue.push(usage);
      transport.queue.push({
        method: "turn/completed",
        params: {
          threadId: "thread-1",
          turn: {
            id: "turn-1",
            status: "completed",
            error: null,
            items: [{ type: "agentMessage", id: "answer", text: '{"ok":true}' }],
          },
        },
      });
    }
  };
  const observed: Record<string, unknown>[] = [];
  const result = await runCodexAppServerTurn({
    transport,
    model: "gpt-5.6-sol",
    cwd: "/tmp",
    baseInstructions: "Use hosted web.",
    prompt: "Review.",
    outputSchema: { type: "object" },
    tools: [],
    effort: "xhigh",
    signal: new AbortController().signal,
    executeTool: async () => ({ content: "unused", success: false }),
    observeHostedWeb: async (event) => {
      observed.push(event);
      return { content: "unused", success: true };
    },
  });

  // Valid actions around malformed input still run. A malformed openPage clears the current page so
  // findInPage cannot inherit an outdated URL.
  assert.deepEqual(
    observed.map(({ callId }) => callId),
    ["web-open-good", "web-search-alive"],
  );
  assert.deepEqual(
    result.toolTrace.map((entry) => [entry.callId, entry.tool, entry.success]),
    [
      ["web-search-no-action", "web_unsupported", false],
      ["web-search-empty", "web_unsupported", false],
      ["web-search-bad-queries", "web_unsupported", false],
      ["web-open-good", "web_open", true],
      ["web-open-no-url", "web_unsupported", false],
      ["web-find-no-url", "web_unsupported", false],
      ["web-search-alive", "web_search", true],
    ],
  );
});

test("a malformed structured hosted web action is journaled as web_unsupported without failing the turn", async () => {
  const transport = new FakeTransport();
  transport.onSend = (message) => {
    if (message.id === 1) transport.queue.push({ id: 1, result: {} });
    if (message.id === 2) {
      transport.queue.push({ id: 2, result: { thread: { id: "thread-1" } } });
    }
    if (message.id === 3) {
      transport.queue.push({ id: 3, result: { turn: { id: "turn-1" } } });
      for (const item of [
        { type: "webSearch", id: "web-string-action", query: "", action: "not-an-object" },
        { type: "webSearch", id: "web-numeric-type", query: "", action: { type: 123 } },
        { type: "webSearch", id: "web-empty-action", query: "", action: {} },
      ]) {
        transport.queue.push({ method: "item/completed", params: { item } });
      }
      transport.queue.push(usage);
      transport.queue.push({
        method: "turn/completed",
        params: {
          threadId: "thread-1",
          turn: {
            id: "turn-1",
            status: "completed",
            error: null,
            items: [{ type: "agentMessage", id: "answer", text: '{"ok":true}' }],
          },
        },
      });
    }
  };
  const observed: Record<string, unknown>[] = [];
  const result = await runCodexAppServerTurn({
    transport,
    model: "gpt-5.6-sol",
    cwd: "/tmp",
    baseInstructions: "Use hosted web.",
    prompt: "Review.",
    outputSchema: { type: "object" },
    tools: [],
    effort: "xhigh",
    signal: new AbortController().signal,
    executeTool: async () => ({ content: "unused", success: false }),
    observeHostedWeb: async (event) => {
      observed.push(event);
      return { content: "unused", success: true };
    },
  });

  // A string action, { type: 123 }, and {} all leave observeHostedWeb uncalled.
  assert.equal(observed.length, 0);
  assert.equal(result.toolTrace.length, 3);
  const [stringAction, numericType, emptyAction] = result.toolTrace;
  assert.equal(stringAction?.callId, "web-string-action");
  assert.equal(stringAction?.tool, "web_unsupported");
  assert.equal(stringAction?.success, false);
  assert.equal(stringAction?.arguments, "not-an-object");
  assert.equal(numericType?.callId, "web-numeric-type");
  assert.equal(numericType?.tool, "web_unsupported");
  assert.equal(numericType?.success, false);
  assert.deepEqual(numericType?.arguments, { type: 123 });
  assert.equal(emptyAction?.callId, "web-empty-action");
  assert.equal(emptyAction?.tool, "web_unsupported");
  assert.equal(emptyAction?.success, false);
  assert.deepEqual(emptyAction?.arguments, {});
});

test("app-server client returns a bounded failed tool result and keeps the turn alive", async () => {
  const transport = configuredTransport();
  const result = await run(transport, async () => {
    throw new Error("ENOENT /host/private/path");
  });
  assert.equal(result.toolTrace.length, 1);
  assert.equal(result.toolTrace[0]?.success, false);
  const response = transport.sent.find(
    (message) => (message as Record<string, unknown>).id === "server-1",
  ) as Record<string, unknown>;
  assert.equal((response.result as Record<string, unknown>).success, false);
  assert.equal(JSON.stringify(response).includes("/host/private/path"), false);
});

test("app-server client retains bounded error code and redacted detail", async () => {
  const transport = new FakeTransport();
  transport.onSend = (message) => {
    if (message.id === 1) transport.queue.push({ id: 1, result: { userAgent: "codex" } });
    if (message.id === 2) {
      transport.queue.push({ id: 2, result: { thread: { id: "thread-1" } } });
    }
    if (message.id === 3) {
      transport.queue.push({ id: 3, result: { turn: { id: "turn-1" } } });
      transport.queue.push({
        method: "error",
        params: {
          error: {
            code: "provider_error",
            message: `upstream rejected ${"s".repeat(48)}`,
          },
        },
      });
    }
  };

  await assert.rejects(
    run(transport),
    /error notification code=provider_error message=upstream rejected \[opaque\]/u,
  );
  assert.equal(transport.stopped, true);
});

test("app-server client leaves repeated tool calls to the provider-owned turn", async () => {
  const transport = new FakeTransport();
  let call = 0;
  transport.onSend = (message) => {
    if (message.id === 1) transport.queue.push({ id: 1, result: {} });
    if (message.id === 2) {
      transport.queue.push({ id: 2, result: { thread: { id: "thread-1" } } });
    }
    if (message.id === 3) {
      transport.queue.push({ id: 3, result: { turn: { id: "turn-1" } } });
      transport.queue.push({
        id: `server-${String(++call)}`,
        method: "item/tool/call",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          callId: `call-${String(call)}`,
          tool: "repo_read",
          arguments: { path: "src/consumer.ts" },
        },
      });
    } else if (typeof message.id === "string" && message.id.startsWith("server-")) {
      if (call < 3) {
        transport.queue.push({
          id: `server-${String(++call)}`,
          method: "item/tool/call",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            callId: `call-${String(call)}`,
            tool: "repo_read",
            arguments: { path: "src/consumer.ts" },
          },
        });
      } else {
        transport.queue.push(usage);
        transport.queue.push({
          method: "turn/completed",
          params: {
            threadId: "thread-1",
            turn: {
              id: "turn-1",
              status: "completed",
              error: null,
              items: [{ type: "agentMessage", id: "agent-1", text: '{"complete":true}' }],
            },
          },
        });
      }
    }
  };
  const result = await run(transport);
  assert.equal(result.toolTrace.length, 3);
  assert.deepEqual(
    result.toolTrace.map(({ tool, arguments: argumentsValue }) => ({
      tool,
      arguments: argumentsValue,
    })),
    Array.from({ length: 3 }, () => ({
      tool: "repo_read",
      arguments: { path: "src/consumer.ts" },
    })),
  );
});

test("app-server client rejects builtin command execution even with a successful turn", async () => {
  const transport = new FakeTransport();
  transport.onSend = (message) => {
    if (message.id === 1) transport.queue.push({ id: 1, result: {} });
    if (message.id === 2) {
      transport.queue.push({ id: 2, result: { thread: { id: "thread-1" } } });
    }
    if (message.id === 3) {
      transport.queue.push({
        method: "item/completed",
        params: { item: { type: "commandExecution", id: "builtin-1" } },
      });
    }
  };
  await assert.rejects(run(transport), /forbidden builtin tool item: commandExecution/);
  assert.equal(transport.stopped, true);
});

test("app-server client rejects unknown server requests", async () => {
  const transport = new FakeTransport();
  transport.onSend = (message) => {
    if (message.id === 1) transport.queue.push({ id: 1, result: {} });
    if (message.id === 2) {
      transport.queue.push({ id: 2, result: { thread: { id: "thread-1" } } });
    }
    if (message.id === 3) {
      transport.queue.push({
        id: "approval-1",
        method: "item/permissions/requestApproval",
        params: {},
      });
    }
  };
  await assert.rejects(run(transport), CodexAppServerProtocolError);
});

test("app-server client rejects a tool call for another turn", async () => {
  const transport = configuredTransport();
  const original = transport.onSend;
  transport.onSend = (message) => {
    if (message.id === 3) {
      transport.queue.push({ id: 3, result: { turn: { id: "turn-1" } } });
      transport.queue.push({
        id: "server-1",
        method: "item/tool/call",
        params: {
          threadId: "thread-1",
          turnId: "turn-other",
          callId: "call-1",
          namespace: null,
          tool: "repo_read",
          arguments: { path: "src/consumer.ts" },
        },
      });
      return;
    }
    original(message);
  };
  await assert.rejects(run(transport), /dynamic tool target identity mismatch/);
});
