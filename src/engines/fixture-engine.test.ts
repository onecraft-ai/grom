import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import Ajv2020Module, { type AnySchemaObject } from "ajv/dist/2020.js";
import {
  digestJson,
  type EngineAdapter,
  type EngineAdapterResult,
  EngineExecutionError,
  engineAdapterProtocolVersion,
  executeEngine,
  type ReviewEngineRequest,
  reviewContractVersion,
  reviewSchemaId,
} from "./contract.js";
import { FixtureReviewEngine } from "./fixture-engine.js";

const digest = (character: string): string => `sha256:${character.repeat(64)}`;

function reviewRequest(): ReviewEngineRequest {
  return {
    protocolVersion: engineAdapterProtocolVersion,
    workflow: "pull_request_review",
    outputContractVersion: reviewContractVersion,
    outputSchemaId: reviewSchemaId,
    invocationId: "invocation-1",
    runId: "run-review-42",
    attemptId: "attempt-1",
    attemptNumber: 1,
    idempotencyKey: "review:10001:20002:42:bbbb",
    installationId: "10001",
    repository: { id: "20002", owner: "acme", name: "service" },
    pullRequestNumber: 42,
    baseSha: "a".repeat(40),
    headSha: "b".repeat(40),
    mergeBaseSha: "c".repeat(40),
    policyHash: digest("1"),
    configurationHash: digest("2"),
    contextManifestDigest: digest("3"),
    contextManifest: { schema_version: "context-manifest.v4", sources: [] },
    prompt: { content: "Review the exact pinned change.", digest: digest("4") },
    snapshot: {
      kind: "read_only_checkout",
      path: "/workspace/read-only/run-review-42",
      reviewArtifacts: {
        path: "/controller/run-review-42.diff",
        digest: digest("7"),
        byteLength: 0,
        inventory: [{ path: "src/publisher.ts", status: "modified", additions: 1, deletions: 0 }],
        inventoryDigest: digest("8"),
        sections: [{ path: "src/publisher.ts", start: 0, end: 0 }],
        anchorRanges: [],
      },
    },
    requestedEngine: {
      adapterId: "fixture",
      model: "deterministic-fixture",
      credentialMode: "none",
    },
    budgets: {
      deadlineAtMs: 1_000,
      maxOutputBytes: 100_000,
      maxWeightedTokens: 10_000,
      maxCostMicrounits: 1_000_000,
    },
  };
}

async function readJson(path: string): Promise<unknown> {
  return JSON.parse(await readFile(path, "utf8"));
}

async function reviewValidator(): Promise<(value: unknown) => boolean> {
  const ajv = new Ajv2020Module.default({ allErrors: true, strict: true });
  for (const path of ["schemas/finding-location.v1.schema.json", "schemas/review.v5.schema.json"]) {
    ajv.addSchema((await readJson(path)) as AnySchemaObject);
  }
  const validate = ajv.getSchema(reviewSchemaId);
  assert.ok(validate);
  return validate;
}

function isEngineError(code: EngineExecutionError["code"]): (error: unknown) => boolean {
  return (error) => error instanceof EngineExecutionError && error.code === code;
}

test("unsupported adapter or workflow contract fails before execution", async () => {
  const fixture = new FixtureReviewEngine();
  let executions = 0;
  const adapter: EngineAdapter = {
    descriptor: fixture.descriptor,
    async execute(request, signal) {
      executions += 1;
      return fixture.execute(request, signal);
    },
  };
  for (const invalid of [
    { ...reviewRequest(), protocolVersion: "engine-adapter.v2" },
    { ...reviewRequest(), outputContractVersion: "review.v2" },
  ]) {
    await assert.rejects(
      executeEngine(
        adapter,
        invalid as unknown as ReviewEngineRequest,
        new AbortController().signal,
        () => 1,
      ),
      isEngineError("unsupported_contract"),
    );
  }
  for (const environmentName of [
    "GITHUB_TOKEN",
    "GITHUB_PAT",
    "GH_ENTERPRISE_TOKEN",
    "GITHUB_ENTERPRISE_TOKEN",
    "GITHUB_APP_PRIVATE_KEY",
    "GITHUBTOKEN",
    "GITHUBAPPPRIVATEKEY",
  ]) {
    await assert.rejects(
      executeEngine(
        {
          ...adapter,
          descriptor: {
            ...adapter.descriptor,
            requiredEnvironmentNames: [environmentName],
          },
        },
        reviewRequest(),
        new AbortController().signal,
      ),
      isEngineError("unsupported_contract"),
    );
  }
  await assert.rejects(
    executeEngine(
      adapter,
      {
        ...reviewRequest(),
        contextManifest: { apiKey: "github_pat_must_not_cross_boundary" },
      },
      new AbortController().signal,
    ),
    isEngineError("unsupported_contract"),
  );

  let getterReads = 0;
  const getterManifest = Object.defineProperty({}, "note", {
    enumerable: true,
    get() {
      getterReads += 1;
      return getterReads === 1 ? "safe-cloned-value" : "github_pat_must_not_reach_adapter";
    },
  });
  const cloneCheckingAdapter: EngineAdapter = {
    descriptor: fixture.descriptor,
    async execute(input, signal) {
      assert.deepEqual(input.contextManifest, { note: "safe-cloned-value" });
      return fixture.execute(input, signal);
    },
  };
  await assert.doesNotReject(
    executeEngine(
      cloneCheckingAdapter,
      { ...reviewRequest(), contextManifest: getterManifest },
      new AbortController().signal,
      () => 1,
    ),
  );
  assert.equal(getterReads, 1);

  const sharedRepository = reviewRequest().repository;
  await assert.doesNotReject(
    executeEngine(
      new FixtureReviewEngine(),
      {
        ...reviewRequest(),
        repository: sharedRepository,
        contextManifest: {
          repository: sharedRepository,
          aliases: [sharedRepository, sharedRepository],
        },
      },
      new AbortController().signal,
      () => 1,
    ),
  );

  const cyclic: { self?: unknown } = {};
  cyclic.self = cyclic;
  for (const contextManifest of [cyclic, () => "not data"]) {
    await assert.rejects(
      executeEngine(
        adapter,
        { ...reviewRequest(), contextManifest } as unknown as ReviewEngineRequest,
        new AbortController().signal,
      ),
      isEngineError("unsupported_contract"),
    );
  }
  await assert.rejects(
    executeEngine(
      {
        ...adapter,
        descriptor: {
          ...adapter.descriptor,
          workflows: null,
        } as unknown as EngineAdapter["descriptor"],
      },
      reviewRequest(),
      new AbortController().signal,
    ),
    isEngineError("unsupported_contract"),
  );
  assert.equal(executions, 0);
});

test("fixture engine matches its committed golden result deterministically", async () => {
  const request = reviewRequest();
  const results = await Promise.all(
    [new FixtureReviewEngine(), new FixtureReviewEngine()].map((engine) =>
      executeEngine(engine, request, new AbortController().signal, () => 1),
    ),
  );
  const first = results[0];
  const second = results[1];
  assert.ok(first);
  assert.ok(second);
  const golden = await readJson("fixtures/engine-adapter.v1/fixture-review-output.json");
  assert.deepEqual(first.rawOutput, golden);
  assert.deepEqual(second.rawOutput, golden);
  assert.deepEqual(first, second);
  assert.notEqual(first, second);
  assert.notEqual(first.rawOutput, second.rawOutput);
  assert.equal(JSON.stringify(first.rawOutput), JSON.stringify(second.rawOutput));
  assert.equal((await reviewValidator())(first.rawOutput), true);
});

test("adapter receives a frozen structured clone without mutating the caller DTO", async () => {
  const request = reviewRequest();
  const before = structuredClone(request);
  const fixture = new FixtureReviewEngine();
  const adapter: EngineAdapter = {
    descriptor: fixture.descriptor,
    async execute(input, signal) {
      assert.notEqual(input, request);
      assert.equal(Object.isFrozen(input), true);
      assert.equal(Object.isFrozen(input.repository), true);
      assert.equal(Object.isFrozen(input.budgets), true);
      assert.throws(() => {
        (input.repository as { owner: string }).owner = "attacker";
      }, TypeError);
      assert.throws(() => {
        (input.budgets as { maxOutputBytes: number }).maxOutputBytes = Number.MAX_SAFE_INTEGER;
      }, TypeError);
      return fixture.execute(input, signal);
    },
  };
  await executeEngine(adapter, request, new AbortController().signal, () => 1);
  assert.deepEqual(request, before);

  const mutableDescriptor = structuredClone(fixture.descriptor);
  const mutatingAdapter: EngineAdapter = {
    descriptor: mutableDescriptor,
    async execute(input, signal) {
      (mutableDescriptor as { adapterId: string }).adapterId = "mutated-after-preflight";
      return fixture.execute(input, signal);
    },
  };
  await assert.doesNotReject(
    executeEngine(mutatingAdapter, reviewRequest(), new AbortController().signal, () => 1),
  );
});

test("cancellation, deadline, and output budgets fail with typed outcomes", async () => {
  const fixture = new FixtureReviewEngine();
  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(
    executeEngine(fixture, reviewRequest(), preAborted.signal, () => 1),
    isEngineError("cancelled"),
  );
  await assert.rejects(
    executeEngine(fixture, reviewRequest(), new AbortController().signal, () => 1_000),
    isEngineError("timeout"),
  );
  await assert.rejects(
    executeEngine(
      fixture,
      { ...reviewRequest(), budgets: { ...reviewRequest().budgets, maxOutputBytes: 1 } },
      new AbortController().signal,
      () => 1,
    ),
    (error: unknown) => {
      assert.ok(error instanceof EngineExecutionError);
      assert.equal(error.code, "budget_exhausted");
      assert.deepEqual(error.measuredUsage, {
        weightedTokens: 0,
        toolCalls: 2,
        costMicrounits: 0,
      });
      return true;
    },
  );
  await assert.rejects(
    executeEngine(
      {
        descriptor: fixture.descriptor,
        async execute(request, signal) {
          const result = await fixture.execute(request, signal);
          return { ...result, usage: { ...result.usage, weightedTokens: 1 } };
        },
      },
      { ...reviewRequest(), budgets: { ...reviewRequest().budgets, maxWeightedTokens: 0 } },
      new AbortController().signal,
      () => 1,
    ),
    (error: unknown) => {
      assert.ok(error instanceof EngineExecutionError);
      assert.equal(error.code, "budget_exhausted");
      assert.deepEqual(error.measuredUsage, {
        weightedTokens: 1,
        toolCalls: 2,
        costMicrounits: 0,
      });
      return true;
    },
  );
  const unlimitedResult = await executeEngine(
    {
      descriptor: fixture.descriptor,
      async execute(request, signal) {
        const result = await fixture.execute(request, signal);
        return { ...result, usage: { ...result.usage, weightedTokens: 5_000_000 } };
      },
    },
    {
      ...reviewRequest(),
      budgets: { ...reviewRequest().budgets, maxWeightedTokens: "unlimited" },
    },
    new AbortController().signal,
    () => 1,
  );
  assert.equal(unlimitedResult.usage.weightedTokens, 5_000_000);

  const cyclic: { self?: unknown } = {};
  cyclic.self = cyclic;
  await assert.rejects(
    executeEngine(
      {
        descriptor: fixture.descriptor,
        async execute(request, signal) {
          const result = await fixture.execute(request, signal);
          return { ...result, rawOutput: cyclic, responseDigest: "sha256:invalid" };
        },
      },
      reviewRequest(),
      new AbortController().signal,
      () => 1,
    ),
    isEngineError("invalid_output"),
  );
  for (const trace of [
    { toolTrace: [], toolTraceDigest: digest("f") },
    { toolTrace: [{ tool: "repo_read" }], toolTraceDigest: digestJson([{ tool: "repo_read" }]) },
  ]) {
    await assert.rejects(
      executeEngine(
        {
          descriptor: fixture.descriptor,
          async execute(request, signal) {
            return { ...(await fixture.execute(request, signal)), ...trace };
          },
        },
        reviewRequest(),
        new AbortController().signal,
        () => 1,
      ),
      isEngineError("invalid_output"),
    );
  }
  const complete = await fixture.execute(reviewRequest(), new AbortController().signal);
  for (const invalid of [
    { ...complete, toolTrace: undefined, toolTraceDigest: undefined },
    { ...complete, analysisCondition: undefined },
    { ...complete, providerPromptDigest: undefined },
    {
      ...complete,
      usage: { ...complete.usage, toolCalls: 0 },
      toolTrace: [],
      toolTraceDigest: digestJson([]),
    },
  ]) {
    await assert.rejects(
      executeEngine(
        {
          descriptor: fixture.descriptor,
          async execute() {
            return invalid as unknown as EngineAdapterResult;
          },
        },
        reviewRequest(),
        new AbortController().signal,
        () => 1,
      ),
      isEngineError("invalid_output"),
    );
  }
  await assert.rejects(
    executeEngine(
      {
        descriptor: fixture.descriptor,
        async execute(request, signal) {
          const result = await fixture.execute(request, signal);
          return {
            ...result,
            responseDigest:
              "sha256:44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a",
            rawOutput: { hidden: undefined },
          };
        },
      },
      reviewRequest(),
      new AbortController().signal,
      () => 1,
    ),
    isEngineError("invalid_output"),
  );

  await assert.rejects(
    executeEngine(
      {
        descriptor: fixture.descriptor,
        async execute() {
          throw new Error("provider-specific detail");
        },
      },
      reviewRequest(),
      new AbortController().signal,
      () => 1,
    ),
    isEngineError("process_failed"),
  );
  await assert.rejects(
    executeEngine(
      {
        descriptor: fixture.descriptor,
        async execute() {
          return null as unknown as Awaited<ReturnType<EngineAdapter["execute"]>>;
        },
      },
      reviewRequest(),
      new AbortController().signal,
      () => 1,
    ),
    isEngineError("invalid_output"),
  );

  const privateMessage = "github-token-must-not-cross-the-engine-boundary";
  await assert.rejects(
    executeEngine(
      {
        descriptor: fixture.descriptor,
        async execute() {
          throw new EngineExecutionError(privateMessage, "provider_unavailable", 50);
        },
      },
      reviewRequest(),
      new AbortController().signal,
      () => 1,
    ),
    (error) =>
      error instanceof EngineExecutionError &&
      error.code === "provider_unavailable" &&
      error.retryAfterMs === 50 &&
      !error.message.includes(privateMessage),
  );
  await assert.rejects(
    executeEngine(
      {
        descriptor: fixture.descriptor,
        async execute() {
          throw new EngineExecutionError("invalid retry metadata", "provider_unavailable", -5);
        },
      },
      reviewRequest(),
      new AbortController().signal,
      () => 1,
    ),
    isEngineError("process_failed"),
  );

  const during = new AbortController();
  const waiting: EngineAdapter = {
    descriptor: fixture.descriptor,
    execute(_request, signal) {
      return new Promise((_resolve, reject) => {
        signal.addEventListener(
          "abort",
          () => reject(new EngineExecutionError("cancelled while running", "cancelled")),
          { once: true },
        );
      });
    },
  };
  const execution = executeEngine(waiting, reviewRequest(), during.signal, () => 1);
  during.abort();
  await assert.rejects(execution, isEngineError("cancelled"));
  await assert.doesNotReject(
    executeEngine(fixture, reviewRequest(), new AbortController().signal, () => 1),
  );
});

test("budget exhaustion keeps its typed outcome through the engine boundary", async () => {
  const fixture = new FixtureReviewEngine();
  const exhausted: EngineAdapter<ReviewEngineRequest> = {
    descriptor: fixture.descriptor,
    async execute() {
      throw new EngineExecutionError("repository quota exhausted", "budget_exhausted", 500);
    },
  };
  await assert.rejects(
    executeEngine(exhausted, reviewRequest(), new AbortController().signal, () => 1),
    (error: unknown) =>
      error instanceof EngineExecutionError &&
      error.code === "budget_exhausted" &&
      error.message === "engine execution failed: budget_exhausted",
  );
});

// Contract validation may throw invalid_output without diagnostics. Preserve the message so the
// attempt can explain the failure.
test("a failure without a diagnostic carries its message through the engine boundary", async () => {
  const fixture = new FixtureReviewEngine();
  const invalid: EngineAdapter<ReviewEngineRequest> = {
    descriptor: fixture.descriptor,
    async execute() {
      throw new EngineExecutionError(
        "engine result tool trace does not match usage",
        "invalid_output",
      );
    },
  };
  await assert.rejects(
    executeEngine(invalid, reviewRequest(), new AbortController().signal, () => 1),
    (error: unknown) =>
      error instanceof EngineExecutionError &&
      error.code === "invalid_output" &&
      error.operatorDiagnostic === "engine result tool trace does not match usage",
  );
});

test("fixture engine does not read GitHub credentials or invoke the ambient fetch API", async () => {
  const poison = "must-not-reach-fixture-engine";
  const names = [
    "GITHUB_TOKEN",
    "GH_TOKEN",
    "GITHUB_APP_PRIVATE_KEY",
    "GITHUB_PAT",
    "GH_ENTERPRISE_TOKEN",
    "OPENAIAPIKEY",
  ] as const;
  const previous = new Map(names.map((name) => [name, process.env[name]]));
  const originalFetch = globalThis.fetch;
  let fetches = 0;
  try {
    for (const name of names) process.env[name] = poison;
    globalThis.fetch = (() => {
      fetches += 1;
      throw new Error("fixture engine must not use network");
    }) as typeof fetch;
    const engine = new FixtureReviewEngine();
    const result = await executeEngine(
      engine,
      reviewRequest(),
      new AbortController().signal,
      () => 1,
    );
    assert.equal(engine.descriptor.credentialMode, "none");
    assert.deepEqual(engine.descriptor.requiredEnvironmentNames, []);
    assert.equal(fetches, 0);
    assert.equal(JSON.stringify(result).includes(poison), false);
    await assert.rejects(
      executeEngine(
        engine,
        {
          ...reviewRequest(),
          contextManifest: { note: `hidden ${poison} value` },
        },
        new AbortController().signal,
        () => 1,
      ),
      isEngineError("unsupported_contract"),
    );
  } finally {
    globalThis.fetch = originalFetch;
    for (const name of names) {
      const value = previous.get(name);
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test("credential guard permits public credential paths while rejecting credential values", async () => {
  const pathName = "GROM_GITHUB_APP_PRIVATE_KEY_PATH";
  const secretName = "GITHUB_APP_PRIVATE_KEY";
  const previousPath = process.env[pathName];
  const previousSecret = process.env[secretName];
  const publicPath = "/run/secrets/github-app.pem";
  const secret = "live-github-private-key-material";
  try {
    process.env[pathName] = publicPath;
    process.env[secretName] = secret;
    const engine = new FixtureReviewEngine();
    await assert.doesNotReject(
      executeEngine(
        engine,
        {
          ...reviewRequest(),
          prompt: { ...reviewRequest().prompt, content: `Use ${publicPath} only as config text.` },
        },
        new AbortController().signal,
        () => 1,
      ),
    );
    await assert.rejects(
      executeEngine(
        engine,
        {
          ...reviewRequest(),
          prompt: { ...reviewRequest().prompt, content: `Leaked ${secret}` },
        },
        new AbortController().signal,
        () => 1,
      ),
      isEngineError("unsupported_contract"),
    );
  } finally {
    if (previousPath === undefined) delete process.env[pathName];
    else process.env[pathName] = previousPath;
    if (previousSecret === undefined) delete process.env[secretName];
    else process.env[secretName] = previousSecret;
  }
});
