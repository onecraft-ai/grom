import assert from "node:assert/strict";
import test from "node:test";
import {
  digestJson,
  type EngineAdapter,
  EngineExecutionError,
  type HostedEngineRequest,
  engineAdapterProtocolVersion,
} from "./engines/contract.js";
import { defaultUnreadableQuotaPolicy, QuotaAwareEngine } from "./quota-aware-engine.js";
import type { CoordinatorRepository, ReserveModelInvocation } from "./storage/repository.js";

test("default unreadable quota allows twelve invocations per repository and instance", () => {
  assert.deepEqual(defaultUnreadableQuotaPolicy, {
    windowMs: 24 * 60 * 60_000,
    repositoryLimit: 12,
    instanceLimit: 12,
  });
});

test("unreadable quota is reserved durably before inference and cannot be bypassed manually", async () => {
  const reservations: ReserveModelInvocation[] = [];
  const observations: Parameters<CoordinatorRepository["recordQuotaObservation"]>[0][] = [];
  const completed: Parameters<CoordinatorRepository["completeModelInvocation"]>[0][] = [];
  const durableStates: { runId: string; invocationId?: string }[] = [];
  const repository = {
    recordQuotaObservation(input: Parameters<CoordinatorRepository["recordQuotaObservation"]>[0]) {
      observations.push(input);
    },
    reserveModelInvocation(input: ReserveModelInvocation) {
      reservations.push(input);
      return reservations.length <= 2
        ? { admitted: true as const }
        : { admitted: false as const, reason: "repository_quota_exhausted" as const };
    },
    completeModelInvocation(
      input: Parameters<CoordinatorRepository["completeModelInvocation"]>[0],
    ) {
      completed.push(input);
    },
    failModelInvocation() {
      throw new Error("unexpected failure");
    },
    assertDurableInferenceState(input: { runId: string; invocationId?: string }) {
      durableStates.push(input);
    },
  } as unknown as CoordinatorRepository;
  let calls = 0;
  const delegate: EngineAdapter<HostedEngineRequest> = {
    descriptor: {
      protocolVersion: engineAdapterProtocolVersion,
      adapterId: "fixture",
      adapterVersion: "1",
      model: "fixture",
      credentialMode: "fixture",
      quotaVisibility: "unreadable",
      workflows: ["pull_request_review"],
      outputSchemaIds: ["urn:grom:schema:review:v5"],
      requiredEnvironmentNames: [],
    },
    async execute(request) {
      calls += 1;
      return {
        protocolVersion: engineAdapterProtocolVersion,
        workflow: "pull_request_review",
        outputContractVersion: "review.v5",
        outputSchemaId: "urn:grom:schema:review:v5",
        engine: {
          adapterId: "fixture",
          adapterVersion: "1",
          model: "fixture",
          credentialMode: "fixture",
          quotaVisibility: "unreadable",
        },
        usage: { weightedTokens: 1, toolCalls: 0, costMicrounits: 0 },
        responseDigest: `sha256:${request.invocationId.padEnd(64, "0").slice(0, 64)}`,
        rawOutput: {},
        evidenceObservations: [],
        toolTrace: [],
        toolTraceDigest: digestJson([]),
        analysisCondition: "complete",
      };
    },
  };
  const engine = new QuotaAwareEngine({
    delegate,
    repository,
    policy: { windowMs: 1000, repositoryLimit: 2, instanceLimit: 3 },
    now: () => 500,
  });
  const inventory = [
    {
      path: "infra/.gitignore",
      previousPath: "infra/gcloud/dns-service-app/.gitignore",
      status: "renamed" as const,
      additions: 0,
      deletions: 0,
    },
  ];
  const inventoryDigest = digestJson(inventory);
  const contextManifest = { version: "context-manifest.v4" };
  const request = (id: string) =>
    ({
      invocationId: id,
      runId: `run-${id}`,
      attemptId: `attempt-${id}`,
      installationId: "10",
      repository: { id: "20", owner: "acme", name: "service" },
      workflow: "pull_request_review",
      contextManifest,
      contextManifestDigest: digestJson(contextManifest),
      prompt: { content: "review", digest: digestJson("review") },
      snapshot: {
        reviewArtifacts: {
          inventory,
          inventoryDigest,
          digest: `sha256:${"2".repeat(64)}`,
        },
      },
    }) as unknown as HostedEngineRequest;
  await engine.execute(request("a"), new AbortController().signal);
  await engine.execute(request("b"), new AbortController().signal);
  await assert.rejects(
    engine.execute(request("manual-c"), new AbortController().signal),
    (error: unknown) =>
      error instanceof EngineExecutionError &&
      error.code === "budget_exhausted" &&
      error.message === "repository_quota_exhausted",
  );
  assert.equal(calls, 2);
  assert.deepEqual(
    completed.map(({ id, toolTraceDigest, toolTrace, analysisCondition }) => ({
      id,
      toolTraceDigest,
      toolTrace,
      analysisCondition,
    })),
    ["a", "b"].map((id) => ({
      id,
      toolTraceDigest: digestJson([]),
      toolTrace: [],
      analysisCondition: "complete",
    })),
  );
  assert.equal(reservations[0]?.repositoryLimit, 2);
  assert.equal(reservations[0]?.instanceLimit, 3);
  assert.deepEqual(reservations[0]?.reviewInput?.inventory, inventory);
  assert.equal(digestJson(reservations[0]?.reviewInput?.inventory), inventoryDigest);
  assert.equal(reservations[0]?.reviewInput?.inventoryDigest, inventoryDigest);
  assert.equal(observations.length, 3);
  assert.equal(observations[0]?.visibility, "unreadable");
  assert.deepEqual(durableStates, [
    { runId: "run-a", invocationId: "a" },
    { runId: "run-b", invocationId: "b" },
  ]);
});

test("readable provider quota bypasses fallback caps but still records the invocation", async () => {
  let reservation: ReserveModelInvocation | undefined;
  let observation: Parameters<CoordinatorRepository["recordQuotaObservation"]>[0] | undefined;
  let calls = 0;
  const repository = {
    recordQuotaObservation(input: Parameters<CoordinatorRepository["recordQuotaObservation"]>[0]) {
      observation = input;
    },
    reserveModelInvocation(input: ReserveModelInvocation) {
      reservation = input;
      return { admitted: true as const };
    },
    completeModelInvocation() {},
    failModelInvocation() {},
    assertDurableInferenceState() {},
  } as unknown as CoordinatorRepository;
  const delegate: EngineAdapter<HostedEngineRequest> = {
    descriptor: {
      protocolVersion: engineAdapterProtocolVersion,
      adapterId: "fixture",
      adapterVersion: "1",
      model: "fixture",
      credentialMode: "fixture",
      quotaVisibility: "readable",
      workflows: ["pull_request_review"],
      outputSchemaIds: ["urn:grom:schema:review:v5"],
      requiredEnvironmentNames: [],
    },
    async observeQuota() {
      return { visibility: "readable", limitReached: false, usedPercent: 25, resetsAtMs: 6000 };
    },
    async execute(request) {
      calls += 1;
      return {
        protocolVersion: engineAdapterProtocolVersion,
        workflow: "pull_request_review",
        outputContractVersion: "review.v5",
        outputSchemaId: "urn:grom:schema:review:v5",
        engine: {
          adapterId: "fixture",
          adapterVersion: "1",
          model: "fixture",
          credentialMode: "fixture",
          quotaVisibility: "readable",
        },
        usage: { weightedTokens: 1, toolCalls: 0, costMicrounits: 0 },
        responseDigest: `sha256:${request.invocationId.padEnd(64, "0").slice(0, 64)}`,
        rawOutput: {},
      };
    },
  };
  const request = {
    invocationId: "readable",
    runId: "run-readable",
    installationId: "10",
    repository: { id: "20", owner: "acme", name: "service" },
    workflow: "pull_request_review",
  } as unknown as HostedEngineRequest;

  await new QuotaAwareEngine({ delegate, repository, now: () => 500 }).execute(
    request,
    new AbortController().signal,
  );

  assert.equal(calls, 1);
  assert.equal(reservation?.quotaVisibility, "readable");
  assert.equal(reservation?.repositoryLimit, Number.MAX_SAFE_INTEGER);
  assert.equal(observation?.usedPercent, 25);
  assert.equal(observation?.visibility, "readable");
});

test("provider process does not start when the reserved invocation is not durably visible", async () => {
  let calls = 0;
  let failed = 0;
  const repository = {
    recordQuotaObservation() {},
    reserveModelInvocation() {
      return { admitted: true as const };
    },
    assertDurableInferenceState() {
      throw new Error("reserved invocation is not durable");
    },
    failModelInvocation() {
      failed += 1;
    },
  } as unknown as CoordinatorRepository;
  const delegate = {
    descriptor: {
      protocolVersion: engineAdapterProtocolVersion,
      adapterId: "fixture",
      adapterVersion: "1",
      model: "fixture",
      credentialMode: "fixture",
      quotaVisibility: "unreadable" as const,
      workflows: ["pull_request_review"] as const,
      outputSchemaIds: ["urn:grom:schema:review:v5"] as const,
      requiredEnvironmentNames: [],
    },
    async execute() {
      calls += 1;
      throw new Error("provider process must not start");
    },
  };

  await assert.rejects(
    new QuotaAwareEngine({ delegate, repository, now: () => 500 }).execute(
      {
        invocationId: "not-durable",
        runId: "run-not-durable",
        installationId: "10",
        repository: { id: "20" },
        workflow: "pull_request_review",
      } as unknown as HostedEngineRequest,
      new AbortController().signal,
    ),
    (error: unknown) =>
      // Preserve the typed reason so normalization cannot turn it into a generic failure.
      error instanceof EngineExecutionError &&
      error.message === "durable inference state is not visible before execution" &&
      error.operatorDiagnostic ===
        "durable inference state is not visible run=run-not-durable invocation=not-durable",
  );
  assert.equal(calls, 0);
  assert.equal(failed, 1);
});

test("engine failure records its exact code instead of the error class name", async () => {
  const failures: { id: string; failureCode: string }[] = [];
  const repository = {
    recordQuotaObservation() {},
    reserveModelInvocation() {
      return { admitted: true as const };
    },
    assertDurableInferenceState() {},
    failModelInvocation(input: { id: string; failureCode: string }) {
      failures.push({ id: input.id, failureCode: input.failureCode });
    },
  } as unknown as CoordinatorRepository;
  const engineFor = (thrown: unknown) =>
    new QuotaAwareEngine({
      repository,
      now: () => 500,
      delegate: {
        descriptor: {
          protocolVersion: engineAdapterProtocolVersion,
          adapterId: "fixture",
          adapterVersion: "1",
          model: "fixture",
          credentialMode: "fixture",
          quotaVisibility: "unreadable" as const,
          workflows: ["pull_request_review"] as const,
          outputSchemaIds: ["urn:grom:schema:review:v5"] as const,
          requiredEnvironmentNames: [],
        },
        async execute() {
          throw thrown;
        },
      },
    });
  const request = (id: string) =>
    ({
      invocationId: id,
      runId: `run-${id}`,
      installationId: "10",
      repository: { id: "20" },
      workflow: "pull_request_review",
    }) as unknown as HostedEngineRequest;

  await assert.rejects(
    engineFor(new EngineExecutionError("Codex process failed", "process_failed")).execute(
      request("engine"),
      new AbortController().signal,
    ),
  );
  await assert.rejects(
    engineFor(new Error("unexpected")).execute(request("other"), new AbortController().signal),
  );

  assert.deepEqual(failures, [
    { id: "engine", failureCode: "process_failed" },
    { id: "other", failureCode: "engine_failed" },
  ]);
});

test("provider quota exhaustion records a zero-usage start failure", async () => {
  let reserved = false;
  let failed: Parameters<CoordinatorRepository["failModelInvocation"]>[0] | undefined;
  let observation: Parameters<CoordinatorRepository["recordQuotaObservation"]>[0] | undefined;
  const repository = {
    recordQuotaObservation(input: Parameters<CoordinatorRepository["recordQuotaObservation"]>[0]) {
      observation = input;
    },
    reserveModelInvocation() {
      reserved = true;
      return { admitted: true as const };
    },
    failModelInvocation(input: Parameters<CoordinatorRepository["failModelInvocation"]>[0]) {
      failed = input;
    },
  } as unknown as CoordinatorRepository;
  const delegate = {
    descriptor: {
      protocolVersion: engineAdapterProtocolVersion,
      adapterId: "fixture",
      adapterVersion: "1",
      model: "fixture",
      credentialMode: "fixture",
      quotaVisibility: "readable" as const,
      workflows: ["pull_request_review"] as const,
      outputSchemaIds: ["urn:grom:schema:review:v5"] as const,
      requiredEnvironmentNames: [],
    },
    async observeQuota() {
      return {
        visibility: "readable" as const,
        limitReached: true,
        usedPercent: 100,
        resetsAtMs: 7000,
      };
    },
    async execute() {
      throw new Error("inference must not start");
    },
  };
  await assert.rejects(
    new QuotaAwareEngine({ delegate, repository, now: () => 500 }).execute(
      {
        invocationId: "blocked",
        repository: { id: "20" },
        workflow: "pull_request_review",
      } as unknown as HostedEngineRequest,
      new AbortController().signal,
    ),
    (error: unknown) =>
      error instanceof EngineExecutionError &&
      error.code === "rate_limited" &&
      error.retryAfterMs === 7000,
  );
  assert.equal(reserved, true);
  assert.equal(observation?.limitReached, true);
  assert.equal(observation?.reasonCode, "provider_quota_exhausted");
  assert.deepEqual(failed?.usage, {
    weightedTokens: 0,
    toolCalls: 0,
    costMicrounits: 0,
  });
});

test("provider auth failure in the preflight proves zero usage before inference", async () => {
  let reservation: ReserveModelInvocation | undefined;
  let failed: Parameters<CoordinatorRepository["failModelInvocation"]>[0] | undefined;
  let observation: Parameters<CoordinatorRepository["recordQuotaObservation"]>[0] | undefined;
  const repository = {
    recordQuotaObservation(input: Parameters<CoordinatorRepository["recordQuotaObservation"]>[0]) {
      observation = input;
    },
    reserveModelInvocation(input: ReserveModelInvocation) {
      reservation = input;
      return { admitted: true as const };
    },
    failModelInvocation(input: Parameters<CoordinatorRepository["failModelInvocation"]>[0]) {
      failed = input;
    },
  } as unknown as CoordinatorRepository;
  const delegate = {
    descriptor: {
      protocolVersion: engineAdapterProtocolVersion,
      adapterId: "codex-subscription",
      adapterVersion: "1",
      model: "gpt-5.6-sol",
      credentialMode: "chatgpt_subscription",
      quotaVisibility: "readable" as const,
      workflows: ["pull_request_review"] as const,
      outputSchemaIds: ["urn:grom:schema:review:v5"] as const,
      requiredEnvironmentNames: [],
    },
    async observeQuota() {
      throw new EngineExecutionError("Codex quota is unavailable", "provider_unavailable");
    },
    async execute() {
      throw new Error("inference must not start");
    },
  };

  await assert.rejects(
    new QuotaAwareEngine({ delegate, repository, now: () => 500 }).execute(
      {
        invocationId: "auth-failed",
        runId: "run-auth-failed",
        installationId: "10",
        repository: { id: "20" },
        workflow: "pull_request_review",
      } as unknown as HostedEngineRequest,
      new AbortController().signal,
    ),
    (error: unknown) => {
      assert.ok(error instanceof EngineExecutionError);
      assert.equal(error.code, "provider_unavailable");
      assert.deepEqual(error.measuredUsage, {
        weightedTokens: 0,
        toolCalls: 0,
        costMicrounits: 0,
        cacheWriteInputTokens: 0,
      });
      return true;
    },
  );
  assert.equal(reservation?.executionStartedAtMs, null);
  assert.equal(observation?.reasonCode, "provider_unavailable");
  assert.equal(failed?.failureCode, "provider_unavailable");
  assert.deepEqual(failed?.usage, {
    weightedTokens: 0,
    toolCalls: 0,
    costMicrounits: 0,
  });
});

test("exact configuration hash selects the repository fallback quota", async () => {
  let reservation: ReserveModelInvocation | undefined;
  const repository = {
    recordQuotaObservation() {},
    reserveModelInvocation(input: ReserveModelInvocation) {
      reservation = input;
      return { admitted: false as const, reason: "repository_quota_exhausted" as const };
    },
  } as unknown as CoordinatorRepository;
  const delegate = {
    descriptor: {
      protocolVersion: engineAdapterProtocolVersion,
      adapterId: "fixture",
      adapterVersion: "1",
      model: "fixture",
      credentialMode: "fixture",
      quotaVisibility: "unreadable" as const,
      workflows: ["pull_request_review"] as const,
      outputSchemaIds: ["urn:grom:schema:review:v5"] as const,
      requiredEnvironmentNames: [],
    },
    async execute() {
      throw new Error("quota must reject first");
    },
  };
  const engine = new QuotaAwareEngine({ delegate, repository, now: () => 500 });
  const configurationHash = `sha256:${"a".repeat(64)}`;
  engine.registerConfigurationPolicy(configurationHash, {
    windowMs: 2000,
    repositoryLimit: 6,
    instanceLimit: 9,
  });

  await assert.rejects(
    engine.execute(
      {
        invocationId: "configured",
        runId: "run-configured",
        installationId: "10",
        repository: { id: "20" },
        workflow: "pull_request_review",
        configurationHash,
      } as unknown as HostedEngineRequest,
      new AbortController().signal,
    ),
    EngineExecutionError,
  );
  assert.equal(reservation?.windowMs, 2000);
  assert.equal(reservation?.instanceWindowMs, 2000);
  assert.equal(reservation?.repositoryLimit, 6);
  assert.equal(reservation?.instanceLimit, 9);
});

test("unlimited unreadable quota skips cap enforcement while still recording invocations", async () => {
  const reservations: ReserveModelInvocation[] = [];
  let calls = 0;
  const repository = {
    recordQuotaObservation() {},
    reserveModelInvocation(input: ReserveModelInvocation) {
      reservations.push(input);
      return { admitted: true as const };
    },
    assertDurableInferenceState() {},
    completeModelInvocation() {},
    failModelInvocation() {},
  } as unknown as CoordinatorRepository;
  const delegate: EngineAdapter<HostedEngineRequest> = {
    descriptor: {
      protocolVersion: engineAdapterProtocolVersion,
      adapterId: "fixture",
      adapterVersion: "1",
      model: "fixture",
      credentialMode: "fixture",
      quotaVisibility: "unreadable",
      workflows: ["pull_request_review"],
      outputSchemaIds: ["urn:grom:schema:review:v5"],
      requiredEnvironmentNames: [],
    },
    async execute(request) {
      calls += 1;
      return {
        protocolVersion: engineAdapterProtocolVersion,
        workflow: "pull_request_review",
        outputContractVersion: "review.v5",
        outputSchemaId: "urn:grom:schema:review:v5",
        engine: {
          adapterId: "fixture",
          adapterVersion: "1",
          model: "fixture",
          credentialMode: "fixture",
          quotaVisibility: "unreadable",
        },
        usage: { weightedTokens: 1, toolCalls: 0, costMicrounits: 0 },
        responseDigest: `sha256:${request.invocationId.padEnd(64, "0").slice(0, 64)}`,
        rawOutput: {},
      };
    },
  };
  const engine = new QuotaAwareEngine({
    delegate,
    repository,
    policy: { windowMs: 60_000, repositoryLimit: "unlimited", instanceLimit: "unlimited" },
    now: () => 500,
  });

  await engine.execute(
    {
      invocationId: "unlimited-1",
      runId: "run-unlimited",
      installationId: "10",
      repository: { id: "20" },
      workflow: "pull_request_review",
      configurationHash: `sha256:${"b".repeat(64)}`,
    } as unknown as HostedEngineRequest,
    new AbortController().signal,
  );

  assert.equal(calls, 1);
  assert.equal(reservations.length, 1);
  assert.equal(reservations[0]?.repositoryLimit, "unlimited");
  assert.equal(reservations[0]?.instanceLimit, "unlimited");
});

test("instanceWindowMs separates instance quota window from repository quota window", async () => {
  let reservation: ReserveModelInvocation | undefined;
  const repository = {
    recordQuotaObservation() {},
    reserveModelInvocation(input: ReserveModelInvocation) {
      reservation = input;
      return { admitted: false as const, reason: "instance_quota_exhausted" as const };
    },
  } as unknown as CoordinatorRepository;
  const delegate = {
    descriptor: {
      protocolVersion: engineAdapterProtocolVersion,
      adapterId: "fixture",
      adapterVersion: "1",
      model: "fixture",
      credentialMode: "fixture",
      quotaVisibility: "unreadable" as const,
      workflows: ["pull_request_review"] as const,
      outputSchemaIds: ["urn:grom:schema:review:v5"] as const,
      requiredEnvironmentNames: [],
    },
    async execute() {
      throw new Error("quota must reject first");
    },
  };
  const engine = new QuotaAwareEngine({ delegate, repository, now: () => 500 });
  const configurationHash = `sha256:${"b".repeat(64)}`;
  engine.registerConfigurationPolicy(configurationHash, {
    windowMs: 10_000,
    instanceWindowMs: 2_000,
    repositoryLimit: 3,
    instanceLimit: 5,
  });

  await assert.rejects(
    engine.execute(
      {
        invocationId: "configured-instance-window",
        runId: "run-configured-instance-window",
        installationId: "10",
        repository: { id: "20" },
        workflow: "pull_request_review",
        configurationHash,
      } as unknown as HostedEngineRequest,
      new AbortController().signal,
    ),
    (error: unknown) => error instanceof EngineExecutionError && error.retryAfterMs === 2_500,
  );
  assert.equal(reservation?.windowMs, 10_000);
  assert.equal(reservation?.instanceWindowMs, 2_000);
});
