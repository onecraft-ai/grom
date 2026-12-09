import assert from "node:assert/strict";
import test from "node:test";
import type {
  AnalysisContainerResult,
  AnalysisContainerSession,
  AnalysisContainerSessionRequest,
} from "../analysis-container.js";
import type { RepositoryToolBrokerOptions } from "../repository-tool-broker.js";
import type { AgenticTurnDriver } from "./agentic-review-runner.js";
import {
  CodexAgenticReviewRunner,
  CodexTurnDriver,
  codexApiKeyBootstrapCommand,
  codexApiKeyBootstrapExitCode,
  codexApiKeyBootstrapFailureMarker,
  observeCodexApiKeyAuth,
  sessionOutputLimit,
} from "./codex-agentic-review.js";
import {
  EngineExecutionError,
  type EngineRequest,
  isZeroMeasuredUsage,
  type JsonValue,
} from "./contract.js";

class Lines implements AsyncIterable<string> {
  readonly #values: string[] = [];
  readonly #waiters: ((value: IteratorResult<string>) => void)[] = [];
  #ended = false;

  push(value: JsonValue): void {
    const line = JSON.stringify(value);
    const waiter = this.#waiters.shift();
    if (waiter === undefined) this.#values.push(line);
    else waiter({ done: false, value: line });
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

// A 256 KiB artifact budget used to limit the session line to 1 MiB. A single larger app-server
// JSONL event could discard completed stages.
test("the session line budget keeps headroom over the artifact budget without a 16 MiB cap", () => {
  assert.equal(sessionOutputLimit(256 * 1024), 4 * 1024 * 1024);
  assert.equal(sessionOutputLimit(1024 * 1024), 4 * 1024 * 1024);
  assert.equal(sessionOutputLimit(8 * 1024 * 1024), 32 * 1024 * 1024);
});

test("Codex turn driver preserves invalid_output and measured usage", async () => {
  const lines = new Lines();
  const completion: AnalysisContainerResult = {
    containerName: "grom-analysis-fixture",
    outcome: "completed",
    exitCode: 0,
    stdout: "",
    stderr: "",
  };
  const session: AnalysisContainerSession = {
    lines,
    completion: Promise.resolve(completion),
    send(line) {
      const message = JSON.parse(line) as Record<string, unknown>;
      if (message.id === 1) lines.push({ id: 1, result: { userAgent: "codex" } });
      if (message.method === "model/list" && typeof message.id === "number") {
        lines.push({
          id: message.id,
          result: {
            data: [
              { model: "gpt-5.6-sol", supportedReasoningEfforts: [{ reasoningEffort: "high" }] },
            ],
            nextCursor: null,
          },
        });
      }
      if (message.id === 2) lines.push({ id: 2, result: { thread: { id: "thread-1" } } });
      if (message.id === 3) {
        lines.push({ id: 3, result: { turn: { id: "turn-1" } } });
        lines.push({
          method: "thread/tokenUsage/updated",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            tokenUsage: {
              last: {
                inputTokens: 10,
                cachedInputTokens: 3,
                cacheWriteInputTokens: 1,
                outputTokens: 5,
                reasoningOutputTokens: 2,
              },
            },
          },
        });
        lines.push({
          method: "turn/completed",
          params: {
            threadId: "thread-1",
            turn: {
              id: "turn-1",
              status: "completed",
              error: null,
              items: [{ type: "agentMessage", id: "answer", text: "not JSON" }],
            },
          },
        });
      }
    },
    stop: () => lines.end(),
  };
  const driver = new CodexTurnDriver({
    providerImage: `sha256:${"a".repeat(64)}`,
    codexHomePath: "/operator/codex-home",
    credential: "subscription",
    model: "gpt-5.6-sol",
    effort: "high",
    forbiddenCredentialValues: [],
    outputSchema: { type: "object" },
    openSession: () => session,
    now: () => 1_000,
  });
  await assert.rejects(
    driver.runTurn({
      prompt: "provider prompt",
      baseInstructions: "controller policy",
      outputSchema: { type: "object" },
      tools: [],
      budgets: {
        deadlineAtMs: 11_000,
        maxOutputBytes: 256 * 1024,
        maxWeightedTokens: 64_000,
        maxCostMicrounits: 0,
      },
      signal: new AbortController().signal,
      canCompleteReview: () => false,
      executeTool: async () => ({ content: "unused", success: false }),
      observeHostedWeb: async () => ({ content: "unused", success: false }),
    }),
    (error: unknown) => {
      assert.ok(error instanceof EngineExecutionError);
      assert.equal(error.code, "invalid_output");
      assert.deepEqual(error.measuredUsage, {
        weightedTokens: 14,
        toolCalls: 0,
        costMicrounits: 0,
        cacheWriteInputTokens: 1,
        cacheReadInputTokens: 3,
      });
      return true;
    },
  );
});

test("Codex turn failure without provider counters keeps usage unknown", async () => {
  const lines = new Lines();
  const session: AnalysisContainerSession = {
    lines,
    completion: Promise.resolve({
      containerName: "grom-analysis-fixture",
      outcome: "completed",
      exitCode: 0,
      stdout: "",
      stderr: "",
    }),
    send(line) {
      const message = JSON.parse(line) as Record<string, unknown>;
      if (message.id === 1) lines.push({ id: 1, result: { userAgent: "codex" } });
      if (message.method === "model/list" && typeof message.id === "number") {
        lines.push({
          id: message.id,
          result: {
            data: [
              { model: "gpt-5.6-sol", supportedReasoningEfforts: [{ reasoningEffort: "high" }] },
            ],
            nextCursor: null,
          },
        });
      }
      if (message.id === 2) lines.push({ id: 2, result: { thread: { id: "thread-1" } } });
      if (message.id === 3) {
        lines.push({ id: 3, result: { turn: { id: "turn-1" } } });
        lines.push({
          method: "turn/completed",
          params: {
            threadId: "thread-1",
            turn: {
              id: "turn-1",
              status: "failed",
              error: {
                message: "authentication failed",
                codexErrorInfo: {
                  responseTooManyFailedAttempts: { httpStatusCode: 401 },
                },
              },
              items: [],
            },
          },
        });
      }
    },
    stop: () => lines.end(),
  };
  const adapter = new CodexTurnDriver({
    providerImage: `sha256:${"a".repeat(64)}`,
    codexHomePath: "/operator/codex-home",
    credential: "subscription",
    model: "gpt-5.6-sol",
    effort: "high",
    forbiddenCredentialValues: [],
    outputSchema: { type: "object" },
    openSession: () => session,
    now: () => 1_000,
  });

  await assert.rejects(
    adapter.runTurn({
      prompt: "provider prompt",
      baseInstructions: "controller policy",
      outputSchema: { type: "object" },
      tools: [],
      budgets: {
        deadlineAtMs: 11_000,
        maxOutputBytes: 256 * 1024,
        maxWeightedTokens: 64_000,
        maxCostMicrounits: 0,
      },
      signal: new AbortController().signal,
      canCompleteReview: () => false,
      executeTool: async () => ({ content: "unused", success: false }),
      observeHostedWeb: async () => ({ content: "unused", success: false }),
    }),
    (error: unknown) => {
      assert.ok(error instanceof EngineExecutionError);
      assert.equal(error.code, "provider_unavailable");
      assert.equal(error.measuredUsage, null);
      return true;
    },
  );
});

test("Codex exposes the same repository tools to all agentic workflows", async () => {
  const seen = new Map<string, readonly string[]>();
  const turnDriver: AgenticTurnDriver = {
    cacheSemantics: "codex" as const,
    async runTurn(input) {
      const workflow = JSON.parse(input.prompt) as { readonly workflow: string };
      seen.set(
        workflow.workflow,
        input.tools.map(({ name }) => name),
      );
      let rawOutput = {};
      if (workflow.workflow === "pull_request_review") {
        const requested = await input.executeTool({
          callId: "request-completion",
          tool: "request_review_completion",
          arguments: {},
        });
        const challenge = JSON.parse(String(requested.content)) as { challenge_nonce: string };
        const observed = await input.executeTool({
          callId: "completion-evidence",
          tool: "repo_read",
          arguments: {
            path: "src/completion-evidence.ts",
            review_challenge_nonce: challenge.challenge_nonce,
          },
        });
        assert.match(observed.content, /Completion is now authorized/u);
        rawOutput = {};
      }
      return {
        rawOutput,
        toolTrace: [],
        usage: {
          inputTokens: 0,
          cachedInputTokens: 0,
          cacheWriteInputTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
        },
      };
    },
  };
  const runner = new CodexAgenticReviewRunner({
    providerImage: `sha256:${"a".repeat(64)}`,
    codexHomePath: "/codex-home",
    credential: "subscription",
    model: "gpt-5",
    effort: "high",
    forbiddenCredentialValues: [],
    outputSchema: { type: "object" },
    turnDriver,
    brokerFactory: () =>
      ({
        async execute(input: { tool: string }) {
          assert.equal(input.tool, "repo_read");
          return {
            content: "fresh evidence",
            success: true,
            completionEvidenceIdentity: "read:fresh-evidence",
          };
        },
      }) as never,
    now: () => 0,
  });
  for (const workflow of ["pull_request_review", "issue_triage", "issue_specification"] as const) {
    const request = {
      workflow,
      invocationId: `invocation-${workflow}`,
      runId: `run-${workflow}`,
      repository: { id: "200000001", owner: "maintainer", name: "grom" },
      baseSha: "a".repeat(40),
      headSha: "b".repeat(40),
      snapshot: {
        kind: "read_only_checkout",
        path: "/workspace",
        ...(workflow === "pull_request_review"
          ? {
              reviewArtifacts: {
                path: "/review.diff",
                digest: `sha256:${"c".repeat(64)}`,
                byteLength: 0,
                inventory: [],
                inventoryDigest: `sha256:${"d".repeat(64)}`,
                sections: [],
                anchorRanges: [],
              },
            }
          : {}),
      },
      budgets: { deadlineAtMs: 1_000, maxOutputBytes: 1_024 },
    } as unknown as EngineRequest;
    await runner.run(request, JSON.stringify({ workflow }), new AbortController().signal);
  }
  const expected = [
    "repo_tree",
    "repo_changes",
    "repo_read",
    "repo_search",
    "repo_diff",
    "repo_shell",
  ];
  assert.deepEqual(seen.get("pull_request_review"), [
    ...expected,
    "submit_finding",
    "withdraw_finding",
    "request_review_completion",
  ]);
  assert.deepEqual(seen.get("issue_triage"), expected);
  assert.deepEqual(seen.get("issue_specification"), expected);
});

const providerImage = `sha256:${"a".repeat(64)}`;
const fakeOpenAiKey = "sk-fake-openai-key-for-tests-0000";
const apiKeyEnvironmentNames = [
  "OPENAI_API_KEY",
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "https_proxy",
  "http_proxy",
  "NODE_USE_ENV_PROXY",
];

// The exact bootstrap verified against the provider image, wrapped so a failed prelude writes the
// failure marker and exits with the sentinel code before the app-server exists.
const verifiedPrelude =
  "mkdir -p /tmp/codex-home && chmod 700 /tmp/codex-home && export CODEX_HOME=/tmp/codex-home && " +
  "printenv OPENAI_API_KEY | codex --config 'cli_auth_credentials_store=\"file\"' login " +
  "--with-api-key >/dev/null && unset OPENAI_API_KEY";
const verifiedAppServer =
  "codex app-server --stdio --strict-config --config 'model_reasoning_summary=\"none\"' " +
  "--config 'approval_policy=\"never\"' --config 'cli_auth_credentials_store=\"file\"' " +
  "--config features.shell_tool=false --config 'default_permissions=\"grom-provider-control-plane\"' " +
  '--config \'permissions.grom-provider-control-plane.filesystem={":minimal"="read","/tmp/codex-home"="deny"}\' ' +
  "--config permissions.grom-provider-control-plane.network.enabled=false --config agents.enabled=false " +
  "--config project_doc_max_bytes=0";

const subscriptionCommand = [
  "codex",
  "app-server",
  "--stdio",
  "--strict-config",
  "--config",
  'model_reasoning_summary="none"',
  "--config",
  'approval_policy="never"',
  "--config",
  'default_permissions="grom-provider-control-plane"',
  "--config",
  'permissions.grom-provider-control-plane.filesystem={":minimal"="read","/codex-home"="deny"}',
  "--config",
  "permissions.grom-provider-control-plane.network.enabled=false",
  "--config",
  "agents.enabled=false",
  "--config",
  "project_doc_max_bytes=0",
];

function containerResult(
  outcome: AnalysisContainerResult["outcome"],
  exitCode: number | null,
  stderr = "",
): AnalysisContainerResult {
  return { containerName: "grom-analysis-fixture", outcome, exitCode, stdout: "", stderr };
}

// What a failed prelude leaves on stderr: the login tool's own complaint, then the marker line.
const bootstrapFailureStderr = `Error: invalid API key\n${codexApiKeyBootstrapFailureMarker}\n`;

// The container is gone before the client speaks: the stream ends and stdin no longer accepts
// input, which is how a failed bootstrap looks from the controller.
function exitedSession(exitCode: number, stderr = ""): AnalysisContainerSession {
  const lines = new Lines();
  lines.end();
  return {
    lines,
    completion: Promise.resolve(containerResult("failed", exitCode, stderr)),
    send() {
      throw new Error("analysis container session is not writable");
    },
    stop: () => undefined,
  };
}

function scriptedSession(
  respond: (message: Record<string, unknown>, lines: Lines) => void,
  completion: AnalysisContainerResult = containerResult("completed", 0),
): AnalysisContainerSession {
  const lines = new Lines();
  return {
    lines,
    completion: Promise.resolve(completion),
    send(line) {
      respond(JSON.parse(line) as Record<string, unknown>, lines);
    },
    stop: () => lines.end(),
  };
}

function turnInput(): Parameters<AgenticTurnDriver["runTurn"]>[0] {
  return {
    prompt: "provider prompt",
    baseInstructions: "controller policy",
    outputSchema: { type: "object" },
    tools: [],
    budgets: {
      deadlineAtMs: 11_000,
      maxOutputBytes: 256 * 1024,
      maxWeightedTokens: 64_000,
      maxCostMicrounits: 0,
    },
    signal: new AbortController().signal,
    canCompleteReview: () => false,
    executeTool: async () => ({ content: "unused", success: false }),
    observeHostedWeb: async () => ({ content: "unused", success: false }),
  };
}

test("Codex API-key bootstrap logs in from the environment and drops the key before exec", () => {
  const command = codexApiKeyBootstrapCommand();
  assert.equal(command.length, 3);
  assert.equal(command[0], "sh");
  assert.equal(command[1], "-c");
  const script = command[2] ?? "";
  assert.equal(
    script,
    `{ ${verifiedPrelude}; } || { printf '%s\\n' 'grom:codex-api-key-bootstrap-failed' >&2; ` +
      `exit 78; }; exec ${verifiedAppServer}`,
  );
  assert.equal(codexApiKeyBootstrapExitCode, 78);
  assert.equal(codexApiKeyBootstrapFailureMarker, "grom:codex-api-key-bootstrap-failed");
  assert.ok(script.indexOf("unset OPENAI_API_KEY") < script.indexOf("exec codex app-server"));
  assert.match(script, /printenv OPENAI_API_KEY \| codex [^|]* login --with-api-key/u);
  assert.match(script, /"\/tmp\/codex-home"="deny"/u);
  assert.match(script, /features\.shell_tool=false/u);
  assert.equal(script.includes(fakeOpenAiKey), false);
});

test("Codex turn driver keeps the subscription control plane unchanged", async () => {
  let captured: AnalysisContainerSessionRequest | undefined;
  const driver = new CodexTurnDriver({
    providerImage,
    codexHomePath: "/operator/codex-home",
    credential: "subscription",
    model: "gpt-5.6-sol",
    effort: "high",
    forbiddenCredentialValues: ["github-secret-value"],
    outputSchema: { type: "object" },
    openSession: (request) => {
      captured = request;
      return exitedSession(1);
    },
    now: () => 1_000,
  });
  await assert.rejects(driver.runTurn(turnInput()));
  assert.ok(captured);
  assert.deepEqual(captured.command, subscriptionCommand);
  assert.deepEqual(captured.allowedEnvironmentNames, []);
  assert.deepEqual(captured.forbiddenCredentialValues, ["github-secret-value"]);
  assert.deepEqual(captured.providerControlPlane, {
    kind: "codex",
    credentialDirectory: "/operator/codex-home",
  });
  assert.equal(captured.environmentSource, process.env);

  assert.throws(
    () =>
      new CodexTurnDriver({
        providerImage,
        credential: "subscription",
        model: "gpt-5.6-sol",
        effort: "high",
        forbiddenCredentialValues: [],
        outputSchema: { type: "object" },
      }),
    /requires a credential directory/u,
  );
});

test("Codex turn driver runs the API-key control plane without a credential home", async () => {
  let captured: AnalysisContainerSessionRequest | undefined;
  const driver = new CodexTurnDriver({
    providerImage,
    credential: "api_key",
    model: "gpt-5.6-sol",
    effort: "high",
    forbiddenCredentialValues: ["github-secret-value"],
    outputSchema: { type: "object" },
    openSession: (request) => {
      captured = request;
      return exitedSession(1);
    },
    now: () => 1_000,
  });
  await assert.rejects(driver.runTurn(turnInput()));
  assert.ok(captured);
  assert.deepEqual(captured.command, codexApiKeyBootstrapCommand());
  assert.deepEqual(captured.allowedEnvironmentNames, apiKeyEnvironmentNames);
  // The key travels through the allowlist; listing it as forbidden would make the container
  // layer refuse to pass it.
  assert.deepEqual(captured.forbiddenCredentialValues, ["github-secret-value"]);
  assert.deepEqual(captured.providerControlPlane, { kind: "codex_api_key" });
  assert.equal(captured.environmentSource, process.env);
});

test("a confirmed API-key bootstrap failure reports measured zero usage", async () => {
  const driver = new CodexTurnDriver({
    providerImage,
    credential: "api_key",
    model: "gpt-5.6-sol",
    effort: "high",
    forbiddenCredentialValues: [],
    outputSchema: { type: "object" },
    openSession: () => exitedSession(codexApiKeyBootstrapExitCode, bootstrapFailureStderr),
    now: () => 1_000,
  });
  await assert.rejects(driver.runTurn(turnInput()), (error: unknown) => {
    assert.ok(error instanceof EngineExecutionError);
    assert.equal(error.code, "provider_unavailable");
    assert.deepEqual(error.measuredUsage, {
      weightedTokens: 0,
      toolCalls: 0,
      costMicrounits: 0,
      cacheWriteInputTokens: 0,
      cacheReadInputTokens: 0,
    });
    // Routing hands the run to another provider only on this exact proof.
    assert.equal(isZeroMeasuredUsage(error), true);
    assert.match(
      error.operatorDiagnostic ?? "",
      new RegExp(
        `exit_code=78; stderr_bytes=${String(Buffer.byteLength(bootstrapFailureStderr))}; stderr_digest=`,
        "u",
      ),
    );
    return true;
  });
});

// The session choice and the bootstrap-failure classification must read the same resolved
// credential: an omitted one starts the API-key session even when a Codex home is supplied, and
// its failed bootstrap must still prove zero usage so routing may hand the run over.
test("an omitted credential runs the API-key control plane and keeps its failover proof", async () => {
  let captured: AnalysisContainerSessionRequest | undefined;
  const driver = new CodexTurnDriver({
    providerImage,
    codexHomePath: "/operator/codex-home",
    model: "gpt-5.6-sol",
    effort: "high",
    forbiddenCredentialValues: [],
    outputSchema: { type: "object" },
    openSession: (request) => {
      captured = request;
      return exitedSession(codexApiKeyBootstrapExitCode, bootstrapFailureStderr);
    },
    now: () => 1_000,
  });
  await assert.rejects(driver.runTurn(turnInput()), (error: unknown) => {
    assert.ok(error instanceof EngineExecutionError);
    assert.equal(error.code, "provider_unavailable");
    assert.deepEqual(error.measuredUsage, {
      weightedTokens: 0,
      toolCalls: 0,
      costMicrounits: 0,
      cacheWriteInputTokens: 0,
      cacheReadInputTokens: 0,
    });
    assert.equal(isZeroMeasuredUsage(error), true);
    return true;
  });
  assert.ok(captured);
  assert.deepEqual(captured.command, codexApiKeyBootstrapCommand());
  assert.deepEqual(captured.allowedEnvironmentNames, apiKeyEnvironmentNames);
  assert.deepEqual(captured.providerControlPlane, { kind: "codex_api_key" });
});

// The sentinel exit code alone proves nothing: an app-server that died after `exec` can return it
// after inference started, so without the marker no zero usage is claimed.
test("the bootstrap exit code without the stderr marker claims no zero usage", async () => {
  const sessions: readonly [string, () => AnalysisContainerSession][] = [
    ["stream ended before the client spoke", () => exitedSession(codexApiKeyBootstrapExitCode)],
    [
      "app-server died after exec",
      () =>
        scriptedSession(
          (message, lines) => {
            if (message.id === 1) lines.end();
          },
          containerResult("failed", codexApiKeyBootstrapExitCode, "app-server panicked\n"),
        ),
    ],
  ];
  for (const [name, openSession] of sessions) {
    const driver = new CodexTurnDriver({
      providerImage,
      credential: "api_key",
      model: "gpt-5.6-sol",
      effort: "high",
      forbiddenCredentialValues: [],
      outputSchema: { type: "object" },
      openSession,
      now: () => 1_000,
    });
    await assert.rejects(driver.runTurn(turnInput()), (error: unknown) => {
      assert.ok(error instanceof Error, name);
      assert.match(error.message, /^Codex app-server turn failed/u, name);
      assert.doesNotMatch(error.message, /bootstrap failed/u, name);
      // A plain error carries no usage at all; a typed one keeps its own unmeasured classification.
      if (error instanceof EngineExecutionError) {
        assert.equal(error.code, "process_failed", name);
        assert.equal(error.measuredUsage, null, name);
        assert.equal(isZeroMeasuredUsage(error), false, name);
      }
      return true;
    });
  }
});

test("an early Codex exit without the bootstrap sentinel keeps its classification", async () => {
  const early = (credential: "subscription" | "api_key", exitCode: number, stderr: string) =>
    new CodexTurnDriver({
      providerImage,
      codexHomePath: "/operator/codex-home",
      credential,
      model: "gpt-5.6-sol",
      effort: "high",
      forbiddenCredentialValues: [],
      outputSchema: { type: "object" },
      openSession: () =>
        scriptedSession(
          (message, lines) => {
            if (message.id === 1) lines.end();
          },
          containerResult("failed", exitCode, stderr),
        ),
      now: () => 1_000,
    });
  for (const [credential, exitCode, stderr] of [
    ["api_key", 1, bootstrapFailureStderr],
    ["subscription", codexApiKeyBootstrapExitCode, bootstrapFailureStderr],
  ] as const) {
    await assert.rejects(
      early(credential, exitCode, stderr).runTurn(turnInput()),
      (error: unknown) => {
        assert.ok(error instanceof EngineExecutionError);
        assert.equal(error.code, "process_failed", `${credential} exit ${String(exitCode)}`);
        assert.equal(error.measuredUsage, null);
        return true;
      },
    );
  }
});

test("Codex compute guard receives every known secret while the control plane does not", async () => {
  let session: AnalysisContainerSessionRequest | undefined;
  let broker: RepositoryToolBrokerOptions | undefined;
  const runner = new CodexAgenticReviewRunner({
    providerImage,
    credential: "api_key",
    model: "gpt-5",
    effort: "high",
    forbiddenCredentialValues: ["github-secret-value"],
    computeForbiddenCredentialValues: ["github-secret-value", fakeOpenAiKey],
    outputSchema: { type: "object" },
    openSession: (request) => {
      session = request;
      return exitedSession(codexApiKeyBootstrapExitCode, bootstrapFailureStderr);
    },
    brokerFactory: (options) => {
      broker = options;
      return {
        async execute() {
          return { content: "unused", success: false };
        },
      } as never;
    },
    now: () => 0,
  });
  const request = {
    workflow: "issue_triage",
    invocationId: "invocation-triage",
    runId: "run-triage",
    repository: { id: "200000001", owner: "maintainer", name: "grom" },
    baseSha: "a".repeat(40),
    headSha: "b".repeat(40),
    snapshot: { kind: "read_only_checkout", path: "/workspace" },
    budgets: { deadlineAtMs: 10_000, maxOutputBytes: 1_024 },
  } as unknown as EngineRequest;
  await assert.rejects(
    runner.run(request, "{}", new AbortController().signal),
    (error: unknown) => error instanceof EngineExecutionError,
  );
  assert.deepEqual(broker?.knownSecrets, ["github-secret-value", fakeOpenAiKey]);
  assert.deepEqual(session?.forbiddenCredentialValues, ["github-secret-value"]);
});

function authProbeSession(
  account: (message: Record<string, unknown>, lines: Lines) => void,
  captured?: (request: AnalysisContainerSessionRequest) => void,
): (request: AnalysisContainerSessionRequest) => AnalysisContainerSession {
  return (request) => {
    captured?.(request);
    return scriptedSession((message, lines) => {
      if (message.id === 1) {
        // Unrelated notifications arrive between responses and must be ignored.
        lines.push({ method: "configWarning", params: { message: "unused" } });
        lines.push({ id: 1, result: { userAgent: "codex" } });
        return;
      }
      if (message.method === "initialized") return;
      if (message.id === 2) {
        lines.push({ method: "remoteControl/status/changed", params: {} });
        account(message, lines);
      }
    });
  };
}

test("Codex API-key probe accepts only an API-key account from account/read", async () => {
  let captured: AnalysisContainerSessionRequest | undefined;
  const sent: Record<string, unknown>[] = [];
  const result = await observeCodexApiKeyAuth({
    image: providerImage,
    snapshotPath: "/tmp/probe-snapshot",
    forbiddenCredentialValues: ["github-secret-value"],
    openSession: authProbeSession(
      (message, lines) => {
        sent.push(message);
        lines.push({
          id: 2,
          result: { account: { type: "apiKey" }, requiresOpenaiAuth: true, workspaceRouting: null },
        });
      },
      (request) => {
        captured = request;
      },
    ),
  });
  assert.deepEqual(result, { authenticated: true });
  assert.deepEqual(sent, [{ id: 2, method: "account/read", params: { refreshToken: false } }]);
  assert.ok(captured);
  assert.equal(captured.image, providerImage);
  assert.equal(captured.snapshotPath, "/tmp/probe-snapshot");
  assert.deepEqual(captured.command, codexApiKeyBootstrapCommand());
  assert.deepEqual(captured.allowedEnvironmentNames, apiKeyEnvironmentNames);
  assert.deepEqual(captured.forbiddenCredentialValues, ["github-secret-value"]);
  assert.deepEqual(captured.providerControlPlane, { kind: "codex_api_key" });
  assert.equal(captured.environmentSource, process.env);
  assert.equal(captured.timeoutMs, 20_000);
});

test("Codex API-key probe reports every other answer as provider_unavailable", async () => {
  const cases: readonly [
    string,
    (request: AnalysisContainerSessionRequest) => AnalysisContainerSession,
  ][] = [
    [
      "subscription account",
      authProbeSession((_message, lines) =>
        lines.push({ id: 2, result: { account: { type: "chatgpt" } } }),
      ),
    ],
    [
      "missing account",
      authProbeSession((_message, lines) => lines.push({ id: 2, result: { account: null } })),
    ],
    [
      "error response",
      authProbeSession((_message, lines) =>
        lines.push({ id: 2, error: { code: -32_603, message: "not logged in" } }),
      ),
    ],
    ["early stream end", () => exitedSession(codexApiKeyBootstrapExitCode)],
    [
      "initialize error",
      () =>
        scriptedSession((message, lines) => {
          if (message.id === 1) lines.push({ id: 1, error: { code: -32_600, message: "no" } });
        }),
    ],
  ];
  for (const [name, openSession] of cases) {
    let stopped = false;
    await assert.rejects(
      observeCodexApiKeyAuth({
        image: providerImage,
        snapshotPath: "/tmp/probe-snapshot",
        forbiddenCredentialValues: [],
        openSession: (request) => {
          const session = openSession(request);
          return {
            ...session,
            send: (line) => session.send(line),
            stop: () => {
              stopped = true;
              session.stop();
            },
          };
        },
      }),
      (error: unknown) => {
        assert.ok(error instanceof EngineExecutionError, name);
        assert.equal(error.code, "provider_unavailable", name);
        return true;
      },
    );
    assert.equal(stopped, true, name);
  }
});
