import assert from "node:assert/strict";
import test from "node:test";
import {
  type AgenticTurnDriver,
  brokerCallId,
  issueAnalysisInstructions,
  issueSpecificationInstructions,
  leadReviewInstructions,
  measuredAgenticUsage,
  runAgenticReview,
} from "./agentic-review-runner.js";
import type { CodexDynamicToolTrace } from "./codex-app-server-client.js";
import { RepositoryToolBroker, repositoryDynamicTools } from "../repository-tool-broker.js";
import type { ReviewV5 } from "../review-validation.js";
import {
  type AgenticToolEventV1,
  digestJson,
  type EngineRequest,
  EngineExecutionError,
  engineAdapterProtocolVersion,
  isZeroMeasuredUsage,
  type JsonValue,
  type ReviewEngineRequest,
  reviewContractVersion,
  reviewSchemaId,
  triageContractVersion,
  triageSchemaId,
} from "./contract.js";

function request(): ReviewEngineRequest {
  const contextManifest = { version: "context-manifest.v4", fixture: true } as const;
  return {
    protocolVersion: engineAdapterProtocolVersion,
    workflow: "pull_request_review",
    outputContractVersion: reviewContractVersion,
    outputSchemaId: reviewSchemaId,
    invocationId: "invocation-1",
    runId: "run-1",
    attemptId: "attempt-1",
    attemptNumber: 1,
    idempotencyKey: "review:installation:repository:1:head:run-1",
    installationId: "100000001",
    repository: { id: "200000001", owner: "maintainer", name: "grom" },
    pullRequestNumber: 1,
    baseSha: "a".repeat(40),
    headSha: "b".repeat(40),
    mergeBaseSha: "c".repeat(40),
    policyHash: `sha256:${"1".repeat(64)}`,
    configurationHash: `sha256:${"2".repeat(64)}`,
    contextManifestDigest: digestJson(contextManifest),
    contextManifest,
    prompt: { content: "Review supplied context only.", digest: digestJson("prompt") },
    snapshot: {
      kind: "read_only_checkout",
      path: "/fixture/context-bundle",
      controllerRepositoryPath: "/fixture/objects.git",
      reviewArtifacts: {
        path: "/fixture/review.diff",
        digest: `sha256:${"3".repeat(64)}`,
        byteLength: 0,
        inventory: [],
        inventoryDigest: `sha256:${"4".repeat(64)}`,
        sections: [],
        anchorRanges: [],
      },
    },
    requestedEngine: {
      adapterId: "codex-subscription",
      model: "gpt-5.6-sol",
      credentialMode: "chatgpt_subscription",
    },
    budgets: {
      deadlineAtMs: 1_000 + 10_000,
      maxOutputBytes: 256 * 1024,
      maxWeightedTokens: 64_000,
      maxCostMicrounits: 0,
    },
  };
}

function commonWorkflowRequest(): EngineRequest {
  const review = request();
  return {
    protocolVersion: review.protocolVersion,
    workflow: "issue_triage",
    outputContractVersion: triageContractVersion,
    outputSchemaId: triageSchemaId,
    invocationId: review.invocationId,
    runId: review.runId,
    attemptId: review.attemptId,
    attemptNumber: review.attemptNumber,
    idempotencyKey: review.idempotencyKey,
    installationId: review.installationId,
    repository: review.repository,
    issueNumber: review.pullRequestNumber,
    baseSha: review.headSha,
    policyHash: review.policyHash,
    configurationHash: review.configurationHash,
    contextManifestDigest: review.contextManifestDigest,
    contextManifest: review.contextManifest,
    prompt: review.prompt,
    snapshot: { kind: "read_only_checkout", path: review.snapshot.path },
    requestedEngine: review.requestedEngine,
    budgets: review.budgets,
  };
}

test("issue prompts distinguish used external evidence from viewed pages", () => {
  for (const instructions of [issueAnalysisInstructions, issueSpecificationInstructions]) {
    assert.match(
      instructions,
      /evidence_refs entry only when an opened external page materially supports/u,
    );
    assert.match(instructions, /exact URL reported by the hosted tool/u);
    assert.match(instructions, /opened but unused page stays only in the tool trace/u);
    assert.match(instructions, /with no title, description, location or other text/u);
  }
});

test("lead review cannot claim support from an unbound opened page", () => {
  assert.match(
    leadReviewInstructions,
    /embedded evidence item whose source contains only the exact URL/u,
  );
  assert.match(
    leadReviewInstructions,
    /does not support the final result stays only in the tool trace/u,
  );
  assert.match(leadReviewInstructions, /call request_review_completion instead/u);
  assert.match(leadReviewInstructions, /terminal typed Review/u);
  assert.match(leadReviewInstructions, /inject failure at each await boundary/u);
  assert.match(leadReviewInstructions, /catch that spans several stages/u);
});

test("a runtime outcome is claimed only from an observed exact-head run", () => {
  assert.match(leadReviewInstructions, /only when a repo_shell run on the exact head observed/u);
  assert.match(leadReviewInstructions, /no installed project dependencies/u);
  assert.match(leadReviewInstructions, /author-reported run/u);
  const shell = repositoryDynamicTools.find(({ name }) => name === "repo_shell");
  assert.match(shell?.description ?? "", /no installed project dependencies/u);
});

test("lead review checks covert security defects neutrally and stays silent when none exist", () => {
  assert.match(leadReviewInstructions, /subtle or covert security defects/u);
  assert.match(leadReviewInstructions, /undeclared outbound network requests/u);
  assert.match(leadReviewInstructions, /never speculate on author intent/u);
  assert.match(
    leadReviewInstructions,
    /never add reassurances that no backdoors or malicious code were found/u,
  );
});

const turnUsage = {
  inputTokens: 10,
  cachedInputTokens: 3,
  cacheWriteInputTokens: 1,
  outputTokens: 5,
  reasoningTokens: 2,
} as const;

const validFinding = {
  severity: "high",
  actionability: "required",
  category: "correctness",
  title: "t",
  body: "The branch drops the write.",
  location: { type: "repository", rule: "Writes must persist." },
  confidence: 0.9,
} as const;

async function completeReview(
  input: Parameters<AgenticTurnDriver["runTurn"]>[0],
  finalOutput: Record<string, JsonValue>,
): Promise<JsonValue> {
  const requested = await input.executeTool({
    callId: "completion-request",
    tool: "request_review_completion",
    arguments: {},
  });
  assert.equal(requested.success, true);
  const challenge = JSON.parse(String(requested.content)) as {
    challenge_nonce: string;
    instruction: string;
  };
  assert.match(challenge.instruction, /external or irreversible side effect/u);
  assert.match(challenge.instruction, /before the effect, between the effect and acknowledgement/u);
  const observed = await input.executeTool({
    callId: "completion-evidence",
    tool: "repo_read",
    arguments: {
      path: "src/completion-evidence.ts",
      review_challenge_nonce: challenge.challenge_nonce,
    },
  });
  assert.equal(observed.success, true);
  assert.match(observed.content, /Completion is now authorized/u);
  return finalOutput;
}

test("reconsideration keeps prior finding prose and only withdraws explicit handles", async () => {
  const url = "https://docs.example/reconsideration";
  const inheritedEvidence = {
    provenance_class: "inference",
    claim: "Previously observed documentation.",
    source: url,
    content_digest: `sha256:${"a".repeat(64)}`,
  } as const;
  const previous = {
    findings: [
      validFinding,
      {
        ...validFinding,
        title: "Another finding",
        body: "A separate unchanged defect.",
        evidence: [inheritedEvidence],
      },
    ],
    coverage: {
      status: "complete",
      reviewed: { count: 1, digest: digestJson(["a"]) },
      omitted: { count: 0, digest: digestJson([]) },
    },
    overview: { purpose: "Original purpose", changes: ["Original change"], files: [] },
  } as unknown as ReviewV5;
  const result = await runAgenticReview({
    request: {
      ...request(),
      reconsideration: {
        review: previous,
        sourceReviewUrl: "https://github.com/maintainer/grom/pull/1#pullrequestreview-1",
        newComments: [
          {
            locator: "maintainer/grom#1:inline_reply:2",
            actorId: "30",
            body: "First finding is incorrect",
            createdAt: "2026-09-06T00:00:00Z",
          },
        ],
      },
    },
    prompt: "provider prompt",
    signal: new AbortController().signal,
    driver: {
      cacheSemantics: "codex" as const,
      async runTurn(input) {
        assert.match(input.prompt, /"handle":"f-1"/u);
        assert.match(input.baseInstructions, /SAME exact code/u);
        const hosted = await input.observeHostedWeb({
          callId: "reopened",
          tool: "web_open",
          arguments: { url, status: "200 OK", query: "new argument" },
          success: true,
        });
        const newFinding = await input.executeTool({
          callId: "new-finding",
          tool: "submit_finding",
          arguments: { ...validFinding, title: "New web finding", evidence: [inheritedEvidence] },
        });
        assert.equal(newFinding.success, true);
        const withdrawal = await input.executeTool({
          callId: "withdraw",
          tool: "withdraw_finding",
          arguments: { handle: "f-1", reason: "The caller already rejects this case." },
        });
        assert.equal(withdrawal.success, true);
        return {
          rawOutput: await completeReview(input, {
            coverage: { status: "complete" },
            summary: "First withdrawn, second upheld.",
          }),
          toolTrace: [
            {
              ordinal: 0,
              callId: "reopened",
              tool: "web_open",
              arguments: { url, status: "200 OK", query: "new argument" },
              responseDigest: digestJson(hosted.content),
              success: true,
              ...(hosted.observation === undefined ? {} : { observation: hosted.observation }),
            },
          ],
          usage: turnUsage,
        };
      },
    },
    tools: [],
    baseInstructions: leadReviewInstructions,
    outputSchema: {},
    computeImage: "sha256:fixture",
    forbiddenCredentialValues: [],
    now: () => 1000,
    brokerFactory: () =>
      ({
        execute: async () => ({
          success: true,
          content: "independent evidence",
          completionEvidenceIdentity: "fresh-evidence",
        }),
      }) as never,
  });
  const output = result.rawOutput as {
    findings: JsonValue[];
    overview: JsonValue;
    coverage: JsonValue;
  };
  assert.equal(output.findings.length, 2);
  assert.deepEqual(output.findings[0], previous.findings[1]);
  const fresh = output.findings[1] as { evidence: JsonValue[] };
  assert.deepEqual(fresh.evidence, [
    { ...inheritedEvidence, content_digest: result.observations[0]?.contentDigest },
  ]);
  assert.notEqual(result.observations[0]?.contentDigest, inheritedEvidence.content_digest);
  assert.deepEqual(output.overview, previous.overview);
  assert.deepEqual(output.coverage, previous.coverage);
});

test("a direct terminal response without a completion handshake cannot produce a clean review", async () => {
  await assert.rejects(
    runAgenticReview({
      request: request(),
      prompt: "provider prompt",
      signal: new AbortController().signal,
      driver: {
        cacheSemantics: "codex" as const,
        async runTurn(input) {
          assert.deepEqual(input.outputSchema, { type: "object" });
          return {
            rawOutput: {},
            toolTrace: [],
            usage: turnUsage,
          };
        },
      },
      tools: [{ name: "repo_read", description: "d", inputSchema: { type: "object" } }],
      baseInstructions: "controller owns policy",
      outputSchema: { type: "object" },
      computeImage: `sha256:${"6".repeat(64)}`,
      forbiddenCredentialValues: [],
      brokerFactory: () => ({ execute: async () => ({ content: "", success: true }) }) as never,
    }),
    (error: unknown) => {
      assert.equal(error instanceof EngineExecutionError, true);
      if (!(error instanceof EngineExecutionError)) return false;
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

test("repo_shell derives commandTimeoutMs and maxCommandOutputBytes from budgets without silent 120s/128KiB clamps", async () => {
  let captured: Record<string, unknown> | undefined;
  const baseRequest = commonWorkflowRequest();
  const largeSandbox = {
    memoryBytes: 2 * 1024 * 1024 * 1024,
    cpus: 2,
    pidsLimit: 1024,
    tmpBytes: 128 * 1024 * 1024,
    workspaceBytes: 1024 * 1024 * 1024,
    maxStdoutBufferBytes: 128 * 1024 * 1024,
  };
  await runAgenticReview({
    request: {
      ...baseRequest,
      budgets: {
        ...baseRequest.budgets,
        deadlineAtMs: 1_000 + 600_000,
        maxOutputBytes: 2 * 1024 * 1024,
      },
    },
    prompt: "provider prompt",
    signal: new AbortController().signal,
    driver: {
      cacheSemantics: "codex" as const,
      async runTurn() {
        return { rawOutput: null, toolTrace: [], usage: turnUsage };
      },
    },
    tools: [],
    baseInstructions: "controller owns policy",
    outputSchema: { type: "object" },
    computeImage: `sha256:${"6".repeat(64)}`,
    forbiddenCredentialValues: [],
    sandboxResources: largeSandbox,
    brokerFactory: (options) => {
      captured = options as unknown as Record<string, unknown>;
      return {
        async execute() {
          return { content: "", success: true };
        },
      } as never;
    },
    now: () => 1_000,
  });

  assert.equal(captured?.commandTimeoutMs, 600_000);
  assert.equal(captured?.maxCommandOutputBytes, 2 * 1024 * 1024);
  assert.deepEqual(captured?.sandboxResources, largeSandbox);
});

test("zero findings require a separate residual challenge", async () => {
  const result = await runAgenticReview({
    request: request(),
    prompt: "provider prompt",
    signal: new AbortController().signal,
    driver: {
      cacheSemantics: "codex" as const,
      async runTurn(input) {
        assert.deepEqual(
          input.tools.slice(-3).map(({ name }) => name),
          ["submit_finding", "withdraw_finding", "request_review_completion"],
        );
        assert.equal(input.canCompleteReview(), false);
        const review = await completeReview(input, { schema_version: "review.v5" });
        assert.equal(input.canCompleteReview(), true);
        return { rawOutput: review, toolTrace: [], usage: turnUsage };
      },
    },
    tools: [{ name: "repo_read", description: "d", inputSchema: { type: "object" } }],
    baseInstructions: "controller owns policy",
    outputSchema: { type: "object" },
    computeImage: `sha256:${"6".repeat(64)}`,
    forbiddenCredentialValues: [],
    brokerFactory: () =>
      ({
        execute: async () => ({
          content: "repository content",
          success: true,
          completionEvidenceIdentity: "read:completion",
        }),
      }) as never,
  });

  assert.deepEqual(result.rawOutput, { schema_version: "review.v5", findings: [] });
});

test("a new completion challenge revokes the previous controller authorization", async () => {
  await assert.rejects(
    runAgenticReview({
      request: request(),
      prompt: "provider prompt",
      signal: new AbortController().signal,
      driver: {
        cacheSemantics: "codex" as const,
        async runTurn(input) {
          const finalReview = await completeReview(input, { schema_version: "review.v5" });
          await input.executeTool({
            callId: "second-completion-request",
            tool: "request_review_completion",
            arguments: {},
          });
          return {
            rawOutput: finalReview,
            toolTrace: [],
            usage: turnUsage,
          };
        },
      },
      tools: [{ name: "repo_read", description: "d", inputSchema: { type: "object" } }],
      baseInstructions: "controller owns policy",
      outputSchema: { type: "object" },
      computeImage: `sha256:${"6".repeat(64)}`,
      forbiddenCredentialValues: [],
      brokerFactory: () =>
        ({
          execute: async () => ({
            content: "repository content",
            success: true,
            completionEvidenceIdentity: "read:completion",
          }),
        }) as never,
    }),
    (error: unknown) => error instanceof EngineExecutionError && error.code === "invalid_output",
  );
});

test("an empty base tool set cannot disable the review completion protocol", async () => {
  await assert.rejects(
    runAgenticReview({
      request: request(),
      prompt: "provider prompt",
      signal: new AbortController().signal,
      driver: {
        cacheSemantics: "codex" as const,
        async runTurn(input) {
          assert.deepEqual(
            input.tools.map(({ name }) => name),
            ["submit_finding", "withdraw_finding", "request_review_completion"],
          );
          await input.executeTool({
            callId: "request-completion",
            tool: "request_review_completion",
            arguments: {},
          });
          const observed = await input.observeHostedWeb({
            callId: "fresh-web-evidence",
            tool: "web_open",
            arguments: { url: "https://docs.example/fresh" },
            success: true,
          });
          assert.doesNotMatch(observed.content, /Completion is now authorized/u);
          return {
            rawOutput: {},
            toolTrace: [],
            usage: turnUsage,
          };
        },
      },
      tools: [],
      baseInstructions: "controller owns policy",
      outputSchema: { type: "object" },
      computeImage: `sha256:${"6".repeat(64)}`,
      forbiddenCredentialValues: [],
      brokerFactory: () =>
        ({ execute: async () => assert.fail("unexpected broker call") }) as never,
    }),
    (error: unknown) => error instanceof EngineExecutionError && error.code === "invalid_output",
  );
});

test("confirming a completion challenge requires a fresh successful observation", async () => {
  const result = await runAgenticReview({
    request: request(),
    prompt: "provider prompt",
    signal: new AbortController().signal,
    driver: {
      cacheSemantics: "codex" as const,
      async runTurn(input) {
        const repoRead = input.tools.find(({ name }) => name === "repo_read");
        assert.ok(repoRead);
        assert.deepEqual(
          (repoRead.inputSchema as { properties?: Record<string, JsonValue> }).properties
            ?.review_challenge_nonce,
          { type: "string", minLength: 1, maxLength: 200 },
        );
        const requested = await input.executeTool({
          callId: "request-completion",
          tool: "request_review_completion",
          arguments: {},
        });
        const challenge = JSON.parse(String(requested.content)) as { challenge_nonce: string };
        const preselected = await input.executeTool({
          callId: "same-generation-evidence",
          tool: "repo_read",
          arguments: { path: "src/preselected.ts" },
        });
        assert.doesNotMatch(preselected.content, /Completion is now authorized/u);
        assert.match(preselected.content, /not constructed from the current completion challenge/u);
        const navigated = await input.executeTool({
          callId: "navigation-only",
          tool: "repo_search",
          arguments: { query: "completion" },
        });
        assert.doesNotMatch(navigated.content, /Completion is now authorized/u);
        const searched = await input.observeHostedWeb({
          callId: "web-navigation-only",
          tool: "web_search",
          arguments: { query: "completion" },
          success: true,
        });
        assert.doesNotMatch(searched.content, /Completion is now authorized/u);
        const fabricated = await input.executeTool({
          callId: "fabricated-shell-output",
          tool: "repo_shell",
          arguments: { command: "printf evidence" },
        });
        assert.doesNotMatch(fabricated.content, /Completion is now authorized/u);
        await input.executeTool({
          callId: "failed-evidence",
          tool: "repo_read",
          arguments: { path: "src/missing.ts" },
        });
        const observed = await input.executeTool({
          callId: "fresh-evidence",
          tool: "repo_read",
          arguments: {
            path: "src/current.ts",
            review_challenge_nonce: challenge.challenge_nonce,
          },
        });
        assert.match(observed.content, /Completion is now authorized/u);
        return {
          rawOutput: { schema_version: "review.v5" },
          toolTrace: [],
          usage: turnUsage,
        };
      },
    },
    tools: [
      { name: "repo_read", description: "d", inputSchema: { type: "object" } },
      { name: "repo_search", description: "d", inputSchema: { type: "object" } },
      { name: "repo_shell", description: "d", inputSchema: { type: "object" } },
    ],
    baseInstructions: "controller owns policy",
    outputSchema: { type: "object" },
    computeImage: `sha256:${"6".repeat(64)}`,
    forbiddenCredentialValues: [],
    brokerFactory: () =>
      ({
        async execute(input: { arguments: JsonValue }) {
          const path = (input.arguments as { path?: string }).path;
          return {
            content: "",
            success: path !== "src/missing.ts",
            completionEvidenceIdentity: `read:${String(path)}`,
          };
        },
      }) as never,
  });

  assert.deepEqual(result.rawOutput, { schema_version: "review.v5", findings: [] });
});

test("attached PNGs are discoverable and their observations reach the trace without image data", async () => {
  const snapshot = request().snapshot;
  const artifact = {
    id: "artifact-1",
    name: "screen.png",
    width: 1,
    height: 1,
    byteLength: 42,
    contentDigest: digestJson("artifact"),
    image: { mimeType: "image/png" as const, data: "iVBORw0KGgo+/fixture" },
  };
  const events: AgenticToolEventV1[] = [];
  const result = await runAgenticReview({
    request: { ...request(), snapshot: { ...snapshot, path: process.cwd() } },
    prompt: "provider prompt",
    signal: new AbortController().signal,
    tools: repositoryDynamicTools,
    baseInstructions: "controller owns policy",
    outputSchema: { type: "object" },
    computeImage: `sha256:${"6".repeat(64)}`,
    forbiddenCredentialValues: [],
    operatorArtifacts: [artifact],
    onToolEvent: async (event) => {
      events.push(event);
    },
    brokerFactory: (options) => new RepositoryToolBroker(options),
    driver: {
      cacheSemantics: "codex",
      async runTurn(input) {
        assert.match(input.baseInstructions, /screenshot-only finding must be suggested/u);
        assert.equal(input.tools.filter(({ name }) => name === "artifact_view").length, 1);
        assert.ok(!JSON.stringify(input.tools).includes(artifact.image.data));
        const challenge = await input.executeTool({
          callId: "challenge",
          tool: "request_review_completion",
          arguments: {},
        });
        const { challenge_nonce: nonce } = JSON.parse(challenge.content);
        const call = { callId: "png", tool: "artifact_view", arguments: { id: artifact.id } };
        const viewed = await input.executeTool(call);
        assert.deepEqual(viewed.image, artifact.image);
        assert.equal(input.canCompleteReview(), false);
        assert.ok(
          (
            await input.executeTool({
              callId: "code",
              tool: "repo_read",
              arguments: { path: "package.json", review_challenge_nonce: nonce },
            })
          ).success,
        );
        assert.equal(input.canCompleteReview(), true);
        await input.onToolResult?.({
          ordinal: 1,
          ...call,
          result: viewed,
          startedAtMs: 42,
          finishedAtMs: 43,
        });
        return {
          rawOutput: { schema_version: "review.v5" },
          usage: turnUsage,
          toolTrace: [
            {
              ordinal: 1,
              ...call,
              responseDigest: digestJson(viewed.content),
              success: viewed.success,
              ...(viewed.observation === undefined ? {} : { observation: viewed.observation }),
            },
          ],
        };
      },
    },
  });
  assert.equal(result.observations[0]?.provenanceClass, "operator_artifact");
  assert.equal(result.observations[0]?.contentDigest, artifact.contentDigest);
  assert.deepEqual(events[0]?.observation, result.observations[0]);
  assert.ok(!JSON.stringify({ events, trace: result.toolTrace }).includes(artifact.image.data));
});

test("replaying previously delivered evidence does not unlock the completion challenge", async () => {
  const result = await runAgenticReview({
    request: request(),
    prompt: "provider prompt",
    signal: new AbortController().signal,
    driver: {
      cacheSemantics: "codex" as const,
      async runTurn(input) {
        await input.executeTool({
          callId: "initial-read",
          tool: "repo_read",
          arguments: { path: "src/current.ts" },
        });
        const requested = await input.executeTool({
          callId: "request-completion",
          tool: "request_review_completion",
          arguments: {},
        });
        const challenge = JSON.parse(String(requested.content)) as { challenge_nonce: string };
        const repeated = await input.executeTool({
          callId: "repeated-read",
          tool: "repo_read",
          arguments: {
            path: "src/current.ts",
            startLine: 1,
            endLine: 400,
            review_challenge_nonce: challenge.challenge_nonce,
          },
        });
        assert.doesNotMatch(repeated.content, /Completion is now authorized/u);
        assert.match(repeated.content, /already observed/u);
        const fresh = await input.executeTool({
          callId: "fresh-range",
          tool: "repo_read",
          arguments: {
            path: "src/current.ts",
            startLine: 401,
            endLine: 800,
            review_challenge_nonce: challenge.challenge_nonce,
          },
        });
        assert.match(fresh.content, /Completion is now authorized/u);
        return {
          rawOutput: { schema_version: "review.v5" },
          toolTrace: [],
          usage: turnUsage,
        };
      },
    },
    tools: [{ name: "repo_read", description: "d", inputSchema: { type: "object" } }],
    baseInstructions: "controller owns policy",
    outputSchema: { type: "object" },
    computeImage: `sha256:${"6".repeat(64)}`,
    forbiddenCredentialValues: [],
    brokerFactory: () =>
      ({
        execute: async (input: { arguments: JsonValue }) => {
          const startLine = (input.arguments as { startLine?: number }).startLine ?? 1;
          return {
            content: "same",
            success: true,
            completionEvidenceIdentity: startLine >= 401 ? "read:fresh" : "read:initial",
          };
        },
      }) as never,
  });

  assert.deepEqual(result.rawOutput, { schema_version: "review.v5", findings: [] });
});

test("empty repository evidence does not unlock the completion challenge", async () => {
  await assert.rejects(
    runAgenticReview({
      request: request(),
      prompt: "provider prompt",
      signal: new AbortController().signal,
      driver: {
        cacheSemantics: "codex" as const,
        async runTurn(input) {
          const requested = await input.executeTool({
            callId: "request-completion",
            tool: "request_review_completion",
            arguments: {},
          });
          const challenge = JSON.parse(String(requested.content)) as { challenge_nonce: string };
          const empty = await input.executeTool({
            callId: "empty-read",
            tool: "repo_read",
            arguments: {
              path: "src/current.ts",
              startLine: 1_000,
              endLine: 1_100,
              review_challenge_nonce: challenge.challenge_nonce,
            },
          });
          assert.doesNotMatch(empty.content, /Completion is now authorized/u);
          return {
            rawOutput: {},
            toolTrace: [],
            usage: turnUsage,
          };
        },
      },
      tools: [{ name: "repo_read", description: "d", inputSchema: { type: "object" } }],
      baseInstructions: "controller owns policy",
      outputSchema: { type: "object" },
      computeImage: `sha256:${"6".repeat(64)}`,
      forbiddenCredentialValues: [],
      brokerFactory: () =>
        ({
          execute: async () => ({
            content: "empty repository range",
            success: true,
            observation: { source: "src/current.ts", contentDigest: `sha256:${"1".repeat(64)}` },
          }),
        }) as never,
    }),
    (error: unknown) => error instanceof EngineExecutionError && error.code === "invalid_output",
  );
});

test("failed and empty repo_read calls leave a changed file unread", async () => {
  const reviewRequest = request();
  let readAttempt = 0;
  const result = await runAgenticReview({
    request: {
      ...reviewRequest,
      snapshot: {
        ...reviewRequest.snapshot,
        reviewArtifacts: {
          ...reviewRequest.snapshot.reviewArtifacts,
          inventory: [{ path: "src/current.ts", status: "modified", additions: 1, deletions: 1 }],
        },
      },
    },
    prompt: "provider prompt",
    signal: new AbortController().signal,
    driver: {
      cacheSemantics: "codex" as const,
      async runTurn(input) {
        const failed = await input.executeTool({
          callId: "failed-read",
          tool: "repo_read",
          arguments: { path: "src/current.ts" },
        });
        assert.equal(failed.success, false);
        const firstRequest = await input.executeTool({
          callId: "first-completion-request",
          tool: "request_review_completion",
          arguments: {},
        });
        const firstChallenge = JSON.parse(firstRequest.content) as {
          challenge_nonce: string;
          unread_changed_paths: string[];
        };
        assert.deepEqual(firstChallenge.unread_changed_paths, ["src/current.ts"]);
        const empty = await input.executeTool({
          callId: "empty-read",
          tool: "repo_read",
          arguments: {
            path: "src/current.ts",
            review_challenge_nonce: firstChallenge.challenge_nonce,
          },
        });
        assert.equal(empty.success, true);
        const secondRequest = await input.executeTool({
          callId: "second-completion-request",
          tool: "request_review_completion",
          arguments: {},
        });
        const secondChallenge = JSON.parse(secondRequest.content) as {
          challenge_nonce: string;
          unread_changed_paths: string[];
        };
        assert.deepEqual(secondChallenge.unread_changed_paths, ["src/current.ts"]);
        const fresh = await input.executeTool({
          callId: "fresh-read",
          tool: "repo_read",
          arguments: {
            path: "src/current.ts",
            review_challenge_nonce: secondChallenge.challenge_nonce,
          },
        });
        assert.match(fresh.content, /Completion is now authorized/u);
        return {
          rawOutput: { schema_version: "review.v5" },
          toolTrace: [],
          usage: turnUsage,
        };
      },
    },
    tools: [{ name: "repo_read", description: "d", inputSchema: { type: "object" } }],
    baseInstructions: "controller owns policy",
    outputSchema: { type: "object" },
    computeImage: `sha256:${"6".repeat(64)}`,
    forbiddenCredentialValues: [],
    brokerFactory: () =>
      ({
        async execute() {
          readAttempt += 1;
          if (readAttempt === 1) throw new Error("missing file");
          if (readAttempt === 2) {
            return {
              content: "empty",
              success: true,
              observation: { source: "src/current.ts" },
            };
          }
          return {
            content: "1:content",
            success: true,
            observation: { source: "src/current.ts" },
            completionEvidenceIdentity: "read:current:content",
          };
        },
      }) as never,
  });
  assert.deepEqual(result.rawOutput, { schema_version: "review.v5", findings: [] });
});

test("new repository evidence preserves controller authorization to complete", async () => {
  const result = await runAgenticReview({
    request: request(),
    prompt: "provider prompt",
    signal: new AbortController().signal,
    driver: {
      cacheSemantics: "codex" as const,
      async runTurn(input) {
        const finalReview = await completeReview(input, { schema_version: "review.v5" });
        await input.executeTool({
          callId: "late-read",
          tool: "repo_read",
          arguments: { path: "src/late.ts" },
        });
        assert.equal(input.canCompleteReview(), true);
        return { rawOutput: finalReview, toolTrace: [], usage: turnUsage };
      },
    },
    tools: [{ name: "repo_read", description: "d", inputSchema: { type: "object" } }],
    baseInstructions: "controller owns policy",
    outputSchema: { type: "object" },
    computeImage: `sha256:${"6".repeat(64)}`,
    forbiddenCredentialValues: [],
    brokerFactory: () =>
      ({
        execute: async (input: { arguments: JsonValue }) => ({
          content: "repository content",
          success: true,
          completionEvidenceIdentity: digestJson(input.arguments),
        }),
      }) as never,
  });
  assert.deepEqual(result.rawOutput, { schema_version: "review.v5", findings: [] });
});

test("a submitted finding receives a coordinator-assigned handle and appears in the assembled review", async () => {
  const run = (finalOutput: JsonValue) =>
    runAgenticReview({
      request: request(),
      prompt: "provider prompt",
      signal: new AbortController().signal,
      driver: {
        cacheSemantics: "codex" as const,
        async runTurn(input) {
          const invalid = await input.executeTool({
            callId: "call-0",
            tool: "submit_finding",
            arguments: { title: "t" },
          });
          // The model receives invalid submissions back in the same turn, before they are recorded.
          assert.equal(invalid.success, false);
          assert.match(String(invalid.content), /does not match the review\.v5 finding schema/u);
          const submitted = await input.executeTool({
            callId: "call-1",
            tool: "submit_finding",
            arguments: { ...validFinding },
          });
          assert.equal(submitted.success, true);
          assert.match(String(submitted.content), /recorded as f-1/u);
          const repeated = await input.executeTool({
            callId: "call-2",
            tool: "submit_finding",
            arguments: {
              confidence: validFinding.confidence,
              location: validFinding.location,
              body: validFinding.body,
              title: validFinding.title,
              category: validFinding.category,
              actionability: validFinding.actionability,
              severity: validFinding.severity,
            },
          });
          assert.deepEqual(repeated, submitted);
          assert.equal(
            input.tools.some(({ name }) => name === "submit_finding"),
            true,
          );
          return {
            rawOutput: await completeReview(input, finalOutput as Record<string, JsonValue>),
            toolTrace: [],
            usage: turnUsage,
          };
        },
      },
      tools: [{ name: "repo_read", description: "d", inputSchema: { type: "object" } }],
      baseInstructions: "controller owns policy",
      outputSchema: { type: "object" },
      computeImage: `sha256:${"6".repeat(64)}`,
      forbiddenCredentialValues: [],
      brokerFactory: () =>
        ({
          async execute() {
            return {
              content: "repository content",
              success: true,
              completionEvidenceIdentity: "read:completion",
            };
          },
        }) as never,
    });
  const passed = await run({ schema_version: "review.v5" });
  assert.deepEqual(passed.toolCalls, 0);
  // The coordinator builds the canonical review from accepted submissions. The final turn omits
  // findings.
  assert.deepEqual((passed.rawOutput as { findings: unknown }).findings, [{ ...validFinding }]);
});

test("a withdrawn finding can be resubmitted without replaying stale evidence", async () => {
  const run = (finalOutput: JsonValue) =>
    runAgenticReview({
      request: request(),
      prompt: "provider prompt",
      signal: new AbortController().signal,
      driver: {
        cacheSemantics: "codex" as const,
        async runTurn(input) {
          await input.executeTool({
            callId: "c1",
            tool: "submit_finding",
            arguments: { ...validFinding, title: "withdrawn later" },
          });
          const missing = await input.executeTool({
            callId: "c2",
            tool: "withdraw_finding",
            arguments: { handle: "f-1" },
          });
          assert.equal(missing.success, false);
          const withdrawn = await input.executeTool({
            callId: "c3",
            tool: "withdraw_finding",
            arguments: { handle: "f-1", reason: "refuted" },
          });
          assert.equal(withdrawn.success, true);
          const repeated = await input.executeTool({
            callId: "c4",
            tool: "withdraw_finding",
            arguments: { reason: "refuted", handle: "f-1" },
          });
          assert.deepEqual(repeated, withdrawn);
          const resubmitted = await input.executeTool({
            callId: "c5",
            tool: "submit_finding",
            arguments: { ...validFinding, title: "withdrawn later" },
          });
          assert.match(resubmitted.content, /recorded as f-2/u);
          return {
            rawOutput: await completeReview(input, finalOutput as Record<string, JsonValue>),
            toolTrace: [],
            usage: turnUsage,
          };
        },
      },
      tools: [{ name: "repo_read", description: "d", inputSchema: { type: "object" } }],
      baseInstructions: "controller owns policy",
      outputSchema: { type: "object" },
      computeImage: `sha256:${"6".repeat(64)}`,
      forbiddenCredentialValues: [],
      brokerFactory: () =>
        ({
          async execute() {
            return {
              content: "repository content",
              success: true,
              completionEvidenceIdentity: "read:completion",
            };
          },
        }) as never,
    });
  const result = await run({ schema_version: "review.v5" });
  assert.deepEqual((result.rawOutput as { findings: unknown }).findings, [
    { ...validFinding, title: "withdrawn later" },
  ]);
});

test("the shared runner collects observations and a tool trace from the driver turn", async () => {
  const observation = { evidence_id: "e1", source: "src/a.ts" } as const;
  const failedObservation = {
    evidence_id: "e2",
    source: "https://public.example/",
    support: "unavailable",
  } as const;
  const toolTrace: readonly CodexDynamicToolTrace[] = [
    {
      ordinal: 1,
      callId: "invocation-1:call-1",
      tool: "repo_read",
      arguments: { path: "src/a.ts" },
      responseDigest: `sha256:${"5".repeat(64)}`,
      success: true,
      observation: observation as unknown as JsonValue,
    },
    {
      ordinal: 2,
      callId: "invocation-1:call-2",
      tool: "web_open",
      arguments: { url: "https://public.example/" },
      responseDigest: `sha256:${"7".repeat(64)}`,
      success: false,
      observation: failedObservation as unknown as JsonValue,
    },
  ];

  const result = await runAgenticReview({
    request: commonWorkflowRequest(),
    prompt: "provider prompt",
    signal: new AbortController().signal,
    driver: {
      cacheSemantics: "codex" as const,
      async runTurn() {
        return { rawOutput: { schema_version: "review.v5" }, toolTrace, usage: turnUsage };
      },
    },
    tools: [],
    baseInstructions: "controller owns policy",
    outputSchema: { type: "object" },
    computeImage: `sha256:${"6".repeat(64)}`,
    forbiddenCredentialValues: [],
    brokerFactory: () =>
      ({
        async execute() {
          return { content: "", success: true };
        },
      }) as never,
    now: () => 1_000,
  });

  assert.deepEqual(result.observations, [observation, failedObservation]);
  assert.equal(result.toolCalls, 2);
  assert.deepEqual(result.toolTrace, [
    {
      ordinal: 1,
      callId: "invocation-1:call-1",
      tool: "repo_read",
      argumentsDigest: digestJson({ path: "src/a.ts" }),
      responseDigest: `sha256:${"5".repeat(64)}`,
      success: true,
      observation,
    },
    {
      ordinal: 2,
      callId: "invocation-1:call-2",
      tool: "web_open",
      argumentsDigest: digestJson({ url: "https://public.example/" }),
      responseDigest: `sha256:${"7".repeat(64)}`,
      success: false,
      observation: failedObservation,
    },
  ]);
  assert.equal(result.toolTraceDigest, digestJson(result.toolTrace as unknown as JsonValue));
  assert.deepEqual(result.usage, turnUsage);
});

test("failed hosted web event persists unavailable observation through existing journal", async () => {
  const journal: AgenticToolEventV1[] = [];
  const result = await runAgenticReview({
    request: commonWorkflowRequest(),
    prompt: "provider prompt",
    signal: new AbortController().signal,
    driver: {
      cacheSemantics: "codex" as const,
      async runTurn(input) {
        const startedAtMs = 1_000;
        const hosted = await input.observeHostedWeb({
          callId: "fetch-1",
          tool: "web_open",
          arguments: { url: "https://docs.example/" },
          success: false,
        });
        await input.onToolResult?.({
          ordinal: 0,
          callId: "fetch-1",
          tool: "web_open",
          arguments: { url: "https://docs.example/" },
          result: hosted,
          startedAtMs,
          finishedAtMs: 1_001,
        });
        return {
          rawOutput: { schema_version: "review.v5" },
          toolTrace: [
            {
              ordinal: 0,
              callId: "fetch-1",
              tool: "web_open",
              arguments: { url: "https://docs.example/" },
              responseDigest: digestJson(hosted.content),
              success: hosted.success,
              ...(hosted.observation === undefined ? {} : { observation: hosted.observation }),
            },
          ],
          usage: turnUsage,
        };
      },
    },
    tools: [],
    baseInstructions: "provider-hosted web",
    outputSchema: { type: "object" },
    computeImage: `sha256:${"6".repeat(64)}`,
    forbiddenCredentialValues: [],
    brokerFactory: () => ({ execute: async () => ({ content: "", success: true }) }) as never,
    now: () => 1_000,
    onToolEvent: async (event) => {
      journal.push(event);
    },
  });

  assert.equal(result.observations.length, 1);
  assert.equal(result.observations[0]?.support, "unavailable");
  assert.equal(result.observations[0]?.evidenceId, "tool:fetch-1");
  assert.deepEqual(result.observations[0]?.web, {
    kind: "open",
    url: "https://docs.example/",
  });
  assert.equal(journal[0]?.failureCode, "tool_failed");
  assert.equal(journal[0]?.observation?.support, "unavailable");
});

test("first hosted open or find binds its URL without treating metadata as a body digest", async () => {
  const url = "https://docs.example/final";
  const result = await runAgenticReview({
    request: commonWorkflowRequest(),
    prompt: "provider prompt",
    signal: new AbortController().signal,
    driver: {
      cacheSemantics: "codex" as const,
      async runTurn(input) {
        const hosted = await input.observeHostedWeb({
          callId: "fetch-1",
          tool: "web_open",
          arguments: {
            url: "https://docs.example/start",
            finalUrl: url,
            query: "structured event",
            status: "200 OK",
          },
          success: true,
        });
        return {
          rawOutput: {
            findings: [
              {
                title: "Hosted web claim",
                evidence: [
                  {
                    provenance_class: "official_documentation",
                    claim: "The provider documentation describes hosted web.",
                    source: url,
                    retrieved_at: "invented",
                    content_digest: `sha256:${"f".repeat(64)}`,
                  },
                ],
              },
            ],
          },
          toolTrace: [
            {
              ordinal: 0,
              callId: "fetch-1",
              tool: "web_open",
              arguments: {
                url: "https://docs.example/start",
                finalUrl: url,
                query: "structured event",
                status: "200 OK",
              },
              responseDigest: digestJson(hosted.content),
              success: true,
              ...(hosted.observation === undefined ? {} : { observation: hosted.observation }),
            },
          ],
          usage: turnUsage,
        };
      },
    },
    tools: [],
    baseInstructions: "provider-hosted web",
    outputSchema: { type: "object" },
    computeImage: `sha256:${"6".repeat(64)}`,
    forbiddenCredentialValues: [],
    brokerFactory: () => ({ execute: async () => ({ content: "", success: true }) }) as never,
    now: () => 1_000,
  });

  assert.equal(result.observations[0]?.evidenceId, url);
  const rawOutput = result.rawOutput as Record<string, JsonValue>;
  const finding = (rawOutput.findings as JsonValue[])[0] as Record<string, JsonValue>;
  const evidence = (finding.evidence as JsonValue[])[0] as Record<string, JsonValue>;
  assert.equal(evidence.source, url);
  assert.equal(evidence.provenance_class, "inference");
  assert.equal(evidence.content_digest, result.observations[0]?.contentDigest);
  assert.equal("retrieved_at" in evidence, false);
});

test("the broker receives the compute image, secrets, and exact head of the request", async () => {
  let captured: Record<string, unknown> | undefined;
  await runAgenticReview({
    request: commonWorkflowRequest(),
    prompt: "provider prompt",
    signal: new AbortController().signal,
    driver: {
      cacheSemantics: "codex" as const,
      async runTurn() {
        return { rawOutput: null, toolTrace: [], usage: turnUsage };
      },
    },
    tools: [],
    baseInstructions: "controller owns policy",
    outputSchema: { type: "object" },
    computeImage: `sha256:${"6".repeat(64)}`,
    forbiddenCredentialValues: ["secret-token"],
    brokerFactory: (options) => {
      captured = options as unknown as Record<string, unknown>;
      return {
        async execute() {
          return { content: "", success: true };
        },
      } as never;
    },
    now: () => 1_000,
  });

  assert.equal(captured?.image, `sha256:${"6".repeat(64)}`);
  assert.deepEqual(captured?.knownSecrets, ["secret-token"]);
  assert.equal(captured?.headSha, "b".repeat(40));
  assert.equal(captured?.sourcePath, "/fixture/context-bundle");
  assert.equal(captured?.commandTimeoutMs, 10_000);
  assert.equal(captured?.maxCommandOutputBytes, 256 * 1024);
});

test("the broker receives the tool call under a scoped identifier", async () => {
  const calls: { callId: string; tool: string }[] = [];
  await runAgenticReview({
    request: commonWorkflowRequest(),
    prompt: "provider prompt",
    signal: new AbortController().signal,
    driver: {
      cacheSemantics: "codex" as const,
      async runTurn(input) {
        await input.executeTool({ callId: "call-1", tool: "repo_read", arguments: { path: "a" } });
        await input.executeTool({
          callId: "x".repeat(300),
          tool: "repo_search",
          arguments: { query: "a" },
        });
        return { rawOutput: null, toolTrace: [], usage: turnUsage };
      },
    },
    tools: [],
    baseInstructions: "controller owns policy",
    outputSchema: { type: "object" },
    computeImage: `sha256:${"6".repeat(64)}`,
    forbiddenCredentialValues: [],
    brokerFactory: () =>
      ({
        async execute(input: { callId: string; tool: string }) {
          calls.push({ callId: input.callId, tool: input.tool });
          return { content: "", success: true };
        },
      }) as never,
    now: () => 1_000,
  });

  assert.equal(calls[0]?.callId, "invocation-1:call-1");
  assert.equal(calls[1]?.tool, "repo_search");
  assert.ok((calls[1]?.callId.length ?? 0) <= 180);
  assert.match(calls[1]?.callId ?? "", /^provider:sha256:[0-9a-f]{64}$/u);
});

test("each tool result produces a durable event with digests", async () => {
  const events: AgenticToolEventV1[] = [];
  await runAgenticReview({
    request: commonWorkflowRequest(),
    prompt: "provider prompt",
    signal: new AbortController().signal,
    driver: {
      cacheSemantics: "codex" as const,
      async runTurn(input) {
        await input.onToolResult?.({
          ordinal: 1,
          callId: "invocation-1:call-1",
          tool: "repo_read",
          arguments: { path: "src/a.ts" },
          result: { content: "body", success: false },
          startedAtMs: 10,
          finishedAtMs: 20,
        });
        return { rawOutput: null, toolTrace: [], usage: turnUsage };
      },
    },
    tools: [],
    baseInstructions: "controller owns policy",
    outputSchema: { type: "object" },
    computeImage: `sha256:${"6".repeat(64)}`,
    forbiddenCredentialValues: [],
    brokerFactory: () =>
      ({
        async execute() {
          return { content: "", success: true };
        },
      }) as never,
    onToolEvent: async (event) => {
      events.push(event);
    },
    now: () => 1_000,
  });

  assert.equal(events.length, 1);
  assert.equal(events[0]?.runId, "run-1");
  assert.equal(events[0]?.headSha, "b".repeat(40));
  assert.equal(events[0]?.success, false);
  assert.equal(events[0]?.failureCode, "tool_failed");
  assert.equal(events[0]?.argumentsDigest, digestJson({ path: "src/a.ts" }));
  assert.equal(events[0]?.responseDigest, digestJson("body"));
});

test("repo_shell and repo_search events expose sanitized arguments", async () => {
  const events: AgenticToolEventV1[] = [];
  const secret = "controller-secret-value-123456";
  const shellArguments = { command: `grep -rn "${secret}" src/` };
  await runAgenticReview({
    request: commonWorkflowRequest(),
    prompt: "provider prompt",
    signal: new AbortController().signal,
    driver: {
      cacheSemantics: "codex" as const,
      async runTurn(input) {
        await input.onToolResult?.({
          ordinal: 1,
          callId: "invocation-1:call-1",
          tool: "repo_shell",
          arguments: shellArguments,
          result: { content: "", success: true },
          startedAtMs: 10,
          finishedAtMs: 20,
        });
        await input.onToolResult?.({
          ordinal: 2,
          callId: "invocation-1:call-2",
          tool: "repo_search",
          arguments: { query: "digestJson", path: "src" },
          result: { content: "", success: true },
          startedAtMs: 20,
          finishedAtMs: 30,
        });
        await input.onToolResult?.({
          ordinal: 3,
          callId: "invocation-1:call-3",
          tool: "repo_read",
          arguments: { path: "src/a.ts" },
          result: { content: "", success: true },
          startedAtMs: 30,
          finishedAtMs: 40,
        });
        await input.onToolResult?.({
          ordinal: 4,
          callId: "invocation-1:call-4",
          tool: "repo_read",
          arguments: { path: "src/missing.ts", startLine: 1 },
          result: { content: "", success: false },
          startedAtMs: 40,
          finishedAtMs: 50,
        });
        return { rawOutput: null, toolTrace: [], usage: turnUsage };
      },
    },
    tools: [],
    baseInstructions: "controller owns policy",
    outputSchema: { type: "object" },
    computeImage: `sha256:${"6".repeat(64)}`,
    forbiddenCredentialValues: [secret],
    brokerFactory: () => ({ execute: async () => ({ content: "", success: true }) }) as never,
    onToolEvent: async (event) => {
      events.push(event);
    },
    now: () => 1_000,
  });

  assert.deepEqual(events[0]?.visibleArguments, { command: 'grep -rn "[REDACTED]" src/' });
  assert.equal(events[0]?.argumentsDigest, digestJson(shellArguments));
  assert.equal(JSON.stringify(events[0]).includes(secret), false);
  assert.deepEqual(events[1]?.visibleArguments, { query: "digestJson", path: "src" });
  assert.equal(events[2]?.visibleArguments, undefined);
  assert.deepEqual(events[3]?.visibleArguments, { path: "src/missing.ts" });
});

test("visible arguments are length-bounded and limited to string values", async () => {
  const events: AgenticToolEventV1[] = [];
  const secret = "controller-secret-value-123456";
  await runAgenticReview({
    request: commonWorkflowRequest(),
    prompt: "provider prompt",
    signal: new AbortController().signal,
    driver: {
      cacheSemantics: "codex" as const,
      async runTurn(input) {
        await input.onToolResult?.({
          ordinal: 1,
          callId: "invocation-1:call-1",
          tool: "repo_shell",
          arguments: { command: `${"a".repeat(4_090)}${secret}`, timeout: 5 },
          result: { content: "", success: true },
          startedAtMs: 10,
          finishedAtMs: 20,
        });
        await input.onToolResult?.({
          ordinal: 2,
          callId: "invocation-1:call-2",
          tool: "repo_search",
          arguments: "not-an-object",
          result: { content: "", success: false },
          startedAtMs: 20,
          finishedAtMs: 30,
        });
        return { rawOutput: null, toolTrace: [], usage: turnUsage };
      },
    },
    tools: [],
    baseInstructions: "controller owns policy",
    outputSchema: { type: "object" },
    computeImage: `sha256:${"6".repeat(64)}`,
    forbiddenCredentialValues: [secret],
    brokerFactory: () => ({ execute: async () => ({ content: "", success: true }) }) as never,
    onToolEvent: async (event) => {
      events.push(event);
    },
    now: () => 1_000,
  });

  const command = events[0]?.visibleArguments?.command;
  assert.equal(command?.length, 4_096);
  assert.equal(command?.includes(secret), false);
  assert.equal("timeout" in (events[0]?.visibleArguments ?? {}), false);
  assert.equal(events[1]?.visibleArguments, undefined);
});

test("web_unsupported records full secret-scrubbed raw payload without 4096-char truncation", async () => {
  const events: AgenticToolEventV1[] = [];
  const longSecret = "controller-secret-value-123456";
  const escapedSecret = 'secret"with\\slash\nline';
  const shortSecret = "tok42";
  const oversizedPayload = {
    type: "web_fetch_tool_result",
    tool_use_id: "srv_fetch_big",
    nested: {
      prefix: "a".repeat(4_500),
      leaked: longSecret,
      escaped: escapedSecret,
      short: shortSecret,
      [`key_${escapedSecret}`]: "key-secret-value",
      suffix: "z".repeat(300),
    },
  };
  await runAgenticReview({
    request: commonWorkflowRequest(),
    prompt: "provider prompt",
    signal: new AbortController().signal,
    driver: {
      cacheSemantics: "claude" as const,
      async runTurn(input) {
        await input.onToolResult?.({
          ordinal: 1,
          callId: "srv_fetch_big",
          tool: "web_unsupported",
          arguments: oversizedPayload,
          result: { content: "", success: false },
          startedAtMs: 10,
          finishedAtMs: 20,
        });
        return { rawOutput: null, toolTrace: [], usage: turnUsage };
      },
    },
    tools: [],
    baseInstructions: "controller owns policy",
    outputSchema: { type: "object" },
    computeImage: `sha256:${"6".repeat(64)}`,
    forbiddenCredentialValues: [longSecret, escapedSecret, shortSecret],
    brokerFactory: () => ({ execute: async () => ({ content: "", success: true }) }) as never,
    onToolEvent: async (event) => {
      events.push(event);
    },
    now: () => 1_000,
  });

  const rawPayload = events[0]?.visibleArguments?.raw_payload;
  assert.equal(typeof rawPayload, "string");
  assert.ok((rawPayload?.length ?? 0) > 4_096);
  const serializedEvent = JSON.stringify(events[0]);
  for (const secret of [longSecret, escapedSecret, shortSecret]) {
    const jsonEscapedInner = JSON.stringify(secret).slice(1, -1);
    assert.equal(rawPayload?.includes(secret), false);
    assert.equal(rawPayload?.includes(jsonEscapedInner), false);
    assert.equal(serializedEvent.includes(secret), false);
    assert.equal(serializedEvent.includes(jsonEscapedInner), false);
  }
  assert.equal(rawPayload?.includes("z".repeat(300)), true);
});

test("provider call IDs are bounded for the broker without collapsing their identity", () => {
  const first = `${"stage:".repeat(40)}call-a`;
  const second = `${"stage:".repeat(40)}call-b`;
  const firstBrokerId = brokerCallId("invocation", first);
  const secondBrokerId = brokerCallId("invocation", second);

  assert.ok(firstBrokerId.length <= 180);
  assert.ok(secondBrokerId.length <= 180);
  assert.notEqual(firstBrokerId, secondBrokerId);
  assert.equal(brokerCallId("invocation", "call-1"), "invocation:call-1");
});

test("a broker failure gives the model a chance to correct the call", async () => {
  let observed: { content: string; success: boolean } | undefined;

  const result = await runAgenticReview({
    request: commonWorkflowRequest(),
    prompt: "provider prompt",
    signal: new AbortController().signal,
    driver: {
      cacheSemantics: "codex" as const,
      async runTurn(input) {
        observed = await input.executeTool({
          callId: "call-1",
          tool: "repo_history",
          arguments: { operation: "show" },
        });
        return { rawOutput: { ok: true }, toolTrace: [], usage: turnUsage };
      },
    },
    tools: [],
    baseInstructions: "controller owns policy",
    outputSchema: { type: "object" },
    computeImage: `sha256:${"6".repeat(64)}`,
    forbiddenCredentialValues: [],
    brokerFactory: () =>
      ({
        async execute() {
          throw new Error("repo_history show requires path");
        },
      }) as never,
    now: () => 1_000,
  });

  assert.equal(observed?.success, false);
  assert.match(String(observed?.content), /GROM tool call failed/u);
  assert.deepEqual(result.rawOutput, { ok: true });
});

test("a cached Claude turn still counts as a billed attempt", () => {
  const usage = {
    inputTokens: 102,
    cachedInputTokens: 640_000,
    cacheWriteInputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
  };
  const anthropic = measuredAgenticUsage(usage, 0, "claude");
  assert.equal(anthropic.weightedTokens, 102);
  assert.equal(anthropic.cacheReadInputTokens, 640_000);
  assert.equal(
    isZeroMeasuredUsage(
      new EngineExecutionError("failed", "process_failed", null, null, anthropic),
    ),
    false,
  );
  // Applying Codex accounting to the same usage would report zero and allow a retry.
  const codex = measuredAgenticUsage(usage, 0, "codex");
  assert.equal(codex.weightedTokens, 0);
  assert.equal(
    isZeroMeasuredUsage(new EngineExecutionError("failed", "process_failed", null, null, codex)),
    false,
  );
});

test("usage remains zero when the provider never starts inference", () => {
  const zero = measuredAgenticUsage(
    {
      inputTokens: 0,
      cachedInputTokens: 0,
      cacheWriteInputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
    },
    0,
    "claude",
  );
  assert.equal(
    isZeroMeasuredUsage(new EngineExecutionError("failed", "rate_limited", null, null, zero)),
    true,
  );
});

test("the shared runner accounts for a terminal Claude failure using Claude usage semantics", async () => {
  await assert.rejects(
    runAgenticReview({
      request: request(),
      prompt: "provider prompt",
      signal: new AbortController().signal,
      driver: {
        cacheSemantics: "claude" as const,
        async runTurn() {
          return { rawOutput: {}, toolTrace: [], usage: turnUsage };
        },
      },
      tools: [{ name: "repo_read", description: "d", inputSchema: { type: "object" } }],
      baseInstructions: "controller owns policy",
      outputSchema: { type: "object" },
      computeImage: `sha256:${"7".repeat(64)}`,
      forbiddenCredentialValues: [],
      brokerFactory: () => ({ execute: async () => ({ content: "", success: true }) }) as never,
    }),
    (error: unknown) => {
      assert.ok(error instanceof EngineExecutionError);
      assert.equal(error.code, "invalid_output");
      assert.deepStrictEqual(error.measuredUsage, {
        weightedTokens: 18,
        toolCalls: 0,
        costMicrounits: 0,
        cacheWriteInputTokens: 1,
        cacheReadInputTokens: 3,
      });
      return true;
    },
  );
});

test("repo_shell derives commandTimeoutMs and maxCommandOutputBytes from budgets without silent 120s/128KiB clamps", async () => {
  let captured: Record<string, unknown> | undefined;
  const baseRequest = commonWorkflowRequest();
  const largeSandbox = {
    memoryBytes: 2 * 1024 * 1024 * 1024,
    cpus: 2,
    pidsLimit: 1024,
    tmpBytes: 128 * 1024 * 1024,
    workspaceBytes: 1024 * 1024 * 1024,
    maxStdoutBufferBytes: 128 * 1024 * 1024,
  };
  await runAgenticReview({
    request: {
      ...baseRequest,
      budgets: {
        ...baseRequest.budgets,
        deadlineAtMs: 1_000 + 600_000,
        maxOutputBytes: 2 * 1024 * 1024,
      },
    },
    prompt: "provider prompt",
    signal: new AbortController().signal,
    driver: {
      cacheSemantics: "codex" as const,
      async runTurn() {
        return { rawOutput: null, toolTrace: [], usage: turnUsage };
      },
    },
    tools: [],
    baseInstructions: "controller owns policy",
    outputSchema: { type: "object" },
    computeImage: `sha256:${"6".repeat(64)}`,
    forbiddenCredentialValues: [],
    sandboxResources: largeSandbox,
    brokerFactory: (options) => {
      captured = options as unknown as Record<string, unknown>;
      return {
        async execute() {
          return { content: "", success: true };
        },
      } as never;
    },
    now: () => 1_000,
  });

  assert.equal(captured?.commandTimeoutMs, 600_000);
  assert.equal(captured?.maxCommandOutputBytes, 2 * 1024 * 1024);
  assert.deepEqual(captured?.sandboxResources, largeSandbox);
});

test("runAgenticReview resolves P1..Pn prior finding handles and coordinate-based fixed evidence from deliveredRanges", async () => {
  const fp1 = `sha256:${"a".repeat(64)}`;
  const fp2 = `sha256:${"b".repeat(64)}`;
  const observedDigest = `sha256:${"c".repeat(64)}`;
  const req = request();
  const promptContent = JSON.stringify({
    prior_findings: [
      { id: "P1", fingerprint: fp1 },
      { id: "P2", fingerprint: fp2 },
    ],
  });
  const result = await runAgenticReview({
    request: {
      ...req,
      prompt: { content: promptContent, digest: digestJson(promptContent) },
    },
    prompt: "provider prompt",
    signal: new AbortController().signal,
    driver: {
      cacheSemantics: "codex" as const,
      async runTurn(input) {
        await input.executeTool({
          callId: "read-1",
          tool: "repo_read",
          arguments: { path: "src/fixed.ts", start_line: 1, end_line: 20 },
        });
        const requested = await input.executeTool({
          callId: "req-comp",
          tool: "request_review_completion",
          arguments: {},
        });
        const challenge = JSON.parse(String(requested.content)) as { challenge_nonce: string };
        await input.executeTool({
          callId: "read-2",
          tool: "repo_read",
          arguments: { path: "src/other.ts", review_challenge_nonce: challenge.challenge_nonce },
        });
        return {
          rawOutput: {
            prior_finding_statuses: [
              {
                fingerprint: "P1",
                status: "fixed",
                reason: "Guard added.",
                path: "src/fixed.ts",
                evidence: null,
              },
              {
                fingerprint: "P2",
                status: "still_open",
                reason: null,
                path: null,
                evidence: null,
              },
              {
                fingerprint: "P99",
                status: "still_open",
                reason: null,
                path: null,
                evidence: null,
              },
            ],
          },
          toolTrace: [
            {
              ordinal: 1,
              callId: "read-1",
              tool: "repo_read",
              arguments: { path: "src/fixed.ts", start_line: 1, end_line: 20 },
              responseDigest: observedDigest,
              success: true,
              observation: {
                evidenceId: "ev-1",
                runId: req.runId,
                headSha: req.headSha,
                provenanceClass: "repository_observation",
                source: "src/fixed.ts:1-20",
                contentDigest: observedDigest,
                support: "supports",
              },
            },
          ],
          usage: turnUsage,
        };
      },
    },
    tools: [],
    baseInstructions: "controller owns policy",
    outputSchema: { type: "object" },
    computeImage: `sha256:${"6".repeat(64)}`,
    forbiddenCredentialValues: [],
    brokerFactory: () =>
      ({
        deliveredRanges: () => [
          {
            path: "src/fixed.ts",
            startLine: 1,
            endLine: 20,
            evidenceId: "ev-1",
            contentDigest: observedDigest,
            lines: ["export const ok = true;"],
          },
        ],
        async execute(input: { tool: string; arguments: { path?: string } }) {
          if (input.arguments.path === "src/fixed.ts") {
            return {
              content: "export const ok = true;",
              success: true,
              observation: {
                evidenceId: "ev-1",
                runId: req.runId,
                headSha: req.headSha,
                provenanceClass: "repository_observation",
                source: "src/fixed.ts:1-20",
                contentDigest: observedDigest,
                support: "supports",
              },
            };
          }
          return {
            content: "other",
            success: true,
            completionEvidenceIdentity: "read:other",
          };
        },
      }) as never,
    now: () => 1_000,
  });

  const output = result.rawOutput as {
    prior_finding_statuses: readonly {
      fingerprint: string;
      status: string;
      reason?: string;
      evidence?: readonly { content_digest: string; source: string; provenance_class: string }[];
    }[];
  };
  assert.deepEqual(output.prior_finding_statuses, [
    {
      fingerprint: fp1,
      status: "fixed",
      reason: "Guard added.",
      evidence: [
        {
          claim: "Guard added.",
          source: "src/fixed.ts:1-20",
          provenance_class: "repository_observation",
          content_digest: observedDigest,
        },
      ],
    },
    {
      fingerprint: fp2,
      status: "still_open",
    },
  ]);
});
