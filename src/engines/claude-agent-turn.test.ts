import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import type { AnalysisContainerResult, AnalysisContainerSession } from "../analysis-container.js";
import {
  type ClaudeCredentialMode,
  ClaudeTurnDriver,
  claudeProviderAccess,
} from "./claude-agent-turn.js";
import { digestJson, EngineExecutionError, type JsonValue } from "./contract.js";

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

const completed: AnalysisContainerResult = {
  containerName: "grom-analysis-fixture",
  outcome: "completed",
  exitCode: 0,
  stdout: "",
  stderr: "",
};

const terminalLine = JSON.stringify({
  type: "terminal",
  outcome: "completed",
  rawOutput: { schema_version: "review.v5" },
  usage: {
    inputTokens: 10,
    cachedInputTokens: 3,
    cacheWriteInputTokens: 1,
    outputTokens: 5,
    reasoningTokens: 2,
  },
  stablePrefixChars: 512,
});

function driver(options: {
  readonly session: (request: unknown) => AnalysisContainerSession;
  readonly credential?: ClaudeCredentialMode;
}): ClaudeTurnDriver {
  return new ClaudeTurnDriver({
    providerImage: `sha256:${"7".repeat(64)}`,
    claudeHomePath: "/state/claude-home",
    ...(options.credential === undefined ? {} : { credential: options.credential }),
    model: "claude-opus-5",
    effort: "high",
    forbiddenCredentialValues: ["secret"],
    openSession: options.session as never,
    now: () => 1_000,
  });
}

function turnInput(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    prompt: "provider prompt",
    baseInstructions: "controller owns policy",
    outputSchema: { type: "object" } as JsonValue,
    tools: [
      { name: "repo_read", description: "read", inputSchema: { type: "object" } as JsonValue },
    ],
    budgets: {
      deadlineAtMs: 1_000 + 600_000,
      maxOutputBytes: 256 * 1024,
      maxWeightedTokens: 64_000,
      maxCostMicrounits: 0,
    },
    signal: new AbortController().signal,
    canCompleteReview: () => false,
    executeTool: async () => ({ content: "src/a.ts:17", success: true }),
    observeHostedWeb: async () => ({ content: "hosted metadata", success: true }),
    ...overrides,
  } as never;
}

test("the controller opens the Claude container and sends the request on the first line", async () => {
  const inbox = new Lines();
  const sent: Record<string, unknown>[] = [];
  let sessionRequest: Record<string, unknown> | undefined;

  const turn = await driver({
    credential: "subscription",
    session: (request) => {
      sessionRequest = request as Record<string, unknown>;
      return {
        lines: inbox,
        completion: Promise.resolve(completed),
        send: (line: string) => {
          sent.push(JSON.parse(line) as Record<string, unknown>);
          inbox.push(terminalLine);
        },
        stop: () => inbox.end(),
      };
    },
  }).runTurn(turnInput());

  assert.equal(sessionRequest?.image, `sha256:${"7".repeat(64)}`);
  assert.deepEqual(sessionRequest?.providerControlPlane, {
    kind: "claude",
    credentialDirectory: "/state/claude-home",
  });
  assert.ok(sessionRequest !== undefined);
  assert.deepEqual(sessionRequest?.allowedEnvironmentNames, ["CLAUDE_CODE_STOP_HOOK_BLOCK_CAP"]);
  assert.equal(
    (sessionRequest.environmentSource as Record<string, unknown>).CLAUDE_CODE_STOP_HOOK_BLOCK_CAP,
    "0",
  );
  assert.deepEqual(sessionRequest?.forbiddenCredentialValues, ["secret"]);
  assert.equal(sessionRequest?.timeoutMs, 600_000);
  assert.deepEqual(sessionRequest?.command, [
    "node",
    "/opt/grom/dist/engines/claude-review-entry.js",
  ]);

  assert.equal(sent[0]?.type, "request");
  assert.equal(sent[0]?.model, "claude-opus-5");
  assert.equal(sent[0]?.effort, "high");
  assert.equal(sent[0]?.prompt, "provider prompt");
  assert.deepEqual(turn.rawOutput, { schema_version: "review.v5" });
  assert.deepEqual(turn.usage, {
    inputTokens: 10,
    cachedInputTokens: 3,
    cacheWriteInputTokens: 1,
    outputTokens: 5,
    reasoningTokens: 2,
  });
});

test("a structured hosted web event uses the same trace and journal callback", async () => {
  const inbox = new Lines();
  const observed: Record<string, unknown>[] = [];
  const journaled: Record<string, unknown>[] = [];
  const turn = await driver({
    session: () => ({
      lines: inbox,
      completion: Promise.resolve(completed),
      send: (line: string) => {
        const message = JSON.parse(line) as Record<string, unknown>;
        if (message.type !== "request") return;
        inbox.push(
          JSON.stringify({
            type: "hosted_web_event",
            id: "fetch-1",
            tool: "web_open",
            arguments: {
              url: "https://docs.example/start",
              finalUrl: "https://docs.example/final",
              status: "200 OK",
            },
            success: true,
          }),
        );
        inbox.push(terminalLine);
      },
      stop: () => inbox.end(),
    }),
  }).runTurn(
    turnInput({
      observeHostedWeb: async (event: Record<string, unknown>) => {
        observed.push(event);
        return {
          content: "hosted metadata",
          success: true,
          observation: { evidenceId: "tool:fetch-1" },
        };
      },
      onToolResult: async (event: Record<string, unknown>) => {
        journaled.push(event);
      },
    }),
  );

  assert.deepEqual(observed, [
    {
      callId: "fetch-1",
      tool: "web_open",
      arguments: {
        url: "https://docs.example/start",
        finalUrl: "https://docs.example/final",
        status: "200 OK",
      },
      success: true,
    },
  ]);
  assert.equal(journaled.length, 1);
  assert.deepEqual(turn.toolTrace, [
    {
      ordinal: 1,
      callId: "fetch-1",
      tool: "web_open",
      arguments: {
        url: "https://docs.example/start",
        finalUrl: "https://docs.example/final",
        status: "200 OK",
      },
      responseDigest: digestJson("hosted metadata"),
      success: true,
      observation: { evidenceId: "tool:fetch-1" },
    },
  ]);
});

test("a web_unsupported event is journaled without calling observeHostedWeb or recording an observation", async () => {
  const inbox = new Lines();
  const observed: Record<string, unknown>[] = [];
  const journaled: Record<string, unknown>[] = [];
  const turn = await driver({
    session: () => ({
      lines: inbox,
      completion: Promise.resolve(completed),
      send: (line: string) => {
        const message = JSON.parse(line) as Record<string, unknown>;
        if (message.type !== "request") return;
        inbox.push(
          JSON.stringify({
            type: "hosted_web_event",
            id: "broken-1",
            tool: "web_unsupported",
            arguments: { name: "WebSearch", input: {} },
            success: false,
          }),
        );
        inbox.push(terminalLine);
      },
      stop: () => inbox.end(),
    }),
  }).runTurn(
    turnInput({
      observeHostedWeb: async (event: Record<string, unknown>) => {
        observed.push(event);
        return { content: "must not be called", success: true };
      },
      onToolResult: async (event: Record<string, unknown>) => {
        journaled.push(event);
      },
    }),
  );

  assert.deepEqual(observed, []);
  assert.equal(journaled.length, 1);
  assert.equal(journaled[0]?.tool, "web_unsupported");
  assert.equal(turn.toolTrace.length, 1);
  const traced = turn.toolTrace[0];
  assert.equal(traced?.tool, "web_unsupported");
  assert.equal(traced?.success, false);
  assert.equal("observation" in (traced ?? {}), false);
});

test("the broker executes the container tool call and records it in the trace", async () => {
  const inbox = new Lines();
  const sent: Record<string, unknown>[] = [];
  const executed: Record<string, unknown>[] = [];

  const turn = await driver({
    session: () => ({
      lines: inbox,
      completion: Promise.resolve(completed),
      send: (line: string) => {
        const message = JSON.parse(line) as Record<string, unknown>;
        sent.push(message);
        if (message.type === "request") {
          inbox.push(
            JSON.stringify({
              type: "tool_call",
              id: "call-1",
              tool: "repo_read",
              arguments: { path: "src/a.ts" },
            }),
          );
        }
        if (message.type === "tool_result") inbox.push(terminalLine);
      },
      stop: () => inbox.end(),
    }),
  }).runTurn(
    turnInput({
      canCompleteReview: () => true,
      executeTool: async (call: Record<string, unknown>) => {
        executed.push(call);
        return {
          content: "src/a.ts:17 calls the changed function.",
          success: true,
          observation: { evidence_id: "e1" },
        };
      },
    }),
  );

  assert.equal(executed[0]?.tool, "repo_read");
  assert.deepEqual(executed[0]?.arguments, { path: "src/a.ts" });
  assert.equal(sent[1]?.type, "tool_result");
  assert.equal(sent[1]?.id, "call-1");
  assert.equal(sent[1]?.content, "src/a.ts:17 calls the changed function.");
  assert.equal(sent[1]?.success, true);
  assert.equal(sent[1]?.review_completion_authorized, true);
  assert.equal(sent[1]?.observation, undefined);

  assert.deepEqual(turn.toolTrace, [
    {
      ordinal: 1,
      callId: "call-1",
      tool: "repo_read",
      arguments: { path: "src/a.ts" },
      responseDigest: digestJson("src/a.ts:17 calls the changed function."),
      success: true,
      observation: { evidence_id: "e1" },
    },
  ]);
});

test("container failure reports the outcome, exit code, and stderr digest", async () => {
  const inbox = new Lines();
  await assert.rejects(
    driver({
      session: () => ({
        lines: inbox,
        completion: Promise.resolve({
          containerName: "grom-analysis-fixture",
          outcome: "timed_out",
          exitCode: null,
          stdout: "",
          stderr: "boom",
        }),
        send: () => inbox.end(),
        stop: () => inbox.end(),
      }),
    }).runTurn(turnInput()),
    (error: Error) => {
      assert.match(error.message, /container ended as timed_out/u);
      assert.match(error.message, /stderr_digest=sha256:/u);
      return true;
    },
  );
});

test("the driver manages and removes its own provider control directory", async () => {
  const inbox = new Lines();
  let snapshotPath: string | undefined;
  let existedDuringRun = false;

  await driver({
    session: (request) => {
      snapshotPath = (request as Record<string, unknown>).snapshotPath as string;
      existedDuringRun = snapshotPath.length > 0 && existsSync(snapshotPath);
      return {
        lines: inbox,
        completion: Promise.resolve(completed),
        send: () => inbox.push(terminalLine),
        stop: () => inbox.end(),
      };
    },
  }).runTurn(turnInput());

  assert.equal(existedDuringRun, true, "provider control directory did not exist during the turn");
  assert.equal(existsSync(snapshotPath ?? ""), false, "directory was not removed after the turn");
});

test("a failed turn reports the provider's reason alongside the error code", async () => {
  const inbox = new Lines();
  const failure = JSON.stringify({
    type: "terminal",
    outcome: "failed",
    failureCode: "invalid_output",
    diagnostic: "Not logged in · Please run /login",
    usage: {
      inputTokens: 10,
      cachedInputTokens: 3,
      cacheWriteInputTokens: 1,
      outputTokens: 5,
      reasoningTokens: 2,
    },
    stablePrefixChars: 10,
  });

  await assert.rejects(
    driver({
      session: () => ({
        lines: inbox,
        completion: Promise.resolve(completed),
        send: () => {
          inbox.push(
            JSON.stringify({
              type: "hosted_web_event",
              id: "web-1",
              tool: "web_open",
              arguments: { url: "https://docs.example/failure" },
              success: true,
            }),
          );
          inbox.push(failure);
          inbox.end();
        },
        stop: () => inbox.end(),
      }),
    }).runTurn(turnInput()),
    (error: unknown) => {
      assert.equal(error instanceof EngineExecutionError, true);
      if (!(error instanceof EngineExecutionError)) return false;
      assert.equal(error.code, "invalid_output");
      assert.match(String(error.operatorDiagnostic), /failure_code=invalid_output/u);
      assert.match(String(error.operatorDiagnostic), /Not logged in/u);
      assert.deepEqual(error.measuredUsage, {
        weightedTokens: 18,
        toolCalls: 1,
        costMicrounits: 0,
        cacheWriteInputTokens: 1,
        cacheReadInputTokens: 3,
      });
      return true;
    },
  );
});

test("Claude auth rejection before init reports explicit zero usage", async () => {
  const inbox = new Lines();
  const failure = JSON.stringify({
    type: "terminal",
    outcome: "failed",
    failureCode: "provider_unavailable",
    diagnostic: "provider never started",
    usage: {
      inputTokens: 0,
      cachedInputTokens: 0,
      cacheWriteInputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
    },
  });

  await assert.rejects(
    driver({
      session: () => ({
        lines: inbox,
        completion: Promise.resolve(completed),
        send: () => {
          inbox.push(failure);
          inbox.end();
        },
        stop: () => inbox.end(),
      }),
    }).runTurn(turnInput()),
    (error: unknown) => {
      assert.ok(error instanceof EngineExecutionError);
      assert.equal(error.code, "provider_unavailable");
      assert.deepEqual(error.measuredUsage, {
        weightedTokens: 0,
        toolCalls: 0,
        costMicrounits: 0,
        cacheWriteInputTokens: 0,
        cacheReadInputTokens: 0,
      });
      return true;
    },
  );
});

test("Claude gateway rate limit preserves its explicit zero usage", async () => {
  const inbox = new Lines();
  const failure = JSON.stringify({
    type: "terminal",
    outcome: "failed",
    failureCode: "rate_limited",
    diagnostic: "accounts exhausted",
    usage: {
      inputTokens: 0,
      cachedInputTokens: 0,
      cacheWriteInputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
    },
  });

  await assert.rejects(
    driver({
      session: () => ({
        lines: inbox,
        completion: Promise.resolve(completed),
        send: () => {
          inbox.push(failure);
          inbox.end();
        },
        stop: () => inbox.end(),
      }),
    }).runTurn(turnInput()),
    (error: unknown) => {
      assert.ok(error instanceof EngineExecutionError);
      assert.equal(error.code, "rate_limited");
      assert.deepEqual(error.measuredUsage, {
        weightedTokens: 0,
        toolCalls: 0,
        costMicrounits: 0,
        cacheWriteInputTokens: 0,
        cacheReadInputTokens: 0,
      });
      return true;
    },
  );
});

test("Claude failure after init cannot infer zero usage from its reason code", async () => {
  const inbox = new Lines();
  const failure = JSON.stringify({
    type: "terminal",
    outcome: "failed",
    failureCode: "provider_unavailable",
    diagnostic: "model_error after init",
    stablePrefixChars: 10,
  });

  await assert.rejects(
    driver({
      session: () => ({
        lines: inbox,
        completion: Promise.resolve(completed),
        send: () => {
          inbox.push(failure);
          inbox.end();
        },
        stop: () => inbox.end(),
      }),
    }).runTurn(turnInput()),
    (error: unknown) => {
      assert.ok(error instanceof EngineExecutionError);
      assert.equal(error.code, "provider_unavailable");
      assert.equal(error.measuredUsage, null);
      return true;
    },
  );
});

test("an unknown Claude failure code does not become a new machine-readable reason", async () => {
  const inbox = new Lines();
  const failure = JSON.stringify({
    type: "terminal",
    outcome: "failed",
    failureCode: "provider_became_sad",
  });

  await assert.rejects(
    driver({
      session: () => ({
        lines: inbox,
        completion: Promise.resolve(completed),
        send: () => {
          inbox.push(failure);
          inbox.end();
        },
        stop: () => inbox.end(),
      }),
    }).runTurn(turnInput()),
    (error: unknown) => error instanceof EngineExecutionError && error.code === "process_failed",
  );
});

test("gateway mode mounts no account credentials and forwards only named variables", async () => {
  const inbox = new Lines();
  let request: Record<string, unknown> | undefined;
  await driver({
    credential: "gateway",
    session: (sessionRequest: unknown) => {
      request = sessionRequest as Record<string, unknown>;
      return {
        lines: inbox,
        completion: Promise.resolve(completed),
        send: () => inbox.push(terminalLine),
        stop: () => inbox.end(),
      };
    },
  }).runTurn(turnInput());

  assert.deepEqual(request?.providerControlPlane, { kind: "claude_gateway" });
  assert.deepEqual(request?.allowedEnvironmentNames, [
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_CUSTOM_HEADERS",
    "ANTHROPIC_AUTH_TOKEN",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL",
    "HTTPS_PROXY",
    "HTTP_PROXY",
    "https_proxy",
    "http_proxy",
    "NODE_USE_ENV_PROXY",
    "CLAUDE_CODE_STOP_HOOK_BLOCK_CAP",
  ]);
  assert.deepEqual(claudeProviderAccess("gateway", undefined).requiredEnvironmentNames, [
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_CUSTOM_HEADERS",
    "ANTHROPIC_AUTH_TOKEN",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL",
  ]);
});

// The driver fixture always names a Claude home: API-key mode must ignore it rather than mount it.
test("API-key mode forwards only the API key and proxies to a mountless control plane", async () => {
  const inbox = new Lines();
  let request: Record<string, unknown> | undefined;
  await driver({
    credential: "api_key",
    session: (sessionRequest: unknown) => {
      request = sessionRequest as Record<string, unknown>;
      return {
        lines: inbox,
        completion: Promise.resolve(completed),
        send: () => inbox.push(terminalLine),
        stop: () => inbox.end(),
      };
    },
  }).runTurn(turnInput());

  assert.deepEqual(request?.providerControlPlane, { kind: "claude_api_key" });
  assert.deepEqual(request?.forbiddenCredentialValues, ["secret"]);
  assert.deepEqual(request?.allowedEnvironmentNames, [
    "ANTHROPIC_API_KEY",
    "HTTPS_PROXY",
    "HTTP_PROXY",
    "https_proxy",
    "http_proxy",
    "NODE_USE_ENV_PROXY",
    "CLAUDE_CODE_STOP_HOOK_BLOCK_CAP",
  ]);
  const access = claudeProviderAccess("api_key", "/state/claude-home", "/state/gateway-ca.pem");
  assert.equal(access.credentialMode, "claude_api_key");
  assert.deepEqual(access.requiredEnvironmentNames, ["ANTHROPIC_API_KEY"]);
  assert.deepEqual(access.controlPlane, { kind: "claude_api_key" });
});

test("only API-key mode passes the Anthropic API key into the control plane", () => {
  const gatewayOnly = [
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_CUSTOM_HEADERS",
    "ANTHROPIC_AUTH_TOKEN",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL",
  ];
  const apiKey = claudeProviderAccess("api_key", undefined).passthroughNames;
  assert.equal(
    apiKey.some((name) => gatewayOnly.includes(name)),
    false,
  );
  for (const access of [
    claudeProviderAccess("gateway", undefined),
    claudeProviderAccess("subscription", "/state/claude-home"),
  ]) {
    assert.equal(access.passthroughNames.includes("ANTHROPIC_API_KEY"), false);
    assert.equal(access.requiredEnvironmentNames.includes("ANTHROPIC_API_KEY"), false);
  }
});

// The driver fixture names a Claude home: an omitted credential must not mount it.
test("an omitted credential selects the API-key control plane", async () => {
  const inbox = new Lines();
  let request: Record<string, unknown> | undefined;
  await driver({
    session: (sessionRequest: unknown) => {
      request = sessionRequest as Record<string, unknown>;
      return {
        lines: inbox,
        completion: Promise.resolve(completed),
        send: () => inbox.push(terminalLine),
        stop: () => inbox.end(),
      };
    },
  }).runTurn(turnInput());

  assert.deepEqual(request?.providerControlPlane, { kind: "claude_api_key" });
  assert.deepEqual(request?.allowedEnvironmentNames, [
    "ANTHROPIC_API_KEY",
    "HTTPS_PROXY",
    "HTTP_PROXY",
    "https_proxy",
    "http_proxy",
    "NODE_USE_ENV_PROXY",
    "CLAUDE_CODE_STOP_HOOK_BLOCK_CAP",
  ]);
  const access = claudeProviderAccess(undefined, "/state/claude-home");
  assert.equal(access.credentialMode, "claude_api_key");
  assert.deepEqual(access.requiredEnvironmentNames, ["ANTHROPIC_API_KEY"]);
  assert.deepEqual(access.controlPlane, { kind: "claude_api_key" });
  assert.throws(
    () => claudeProviderAccess("subscription", undefined),
    /Claude subscription mode requires a credential directory/u,
  );
});
