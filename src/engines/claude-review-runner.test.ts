import assert from "node:assert/strict";
import test from "node:test";
import type { McpSdkServerConfigWithInstance } from "@anthropic-ai/claude-agent-sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
import { repositoryDynamicTools } from "../repository-tool-broker.js";
import { toolInputShape } from "./claude-output-channel.js";
import {
  queryWithEffort,
  runClaudeReviewTurn,
  serveClaudeReviewSession,
} from "./claude-review-runner.js";
import { redact, ToolBridge, zeroTurnUsage } from "./claude-tool-bridge.js";

function shapeOf(name: string) {
  const spec = repositoryDynamicTools.find((tool) => tool.name === name);
  assert.ok(spec !== undefined, `tool ${name} is absent`);
  return z.object(toolInputShape(spec.inputSchema));
}

test("schema conversion preserves required fields and bounds for repo_read", () => {
  const schema = shapeOf("repo_read");

  assert.equal(schema.safeParse({ path: "src/a.ts" }).success, true);
  assert.equal(schema.safeParse({ path: "src/a.ts", startLine: 1, endLine: 40 }).success, true);
  assert.equal(schema.safeParse({}).success, false);
  assert.equal(schema.safeParse({ path: "" }).success, false);
  assert.equal(schema.safeParse({ path: "src/a.ts", startLine: 0 }).success, false);
  assert.equal(schema.safeParse({ path: "src/a.ts", startLine: 1.5 }).success, false);
});

test("schema conversion preserves optional fields and upper bounds for repo_changes", () => {
  const schema = shapeOf("repo_changes");

  assert.equal(schema.safeParse({}).success, true);
  assert.equal(schema.safeParse({ cursor: 0, pageSize: 500 }).success, true);
  assert.equal(schema.safeParse({ pageSize: 501 }).success, false);
  assert.equal(schema.safeParse({ cursor: -1 }).success, false);
});

test("the converter accepts every broker tool", () => {
  for (const spec of repositoryDynamicTools) {
    const shape = toolInputShape(spec.inputSchema);
    assert.ok(Object.keys(shape).length > 0, `${spec.name} lost its properties`);
  }
  assert.ok(repositoryDynamicTools.length > 0);
});

test("the tool bridge forwards calls and resolves responses by ID", async () => {
  const sent: Record<string, unknown>[] = [];
  const bridge = new ToolBridge((line: string) =>
    sent.push(JSON.parse(line) as Record<string, unknown>),
  );

  const pending = bridge.call("repo_read", { path: "src/a.ts" });
  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.type, "tool_call");
  assert.equal(sent[0]?.tool, "repo_read");
  assert.deepEqual(sent[0]?.arguments, { path: "src/a.ts" });

  bridge.settle({
    type: "tool_result",
    id: String(sent[0]?.id),
    content: "src/a.ts:17 calls the changed function.",
    success: true,
    review_completion_authorized: false,
  });

  assert.deepEqual(await pending, {
    content: "src/a.ts:17 calls the changed function.",
    success: true,
    review_completion_authorized: false,
  });
});

test("the tool bridge matches concurrent calls to their responses independently", async () => {
  const sent: Record<string, unknown>[] = [];
  const bridge = new ToolBridge((line: string) =>
    sent.push(JSON.parse(line) as Record<string, unknown>),
  );

  const first = bridge.call("repo_read", { path: "a.ts" });
  const second = bridge.call("repo_search", { query: "token" });
  assert.notEqual(sent[0]?.id, sent[1]?.id);

  bridge.settle({
    type: "tool_result",
    id: String(sent[1]?.id),
    content: "second",
    success: false,
    review_completion_authorized: false,
  });
  bridge.settle({
    type: "tool_result",
    id: String(sent[0]?.id),
    content: "first",
    success: true,
    review_completion_authorized: true,
  });

  assert.deepEqual(await first, {
    content: "first",
    success: true,
    review_completion_authorized: true,
  });
  assert.deepEqual(await second, {
    content: "second",
    success: false,
    review_completion_authorized: false,
  });
});

test("a response for an unknown call leaves the bridge running", () => {
  const bridge = new ToolBridge(() => undefined);
  assert.doesNotThrow(() =>
    bridge.settle({
      type: "tool_result",
      id: "unknown",
      content: "",
      success: true,
      review_completion_authorized: false,
    }),
  );
});

const reviewRequest = {
  type: "request",
  prompt: "provider prompt",
  baseInstructions: "controller owns policy",
  model: "claude-opus-5",
  effort: "high",
  outputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["schema_version"],
    properties: { schema_version: { const: "review.v5" } },
  },
  tools: repositoryDynamicTools.map(({ name, description, inputSchema }) => ({
    name,
    description,
    inputSchema,
  })),
  review_completion_authorized: false,
} as const;

function messages(overrides: {
  readonly init?: Record<string, unknown>;
  readonly result?: Record<string, unknown>;
}): AsyncIterable<never> {
  const init = {
    type: "system",
    subtype: "init",
    apiKeySource: "oauth",
    tools: ["WebSearch", "WebFetch", "StructuredOutput"],
    mcp_servers: [{ name: "grom", status: "connected" }],
    fast_mode_state: "off",
    ...overrides.init,
  };
  const result = {
    type: "result",
    subtype: "success",
    usage: {
      input_tokens: 10,
      cache_read_input_tokens: 3,
      cache_creation_input_tokens: 1,
      output_tokens: 5,
      output_tokens_details: { thinking_tokens: 2 },
    },
    permission_denials: [],
    fast_mode_state: "off",
    structured_output: { schema_version: "review.v5" },
    ...overrides.result,
  };
  return (async function* stream() {
    yield init as never;
    yield result as never;
  })();
}

test("Claude SDK releases the low-effort prompt only when the catalog supports it", async () => {
  for (const supported of [true, false]) {
    let closed = false;
    let dispatched: Promise<IteratorResult<unknown>> | undefined;
    const terminal = await runClaudeReviewTurn({
      request: { ...reviewRequest, effort: "low" },
      bridge: new ToolBridge(() => undefined),
      executable: "/opt/grom/claude",
      query: (parameters) =>
        queryWithEffort(parameters, ({ prompt, options }) => {
          assert.equal(options?.effort, "low");
          assert.notEqual(typeof prompt, "string");
          if (typeof prompt === "string") assert.fail("prompt was sent before validation");
          dispatched = prompt[Symbol.asyncIterator]().next();
          return {
            [Symbol.asyncIterator]: () => messages({})[Symbol.asyncIterator](),
            close: () => {
              closed = true;
            },
            supportedModels: async () => [
              {
                value: "opus",
                resolvedModel: reviewRequest.model,
                displayName: "Opus",
                description: "",
                supportedEffortLevels: supported ? ["low", "high"] : ["high"],
              },
            ],
          };
        }),
    });
    assert.equal(closed, !supported);
    if (supported) {
      assert.equal(terminal.outcome, "completed");
      assert.deepEqual(await dispatched, {
        done: false,
        value: {
          type: "user",
          message: { role: "user", content: reviewRequest.prompt },
          parent_tool_use_id: null,
        },
      });
    } else {
      assert.equal(terminal.failureCode, "unsupported_contract");
      assert.deepEqual(terminal.usage, zeroTurnUsage);
      assert.equal((await dispatched)?.done, true);
    }
  }
});

test("the model receives repository tools through MCP and only the two native hosted web tools", async () => {
  let captured: Record<string, unknown> | undefined;
  const terminal = await runClaudeReviewTurn({
    request: reviewRequest,
    bridge: new ToolBridge(() => undefined),
    executable: "/opt/grom/claude",
    query: ((parameters: { options?: unknown }) => {
      captured = parameters.options as Record<string, unknown>;
      return messages({});
    }) as never,
  });

  assert.equal(terminal.outcome, "completed");
  assert.deepEqual(Object.keys(captured?.mcpServers as Record<string, unknown>), ["grom"]);
  assert.deepEqual(captured?.allowedTools, [
    ...repositoryDynamicTools.map(({ name }) => `mcp__grom__${name}`),
    "WebSearch",
    "WebFetch",
  ]);
  assert.deepEqual(captured?.tools, ["WebSearch", "WebFetch"]);
  assert.deepEqual(captured?.settingSources, []);
  assert.deepEqual(captured?.agents, {});
  assert.deepEqual(captured?.skills, []);
  assert.deepEqual(captured?.plugins, []);
  assert.equal(captured?.permissionMode, "dontAsk");
  assert.equal(captured?.persistSession, false);
  assert.equal(captured?.strictMcpConfig, true);
  assert.equal("maxTurns" in (captured ?? {}), false);
  assert.deepEqual(captured?.outputFormat, {
    type: "json_schema",
    schema: reviewRequest.outputSchema,
  });
});

test("optional usage details do not discard measured usage", async () => {
  const cases = [
    {
      usage: {
        input_tokens: 10,
        cache_read_input_tokens: 3,
        cache_creation_input_tokens: 1,
        output_tokens: 5,
      },
      expected: {
        inputTokens: 10,
        cachedInputTokens: 3,
        cacheWriteInputTokens: 1,
        outputTokens: 5,
        reasoningTokens: 0,
      },
    },
    {
      usage: {
        input_tokens: 10,
        cache_read_input_tokens: null,
        cache_creation_input_tokens: null,
        output_tokens: 5,
        output_tokens_details: null,
      },
      expected: {
        inputTokens: 10,
        cachedInputTokens: 0,
        cacheWriteInputTokens: 0,
        outputTokens: 5,
        reasoningTokens: 0,
      },
    },
  ] as const;

  for (const { usage, expected } of cases) {
    const terminal = await runClaudeReviewTurn({
      request: reviewRequest,
      bridge: new ToolBridge(() => undefined),
      executable: "/opt/grom/claude",
      query: (() => messages({ result: { usage } })) as never,
    });

    assert.equal(terminal.outcome, "completed");
    assert.deepEqual(terminal.usage, expected);
  }
});

test("invalid thinking usage is treated as unknown", async () => {
  const terminal = await runClaudeReviewTurn({
    request: reviewRequest,
    bridge: new ToolBridge(() => undefined),
    executable: "/opt/grom/claude",
    query: (() =>
      messages({
        result: {
          usage: {
            input_tokens: 10,
            cache_read_input_tokens: 3,
            cache_creation_input_tokens: 1,
            output_tokens: 5,
            output_tokens_details: { thinking_tokens: -1 },
          },
        },
      })) as never,
  });

  assert.equal(terminal.outcome, "completed");
  assert.equal(terminal.usage, undefined);
});

test("the Stop hook keeps the same Claude session running until the coordinator authorizes completion", async () => {
  let captured: Record<string, unknown> | undefined;
  const sent: Record<string, unknown>[] = [];
  const bridge = new ToolBridge((line) => sent.push(JSON.parse(line) as Record<string, unknown>));
  await runClaudeReviewTurn({
    request: reviewRequest,
    bridge,
    executable: "/opt/grom/claude",
    query: ((parameters: { options?: unknown }) => {
      captured = parameters.options as Record<string, unknown>;
      return messages({});
    }) as never,
  });
  const hooks = captured?.hooks as {
    Stop: readonly {
      readonly hooks: readonly ((...args: never[]) => Promise<Record<string, unknown>>)[];
    }[];
  };
  const stop = hooks.Stop[0]?.hooks[0];
  assert.ok(stop !== undefined);

  for (let attempt = 0; attempt < 9; attempt += 1) {
    const blocked = await stop();
    assert.equal(blocked.decision, "block");
    assert.match(String(blocked.reason), /request_review_completion/u);
  }

  const pending = bridge.call("repo_read", { path: "src/a.ts" });
  bridge.settle({
    type: "tool_result",
    id: String(sent[0]?.id),
    content: "fresh exact-head evidence",
    success: true,
    review_completion_authorized: true,
  });
  await pending;
  assert.deepEqual(await stop(), {});
});

test("Claude MCP surfaces artifact metadata and an image in a single tool result", async (t) => {
  const image = { mimeType: "image/png", data: "iVBORw0KGgo+/fixture" } as const;
  const spec = {
    name: "artifact_view",
    description: "View PNG",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  } as const;
  let bridge: ToolBridge;
  bridge = new ToolBridge((line) => {
    const call = JSON.parse(line) as Record<string, unknown>;
    assert.equal(call.tool, spec.name);
    assert.deepEqual(call.arguments, { id: "artifact-1" });
    bridge.settle({
      type: "tool_result",
      id: String(call.id),
      content: "PNG metadata",
      image,
      success: true,
      review_completion_authorized: false,
    });
  });
  let server: McpSdkServerConfigWithInstance | undefined;
  await runClaudeReviewTurn({
    request: { ...reviewRequest, tools: [spec] },
    bridge,
    executable: "/opt/grom/claude",
    query: ((parameters: {
      options: { mcpServers: Record<string, McpSdkServerConfigWithInstance> };
    }) => {
      server = parameters.options.mcpServers.grom;
      return messages({
        init: { tools: ["WebSearch", "WebFetch", "StructuredOutput", "mcp__grom__artifact_view"] },
      });
    }) as never,
  });
  assert.ok(server);
  const instance = server.instance;
  const client = new Client({ name: "test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([instance.connect(serverTransport), client.connect(clientTransport)]);
  t.after(async () => {
    await client.close();
    await instance.close();
  });
  const result = await client.callTool({ name: spec.name, arguments: { id: "artifact-1" } });
  assert.equal(result.isError, false);
  assert.deepEqual(result.content, [
    { type: "text", text: "PNG metadata" },
    { type: "image", ...image },
  ]);
  assert.equal(
    redact(`bad PNG data:image/png;base64,${image.data}`),
    "bad PNG data:image/png;base64,[image redacted]",
  );
});

test("Claude MCP forwards an invalid completion call to the shared state machine without repairing it locally", async (t) => {
  const request = {
    ...reviewRequest,
    tools: [
      {
        name: "request_review_completion",
        description: "request completion",
        inputSchema: {
          type: "object",
          additionalProperties: false,
          required: [],
          properties: {},
        },
      },
    ],
  } as const;
  const calls: Record<string, unknown>[] = [];
  let bridge: ToolBridge;
  bridge = new ToolBridge((line) => {
    const call = JSON.parse(line) as Record<string, unknown>;
    calls.push(call);
    bridge.settle({
      type: "tool_result",
      id: String(call.id),
      content: "request_review_completion takes no arguments.",
      success: false,
      review_completion_authorized: false,
    });
  });
  let options: Record<string, unknown> | undefined;
  await runClaudeReviewTurn({
    request,
    bridge,
    executable: "/opt/grom/claude",
    query: ((parameters: { options?: unknown }) => {
      options = parameters.options as Record<string, unknown>;
      return messages({
        init: {
          tools: [
            "WebSearch",
            "WebFetch",
            "StructuredOutput",
            "mcp__grom__request_review_completion",
          ],
        },
      });
    }) as never,
  });

  assert.ok(options !== undefined);
  const config = (options.mcpServers as Record<string, McpSdkServerConfigWithInstance>).grom;
  assert.ok(config !== undefined);
  const client = new Client({ name: "test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([config.instance.connect(serverTransport), client.connect(clientTransport)]);
  t.after(async () => {
    await client.close();
    await config.instance.close();
  });

  const result = await client.callTool({
    name: "request_review_completion",
    arguments: { unexpected: true },
  });

  assert.equal(result.isError, true);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]?.arguments, { unexpected: true });
});

test("unsupported hosted web signals are journaled as web_unsupported and the turn continues", async () => {
  const sent: Record<string, unknown>[] = [];
  const stream = (async function* messagesWithBrokenHostedWeb() {
    yield {
      type: "system",
      subtype: "init",
      apiKeySource: "oauth",
      tools: ["WebSearch", "WebFetch", "StructuredOutput"],
      mcp_servers: [{ name: "grom", status: "connected" }],
      fast_mode_state: "off",
    };
    yield {
      type: "assistant",
      message: {
        content: [{ type: "tool_use", id: "search-broken", name: "WebSearch", input: {} }],
      },
    };
    yield {
      type: "user",
      message: {
        content: [{ type: "tool_result", tool_use_id: "search-broken", content: "opaque" }],
      },
      tool_use_result: { results: [], durationSeconds: 1 },
    };
    yield {
      type: "assistant",
      message: {
        content: [
          { type: "tool_use", id: "fetch-broken", name: "WebFetch", input: { prompt: "no url" } },
        ],
      },
    };
    yield {
      type: "user",
      message: {
        content: [{ type: "tool_result", tool_use_id: "fetch-broken", content: "opaque" }],
      },
      tool_use_result: { bytes: 1, durationMs: 2 },
    };
    yield {
      type: "assistant",
      message: {
        content: [{ type: "tool_use", id: "", name: "WebSearch", input: { query: "orphan" } }],
      },
    };
    yield {
      type: "assistant",
      message: {
        content: [
          { type: "tool_use", id: "dup-1", name: "WebSearch", input: { query: "twice" } },
          { type: "tool_use", id: "dup-1", name: "WebSearch", input: { query: "twice" } },
          { type: "tool_use", id: "novel-1", name: "WebNavigate", input: { url: "https://x" } },
        ],
      },
    };
    yield {
      type: "user",
      message: {
        content: [{ type: "tool_result", tool_use_id: "dup-1", content: "opaque" }],
      },
      tool_use_result: { query: "twice", results: [], durationSeconds: 1 },
    };
    yield {
      type: "result",
      subtype: "success",
      usage: {},
      permission_denials: [],
      fast_mode_state: "off",
      structured_output: { schema_version: "review.v5" },
    };
  })();

  const terminal = await runClaudeReviewTurn({
    request: reviewRequest,
    bridge: new ToolBridge((line) => sent.push(JSON.parse(line) as Record<string, unknown>)),
    executable: "/opt/grom/claude",
    query: (() => stream) as never,
  });

  assert.equal(terminal.outcome, "completed");
  const hosted = sent.filter(({ type }) => type === "hosted_web_event");
  const unsupported = hosted.filter(({ tool }) => tool === "web_unsupported");
  assert.equal(unsupported.length, 5);
  for (const event of unsupported) assert.equal(event.success, false);
  const ids = unsupported.map(({ id }) => String(id));
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(ids.includes("dup-1"), false);
  const searches = hosted.filter(({ tool }) => tool === "web_search");
  assert.equal(searches.length, 1);
});

test("Claude forwards only structured metadata from native WebSearch and WebFetch", async () => {
  const sent: Record<string, unknown>[] = [];
  const stream = (async function* messagesWithHostedWeb() {
    yield {
      type: "system",
      subtype: "init",
      apiKeySource: "oauth",
      tools: ["WebSearch", "WebFetch", "StructuredOutput"],
      mcp_servers: [{ name: "grom", status: "connected" }],
      fast_mode_state: "off",
    };
    yield {
      type: "assistant",
      message: {
        content: [
          { type: "tool_use", id: "search-1", name: "WebSearch", input: { query: "SDK docs" } },
        ],
      },
    };
    yield {
      type: "user",
      message: {
        content: [{ type: "tool_result", tool_use_id: "search-1", content: "opaque result" }],
      },
      tool_use_result: {
        query: "SDK docs",
        results: [
          {
            tool_use_id: "search-1",
            content: [{ title: "SDK", url: "https://docs.example/sdk" }],
          },
          "must not cross the bridge",
        ],
        durationSeconds: 1,
      },
    };
    yield {
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            id: "fetch-1",
            name: "WebFetch",
            input: { url: "https://docs.example/start", prompt: "Read it" },
          },
        ],
      },
    };
    yield {
      type: "user",
      message: {
        content: [{ type: "tool_result", tool_use_id: "fetch-1", content: "opaque page" }],
      },
      tool_use_result: {
        bytes: 1000,
        code: 200,
        codeText: "OK",
        result: "full page must not cross the bridge",
        durationMs: 20,
        url: "https://docs.example/final",
      },
    };
    yield {
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            id: "search-failed",
            name: "WebSearch",
            input: { query: "unavailable source" },
          },
        ],
      },
    };
    yield {
      type: "result",
      subtype: "success",
      usage: {},
      permission_denials: [],
      fast_mode_state: "off",
      structured_output: { schema_version: "review.v5" },
    };
  })();

  const terminal = await runClaudeReviewTurn({
    request: reviewRequest,
    bridge: new ToolBridge((line) => sent.push(JSON.parse(line) as Record<string, unknown>)),
    executable: "/opt/grom/claude",
    query: (() => stream) as never,
  });

  assert.equal(terminal.outcome, "completed");
  assert.deepEqual(sent, [
    {
      type: "hosted_web_event",
      id: "search-1",
      tool: "web_search",
      arguments: { query: "SDK docs" },
      success: true,
    },
    {
      type: "hosted_web_event",
      id: "fetch-1",
      tool: "web_open",
      arguments: {
        url: "https://docs.example/start",
        finalUrl: "https://docs.example/final",
        status: "200 OK",
      },
      success: true,
    },
    {
      type: "hosted_web_event",
      id: "search-failed",
      tool: "web_search",
      arguments: { query: "unavailable source" },
      success: false,
    },
  ]);
  assert.equal(JSON.stringify(sent).includes("must not cross"), false);
});

test("the turn reports complete usage, including cache reads and reasoning", async () => {
  const terminal = await runClaudeReviewTurn({
    request: reviewRequest,
    bridge: new ToolBridge(() => undefined),
    executable: "/opt/grom/claude",
    query: (() => messages({})) as never,
  });

  assert.deepEqual(terminal.usage, {
    inputTokens: 10,
    cachedInputTokens: 3,
    cacheWriteInputTokens: 1,
    outputTokens: 5,
    reasoningTokens: 2,
  });
  assert.deepEqual(terminal.rawOutput, { schema_version: "review.v5" });
});

test("partial provider usage remains unknown", async () => {
  const terminal = await runClaudeReviewTurn({
    request: reviewRequest,
    bridge: new ToolBridge(() => undefined),
    executable: "/opt/grom/claude",
    query: (() =>
      messages({
        result: {
          subtype: "error_during_execution",
          terminal_reason: "model_error",
          usage: { input_tokens: 0 },
        },
      })) as never,
  });

  assert.equal(terminal.outcome, "failed");
  assert.equal(terminal.usage, undefined);
});

test("an unrecognized MCP server or built-in tool stops the turn", async () => {
  const foreignServer = await runClaudeReviewTurn({
    request: reviewRequest,
    bridge: new ToolBridge(() => undefined),
    executable: "/opt/grom/claude",
    query: (() =>
      messages({ init: { mcp_servers: [{ name: "atlassian", status: "connected" }] } })) as never,
  });
  assert.equal(foreignServer.outcome, "failed");
  assert.equal(foreignServer.failureCode, "unsafe_init");
  assert.match(foreignServer.diagnostic ?? "", /mcp_servers=atlassian/);

  const oauthWithoutWebFetch = await runClaudeReviewTurn({
    request: reviewRequest,
    bridge: new ToolBridge(() => undefined),
    executable: "/opt/grom/claude",
    query: (() =>
      messages({
        init: { tools: ["mcp__grom__repo_read", "WebSearch", "StructuredOutput"] },
      })) as never,
  });
  assert.equal(oauthWithoutWebFetch.outcome, "completed");

  const missingHostedTool = await runClaudeReviewTurn({
    request: reviewRequest,
    bridge: new ToolBridge(() => undefined),
    executable: "/opt/grom/claude",
    query: (() =>
      messages({
        init: { tools: ["mcp__grom__repo_read", "StructuredOutput"] },
      })) as never,
  });
  assert.equal(missingHostedTool.outcome, "failed");
  assert.equal(missingHostedTool.failureCode, "unsafe_init");
  assert.match(missingHostedTool.diagnostic ?? "", /missing_hosted_web/);

  const builtinTool = await runClaudeReviewTurn({
    request: reviewRequest,
    bridge: new ToolBridge(() => undefined),
    executable: "/opt/grom/claude",
    query: (() => messages({ init: { tools: ["Bash"] } })) as never,
  });
  assert.equal(builtinTool.outcome, "failed");
  assert.equal(builtinTool.failureCode, "unsafe_init");
  assert.match(builtinTool.diagnostic ?? "", /unexpected_tools=Bash/);

  const badApiKeySource = await runClaudeReviewTurn({
    request: reviewRequest,
    bridge: new ToolBridge(() => undefined),
    executable: "/opt/grom/claude",
    query: (() => messages({ init: { apiKeySource: "apiKey" } })) as never,
  });
  assert.equal(badApiKeySource.outcome, "failed");
  assert.equal(badApiKeySource.failureCode, "unsafe_init");
  assert.match(badApiKeySource.diagnostic ?? "", /apiKeySource=apiKey/);

  const fastModeOn = await runClaudeReviewTurn({
    request: reviewRequest,
    bridge: new ToolBridge(() => undefined),
    executable: "/opt/grom/claude",
    query: (() => messages({ init: { fast_mode_state: "on" } })) as never,
  });
  assert.equal(fastModeOn.outcome, "failed");
  assert.equal(fastModeOn.failureCode, "unsafe_init");
  assert.match(fastModeOn.diagnostic ?? "", /fast_mode_state=on/);
});

test("the provider's stop reason maps to an engine failure code", async () => {
  const cases: readonly (readonly [Record<string, unknown>, string])[] = [
    [{ subtype: "error_during_execution", terminal_reason: "blocking_limit" }, "rate_limited"],
    [
      { subtype: "error_during_execution", terminal_reason: "rapid_refill_breaker" },
      "rate_limited",
    ],
    [{ subtype: "error_during_execution", terminal_reason: "model_error" }, "transient_capacity"],
    [{ subtype: "error_during_execution", terminal_reason: "prompt_too_long" }, "budget_exhausted"],
    [{ subtype: "error_max_turns" }, "budget_exhausted"],
    [{ subtype: "error_max_structured_output_retries" }, "invalid_output"],
    [
      {
        subtype: "error_during_execution",
        errors: ["API Error: Request rejected (429) · All 4 accounts exhausted. Retry in 60s."],
      },
      "rate_limited",
    ],
    [
      {
        subtype: "error_during_execution",
        result: "API Error: Request rejected (429) · All 4 accounts exhausted. Retry in 60s.",
      },
      "provider_unavailable",
    ],
    [{ subtype: "error_during_execution" }, "provider_unavailable"],
    [
      {
        subtype: "success",
        is_error: true,
        terminal_reason: "api_error",
        api_error_status: 429,
        result: "API Error: Request rejected (429) · No account can serve this request",
      },
      "rate_limited",
    ],
    [
      {
        subtype: "success",
        is_error: true,
        terminal_reason: "api_error",
        result: "API Error: Request rejected (429) · No account can serve this request",
      },
      "provider_unavailable",
    ],
  ];

  for (const [result, expected] of cases) {
    const terminal = await runClaudeReviewTurn({
      request: reviewRequest,
      bridge: new ToolBridge(() => undefined),
      executable: "/opt/grom/claude",
      query: (() => messages({ result })) as never,
    });
    assert.equal(terminal.outcome, "failed");
    assert.equal(terminal.failureCode, expected, JSON.stringify(result));
  }
});

test("SDK exception after a typed 429 terminal preserves zero usage for failover", async () => {
  const stream = messages({
    result: {
      subtype: "error_during_execution",
      is_error: true,
      structured_output: undefined,
      errors: ["API Error: Request rejected (429) · All 4 accounts exhausted. Retry in 60s."],
      usage: {
        input_tokens: 0,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
        output_tokens: 0,
      },
    },
  });
  const terminal = await runClaudeReviewTurn({
    request: reviewRequest,
    bridge: new ToolBridge(() => undefined),
    executable: "/opt/grom/claude",
    query: (() => ({
      async *[Symbol.asyncIterator]() {
        for await (const message of stream) yield message;
        throw new Error("Claude Code returned an error result: accounts exhausted");
      },
    })) as never,
  });

  assert.equal(terminal.outcome, "failed");
  assert.equal(terminal.failureCode, "rate_limited");
  assert.deepEqual(terminal.usage, {
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheWriteInputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
  });
});

test("failed terminal requires explicit cache counters before reporting zero usage", async () => {
  const terminal = await runClaudeReviewTurn({
    request: reviewRequest,
    bridge: new ToolBridge(() => undefined),
    executable: "/opt/grom/claude",
    query: (() =>
      messages({
        result: {
          subtype: "error_during_execution",
          is_error: true,
          structured_output: undefined,
          errors: ["API Error: Request rejected (429) · All 4 accounts exhausted."],
          usage: {
            input_tokens: 0,
            cache_read_input_tokens: null,
            cache_creation_input_tokens: null,
            output_tokens: 0,
          },
        },
      })) as never,
  });

  assert.equal(terminal.outcome, "failed");
  assert.equal(terminal.failureCode, "rate_limited");
  assert.equal(terminal.usage, undefined);
});

test("prose before an object is rejected as structured output", async () => {
  const review = JSON.stringify({ schema_version: "review.v5" });
  const terminal = await runClaudeReviewTurn({
    request: reviewRequest,
    bridge: new ToolBridge(() => undefined),
    executable: "/opt/grom/claude",
    query: (() =>
      messages({
        result: {
          structured_output: undefined,
          result: `I have complete coverage of the 7 changed files.\n\n\u0060\u0060\u0060json\n${review}\n\u0060\u0060\u0060`,
        },
      })) as never,
  });

  assert.equal(terminal.outcome, "failed");
  assert.equal(terminal.failureCode, "invalid_output");
});

test("a successful turn without structured_output fails output validation", async () => {
  const terminal = await runClaudeReviewTurn({
    request: reviewRequest,
    bridge: new ToolBridge(() => undefined),
    executable: "/opt/grom/claude",
    query: (() => messages({ result: { structured_output: undefined } })) as never,
  });

  assert.equal(terminal.outcome, "failed");
  assert.equal(terminal.failureCode, "invalid_output");
});

class Lines implements AsyncIterable<string> {
  readonly #values: string[] = [];
  readonly #waiters: ((value: IteratorResult<string>) => void)[] = [];
  #ended = false;

  push(value: string): void {
    const waiter = this.#waiters.shift();
    if (waiter === undefined) this.#values.push(value);
    else waiter({ done: false, value });
  }

  end(): void {
    this.#ended = true;
    for (const waiter of this.#waiters.splice(0)) waiter({ done: true, value: undefined });
  }

  [Symbol.asyncIterator](): AsyncIterator<string> {
    return {
      next: async () => {
        const value = this.#values.shift();
        if (value !== undefined) return { done: false, value };
        if (this.#ended) return { done: true, value: undefined };
        return await new Promise((resolve) => this.#waiters.push(resolve));
      },
    };
  }
}

test("the session forwards tool calls and emits the terminal response on the last line", async () => {
  const inbox = new Lines();
  const sent: Record<string, unknown>[] = [];
  inbox.push(JSON.stringify(reviewRequest));
  let observed: unknown;

  await serveClaudeReviewSession({
    lines: inbox,
    send: (line: string) => {
      const message = JSON.parse(line) as Record<string, unknown>;
      sent.push(message);
      if (message.type === "tool_call") {
        inbox.push(
          JSON.stringify({
            type: "tool_result",
            id: message.id,
            content: "src/a.ts:17",
            success: true,
            review_completion_authorized: false,
          }),
        );
      }
    },
    executable: "/opt/grom/claude",
    runTurn: async ({ bridge, request }) => {
      assert.equal(request.model, "claude-opus-5");
      observed = await bridge.call("repo_read", { path: "src/a.ts" });
      return { type: "terminal", outcome: "completed", stablePrefixChars: 7 };
    },
  });
  inbox.end();

  assert.deepEqual(observed, {
    content: "src/a.ts:17",
    success: true,
    review_completion_authorized: false,
  });
  assert.equal(sent[0]?.type, "tool_call");
  assert.equal(sent.at(-1)?.type, "terminal");
  assert.equal(sent.at(-1)?.outcome, "completed");
});

test("a non-review request can stop immediately without making a tool call", async () => {
  const inbox = new Lines();
  const sent: Record<string, unknown>[] = [];
  inbox.push(JSON.stringify({ ...reviewRequest, review_completion_authorized: true }));

  await serveClaudeReviewSession({
    lines: inbox,
    send: (line: string) => sent.push(JSON.parse(line) as Record<string, unknown>),
    executable: "/opt/grom/claude",
    runTurn: async ({ bridge }) => {
      assert.equal(bridge.reviewCompletionAuthorized(), true);
      return { type: "terminal", outcome: "completed", stablePrefixChars: 7 };
    },
  });
  inbox.end();

  assert.equal(sent.at(-1)?.outcome, "completed");
});

test("an unreadable first line ends the session with an input error", async () => {
  const inbox = new Lines();
  const sent: Record<string, unknown>[] = [];
  inbox.push("{ not json");

  await serveClaudeReviewSession({
    lines: inbox,
    send: (line: string) => sent.push(JSON.parse(line) as Record<string, unknown>),
    executable: "/opt/grom/claude",
    runTurn: async () => {
      throw new Error("the turn must not start on invalid input");
    },
  });
  inbox.end();

  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.outcome, "invalid_input");
});

test("an SDK exception produces a terminal response without crashing the process", async () => {
  const beforeInit = await runClaudeReviewTurn({
    request: reviewRequest,
    bridge: new ToolBridge(() => undefined),
    executable: "/opt/grom/claude",
    query: (() => ({
      [Symbol.asyncIterator]() {
        return {
          next: async () => {
            throw new Error("Claude Code returned an error result: Not logged in");
          },
        };
      },
    })) as never,
  });
  assert.equal(beforeInit.outcome, "failed");
  assert.equal(beforeInit.failureCode, "provider_unavailable");
  assert.deepEqual(beforeInit.usage, {
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheWriteInputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
  });

  const afterInit = await runClaudeReviewTurn({
    request: reviewRequest,
    bridge: new ToolBridge(() => undefined),
    executable: "/opt/grom/claude",
    query: (() => ({
      async *[Symbol.asyncIterator]() {
        yield {
          type: "system",
          subtype: "init",
          apiKeySource: "oauth",
          tools: ["WebSearch", "WebFetch", "StructuredOutput"],
          mcp_servers: [{ name: "grom", status: "connected" }],
          fast_mode_state: "off",
        } as never;
        throw new Error("transport died mid-turn");
      },
    })) as never,
  });
  assert.equal(afterInit.outcome, "failed");
  assert.equal(afterInit.usage, undefined);
  assert.equal(afterInit.failureCode, "process_failed");
});

test("provider failure reports its reason to the controller", async () => {
  const terminal = await runClaudeReviewTurn({
    request: reviewRequest,
    bridge: new ToolBridge(() => undefined),
    executable: "/opt/grom/claude",
    query: (() =>
      messages({
        result: {
          is_error: true,
          structured_output: undefined,
          result: "Not logged in · Please run /login",
        },
      })) as never,
  });

  assert.equal(terminal.outcome, "failed");
  assert.match(String(terminal.diagnostic), /Not logged in/);
});

test("successful output with is_error set does not complete the turn", async () => {
  const terminal = await runClaudeReviewTurn({
    request: reviewRequest,
    bridge: new ToolBridge(() => undefined),
    executable: "/opt/grom/claude",
    query: (() => messages({ result: { is_error: true, result: "Not logged in" } })) as never,
  });

  assert.equal(terminal.outcome, "failed");
});

test("an SDK exception reports its message alongside the failure code", async () => {
  const terminal = await runClaudeReviewTurn({
    request: reviewRequest,
    bridge: new ToolBridge(() => undefined),
    executable: "/opt/grom/claude",
    query: (() => ({
      [Symbol.asyncIterator]() {
        return {
          next: async () => {
            throw new Error("spawn ENOENT /opt/grom/claude");
          },
        };
      },
    })) as never,
  });

  assert.equal(terminal.outcome, "failed");
  assert.match(String(terminal.diagnostic), /ENOENT/);
});

test("failure diagnostics redact long secrets", async () => {
  const terminal = await runClaudeReviewTurn({
    request: reviewRequest,
    bridge: new ToolBridge(() => undefined),
    executable: "/opt/grom/claude",
    query: (() => ({
      [Symbol.asyncIterator]() {
        return {
          next: async () => {
            throw new Error(`refresh failed for sk-ant-oat01-${"A".repeat(64)}`);
          },
        };
      },
    })) as never,
  });

  assert.equal(terminal.outcome, "failed");
  assert.doesNotMatch(String(terminal.diagnostic), /A{40}/);
});

test("tool permission denial appears in the turn diagnostics", async () => {
  const terminal = await runClaudeReviewTurn({
    request: reviewRequest,
    bridge: new ToolBridge(() => undefined),
    executable: "/opt/grom/claude",
    query: (() =>
      messages({
        result: {
          structured_output: undefined,
          permission_denials: [{ tool_name: "mcp__grom__repo_read" }],
        },
      })) as never,
  });

  assert.equal(terminal.outcome, "failed");
  assert.match(String(terminal.diagnostic), /repo_read/u);
});

test("a complete JSON document or JSON code fence in prose is rejected", async () => {
  const review = JSON.stringify({ schema_version: "review.v5" });

  const plain = await runClaudeReviewTurn({
    request: reviewRequest,
    bridge: new ToolBridge(() => undefined),
    executable: "/opt/grom/claude",
    query: (() => messages({ result: { structured_output: undefined, result: review } })) as never,
  });
  assert.equal(plain.outcome, "failed");
  assert.equal(plain.failureCode, "invalid_output");

  const fenced = await runClaudeReviewTurn({
    request: reviewRequest,
    bridge: new ToolBridge(() => undefined),
    executable: "/opt/grom/claude",
    query: (() =>
      messages({
        result: {
          structured_output: undefined,
          result: `\u0060\u0060\u0060json\n${review}\n\u0060\u0060\u0060`,
        },
      })) as never,
  });
  assert.equal(fenced.outcome, "failed");
  assert.equal(fenced.failureCode, "invalid_output");
});

test("prose in place of a typed object fails output validation", async () => {
  const terminal = await runClaudeReviewTurn({
    request: reviewRequest,
    bridge: new ToolBridge(() => undefined),
    executable: "/opt/grom/claude",
    query: (() =>
      messages({
        result: { structured_output: undefined, result: "I could not assemble the object." },
      })) as never,
  });

  assert.equal(terminal.outcome, "failed");
  assert.equal(terminal.failureCode, "invalid_output");
  assert.match(String(terminal.diagnostic), /could not assemble the object/u);
});
