import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import {
  type AgenticToolEventV1,
  digestJson,
  EngineExecutionError,
  type EngineAdapter,
  type EngineAdapterResult,
  type EngineDescriptor,
  engineAdapterProtocolVersion,
  type ReviewEngineRequest,
  reviewContractVersion,
  reviewSchemaId,
} from "./engines/contract.js";
import {
  type GitHubPublicationTransport,
  type PublicationAuthority,
  type PublicationObservationFailure,
  PublicationTransportError,
} from "./publication.js";
import { FakeGitHubPublicationTransport } from "./publication.test-helper.js";
import { QuotaAwareEngine } from "./quota-aware-engine.js";
import {
  evaluateValidatedReview,
  executeReviewDelivery,
  priorStatusRefusal,
  redactSecretCitationClaims,
  ReviewWorkflowError,
  subjectEvidence,
} from "./review-delivery.js";
import {
  fixtureEngineIdentity,
  fixtureEvidenceId,
  fixtureReviewFinding,
  fixtureReviewOutput,
  planFixtureReviewDelivery,
} from "./review-delivery.test-helper.js";
import type { TrustedEvidenceObservation } from "./review-policy.js";
import { validateReviewOutput } from "./review-validation.js";
import type { PriorSubjectFinding, PriorSubjectPoint } from "./storage/repository.js";
import { openCoordinatorRepository } from "./storage/sqlite-repository.js";
import { readSupportBundle } from "./storage/operator-storage.js";

const descriptor: EngineDescriptor = Object.freeze({
  protocolVersion: engineAdapterProtocolVersion,
  ...fixtureEngineIdentity,
  workflows: Object.freeze(["pull_request_review"] as const),
  outputSchemaIds: Object.freeze([reviewSchemaId] as const),
  requiredEnvironmentNames: Object.freeze([]),
  reviewProtocol: "repo_tools_v1",
});

class ScriptedReviewEngine implements EngineAdapter {
  readonly descriptor: EngineDescriptor;
  readonly invocations: string[] = [];
  readonly passes: (ReviewEngineRequest["reviewPass"] | undefined)[] = [];
  toolEventSink: ((event: AgenticToolEventV1) => void) | null = null;
  // A retry restarts pass numbering and its first pass again has no :pass: suffix. This test needs
  // a trace for every pass.
  alwaysTraced = false;
  readonly #outputs: readonly ((request: ReviewEngineRequest) => unknown)[];
  readonly #models: readonly (string | undefined)[];
  readonly #usageExtras: readonly (Record<string, number> | undefined)[];
  readonly #conditions: readonly ("complete" | "budget_exhausted" | undefined)[];

  constructor(
    outputs: readonly ((request: ReviewEngineRequest) => unknown)[],
    models: readonly (string | undefined)[] = [],
    usageExtras: readonly (Record<string, number> | undefined)[] = [],
    conditions: readonly ("complete" | "budget_exhausted" | undefined)[] = [],
  ) {
    this.#outputs = outputs;
    this.#models = models;
    this.#usageExtras = usageExtras;
    this.#conditions = conditions;
    // Only the routing adapter may supply a different result identity when fallback sends passes to
    // different models.
    this.descriptor =
      models.length === 0 ? descriptor : { ...descriptor, delegatedResultIdentity: true };
  }

  async execute(request: ReviewEngineRequest): Promise<EngineAdapterResult> {
    const index = this.invocations.length;
    this.invocations.push(request.invocationId);
    this.passes.push(request.reviewPass);
    const build = this.#outputs[index];
    if (build === undefined) throw new Error(`unscripted invocation ${request.invocationId}`);
    const rawOutput = build(request);
    const condition = this.#conditions[index] ?? "complete";
    // A pass that exhausts its budget before its first tool returns an empty trace. Zero tool calls
    // are valid only for incomplete analysis.
    const toolTrace =
      condition === "budget_exhausted"
        ? []
        : this.alwaysTraced || index === 0 || request.invocationId.includes(":pass:")
          ? [
              {
                ordinal: 0,
                callId: "call-1",
                tool: "repo_read" as const,
                argumentsDigest: digestJson({ path: "src/publisher.ts" }),
                responseDigest: digestJson({ path: "src/publisher.ts" }),
                success: true,
              },
            ]
          : [];
    for (const event of toolTrace) {
      this.toolEventSink?.({
        version: "agentic-tool-event.v1",
        invocationId: request.invocationId,
        runId: request.runId,
        headSha: request.headSha,
        ordinal: event.ordinal,
        callId: event.callId,
        tool: event.tool,
        argumentsDigest: event.argumentsDigest,
        responseDigest: event.responseDigest,
        success: event.success,
        startedAtMs: 1,
        finishedAtMs: 2,
      });
    }
    return {
      protocolVersion: engineAdapterProtocolVersion,
      workflow: request.workflow,
      outputContractVersion: reviewContractVersion,
      outputSchemaId: reviewSchemaId,
      engine: {
        adapterId: descriptor.adapterId,
        adapterVersion: descriptor.adapterVersion,
        model: this.#models[index] ?? descriptor.model,
        credentialMode: descriptor.credentialMode,
        effort: "high" as const,
        quotaVisibility: descriptor.quotaVisibility,
      },
      usage: {
        weightedTokens: 10,
        toolCalls: toolTrace.length,
        costMicrounits: 0,
        ...(this.#usageExtras[index] ?? {}),
      },
      responseDigest: digestJson(rawOutput),
      rawOutput,
      evidenceObservations: [
        {
          runId: request.runId,
          headSha: request.headSha,
          evidenceId: fixtureEvidenceId,
          provenanceClass: "repository_observation",
          source: `repo:${request.headSha}:src/publisher.ts`,
          contentDigest: digestJson({ evidence: fixtureEvidenceId }),
          support: "supports",
          retrievedAtMs: 1,
          verifierId: "grom-repository-tool-broker",
          verifierVersion: "1",
        },
      ],
      toolTrace,
      toolTraceDigest: digestJson(toolTrace),
      analysisCondition: condition,
      providerPromptDigest: request.prompt.digest,
    };
  }
}

async function runDelivery(options: {
  readonly databasePath: string;
  readonly runId: string;
  readonly engine: ScriptedReviewEngine;
  readonly onPolicyCitationRejections?: (result: {
    readonly count: number;
    readonly codes: readonly { readonly fingerprint: string; readonly code: string }[];
  }) => void;
  readonly knownSecrets?: readonly string[];
  readonly instructions?: readonly {
    readonly path: string;
    readonly contentDigest: string;
    readonly content: string;
  }[];
  readonly beforeExecute?: (databasePath: string) => void;
  readonly contextManifest?: (manifest: unknown) => unknown;
  readonly runCondition?: "complete" | "degraded";
  readonly materialCoverageComplete?: boolean;
  readonly passes?: number;
  readonly inheritedObservations?: readonly TrustedEvidenceObservation[];
  readonly onPassRejections?: (result: {
    readonly attemptId: string;
    readonly passes: number;
    readonly rejected: readonly string[];
  }) => void;
  readonly onPriorStatusRefusal?: (result: {
    readonly code: string;
    readonly status: string;
    readonly fingerprint: string;
  }) => void;
  readonly clock?: () => number;
  readonly authority?: (fixture: PublicationAuthority) => PublicationAuthority;
  readonly transport?: (fixture: GitHubPublicationTransport) => GitHubPublicationTransport;
  readonly priorSubject?: {
    readonly installationId: string;
    readonly repositoryId: string;
    readonly subjectNumber: number;
    readonly subjectUrl: string;
    readonly findings: readonly PriorSubjectFinding[];
    readonly seenPoints: readonly PriorSubjectPoint[];
    readonly changedPathsSincePriorHead: ReadonlySet<string> | null;
  };
  readonly attemptPolicy?: { readonly maxAttempts: number; readonly maxRetryBackoffMs: number };
  readonly onObservationFailure?: (failure: PublicationObservationFailure) => void;
  readonly modelConcurrency?: {
    readonly gate: {
      runScoped<T>(
        request: {
          readonly globalLimit: number;
          readonly scope: string;
          readonly scopeLimit: number;
          readonly workflow: "pull_request_review" | "issue_triage";
        },
        signal: AbortSignal,
        task: () => Promise<T>,
      ): Promise<T>;
    };
    readonly limit: number;
    readonly scope: string;
    readonly scopeLimit: number;
    readonly workflow: "pull_request_review";
  };
}) {
  const plan = planFixtureReviewDelivery({
    runId: options.runId,
    headSha: "b".repeat(40),
    nowMs: Date.now(),
    promptContent: JSON.stringify({ task: "Review the exact fixture head." }),
  });
  const repositoryStore = await openCoordinatorRepository(options.databasePath);
  let clock = Date.now();
  const now =
    options.clock ??
    ((): number => {
      clock += 1;
      return clock;
    });
  const brokenManifest = options.contextManifest?.(
    JSON.parse(JSON.stringify(plan.request.contextManifest)) as unknown,
  );
  const request =
    brokenManifest === undefined
      ? plan.request
      : {
          ...plan.request,
          contextManifest: brokenManifest as typeof plan.request.contextManifest,
          contextManifestDigest: digestJson(brokenManifest),
        };
  const payload = { fixture: true, runId: options.runId } as const;
  repositoryStore.recordDelivery({
    id: `${options.runId}:delivery`,
    githubDeliveryId: `${options.runId}:github`,
    installationId: plan.target.installationId,
    repositoryId: plan.target.repository.id,
    eventName: "pull_request",
    action: "synchronize",
    subjectNumber: plan.target.pullRequestNumber,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: now(),
  });
  options.beforeExecute?.(options.databasePath);
  options.engine.toolEventSink = (event) => repositoryStore.appendModelInvocationToolEvent(event);
  try {
    return await executeReviewDelivery({
      repositoryStore,
      deliveryId: `${options.runId}:delivery`,
      request,
      diff: plan.diff,
      engine: new QuotaAwareEngine({
        delegate: options.engine,
        repository: repositoryStore,
        now,
      }),
      knownSecrets: options.knownSecrets ?? [],
      ...(options.instructions === undefined ? {} : { instructions: options.instructions }),
      policy: plan.policy,
      authority: options.authority?.(plan.authority) ?? plan.authority,
      transport:
        options.transport?.(new FakeGitHubPublicationTransport()) ??
        new FakeGitHubPublicationTransport(),
      runCondition: options.runCondition ?? "complete",
      materialCoverageComplete: options.materialCoverageComplete ?? true,
      now,
      presentation: {
        language: "en",
        visualStyle: "restrained",
        openedDocuments: [],
        linkedIssue: null,
        ...(options.priorSubject === undefined ? {} : { priorSubject: options.priorSubject }),
      },
      ...(options.onPolicyCitationRejections === undefined
        ? {}
        : { onPolicyCitationRejections: options.onPolicyCitationRejections }),
      ...(options.passes === undefined ? {} : { passes: options.passes }),
      ...(options.inheritedObservations === undefined
        ? {}
        : { inheritedObservations: options.inheritedObservations }),
      ...(options.attemptPolicy === undefined ? {} : { attemptPolicy: options.attemptPolicy }),
      ...(options.onObservationFailure === undefined
        ? {}
        : { onObservationFailure: options.onObservationFailure }),
      ...(options.onPassRejections === undefined
        ? {}
        : { onPassRejections: options.onPassRejections }),
      ...(options.onPriorStatusRefusal === undefined
        ? {}
        : { onPriorStatusRefusal: options.onPriorStatusRefusal }),
      ...(options.modelConcurrency === undefined
        ? {}
        : { modelConcurrency: options.modelConcurrency }),
    });
  } finally {
    await repositoryStore.close();
  }
}

test("a transient pre-publication authority failure is retried within the same run", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-review-authority-retry-"));
  try {
    const databasePath = join(directory, "grom.sqlite");
    const runId = "run-authority-retry";
    let failures = 0;
    const result = await runDelivery({
      databasePath,
      runId,
      engine: new ScriptedReviewEngine([
        (request) =>
          fixtureReviewOutput(request, [
            fixtureReviewFinding(request, "Outbox row is written after the remote call"),
          ]),
      ]),
      attemptPolicy: { maxAttempts: 2, maxRetryBackoffMs: 1_000 },
      authority: (fixture) => ({
        observe: async (claim) => {
          if (failures === 0) {
            failures += 1;
            throw Object.assign(new Error("GitHub API request failed: 502"), { status: 502 });
          }
          return await fixture.observe(claim);
        },
      }),
    });
    assert.equal(result.runId, runId);
    const database = new Database(databasePath, { readonly: true });
    try {
      assert.equal(
        database.prepare("SELECT state FROM runs WHERE id = ?").pluck().get(runId),
        "completed",
      );
      assert.deepEqual(
        database
          .prepare(
            "SELECT authority_failure_count AS failures, state FROM publication_outbox WHERE id = ?",
          )
          .get(`${runId}:outbox:review`),
        { failures: 1, state: "delivered" },
      );
    } finally {
      database.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a prolonged authority failure after review delivery retries within the attempt budget", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-review-authority-bounded-"));
  try {
    const runId = "run-authority-bounded";
    let checkObservations = 0;
    await assert.rejects(
      runDelivery({
        databasePath: join(directory, "grom.sqlite"),
        runId,
        engine: new ScriptedReviewEngine([
          (request) =>
            fixtureReviewOutput(request, [
              fixtureReviewFinding(request, "Outbox row is written after the remote call"),
            ]),
        ]),
        attemptPolicy: { maxAttempts: 2, maxRetryBackoffMs: 1_000 },
        authority: (fixture) => ({
          observe: async (claim) => {
            if (claim.kind !== "check_run") return await fixture.observe(claim);
            checkObservations += 1;
            throw Object.assign(new Error("GitHub API request failed: 503"), { status: 503 });
          },
        }),
      }),
      (error: unknown) => (error as { code?: unknown }).code === "authority_unavailable",
    );
    assert.equal(checkObservations, 2);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a transient review transport failure is retried in the same run after backoff", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-review-transport-retry-"));
  try {
    const databasePath = join(directory, "grom.sqlite");
    const runId = "run-transport-retry";
    let failures = 0;
    const result = await runDelivery({
      databasePath,
      runId,
      engine: new ScriptedReviewEngine([
        (request) =>
          fixtureReviewOutput(request, [
            fixtureReviewFinding(request, "Outbox row is written after the remote call"),
          ]),
      ]),
      attemptPolicy: { maxAttempts: 2, maxRetryBackoffMs: 50 },
      transport: (fixture) => ({
        execute: async (claim, observe, leaseIsValid) => {
          if (claim.kind === "review" && failures === 0) {
            failures += 1;
            throw new PublicationTransportError("github_http_503", true);
          }
          return await fixture.execute(claim, observe, leaseIsValid);
        },
        ...(fixture.recover === undefined ? {} : { recover: fixture.recover.bind(fixture) }),
      }),
    });
    assert.equal(result.runId, runId);
    assert.equal(failures, 1);
    const database = new Database(databasePath, { readonly: true });
    try {
      assert.deepEqual(
        database
          .prepare("SELECT attempt_count AS attempts, state FROM publication_outbox WHERE id = ?")
          .get(`${runId}:outbox:review`),
        { attempts: 2, state: "delivered" },
      );
    } finally {
      database.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("exhausting the attempt budget for review transport records its terminal failure code", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-review-transport-exhausted-"));
  try {
    let failures = 0;
    await assert.rejects(
      runDelivery({
        databasePath: join(directory, "grom.sqlite"),
        runId: "run-transport-exhausted",
        engine: new ScriptedReviewEngine([
          (request) =>
            fixtureReviewOutput(request, [
              fixtureReviewFinding(request, "Outbox row is written after the remote call"),
            ]),
        ]),
        attemptPolicy: { maxAttempts: 2, maxRetryBackoffMs: 50 },
        transport: (fixture) => ({
          execute: async (claim, observe, leaseIsValid) => {
            if (claim.kind !== "review") return await fixture.execute(claim, observe, leaseIsValid);
            failures += 1;
            throw new PublicationTransportError("github_http_503", true);
          },
        }),
      }),
      (error: unknown) => (error as { code?: unknown }).code === "publication_incomplete",
    );
    assert.equal(failures, 2);
    const database = new Database(join(directory, "grom.sqlite"), { readonly: true });
    try {
      assert.deepEqual(
        database
          .prepare(
            `SELECT outbox.state, outbox.last_error AS lastError, run.state AS runState
            FROM publication_outbox AS outbox JOIN runs AS run ON run.id = outbox.run_id
            WHERE outbox.id = ?`,
          )
          .get("run-transport-exhausted:outbox:review"),
        { state: "terminal_failed", lastError: "github_http_503", runState: "failed" },
      );
    } finally {
      database.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a check failure after review delivery does not loop through compensation", {
  timeout: 20_000,
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-review-check-compensation-"));
  try {
    let checkFailures = 0;
    await assert.rejects(
      runDelivery({
        databasePath: join(directory, "grom.sqlite"),
        runId: "run-check-compensation",
        engine: new ScriptedReviewEngine([
          (request) =>
            fixtureReviewOutput(request, [
              fixtureReviewFinding(request, "Outbox row is written after the remote call"),
            ]),
        ]),
        attemptPolicy: { maxAttempts: 2, maxRetryBackoffMs: 50 },
        transport: (fixture) => ({
          execute: async (claim, observe, leaseIsValid) => {
            if (claim.kind !== "check_run")
              return await fixture.execute(claim, observe, leaseIsValid);
            checkFailures += 1;
            throw new PublicationTransportError("github_http_503", true);
          },
          ...(fixture.recover === undefined ? {} : { recover: fixture.recover.bind(fixture) }),
        }),
      }),
      (error: unknown) => (error as { code?: unknown }).code === "publication_incomplete",
    );
    assert.equal(checkFailures, 2);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("transient authority failures for the review and check use separate budgets", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-review-authority-per-row-"));
  try {
    const databasePath = join(directory, "grom.sqlite");
    const runId = "run-authority-per-row";
    const failed = new Set<string>();
    const observed: string[] = [];
    await runDelivery({
      databasePath,
      runId,
      onObservationFailure: ({ kind, errorCode, outcome }) =>
        observed.push(`${kind} ${outcome} ${errorCode}`),
      engine: new ScriptedReviewEngine([
        (request) =>
          fixtureReviewOutput(request, [
            fixtureReviewFinding(request, "Outbox row is written after the remote call"),
          ]),
      ]),
      attemptPolicy: { maxAttempts: 2, maxRetryBackoffMs: 1_000 },
      authority: (fixture) => ({
        observe: async (claim) => {
          if (!failed.has(claim.kind)) {
            failed.add(claim.kind);
            throw Object.assign(new Error("GitHub API request failed: 502"), { status: 502 });
          }
          return await fixture.observe(claim);
        },
      }),
    });
    const database = new Database(databasePath, { readonly: true });
    try {
      assert.equal(
        database.prepare("SELECT state FROM runs WHERE id = ?").pluck().get(runId),
        "completed",
      );
    } finally {
      database.close();
    }
    assert.deepEqual(observed, [
      "review retry authority_unavailable:github_http_502",
      "check_run retry authority_unavailable:github_http_502",
    ]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a context manifest failure names its check in the operator diagnostic", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-review-context-failure-"));
  try {
    const failure = await runDelivery({
      databasePath: join(directory, "grom.sqlite"),
      runId: "run-context-manifest",
      engine: new ScriptedReviewEngine([]),
      contextManifest: (manifest) => ({
        ...(manifest as Record<string, unknown>),
        intent: { status: "missing", reason: "Intent was dropped." },
      }),
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    assert.ok(failure instanceof Error);
    assert.equal(
      (failure as Error & { readonly code?: string }).code,
      "manifest_intent_status_invalid",
    );
    assert.equal(
      (failure as Error & { readonly operatorDiagnostic?: string }).operatorDiagnostic,
      "manifest_intent_status_invalid /intent/status",
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a Review for the wrong head is terminal in a single pass", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-review-terminal-"));
  try {
    const runId = "run-target-mismatch";
    const engine = new ScriptedReviewEngine([
      (request) => ({
        ...fixtureReviewOutput(request, [
          fixtureReviewFinding(request, "Outbox row is written too late"),
        ]),
        head_sha: "d".repeat(40),
      }),
    ]);
    await assert.rejects(
      runDelivery({ databasePath: join(directory, "grom.sqlite"), runId, engine }),
      /target_mismatch/u,
    );
    assert.deepEqual(engine.invocations, [`${runId}:invocation`]);
    assert.deepEqual(engine.passes, [undefined]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

for (const example of [
  {
    name: "parse",
    output: () => "not-json",
    expected: { stage: "parse", code: "parse_invalid", path: "$" },
  },
  {
    name: "schema",
    output: () => ({}),
    expected: { stage: "schema", code: "schema_invalid", path: "$", keyword: "required" },
  },
  {
    name: "structural",
    output: (request: ReviewEngineRequest) => ({
      ...fixtureReviewOutput(request, [fixtureReviewFinding(request, "Structural failure")]),
      head_sha: "d".repeat(40),
    }),
    expected: { stage: "structural", code: "target_mismatch", path: "$" },
  },
  {
    name: "overview",
    output: (request: ReviewEngineRequest) => {
      const review = fixtureReviewOutput(request, [
        fixtureReviewFinding(request, "Overview names a file outside the diff"),
      ]);
      return {
        ...review,
        overview: {
          ...(review.overview as Record<string, unknown>),
          files: [
            { path: "src/publisher.ts", role: "Publishes the reviewed result." },
            { path: "src/not-changed.ts", role: "Not part of the pull request." },
          ],
        },
      };
    },
    expected: {
      stage: "structural",
      code: "overview_file_out_of_scope",
      path: "/overview/files/1/path",
    },
  },
  {
    name: "secret",
    output: () => `github_pat_${"a".repeat(30)}`,
    expected: { stage: "secret", code: "secret_exposure", path: "$" },
  },
] as const) {
  test(`${example.name} rejection is typed in the support bundle without raw output`, async () => {
    const directory = mkdtempSync(join(tmpdir(), `grom-review-${example.name}-diagnostic-`));
    try {
      const databasePath = join(directory, "grom.sqlite");
      const runId = `run-${example.name}-diagnostic`;
      const engine = new ScriptedReviewEngine([example.output]);
      await assert.rejects(runDelivery({ databasePath, runId, engine }));
      const bundle = readSupportBundle(databasePath, runId) as {
        readonly version: string;
        readonly validationFailure: {
          readonly stage: string;
          readonly issues: readonly {
            readonly code: string;
            readonly path: string;
            readonly keyword?: string;
          }[];
        };
      };
      assert.equal(bundle.version, "grom-support-bundle.v5");
      assert.equal(bundle.validationFailure.stage, example.expected.stage);
      assert.deepEqual(bundle.validationFailure.issues[0], {
        code: example.expected.code,
        path: example.expected.path,
        ...("keyword" in example.expected ? { keyword: example.expected.keyword } : {}),
      });
      assert.doesNotMatch(JSON.stringify(bundle), /github_pat_/u);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
}

test("every schema issue reaches the terminal diagnostic without a finding-derived cap", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-review-large-diagnostic-"));
  try {
    const databasePath = join(directory, "grom.sqlite");
    const runId = "run-large-diagnostic";
    const engine = new ScriptedReviewEngine([
      (request) =>
        fixtureReviewOutput(
          request,
          Array.from({ length: 1_100 }, () => ({})),
        ),
    ]);
    await assert.rejects(runDelivery({ databasePath, runId, engine }));
    const bundle = readSupportBundle(databasePath, runId) as {
      readonly run: { readonly state: string; readonly reasonCode: string };
      readonly validationFailure: { readonly issues: readonly unknown[] };
    };
    assert.equal(bundle.run.state, "failed");
    assert.equal(bundle.run.reasonCode, "invalid_model_output");
    assert.ok(bundle.validationFailure.issues.length > 1_024);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a rejected terminal transition rolls back its validation diagnostic", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-review-diagnostic-rollback-"));
  try {
    const databasePath = join(directory, "grom.sqlite");
    const runId = "run-diagnostic-rollback";
    const engine = new ScriptedReviewEngine([() => "not-json"]);
    await assert.rejects(
      runDelivery({
        databasePath,
        runId,
        engine,
        beforeExecute: (path) => {
          const database = new Database(path);
          try {
            database.exec(`CREATE TRIGGER reject_invalid_output_transition
              BEFORE UPDATE OF state ON runs
              WHEN NEW.state = 'failed' AND NEW.reason_code = 'invalid_model_output'
              BEGIN SELECT RAISE(ABORT, 'forced terminal rollback'); END;`);
          } finally {
            database.close();
          }
        },
      }),
      /forced terminal rollback/u,
    );
    const database = new Database(databasePath, { readonly: true });
    try {
      assert.equal(
        database.prepare("SELECT COUNT(*) FROM review_validation_failures").pluck().get(),
        0,
      );
      assert.equal(
        database
          .prepare("SELECT COUNT(*) FROM run_transition_events WHERE id = ?")
          .pluck()
          .get(`${runId}:invalid-model-output`),
        0,
      );
      assert.equal(
        database.prepare("SELECT state FROM runs WHERE id = ?").pluck().get(runId),
        "validating",
      );
    } finally {
      database.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a policy finding without an admissible citation is quarantined, not published", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-review-citation-"));
  try {
    const runId = "run-citation-quarantine";
    const engine = new ScriptedReviewEngine([
      (request) =>
        fixtureReviewOutput(request, [
          fixtureReviewFinding(request, "Outbox row is written after the remote call"),
          {
            ...fixtureReviewFinding(request, "Instruction requires a changelog entry"),
            severity: "low",
            actionability: "suggested",
            category: "policy",
          },
        ]),
    ]);
    const rejections: { count: number; codes: readonly { fingerprint: string; code: string }[] }[] =
      [];
    const result = await runDelivery({
      databasePath: join(directory, "grom.sqlite"),
      runId,
      engine,
      onPolicyCitationRejections: (rejection) => rejections.push(rejection),
    });
    // Quarantine matches candidate objects by identity in the validated snapshot. A finding without
    // a valid citation cannot be published or reported as still active.
    const titles = result.findings.map((finding) => (finding as { readonly title: string }).title);
    assert.deepEqual(titles, ["Outbox row is written after the remote call"]);
    assert.equal(rejections.length, 1);
    assert.equal(rejections[0]?.count, 1);
    // This is code evidence from fixtureReviewFinding. Its unknown digest and unrelated source path
    // keep it outside policy citation validation.
    assert.equal(rejections[0]?.codes[0]?.code, "policy_citation_missing");
    assert.match(String(rejections[0]?.codes[0]?.fingerprint), /^[a-f0-9]{16,}$|^sha256:/u);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a quarantined policy finding persists its rejection code and per-evidence citation facts", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-review-citation-evidence-"));
  try {
    const runId = "run-citation-evidence";
    const knownInstructionDigest = `sha256:${"a".repeat(64)}`;
    const unknownDigest = `sha256:${"c".repeat(64)}`;
    const engine = new ScriptedReviewEngine([
      (request) =>
        fixtureReviewOutput(request, [
          fixtureReviewFinding(request, "Outbox row is written after the remote call"),
          {
            ...fixtureReviewFinding(request, "Instruction requires a changelog entry"),
            severity: "low",
            actionability: "suggested",
            category: "policy",
            evidence: [
              {
                provenance_class: "repository_observation",
                claim: "Every user-facing change carries a changelog entry.",
                source: "AGENTS.md",
                content_digest: unknownDigest,
              },
            ],
          },
        ]),
    ]);
    const databasePath = join(directory, "grom.sqlite");
    await runDelivery({
      databasePath,
      runId,
      engine,
      instructions: [
        {
          path: "AGENTS.md",
          contentDigest: knownInstructionDigest,
          content: "Repository conventions.",
        },
      ],
    });
    const database = new Database(databasePath, { readonly: true });
    try {
      const findingId = `${runId}:finding:s-1`;
      const quarantine = database
        .prepare(
          "SELECT reason_code AS reasonCode FROM policy_citation_quarantines WHERE run_id = ? AND finding_id = ?",
        )
        .get(runId, findingId) as { readonly reasonCode: string } | undefined;
      // The digest is unknown, but the source is exactly AGENTS.md. Classify the citation as
      // digest_unknown.
      assert.equal(quarantine?.reasonCode, "policy_citation_digest_unknown");
      const evidenceRows = database
        .prepare(
          `SELECT evidence_index AS evidenceIndex, source, content_digest AS contentDigest,
          claim, digest_known AS digestKnown, path_matched AS pathMatched
          FROM policy_citation_quarantine_evidence WHERE run_id = ? AND finding_id = ?
          ORDER BY evidence_index`,
        )
        .all(runId, findingId);
      assert.deepEqual(evidenceRows, [
        {
          evidenceIndex: 0,
          source: "AGENTS.md",
          contentDigest: unknownDigest,
          claim: "Every user-facing change carries a changelog entry.",
          digestKnown: 0,
          pathMatched: 0,
        },
      ]);
      const bundle = readSupportBundle(databasePath, runId) as {
        readonly policyCitationQuarantines: readonly {
          readonly findingLocalId: string;
          readonly reasonCode: string;
          readonly evidence: readonly { readonly source: string }[];
        }[];
      };
      assert.deepEqual(
        bundle.policyCitationQuarantines.map(({ findingLocalId, reasonCode, evidence }) => ({
          findingLocalId,
          reasonCode,
          sources: evidence.map(({ source }) => source),
        })),
        [
          {
            findingLocalId: "s-1",
            reasonCode: "policy_citation_digest_unknown",
            sources: ["AGENTS.md"],
          },
        ],
      );
    } finally {
      database.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("policy citation quarantine is append-only and its evidence only lets a leaked claim be erased", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-review-citation-append-only-"));
  try {
    const runId = "run-citation-append-only";
    const engine = new ScriptedReviewEngine([
      (request) =>
        fixtureReviewOutput(request, [
          fixtureReviewFinding(request, "Outbox row is written after the remote call"),
          {
            ...fixtureReviewFinding(request, "Instruction requires a changelog entry"),
            severity: "low",
            actionability: "suggested",
            category: "policy",
          },
        ]),
    ]);
    const databasePath = join(directory, "grom.sqlite");
    await runDelivery({ databasePath, runId, engine });
    const database = new Database(databasePath);
    try {
      const findingId = `${runId}:finding:s-1`;
      assert.throws(
        () =>
          database
            .prepare("UPDATE policy_citation_quarantines SET reason_code = ? WHERE finding_id = ?")
            .run("policy_citation_missing", findingId),
        /append-only/u,
      );
      assert.throws(
        () =>
          database
            .prepare("DELETE FROM policy_citation_quarantines WHERE finding_id = ?")
            .run(findingId),
        /append-only/u,
      );
      assert.throws(
        () =>
          database
            .prepare(
              "UPDATE policy_citation_quarantine_evidence SET claim = ? WHERE finding_id = ?",
            )
            .run("rewritten", findingId),
        /append-only/u,
      );
      assert.throws(
        () =>
          database
            .prepare(
              "UPDATE policy_citation_quarantine_evidence SET claim = NULL, source = ? WHERE finding_id = ?",
            )
            .run("CHANGELOG.md", findingId),
        /append-only/u,
      );
      const erased = database
        .prepare("UPDATE policy_citation_quarantine_evidence SET claim = NULL WHERE finding_id = ?")
        .run(findingId);
      assert.ok(erased.changes > 0);
      assert.deepEqual(
        database
          .prepare(
            "SELECT COUNT(*) AS kept FROM policy_citation_quarantine_evidence WHERE finding_id = ? AND claim IS NULL",
          )
          .get(findingId),
        { kept: erased.changes },
      );
      assert.throws(
        () =>
          database
            .prepare("DELETE FROM policy_citation_quarantine_evidence WHERE finding_id = ?")
            .run(findingId),
        /append-only/u,
      );
    } finally {
      database.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("redactSecretCitationClaims blanks a claim carrying a known secret and keeps the rest of the evidence facts", () => {
  const withSecret = {
    source: "AGENTS.md",
    contentDigest: `sha256:${"a".repeat(64)}`,
    claim: "The token ghp_deadbeefdeadbeefdeadbeefdeadbeefdead is embedded in the citation.",
    digestKnown: true,
    pathMatched: true,
  };
  const withoutSecret = {
    source: "AGENTS.md",
    contentDigest: `sha256:${"b".repeat(64)}`,
    claim: "A citation with no secret inside it.",
    digestKnown: false,
    pathMatched: false,
  };
  assert.deepEqual(redactSecretCitationClaims([withSecret, withoutSecret], []), [
    { ...withSecret, claim: null },
    withoutSecret,
  ]);
  assert.deepEqual(redactSecretCitationClaims([withoutSecret], ["no-secret-known-value"]), [
    withoutSecret,
  ]);
});

test("a quarantined required policy finding downgrades the verdict instead of burning the run", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-review-citation-verdict-"));
  try {
    const runId = "run-citation-verdict";
    const engine = new ScriptedReviewEngine([
      (request) =>
        fixtureReviewOutput(request, [
          {
            ...fixtureReviewFinding(request, "Instruction requires a changelog entry"),
            category: "policy",
          },
        ]),
    ]);
    // When the only required finding is quarantined, recompute the verdict from the remaining
    // findings and publish the review.
    const result = await runDelivery({
      databasePath: join(directory, "grom.sqlite"),
      runId,
      engine,
    });
    assert.equal(result.verdict, "CLEAN");
    assert.deepEqual(result.findings, []);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

for (const cause of [
  "diff_anchor_invalid",
  "file_location_invalid",
  "run_degraded",
  "material_coverage_incomplete",
] as const) {
  test(`coordinator downgrade preserves the Review for ${cause}`, async () => {
    const directory = mkdtempSync(join(tmpdir(), "grom-coordinator-downgrade-"));
    const databasePath = join(directory, "grom.sqlite");
    const runId = `run-${cause}`;
    try {
      const rejected = cause === "diff_anchor_invalid" || cause === "file_location_invalid";
      const engine = new ScriptedReviewEngine([
        (request) =>
          fixtureReviewOutput(request, [
            fixtureReviewFinding(request, "Valid required finding"),
            ...(rejected
              ? [
                  {
                    ...fixtureReviewFinding(request, "Invalid location"),
                    location:
                      cause === "diff_anchor_invalid"
                        ? {
                            type: "diff" as const,
                            path: "src/publisher.ts",
                            side: "RIGHT" as const,
                            line: 42,
                          }
                        : { type: "file" as const, path: "absent.ts", line: 1 },
                  },
                ]
              : []),
          ]),
      ]);
      const result = await runDelivery({
        databasePath,
        runId,
        engine,
        runCondition: cause === "run_degraded" ? "degraded" : "complete",
        materialCoverageComplete: cause !== "material_coverage_incomplete",
      });
      assert.equal(result.verdict, "INSUFFICIENT_EVIDENCE");
      const database = new Database(databasePath, { readonly: true });
      try {
        assert.deepEqual(
          database.prepare("SELECT state, reason_code AS reason FROM runs WHERE id = ?").get(runId),
          { state: "completed", reason: null },
        );
        assert.equal(
          database.prepare("SELECT count(*) FROM findings WHERE run_id = ?").pluck().get(runId),
          rejected ? 2 : 1,
        );
        if (rejected) {
          assert.deepEqual(
            database
              .prepare("SELECT code, path FROM finding_structural_issues WHERE run_id = ?")
              .all(runId),
            [{ code: cause, path: "/findings/1/location" }],
          );
        }
      } finally {
        database.close();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
}

test("a citation quarantine preserves unrelated findings", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-review-citation-fp-"));
  try {
    const runId = "run-citation-with-fp";
    const engine = new ScriptedReviewEngine([
      (request) => {
        return fixtureReviewOutput(request, [
          {
            ...fixtureReviewFinding(request, "Log line duplicates the request id"),
            severity: "low",
            actionability: "suggested",
          },
          {
            ...fixtureReviewFinding(request, "Error message omits the failing path"),
            severity: "low",
            actionability: "suggested",
          },
          {
            ...fixtureReviewFinding(request, "Instruction requires a changelog entry"),
            category: "policy",
          },
        ]);
      },
    ]);
    const result = await runDelivery({
      databasePath: join(directory, "grom.sqlite"),
      runId,
      engine,
    });
    assert.equal(result.verdict, "CHANGES_SUGGESTED");
    const titles = result.findings.map((finding) => (finding as { readonly title: string }).title);
    assert.deepEqual(titles, [
      "Log line duplicates the request id",
      "Error message omits the failing path",
    ]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("an accepted Review is published by a single model pass", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-review-single-"));
  try {
    const runId = "run-single-pass";
    let produced: unknown;
    const engine = new ScriptedReviewEngine([
      (request) => {
        produced = fixtureReviewOutput(request, [
          fixtureReviewFinding(request, "Outbox row is written after the remote call"),
        ]);
        return produced;
      },
    ]);
    const result = await runDelivery({
      databasePath: join(directory, "grom.sqlite"),
      runId,
      engine,
    });
    assert.equal(result.verdict, "CHANGES_REQUIRED");
    assert.deepEqual(engine.invocations, [`${runId}:invocation`]);
    // There is only one output, so the raw provider response is preserved verbatim.
    assert.deepEqual(result.engineResult.rawOutput, produced);
    assert.equal(result.engineResult.responseDigest, digestJson(produced));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("optional usage is published only when every pass reports it", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-review-usage-partial-"));
  try {
    const runId = "run-usage-partial";
    const engine = new ScriptedReviewEngine(
      [
        (request) =>
          fixtureReviewOutput(request, [
            fixtureReviewFinding(request, "Outbox row is written after the remote call"),
          ]),
        (request) =>
          fixtureReviewOutput(request, [
            fixtureReviewFinding(request, "Outbox row is written after the remote call"),
          ]),
      ],
      [],
      [{ reasoningTokens: 7, outputTokens: 5 }, { outputTokens: 3 }],
    );
    const result = await runDelivery({
      databasePath: join(directory, "grom.sqlite"),
      runId,
      engine,
      passes: 2,
    });
    // Required counters are always summed.
    assert.equal(result.engineResult.usage.weightedTokens, 20);
    // Sum an optional field only when both passes report it.
    assert.equal(result.engineResult.usage.outputTokens, 8);
    assert.equal(result.engineResult.usage.reasoningTokens, undefined);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a two-pass review publishes the union of both passes' findings", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-review-dual-"));
  try {
    const runId = "run-dual-pass";
    const at = (finding: Record<string, unknown>, line: number) => ({
      ...finding,
      location: { type: "file", path: "src/publisher.ts", line },
    });
    const engine = new ScriptedReviewEngine([
      (request) =>
        fixtureReviewOutput(request, [
          at(fixtureReviewFinding(request, "Outbox row is written after the remote call"), 12),
        ]),
      (request) =>
        fixtureReviewOutput(request, [
          at(fixtureReviewFinding(request, "The same defect said differently"), 12),
          at(fixtureReviewFinding(request, "Only the second pass saw this one"), 77),
        ]),
    ]);
    const result = await runDelivery({
      databasePath: join(directory, "grom.sqlite"),
      runId,
      engine,
      passes: 2,
    });
    assert.equal(result.verdict, "CHANGES_REQUIRED");
    assert.deepEqual(engine.invocations, [`${runId}:invocation`, `${runId}:invocation:pass:2`]);
    assert.deepEqual(engine.passes, [
      { number: 1, of: 2 },
      { number: 2, of: 2 },
    ]);
    assert.deepEqual(
      result.findings.map((finding) => (finding as { readonly title: string }).title),
      ["Outbox row is written after the remote call", "Only the second pass saw this one"],
    );
    assert.equal(result.engineResult.usage.weightedTokens, 20);
    // Combining two pass traces requires computing a new digest.
    assert.equal(result.engineResult.usage.toolCalls, 2);
    assert.equal(
      result.engineResult.toolTraceDigest,
      digestJson(result.engineResult.toolTrace ?? []),
    );
    // The engine contract also binds the response to its digest.
    assert.equal(result.engineResult.responseDigest, digestJson(result.engineResult.rawOutput));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a pass using a different model is excluded from the union and the run continues", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-review-dual-engine-"));
  try {
    const runId = "run-dual-engine";
    const engine = new ScriptedReviewEngine(
      [
        (request) =>
          fixtureReviewOutput(request, [
            fixtureReviewFinding(request, "Outbox row is written after the remote call"),
          ]),
        (request) => {
          const output = fixtureReviewOutput(request, [
            fixtureReviewFinding(request, "Only the fallback model saw this one"),
          ]);
          const engine = output.engine as Record<string, unknown>;
          return { ...output, engine: { ...engine, model: "fallback-model" } };
        },
      ],
      [undefined, "fallback-model"],
    );
    const rejections: {
      readonly attemptId: string;
      readonly passes: number;
      readonly rejected: readonly string[];
    }[] = [];
    const result = await runDelivery({
      databasePath: join(directory, "grom.sqlite"),
      runId,
      engine,
      passes: 2,
      onPassRejections: (rejection) => rejections.push(rejection),
    });
    assert.equal(result.verdict, "CHANGES_REQUIRED");
    assert.deepEqual(
      result.findings.map((finding) => (finding as { readonly title: string }).title),
      ["Outbox row is written after the remote call"],
    );
    assert.deepEqual(rejections, [
      { attemptId: `${runId}:attempt:1`, passes: 2, rejected: ["pass_engine_divergence"] },
    ]);
    // The trace carries the aggregate engine's identity, so including calls from another model
    // would give them incorrect provenance.
    assert.equal(result.engineResult.toolTrace?.length, 1);
    assert.equal(result.engineResult.usage.toolCalls, 1);
    assert.equal(result.engineResult.engine.model, descriptor.model);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a failure that prevents retry takes precedence over a retryable failure in another pass", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-review-dual-failure-"));
  try {
    const runId = "run-dual-failure";
    // The first pass fails before inference and would allow a retry on its own. The second started
    // inference, so its failure prevents replaying the attempt.
    const failure = (request: ReviewEngineRequest) =>
      request.invocationId.includes(":pass:2")
        ? new EngineExecutionError("model reasoning already started", "invalid_output")
        : new EngineExecutionError(
            "provider was not reachable",
            "provider_unavailable",
            null,
            null,
            { weightedTokens: 0, toolCalls: 0, costMicrounits: 0, cacheWriteInputTokens: 0 },
          );
    const engine = new ScriptedReviewEngine([
      (request) => {
        throw failure(request);
      },
      (request) => {
        throw failure(request);
      },
    ]);
    const rejections: {
      readonly attemptId: string;
      readonly passes: number;
      readonly rejected: readonly string[];
    }[] = [];
    await assert.rejects(
      runDelivery({
        databasePath: join(directory, "grom.sqlite"),
        runId,
        engine,
        passes: 2,
        onPassRejections: (rejection) => rejections.push(rejection),
      }),
      (error: unknown) => error instanceof EngineExecutionError && error.code === "invalid_output",
    );
    // An earlier provider_unavailable cannot mask invalid_output. Keep diagnostics even when every
    // pass fails.
    assert.deepEqual(
      rejections.map(({ attemptId, passes, rejected }) => ({
        attemptId,
        passes,
        rejected: [...rejected].sort(),
      })),
      [
        {
          attemptId: `${runId}:attempt:1`,
          passes: 2,
          rejected: ["invalid_output", "provider_unavailable"],
        },
      ],
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("merging selects the largest group of passes that share an engine", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-review-triple-engine-"));
  try {
    const runId = "run-triple-engine";
    const at = (finding: Record<string, unknown>, line: number) => ({
      ...finding,
      location: { type: "file", path: "src/publisher.ts", line },
    });
    // The fallback pass returns first. The other two stay on the primary provider.
    const onFallback = (request: ReviewEngineRequest) => {
      const output = fixtureReviewOutput(request, [
        at(fixtureReviewFinding(request, "Only the fallback model saw this one"), 12),
      ]);
      const engine = output.engine as Record<string, unknown>;
      return { ...output, engine: { ...engine, model: "fallback-model" } };
    };
    const engine = new ScriptedReviewEngine(
      [
        onFallback,
        (request) =>
          fixtureReviewOutput(request, [
            at(fixtureReviewFinding(request, "Outbox row is written after the remote call"), 21),
          ]),
        (request) =>
          fixtureReviewOutput(request, [
            at(fixtureReviewFinding(request, "Error message omits the failing path"), 33),
          ]),
      ],
      ["fallback-model", undefined, undefined],
    );
    const rejections: {
      readonly attemptId: string;
      readonly passes: number;
      readonly rejected: readonly string[];
    }[] = [];
    const result = await runDelivery({
      databasePath: join(directory, "grom.sqlite"),
      runId,
      engine,
      passes: 3,
      onPassRejections: (rejection) => rejections.push(rejection),
    });
    assert.deepEqual(
      result.findings.map((finding) => (finding as { readonly title: string }).title),
      ["Outbox row is written after the remote call", "Error message omits the failing path"],
    );
    assert.deepEqual(rejections, [
      { attemptId: `${runId}:attempt:1`, passes: 3, rejected: ["pass_engine_divergence"] },
    ]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a rejected pass is logged and a valid pass can still complete the run", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-review-dual-partial-"));
  try {
    const runId = "run-dual-partial";
    const engine = new ScriptedReviewEngine([
      (request) =>
        fixtureReviewOutput(request, [
          fixtureReviewFinding(request, "Outbox row is written after the remote call"),
        ]),
      () => ({ schema_version: "review.v5", conclusion: "CLEAN" }),
    ]);
    const rejections: {
      readonly attemptId: string;
      readonly passes: number;
      readonly rejected: readonly string[];
    }[] = [];
    const result = await runDelivery({
      databasePath: join(directory, "grom.sqlite"),
      runId,
      engine,
      passes: 2,
      onPassRejections: (rejection) => rejections.push(rejection),
    });
    assert.equal(result.verdict, "CHANGES_REQUIRED");
    assert.deepEqual(
      result.findings.map((finding) => (finding as { readonly title: string }).title),
      ["Outbox row is written after the remote call"],
    );
    assert.deepEqual(rejections, [
      { attemptId: `${runId}:attempt:1`, passes: 2, rejected: ["schema_invalid"] },
    ]);
    // Rejected passes still incur provider usage, which contributes to total run cost.
    assert.equal(result.engineResult.usage.weightedTokens, 20);
    // The engine contract ties toolCalls to the trace. Include the rejected pass's recorded calls
    // with their count.
    assert.equal(result.engineResult.toolTrace?.length, 2);
    assert.equal(result.engineResult.usage.toolCalls, 2);
    assert.equal(
      result.engineResult.toolTraceDigest,
      digestJson(result.engineResult.toolTrace ?? []),
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("an empty aggregate trace produces a zero tool call count", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-review-zero-trace-"));
  try {
    const runId = "run-zero-trace";
    // The surviving pass exhausted its budget before calling any tool. The failed pass made three
    // calls that the provider measured.
    const engine = new ScriptedReviewEngine(
      [
        (request) =>
          fixtureReviewOutput(request, [
            fixtureReviewFinding(request, "Outbox row is written after the remote call"),
          ]),
        () => {
          throw new EngineExecutionError(
            "model reasoning already started",
            "invalid_output",
            null,
            null,
            { weightedTokens: 5, toolCalls: 3, costMicrounits: 0 },
          );
        },
      ],
      [],
      [],
      ["budget_exhausted"],
    );
    const result = await runDelivery({
      databasePath: join(directory, "grom.sqlite"),
      runId,
      engine,
      passes: 2,
    });
    // The failed pass contributes token usage, but there is no trace to substantiate its tool
    // calls.
    assert.equal(result.engineResult.usage.weightedTokens, 15);
    assert.equal(result.engineResult.usage.toolCalls, 0);
    assert.deepEqual(result.engineResult.toolTrace, []);
    assert.equal(result.engineResult.toolTraceDigest, digestJson([]));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("an aggregate that exceeds the run budget is not published", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-review-run-budget-"));
  try {
    const runId = "run-over-budget";
    // Two passes have a combined budget of 2_000_000 micro-units. A failed pass bypasses the
    // engine's budget check and can push the total over that limit.
    const engine = new ScriptedReviewEngine([
      (request) =>
        fixtureReviewOutput(request, [
          fixtureReviewFinding(request, "Outbox row is written after the remote call"),
        ]),
      () => {
        throw new EngineExecutionError(
          "model reasoning already started",
          "invalid_output",
          null,
          null,
          {
            weightedTokens: 5,
            toolCalls: 0,
            costMicrounits: 5_000_000,
          },
        );
      },
    ]);
    const rejections: {
      readonly attemptId: string;
      readonly passes: number;
      readonly rejected: readonly string[];
    }[] = [];
    await assert.rejects(
      runDelivery({
        databasePath: join(directory, "grom.sqlite"),
        runId,
        engine,
        passes: 2,
        onPassRejections: (rejection) => rejections.push(rejection),
      }),
      (error: unknown) =>
        error instanceof EngineExecutionError && error.code === "budget_exhausted",
    );
    // Log the reason the pass was dropped before aggregate validation can terminate the run.
    assert.deepEqual(rejections, [
      { attemptId: `${runId}:attempt:1`, passes: 2, rejected: ["invalid_output"] },
    ]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("passes can merge when they differ only in an optional engine field", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-review-optional-engine-"));
  try {
    const runId = "run-optional-engine";
    const at = (finding: Record<string, unknown>, line: number) => ({
      ...finding,
      location: { type: "file", path: "src/publisher.ts", line },
    });
    // review.v5 allows effort to be omitted. Here only one pass reports it.
    const engine = new ScriptedReviewEngine([
      (request) => {
        const output = fixtureReviewOutput(request, [
          at(fixtureReviewFinding(request, "Outbox row is written after the remote call"), 12),
        ]);
        const identity = output.engine as Record<string, unknown>;
        return { ...output, engine: { ...identity, effort: "high" } };
      },
      (request) =>
        fixtureReviewOutput(request, [
          at(fixtureReviewFinding(request, "Only the second pass saw this one"), 77),
        ]),
    ]);
    const result = await runDelivery({
      databasePath: join(directory, "grom.sqlite"),
      runId,
      engine,
      passes: 2,
    });
    assert.deepEqual(
      result.findings.map((finding) => (finding as { readonly title: string }).title),
      ["Outbox row is written after the remote call", "Only the second pass saw this one"],
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("run wall time includes the failed attempt and its backoff", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-review-wall-attempts-"));
  try {
    const runId = "run-wall-attempts";
    let clock = 1_000_000;
    const now = (): number => {
      clock += 1_000;
      return clock;
    };
    let firstInvocationClock: number | null = null;
    let lastInvocationClock = 0;
    const observe = () => {
      firstInvocationClock ??= clock;
      lastInvocationClock = clock;
    };
    const unreachable = () =>
      new EngineExecutionError("provider was not reachable", "provider_unavailable", null, null, {
        weightedTokens: 0,
        toolCalls: 0,
        costMicrounits: 0,
        cacheWriteInputTokens: 0,
      });
    const succeed = (request: ReviewEngineRequest) => {
      observe();
      return fixtureReviewOutput(request, [
        fixtureReviewFinding(request, "Outbox row is written after the remote call"),
      ]);
    };
    const engine = new ScriptedReviewEngine([
      () => {
        observe();
        throw unreachable();
      },
      () => {
        observe();
        throw unreachable();
      },
      succeed,
      succeed,
    ]);
    engine.alwaysTraced = true;
    const result = await runDelivery({
      databasePath: join(directory, "grom.sqlite"),
      runId,
      engine,
      passes: 2,
      clock: now,
      attemptPolicy: { maxAttempts: 2, maxRetryBackoffMs: 1 },
    });
    assert.equal(engine.invocations.length, 4);
    const wall = result.engineResult.usage.wallDurationMs ?? 0;
    // The failed attempt and retry backoff count toward run latency. Timing only the final attempt
    // would miss both.
    assert.ok(
      wall >= lastInvocationClock - (firstInvocationClock ?? lastInvocationClock),
      `run-level wall time skipped the first attempt: ${String(wall)}`,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a sole surviving pass does not stand in for total run usage or duration", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-review-single-survivor-"));
  try {
    const engine = new ScriptedReviewEngine(
      [
        (request) =>
          fixtureReviewOutput(request, [
            fixtureReviewFinding(request, "Outbox row is written after the remote call"),
          ]),
        () => {
          throw new EngineExecutionError(
            "provider was not reachable",
            "provider_unavailable",
            null,
            null,
            null,
          );
        },
      ],
      [],
      [{ outputTokens: 4_096, wallDurationMs: 1_000_000 }],
    );
    engine.alwaysTraced = true;
    const result = await runDelivery({
      databasePath: join(directory, "grom.sqlite"),
      runId: "run-single-survivor",
      engine,
      passes: 2,
    });

    assert.equal(engine.invocations.length, 2);
    // The provider did not measure the second pass's usage. Omit optional run totals and keep the
    // coordinator's timing.
    assert.equal(result.engineResult.usage.outputTokens, undefined);
    const wall = result.engineResult.usage.wallDurationMs;
    assert.notEqual(wall, undefined);
    assert.ok((wall ?? 0) < 1_000, `run-level wall time came from a pass: ${String(wall)}`);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the coordinator measures run wall time independently of individual pass durations", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-review-wall-"));
  try {
    const runId = "run-wall-duration";
    // Pass clocks start at model-slot admission. The longest pass would understate run latency by
    // excluding queue time.
    const engine = new ScriptedReviewEngine(
      [
        (request) =>
          fixtureReviewOutput(request, [
            fixtureReviewFinding(request, "Outbox row is written after the remote call"),
          ]),
        (request) =>
          fixtureReviewOutput(request, [
            fixtureReviewFinding(request, "Outbox row is written after the remote call"),
          ]),
      ],
      [],
      [{ wallDurationMs: 1_000_000 }, { wallDurationMs: 1_000_000 }],
    );
    const result = await runDelivery({
      databasePath: join(directory, "grom.sqlite"),
      runId,
      engine,
      passes: 2,
    });
    const wall = result.engineResult.usage.wallDurationMs;
    assert.notEqual(wall, undefined);
    assert.ok((wall ?? 0) < 1_000, `run-level wall time came from a pass: ${String(wall)}`);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

// admission.maxConcurrentRuns sizes the review delivery pool in runs. Charging one slot per pass
// would halve review concurrency for a two-pass configuration.
test("a run occupies one model slot regardless of pass count", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-review-slot-"));
  try {
    const runId = "run-one-slot";
    const engine = new ScriptedReviewEngine([
      (request) =>
        fixtureReviewOutput(request, [
          fixtureReviewFinding(request, "Outbox row is written after the remote call"),
        ]),
      (request) =>
        fixtureReviewOutput(request, [
          fixtureReviewFinding(request, "Outbox row is written after the remote call"),
        ]),
    ]);
    const admitted: { readonly scope: string; readonly limit: number }[] = [];
    const result = await runDelivery({
      databasePath: join(directory, "grom.sqlite"),
      runId,
      engine,
      passes: 2,
      modelConcurrency: {
        gate: {
          runScoped: async (request, _signal, task) => {
            admitted.push({ scope: request.scope, limit: request.globalLimit });
            return await task();
          },
        },
        limit: 1,
        scope: "77:200000004",
        scopeLimit: 1,
        workflow: "pull_request_review",
      },
    });
    assert.equal(result.verdict, "CHANGES_REQUIRED");
    assert.deepEqual(engine.invocations, [`${runId}:invocation`, `${runId}:invocation:pass:2`]);
    assert.deepEqual(admitted, [{ scope: "77:200000004", limit: 1 }]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

const priorFingerprint = `sha256:${"c".repeat(64)}`;

function priorSubjectFixture(changedPaths: ReadonlySet<string> | null = new Set<string>()) {
  return {
    installationId: "10001",
    repositoryId: "20002",
    subjectNumber: 42,
    subjectUrl: "https://github.com/acme/service/pull/42",
    findings: [
      {
        fingerprint: priorFingerprint,
        category: "correctness" as const,
        title: "Outbox row is written after the remote call",
        location: { type: "file" as const, path: "src/recovery.ts", line: 14 },
        claim: "The outbox row is written after the remote call.",
        remoteCommentId: "77",
        priorRunId: "run-prior",
        priorHeadSha: "a".repeat(40),
      },
    ],
    seenPoints: [] as readonly PriorSubjectPoint[],
    changedPathsSincePriorHead: changedPaths,
  };
}

test("a fixed status without a run observation is a model output failure", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-review-prior-unsupported-"));
  try {
    const failure = await runDelivery({
      databasePath: join(directory, "grom.sqlite"),
      runId: "run-prior-unsupported",
      priorSubject: priorSubjectFixture(),
      engine: new ScriptedReviewEngine([
        (request) => ({
          ...fixtureReviewOutput(request, [
            fixtureReviewFinding(request, "Outbox row is written after the remote call"),
          ]),
          prior_finding_statuses: [
            {
              fingerprint: priorFingerprint,
              status: "fixed",
              reason: "The transaction now commits the outbox row.",
              evidence: [
                {
                  provenance_class: "repository_observation",
                  claim: "The outbox row is committed in the same transaction.",
                  source: `repo:${request.headSha}:src/recovery.ts`,
                  content_digest: digestJson({ evidence: "never-observed" }),
                },
              ],
            },
          ],
        }),
      ]),
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    assert.ok(failure instanceof Error);
    assert.equal((failure as Error & { readonly code?: string }).code, "invalid_model_output");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a pass with an unknown fingerprint is dropped and the run continues", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-review-prior-pass-drop-"));
  try {
    const rejections: {
      readonly attemptId: string;
      readonly passes: number;
      readonly rejected: readonly string[];
    }[] = [];
    const result = await runDelivery({
      databasePath: join(directory, "grom.sqlite"),
      runId: "run-prior-pass-drop",
      priorSubject: priorSubjectFixture(),
      passes: 2,
      onPassRejections: (rejection) => rejections.push(rejection),
      engine: new ScriptedReviewEngine([
        (request) => ({
          ...fixtureReviewOutput(request, [
            fixtureReviewFinding(request, "Outbox row is written after the remote call"),
          ]),
          prior_finding_statuses: [
            { fingerprint: `sha256:${"d".repeat(64)}`, status: "still_open" },
          ],
        }),
        (request) =>
          fixtureReviewOutput(request, [
            fixtureReviewFinding(request, "Only the sound pass survived"),
          ]),
      ]),
    });

    assert.deepEqual(
      result.findings.map((finding) => (finding as { readonly title: string }).title),
      ["Only the sound pass survived"],
    );
    // Record the dropped pass's reason through the same durable channel used for other pass
    // failures.
    assert.deepEqual(
      rejections.flatMap(({ rejected }) => rejected),
      ["pass_prior_status_unsupported:unknown_fingerprint"],
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("operators retain the rejected pass output and its claimed and expected outcome", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-review-pass-detail-"));
  const databasePath = join(directory, "grom.sqlite");
  const unknown = `sha256:${"d".repeat(64)}`;
  const outputs: unknown[] = [];
  const recorded =
    (build: (request: ReviewEngineRequest) => unknown) => (request: ReviewEngineRequest) => {
      const output = build(request);
      outputs.push(output);
      return output;
    };
  try {
    await runDelivery({
      databasePath,
      runId: "run-pass-detail",
      priorSubject: priorSubjectFixture(),
      passes: 4,
      engine: new ScriptedReviewEngine([
        recorded((request) => ({
          ...fixtureReviewOutput(request, [fixtureReviewFinding(request, "Mismatched pass")]),
          conclusion: "CLEAN",
        })),
        recorded((request) => ({
          ...fixtureReviewOutput(request, [fixtureReviewFinding(request, "Refused pass")]),
          prior_finding_statuses: [
            {
              fingerprint: unknown,
              status: "fixed",
              reason: "Gone.",
              evidence: [
                {
                  provenance_class: "repository_observation",
                  claim: "Gone.",
                  source: "src/publisher.ts",
                  content_digest: digestJson({ evidence: fixtureEvidenceId }),
                },
              ],
            },
          ],
        })),
        recorded((request) =>
          fixtureReviewOutput(request, [fixtureReviewFinding(request, "Sound pass survived")]),
        ),
        recorded(() => `github_pat_${"a".repeat(30)}`),
      ]),
    });
    const bundle = readSupportBundle(databasePath, "run-pass-detail") as {
      readonly passRejections: readonly unknown[];
    };
    assert.deepEqual(
      bundle.passRejections.map((row) => ({ ...(row as object), recordedAtMs: 0 })),
      [
        {
          attemptId: "run-pass-detail:attempt:1",
          passNumber: 1,
          reasonCode: "conclusion_mismatch",
          detail: {
            stage: "structural",
            issues: [
              {
                code: "conclusion_mismatch",
                path: "/conclusion",
                actual: "CLEAN",
                expected: ["CHANGES_REQUIRED"],
              },
            ],
            output: outputs[0],
          },
          recordedAtMs: 0,
        },
        {
          attemptId: "run-pass-detail:attempt:1",
          passNumber: 2,
          reasonCode: "pass_prior_status_unsupported:unknown_fingerprint",
          detail: {
            fingerprint: unknown,
            status: "fixed",
            evidenceDigests: [digestJson({ evidence: fixtureEvidenceId })],
            output: outputs[1],
          },
          recordedAtMs: 0,
        },
        {
          attemptId: "run-pass-detail:attempt:1",
          passNumber: 4,
          reasonCode: "secret_exposure",
          detail: {
            stage: "secret",
            issues: [{ code: "secret_exposure", path: "$" }],
          },
          recordedAtMs: 0,
        },
      ],
    );
    assert.doesNotMatch(JSON.stringify(bundle), /github_pat_/u);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("operators retain outputs when every pass is rejected over a prior finding's status", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-review-all-passes-refused-"));
  const databasePath = join(directory, "grom.sqlite");
  const unknown = `sha256:${"d".repeat(64)}`;
  const outputs: unknown[] = [];
  const refused = (title: string) => (request: ReviewEngineRequest) => {
    const output = {
      ...fixtureReviewOutput(request, [fixtureReviewFinding(request, title)]),
      prior_finding_statuses: [{ fingerprint: unknown, status: "still_open" }],
    };
    outputs.push(output);
    return output;
  };
  try {
    const failure = await runDelivery({
      databasePath,
      runId: "run-all-passes-refused",
      priorSubject: priorSubjectFixture(),
      passes: 2,
      engine: new ScriptedReviewEngine([refused("First pass"), refused("Second pass")]),
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    assert.equal((failure as Error & { readonly code?: string }).code, "invalid_model_output");
    const bundle = readSupportBundle(databasePath, "run-all-passes-refused") as {
      readonly passRejections: readonly {
        readonly passNumber: number;
        readonly reasonCode: string;
        readonly detail: { readonly output?: unknown };
      }[];
    };
    assert.deepEqual(
      bundle.passRejections.map(({ passNumber, reasonCode, detail }) => ({
        passNumber,
        reasonCode,
        output: detail.output,
      })),
      [
        {
          passNumber: 1,
          reasonCode: "pass_prior_status_unsupported:unknown_fingerprint",
          output: outputs[0],
        },
        {
          passNumber: 2,
          reasonCode: "pass_prior_status_unsupported:unknown_fingerprint",
          output: outputs[1],
        },
      ],
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("status rejection of all passes takes precedence over engine divergence", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-review-all-refused-diverged-"));
  const databasePath = join(directory, "grom.sqlite");
  const unknown = `sha256:${"d".repeat(64)}`;
  const refused = (title: string, model?: string) => (request: ReviewEngineRequest) => {
    const output = fixtureReviewOutput(request, [fixtureReviewFinding(request, title)]);
    const engine = output.engine as Record<string, unknown>;
    return {
      ...output,
      ...(model === undefined ? {} : { engine: { ...engine, model } }),
      prior_finding_statuses: [{ fingerprint: unknown, status: "still_open" }],
    };
  };
  const rejected: string[] = [];
  try {
    const failure = await runDelivery({
      databasePath,
      runId: "run-all-refused-diverged",
      priorSubject: priorSubjectFixture(),
      passes: 2,
      engine: new ScriptedReviewEngine(
        [refused("First pass"), refused("Second pass", "fallback-model")],
        [undefined, "fallback-model"],
      ),
      onPassRejections: (result) => rejected.push(...result.rejected),
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    assert.equal((failure as Error & { readonly code?: string }).code, "invalid_model_output");
    const bundle = readSupportBundle(databasePath, "run-all-refused-diverged") as {
      readonly passRejections: readonly {
        readonly passNumber: number;
        readonly reasonCode: string;
        readonly detail: { readonly fingerprint?: string };
      }[];
    };
    assert.deepEqual(
      bundle.passRejections.map(({ passNumber, reasonCode, detail }) => ({
        passNumber,
        reasonCode,
        fingerprint: detail.fingerprint,
      })),
      [1, 2].map((passNumber) => ({
        passNumber,
        reasonCode: "pass_prior_status_unsupported:unknown_fingerprint",
        fingerprint: unknown,
      })),
    );
    assert.deepEqual(rejected.sort(), [
      "pass_prior_status_unsupported:unknown_fingerprint",
      "pass_prior_status_unsupported:unknown_fingerprint",
    ]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("passes are retained when the combined observations support their fixed status", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-review-refused-passes-union-"));
  const databasePath = join(directory, "grom.sqlite");
  const firstDigest = digestJson({ evidence: fixtureEvidenceId });
  const secondDigest = digestJson({ evidence: `${fixtureEvidenceId}:pass-2` });
  class SecondPassObservationEngine extends ScriptedReviewEngine {
    override async execute(request: ReviewEngineRequest): Promise<EngineAdapterResult> {
      const result = await super.execute(request);
      if (!request.invocationId.includes(":pass:")) return result;
      return {
        ...result,
        evidenceObservations: (result.evidenceObservations ?? []).map((observation) => ({
          ...observation,
          contentDigest: secondDigest,
        })),
      };
    }
  }
  const fixedSeenByOtherPass = (contentDigest: string) => (request: ReviewEngineRequest) => ({
    ...fixtureReviewOutput(request, [
      fixtureReviewFinding(request, "Outbox row is written after the remote call"),
    ]),
    prior_finding_statuses: [
      {
        fingerprint: priorFingerprint,
        status: "fixed",
        reason: "The remote call now follows the outbox write.",
        evidence: [
          {
            provenance_class: "repository_observation",
            claim: "The outbox row is written first.",
            source: "src/publisher.ts",
            content_digest: contentDigest,
          },
        ],
      },
    ],
  });
  try {
    await runDelivery({
      databasePath,
      runId: "run-refused-passes-union",
      priorSubject: priorSubjectFixture(),
      passes: 2,
      engine: new SecondPassObservationEngine([
        fixedSeenByOtherPass(secondDigest),
        fixedSeenByOtherPass(firstDigest),
      ]),
    });
    const bundle = readSupportBundle(databasePath, "run-refused-passes-union") as {
      readonly passRejections: readonly unknown[];
    };
    assert.deepEqual(bundle.passRejections, []);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a pass can support a fixed status with an inherited observation", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-review-prior-inherited-"));
  try {
    const rejections: { readonly rejected: readonly string[] }[] = [];
    const inheritedDigest = digestJson({ evidence: "inherited-only" });
    const result = await runDelivery({
      databasePath: join(directory, "grom.sqlite"),
      runId: "run-prior-inherited",
      priorSubject: priorSubjectFixture(),
      passes: 2,
      inheritedObservations: [
        {
          runId: "run-prior-source",
          headSha: "a".repeat(40),
          evidenceId: "tool:inherited-1",
          provenanceClass: "repository_observation",
          source: "src/publisher.ts",
          contentDigest: inheritedDigest,
          support: "supports",
          retrievedAtMs: 0,
          verifierId: "fixture",
          verifierVersion: "1",
        },
      ],
      onPassRejections: (rejection) => rejections.push(rejection),
      engine: new ScriptedReviewEngine([
        (request) => ({
          ...fixtureReviewOutput(request, [
            fixtureReviewFinding(request, "Outbox row is written after the remote call"),
          ]),
          prior_finding_statuses: [
            {
              fingerprint: priorFingerprint,
              status: "fixed",
              reason: "The transaction now commits the outbox row.",
              evidence: [
                {
                  provenance_class: "repository_observation",
                  claim: "The outbox row is committed in the same transaction.",
                  source: "src/publisher.ts:136-144",
                  content_digest: inheritedDigest,
                },
              ],
            },
          ],
        }),
        (request) => fixtureReviewOutput(request, [fixtureReviewFinding(request, "Second pass")]),
      ]),
    });

    assert.deepEqual(
      rejections.flatMap(({ rejected }) => rejected),
      [],
    );
    assert.equal(result.verdict, "CHANGES_REQUIRED");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("each failure validating a prior finding's status reports its own code", async () => {
  const untrustedEvidence = (headSha: string) => [
    {
      provenance_class: "repository_observation" as const,
      claim: "The outbox row is committed in the same transaction.",
      source: `repo:${headSha}:src/recovery.ts`,
      content_digest: digestJson({ evidence: "never-observed" }),
    },
  ];
  const cases = [
    {
      code: "unknown_fingerprint",
      status: (headSha: string) => ({
        fingerprint: `sha256:${"d".repeat(64)}`,
        status: "fixed" as const,
        reason: "The transaction now commits the outbox row.",
        evidence: untrustedEvidence(headSha),
      }),
    },
    {
      code: "fixed_without_evidence",
      status: () => ({
        fingerprint: priorFingerprint,
        status: "fixed" as const,
        reason: "The transaction now commits the outbox row.",
      }),
    },
    {
      code: "fixed_evidence_untrusted",
      status: (headSha: string) => ({
        fingerprint: priorFingerprint,
        status: "fixed" as const,
        reason: "The transaction now commits the outbox row.",
        evidence: untrustedEvidence(headSha),
      }),
    },
    {
      code: "withdrawn_without_reason",
      status: () => ({ fingerprint: priorFingerprint, status: "withdrawn" as const }),
    },
  ];
  for (const { code, status } of cases) {
    const directory = mkdtempSync(join(tmpdir(), `grom-review-prior-${code}-`));
    try {
      const refusals: { readonly code: string; readonly fingerprint: string }[] = [];
      const failure = await runDelivery({
        databasePath: join(directory, "grom.sqlite"),
        runId: `run-prior-${code}`,
        priorSubject: priorSubjectFixture(),
        onPriorStatusRefusal: (refusal) => refusals.push(refusal),
        engine: new ScriptedReviewEngine([
          (request) => ({
            ...fixtureReviewOutput(request, [
              fixtureReviewFinding(request, "Outbox row is written after the remote call"),
            ]),
            prior_finding_statuses: [status(request.headSha)],
          }),
        ]),
      }).then(
        () => undefined,
        (error: unknown) => error,
      );
      assert.ok(failure instanceof Error);
      assert.equal((failure as Error & { readonly code?: string }).code, "invalid_model_output");
      assert.equal(failure.name, "ReviewWorkflowError");
      assert.match(failure.message, new RegExp(`is not supported: ${code}$`));
      assert.deepEqual(
        refusals.map((refusal) => refusal.code),
        [code],
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
});

test("a withdrawal without a reason cannot be published as a prior finding's status", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-review-prior-withdrawn-"));
  try {
    const failure = await runDelivery({
      databasePath: join(directory, "grom.sqlite"),
      runId: "run-prior-withdrawn",
      priorSubject: priorSubjectFixture(),
      engine: new ScriptedReviewEngine([
        (request) => ({
          ...fixtureReviewOutput(request, [
            fixtureReviewFinding(request, "Outbox row is written after the remote call"),
          ]),
          prior_finding_statuses: [{ fingerprint: priorFingerprint, status: "withdrawn" }],
        }),
      ]),
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    assert.ok(failure instanceof Error);
    assert.equal((failure as Error & { readonly code?: string }).code, "invalid_model_output");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a fixed status supported by a run observation is published", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-review-prior-supported-"));
  try {
    const result = await runDelivery({
      databasePath: join(directory, "grom.sqlite"),
      runId: "run-prior-supported",
      priorSubject: priorSubjectFixture(),
      engine: new ScriptedReviewEngine([
        (request) => ({
          ...fixtureReviewOutput(request, [
            fixtureReviewFinding(request, "Outbox row is written after the remote call"),
          ]),
          prior_finding_statuses: [
            {
              fingerprint: priorFingerprint,
              status: "fixed",
              reason: "The transaction now commits the outbox row.",
              evidence: [
                {
                  provenance_class: "repository_observation",
                  claim: "The outbox row is committed in the same transaction.",
                  source: `repo:${request.headSha}:src/publisher.ts`,
                  content_digest: digestJson({ evidence: fixtureEvidenceId }),
                },
              ],
            },
          ],
        }),
      ]),
    });
    assert.equal(result.verdict, "CHANGES_REQUIRED");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

function fixedByDigest(contentDigest: string) {
  return new ScriptedReviewEngine([
    (request) => ({
      ...fixtureReviewOutput(request, [
        fixtureReviewFinding(request, "Outbox row is written after the remote call"),
      ]),
      prior_finding_statuses: [
        {
          fingerprint: priorFingerprint,
          status: "fixed",
          reason: "The pull request body no longer promises the removed behaviour.",
          evidence: [
            {
              provenance_class: "repository_observation",
              claim: "The body now describes the actual session lifetime.",
              source: "pull_request body (source-pr-body)",
              content_digest: contentDigest,
            },
          ],
        },
      ],
    }),
  ]);
}

function priorBodyFindingFixture() {
  const subject = priorSubjectFixture();
  return {
    ...subject,
    findings: subject.findings.map((finding) => ({
      ...finding,
      location: { type: "pull_request" as const, field: "body" },
    })),
  };
}

test("a fixed status supported by the PR body in the run context is published", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-review-prior-body-"));
  try {
    const result = await runDelivery({
      databasePath: join(directory, "grom.sqlite"),
      runId: "run-prior-body",
      priorSubject: priorBodyFindingFixture(),
      engine: fixedByDigest(`sha256:${"8".repeat(64)}`),
    });
    assert.equal(result.verdict, "CHANGES_REQUIRED");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the PR body can support a fixed status for a repository finding", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-review-prior-repository-"));
  const subject = priorSubjectFixture();
  try {
    const result = await runDelivery({
      databasePath: join(directory, "grom.sqlite"),
      runId: "run-prior-repository",
      priorSubject: {
        ...subject,
        findings: subject.findings.map((finding) => ({
          ...finding,
          category: "policy" as const,
          location: {
            type: "repository" as const,
            rule: "AGENTS.md: a new check rolls out with a measured false-positive rate",
          },
        })),
      },
      engine: fixedByDigest(`sha256:${"8".repeat(64)}`),
    });
    assert.equal(result.verdict, "CHANGES_REQUIRED");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the PR body supports a fixed status only for PR findings and repository policy findings", () => {
  const body = `sha256:${"b".repeat(64)}`;
  const diff = `sha256:${"d".repeat(64)}`;
  const prior = [
    { fingerprint: "pr", category: "correctness", location: { type: "pull_request" } },
    { fingerprint: "repo-policy", category: "policy", location: { type: "repository" } },
    { fingerprint: "repo-code", category: "correctness", location: { type: "repository" } },
    { fingerprint: "file", category: "policy", location: { type: "file" } },
    { fingerprint: "diff", category: "policy", location: { type: "diff" } },
  ];
  const subject = subjectEvidence(prior, [
    { kind: "pull_request_body", content_digest: body },
    { kind: "full_diff", content_digest: diff },
  ]);
  const known = new Set(prior.map(({ fingerprint }) => fingerprint));
  const refusal = (fingerprint: string, digest: string) =>
    priorStatusRefusal(
      {
        fingerprint,
        status: "fixed",
        reason: "Fixed.",
        evidence: [
          {
            provenance_class: "repository_observation",
            claim: "The PR body reports the false-positive rate.",
            source: "pull_request body",
            content_digest: digest,
          },
        ],
      },
      known,
      new Set(),
      subject,
    );
  assert.deepEqual(
    prior.map(({ fingerprint }) => [
      fingerprint,
      refusal(fingerprint, body),
      refusal(fingerprint, diff),
    ]),
    [
      ["pr", undefined, "fixed_evidence_untrusted"],
      ["repo-policy", undefined, "fixed_evidence_untrusted"],
      ["repo-code", "fixed_evidence_untrusted", "fixed_evidence_untrusted"],
      ["file", "fixed_evidence_untrusted", "fixed_evidence_untrusted"],
      ["diff", "fixed_evidence_untrusted", "fixed_evidence_untrusted"],
    ],
  );
});

test("the PR body in context cannot support a fixed status for a code finding", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-review-prior-body-code-"));
  try {
    const failure = await runDelivery({
      databasePath: join(directory, "grom.sqlite"),
      runId: "run-prior-body-code",
      priorSubject: priorSubjectFixture(),
      engine: fixedByDigest(`sha256:${"8".repeat(64)}`),
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    assert.ok(failure instanceof Error);
    assert.equal((failure as Error & { readonly code?: string }).code, "invalid_model_output");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a referenced issue in context can support publication of a fixed status", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-review-prior-mentioned-"));
  const mentionedDigest = `sha256:${"9".repeat(64)}`;
  try {
    const result = await runDelivery({
      databasePath: join(directory, "grom.sqlite"),
      runId: "run-prior-mentioned",
      priorSubject: priorBodyFindingFixture(),
      contextManifest: (manifest) => {
        const value = manifest as {
          sources: Record<string, unknown>[];
          selection: Record<string, unknown>;
        };
        value.sources.push({
          id: "source-mentioned-issue-1",
          kind: "mentioned_issue",
          trust: "untrusted",
          provenance: {
            provider: "github",
            locator: "acme/service#7",
            retrieved_at: "2026-09-23T00:00:00.000Z",
          },
          content_digest: mentionedDigest,
        });
        value.selection.mentioned_issue_source_ids = ["source-mentioned-issue-1"];
        return value;
      },
      engine: fixedByDigest(mentionedDigest),
    });
    assert.equal(result.verdict, "CHANGES_REQUIRED");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the full diff digest from context cannot support a fixed status", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-review-prior-diff-source-"));
  try {
    const failure = await runDelivery({
      databasePath: join(directory, "grom.sqlite"),
      runId: "run-prior-diff-source",
      priorSubject: priorBodyFindingFixture(),
      engine: fixedByDigest(`sha256:${"7".repeat(64)}`),
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    assert.ok(failure instanceof Error);
    assert.equal((failure as Error & { readonly code?: string }).code, "invalid_model_output");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a finding is verified when the model restates the source and class of an observation it saw", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-review-finding-digest-"));
  const databasePath = join(directory, "grom.sqlite");
  try {
    await runDelivery({
      databasePath,
      runId: "run-finding-digest",
      engine: new ScriptedReviewEngine([
        (request) =>
          fixtureReviewOutput(request, [
            {
              ...fixtureReviewFinding(request, "Outbox row is written after the remote call"),
              evidence: [
                {
                  provenance_class: "reproduced_test",
                  claim: "The publisher writes the outbox row before the remote call.",
                  source: "src/publisher.ts:10-14",
                  content_digest: digestJson({ evidence: fixtureEvidenceId }),
                },
              ],
            },
          ]),
      ]),
    });
    const database = new Database(databasePath, { readonly: true });
    try {
      assert.deepEqual(
        database
          .prepare("SELECT evidence_status FROM findings WHERE run_id = ?")
          .pluck()
          .all("run-finding-digest"),
        ["verified"],
      );
    } finally {
      database.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("two restatements of one observation produce one snapshot entry with the observed evidence", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-review-shared-observation-"));
  const databasePath = join(directory, "grom.sqlite");
  try {
    await runDelivery({
      databasePath,
      runId: "run-shared-observation",
      engine: new ScriptedReviewEngine([
        (request) => {
          const finding = fixtureReviewFinding(
            request,
            "Outbox row is written after the remote call",
          );
          return fixtureReviewOutput(request, [
            {
              ...finding,
              evidence: [
                ...(finding.evidence as readonly Record<string, unknown>[]),
                {
                  provenance_class: "reproduced_test",
                  claim: "The publisher writes the outbox row before the remote call.",
                  source: "src/publisher.ts:10-14",
                  content_digest: digestJson({ evidence: fixtureEvidenceId }),
                },
              ],
            },
          ]);
        },
      ]),
    });
    const database = new Database(databasePath, { readonly: true });
    try {
      const snapshot = JSON.parse(
        database
          .prepare("SELECT snapshot_json FROM review_snapshots WHERE run_id = ?")
          .pluck()
          .get("run-shared-observation") as string,
      ) as { observations: { evidenceId: string }[] };
      assert.deepEqual(
        snapshot.observations.map(({ evidenceId }) => evidenceId),
        [fixtureEvidenceId],
      );
      assert.deepEqual(
        database
          .prepare(
            "SELECT provenance_class, source, verification_status FROM evidence WHERE run_id = ? ORDER BY local_id",
          )
          .all("run-shared-observation")
          .map((row) => ({ ...(row as object) })),
        [1, 2].map(() => ({
          provenance_class: "repository_observation",
          source: `repo:${"b".repeat(40)}:src/publisher.ts`,
          verification_status: "verified",
        })),
      );
    } finally {
      database.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("passes with the same evidenceId and different content can complete the run", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-review-colliding-observation-"));
  const databasePath = join(directory, "grom.sqlite");
  const secondDigest = digestJson({ evidence: `${fixtureEvidenceId}:pass-2` });
  // Both web_open calls use the URL as evidenceId, but each pass saw content with a different
  // digest.
  class CollidingObservationEngine extends ScriptedReviewEngine {
    override async execute(request: ReviewEngineRequest): Promise<EngineAdapterResult> {
      const result = await super.execute(request);
      if (!request.invocationId.includes(":pass:")) return result;
      return {
        ...result,
        evidenceObservations: (result.evidenceObservations ?? []).map((observation) => ({
          ...observation,
          contentDigest: secondDigest,
        })),
      };
    }
  }
  try {
    const result = await runDelivery({
      databasePath,
      runId: "run-colliding-observation",
      passes: 2,
      engine: new CollidingObservationEngine([
        (request) =>
          fixtureReviewOutput(request, [
            fixtureReviewFinding(request, "Outbox row is written after the remote call"),
          ]),
        (request) => {
          const finding = fixtureReviewFinding(request, "Only the second pass saw this one");
          return fixtureReviewOutput(request, [
            {
              ...finding,
              location: { type: "file", path: "src/publisher.ts", line: 77 },
              evidence: (finding.evidence as readonly Record<string, unknown>[]).map((entry) => ({
                ...entry,
                content_digest: secondDigest,
              })),
            },
          ]);
        },
      ]),
    });
    assert.equal(result.verdict, "CHANGES_REQUIRED");
    const database = new Database(databasePath, { readonly: true });
    try {
      assert.deepEqual(
        database
          .prepare("SELECT verification_status FROM evidence WHERE run_id = ? ORDER BY local_id")
          .pluck()
          .all("run-colliding-observation"),
        ["verified", "verified"],
      );
    } finally {
      database.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a fixed status matches observations by digest regardless of the model's source wording", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-review-prior-digest-"));
  try {
    const result = await runDelivery({
      databasePath: join(directory, "grom.sqlite"),
      runId: "run-prior-digest",
      priorSubject: priorSubjectFixture(),
      engine: new ScriptedReviewEngine([
        (request) => ({
          ...fixtureReviewOutput(request, [
            fixtureReviewFinding(request, "Outbox row is written after the remote call"),
          ]),
          prior_finding_statuses: [
            {
              fingerprint: priorFingerprint,
              status: "fixed",
              reason: "The transaction now commits the outbox row.",
              evidence: [
                {
                  provenance_class: "local_experiment",
                  claim: "The outbox row is committed in the same transaction.",
                  source: "src/publisher.ts:136-144",
                  content_digest: digestJson({ evidence: fixtureEvidenceId }),
                },
              ],
            },
          ],
        }),
      ]),
    });
    assert.equal(result.verdict, "CHANGES_REQUIRED");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

// The pure evaluation receives a Review only through the public validator: a hand-built object is
// not a trusted validated snapshot and would be rejected downstream.
function evaluationFixture(
  findings: (request: ReviewEngineRequest) => readonly Record<string, unknown>[],
  conclusion: string,
) {
  const plan = planFixtureReviewDelivery({
    runId: "run-evaluate-validated",
    headSha: "b".repeat(40),
    nowMs: 1_000,
    promptContent: JSON.stringify({ task: "Review the exact fixture head." }),
  });
  const { request } = plan;
  const outcome = validateReviewOutput({
    rawOutput: { ...fixtureReviewOutput(request, findings(request)), conclusion },
    request,
    engine: { ...fixtureEngineIdentity, effort: "high" },
    diff: plan.diff,
    knownSecrets: [],
  });
  if (!outcome.ok) throw new Error(`fixture validation failed: ${JSON.stringify(outcome)}`);
  const observation = (digestSeed: string): TrustedEvidenceObservation => ({
    runId: request.runId,
    headSha: request.headSha,
    evidenceId: digestSeed,
    provenanceClass: "repository_observation",
    source: `repo:${request.headSha}:src/publisher.ts`,
    contentDigest: digestJson({ evidence: digestSeed }),
    support: "supports",
    retrievedAtMs: 1,
    verifierId: "grom-repository-tool-broker",
    verifierVersion: "1",
  });
  return {
    validatedReview: outcome.value,
    policy: plan.policy,
    installationId: request.installationId,
    repositoryId: request.repository.id,
    pullRequestNumber: request.pullRequestNumber,
    runId: request.runId,
    headSha: request.headSha,
    knownSecrets: [],
    instructions: [],
    citedObservation: observation(fixtureEvidenceId),
    uncitedObservation: observation("tool:uncited"),
  };
}

test("evaluateValidatedReview yields the verdict of a validated review with no suppression", () => {
  const { citedObservation, uncitedObservation, ...fixture } = evaluationFixture(
    (request) => [fixtureReviewFinding(request, "Outbox row is written after the remote call")],
    "CHANGES_REQUIRED",
  );
  const rejections: { count: number }[] = [];
  const evaluated = evaluateValidatedReview({
    ...fixture,
    evidenceObservations: [citedObservation, uncitedObservation],
    onPolicyCitationRejections: (result) => rejections.push(result),
  });
  assert.equal(evaluated.decision.verdict, "CHANGES_REQUIRED");
  assert.deepEqual(evaluated.decision.reasonCodes, ["required_finding"]);
  assert.equal(evaluated.effectiveExpectedConclusion, "CHANGES_REQUIRED");
  assert.equal(evaluated.citedReview, fixture.validatedReview);
  assert.deepEqual(evaluated.suppressedForPublication, []);
  assert.deepEqual(evaluated.suppressedForStorage, []);
  // Only observations a published carrier cites survive; the callback still reports zero.
  assert.deepEqual(evaluated.evidenceObservations, [citedObservation]);
  assert.deepEqual(rejections, [{ count: 0, codes: [] }]);
});

test("evaluateValidatedReview quarantines a policy finding without an admissible citation", () => {
  const { citedObservation, ...fixture } = evaluationFixture(
    (request) => [
      fixtureReviewFinding(request, "Outbox row is written after the remote call"),
      {
        ...fixtureReviewFinding(request, "Instruction requires a changelog entry"),
        severity: "low",
        actionability: "suggested",
        category: "policy",
      },
    ],
    "CHANGES_REQUIRED",
  );
  const rejections: { count: number; codes: readonly { fingerprint: string; code: string }[] }[] =
    [];
  const evaluated = evaluateValidatedReview({
    ...fixture,
    evidenceObservations: [citedObservation],
    onPolicyCitationRejections: (result) => rejections.push(result),
  });
  assert.deepEqual(
    evaluated.citedReview.review.findings.map(({ title }) => title),
    ["Outbox row is written after the remote call"],
  );
  assert.deepEqual(
    evaluated.suppressedForPublication.map(({ candidate, reason }) => [candidate.title, reason]),
    [["Instruction requires a changelog entry", "policy_citation_missing"]],
  );
  assert.deepEqual(
    evaluated.suppressedForStorage.map(({ candidate, code }) => [candidate.title, code]),
    [["Instruction requires a changelog entry", "policy_citation_missing"]],
  );
  assert.equal(rejections.length, 1);
  assert.equal(rejections[0]?.count, 1);
  assert.equal(rejections[0]?.codes[0]?.code, "policy_citation_missing");
  assert.equal(evaluated.decision.verdict, "CHANGES_REQUIRED");
  assert.equal(evaluated.effectiveExpectedConclusion, "CHANGES_REQUIRED");
});

test("evaluateValidatedReview downgrades incomplete material coverage without throwing", () => {
  const {
    citedObservation,
    uncitedObservation: _unused,
    ...fixture
  } = evaluationFixture(
    (request) => [fixtureReviewFinding(request, "Outbox row is written after the remote call")],
    "CHANGES_REQUIRED",
  );
  const evaluated = evaluateValidatedReview({
    ...fixture,
    evidenceObservations: [citedObservation],
    materialCoverageComplete: false,
  });
  assert.equal(evaluated.decision.verdict, "INSUFFICIENT_EVIDENCE");
  assert.ok(evaluated.decision.reasonCodes.includes("material_coverage_incomplete"));
  assert.equal(evaluated.effectiveExpectedConclusion, "CHANGES_REQUIRED");
  const exhausted = evaluateValidatedReview({
    ...fixture,
    evidenceObservations: [citedObservation],
    analysisCondition: "budget_exhausted",
    runCondition: "complete",
  });
  assert.equal(exhausted.decision.verdict, "INSUFFICIENT_EVIDENCE");
  assert.ok(exhausted.decision.reasonCodes.includes("run_degraded"));
});

test("evaluateValidatedReview runs without any repository store or engine result", () => {
  // Only the validated Review and plain facts: no storage, no GitHub, no engine result object.
  // Evidence this run never observed stays unverified rather than silently verified.
  const {
    citedObservation: _cited,
    uncitedObservation: _uncited,
    ...fixture
  } = evaluationFixture(
    (request) => [fixtureReviewFinding(request, "Outbox row is written after the remote call")],
    "CHANGES_REQUIRED",
  );
  const evaluated = evaluateValidatedReview(fixture);
  assert.equal(evaluated.decision.verdict, "CHANGES_REQUIRED");
  assert.equal(evaluated.decision.findings[0]?.status, "unverified");
  assert.deepEqual(evaluated.evidenceObservations, []);
  assert.equal(new ReviewWorkflowError("invalid_model_output", "x").code, "invalid_model_output");
});

test("review.passes above 4 executes all 6 passes, scales run budget, takes one slot, and merges cleanly", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-review-six-passes-"));
  const runId = "run-six-passes";
  try {
    const passCount = 6;
    const engine = new ScriptedReviewEngine(
      Array.from(
        { length: passCount },
        (_unused, index) => (request: ReviewEngineRequest) =>
          fixtureReviewOutput(request, [
            {
              ...fixtureReviewFinding(request, `Pass ${String(index + 1)} finding`),
              location: { type: "file", path: "src/publisher.ts", line: (index + 1) * 10 },
            },
          ]),
      ),
      [],
      Array.from({ length: passCount }, () => ({
        weightedTokens: 5_000,
        costMicrounits: 20,
      })),
    );
    const admitted: { readonly scope: string; readonly limit: number }[] = [];
    const result = await runDelivery({
      databasePath: join(directory, "grom.sqlite"),
      runId,
      engine,
      passes: passCount,
      modelConcurrency: {
        gate: {
          runScoped: async (request, _signal, task) => {
            admitted.push({ scope: request.scope, limit: request.globalLimit });
            return await task();
          },
        },
        limit: 1,
        scope: "77:200000004",
        scopeLimit: 1,
        workflow: "pull_request_review",
      },
    });
    assert.equal(result.verdict, "CHANGES_REQUIRED");
    assert.equal(engine.invocations.length, passCount);
    assert.deepEqual(engine.invocations, [
      `${runId}:invocation`,
      `${runId}:invocation:pass:2`,
      `${runId}:invocation:pass:3`,
      `${runId}:invocation:pass:4`,
      `${runId}:invocation:pass:5`,
      `${runId}:invocation:pass:6`,
    ]);
    assert.deepEqual(
      engine.passes,
      Array.from({ length: passCount }, (_unused, index) => ({
        number: index + 1,
        of: passCount,
      })),
    );
    assert.deepEqual(admitted, [{ scope: "77:200000004", limit: 1 }]);
    assert.equal(result.engineResult.usage.weightedTokens, 30_000);
    assert.equal(result.engineResult.usage.costMicrounits, 120);
    assert.equal(result.findings.length, passCount);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
