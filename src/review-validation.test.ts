import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  digestJson,
  engineAdapterProtocolVersion,
  executeEngine,
  type ReviewEngineRequest,
  reviewContractVersion,
  reviewSchemaId,
} from "./engines/contract.js";
import { FixtureReviewEngine } from "./engines/fixture-engine.js";
import { findingUnionKey } from "./finding-fingerprint.js";
import {
  expectedReviewConclusion,
  hasMaterialContextGap,
  isTrustedStructurallyValidatedReview,
  mergeStructurallyValidatedReviews,
  type ReviewFindingV5,
  secretFreeReviewOutput,
  type ReviewV5,
  structuralFindingIssueCodes,
  type TrustedDiffIndex,
  validateContextManifest,
  validateReviewOutput,
} from "./review-validation.js";

test("material context gaps use the authoritative changed-file boundary", () => {
  const changedFiles = ["package-lock.json"];
  assert.equal(
    hasMaterialContextGap(
      [
        {
          subject: "package-lock.json",
          material: true,
        },
      ],
      changedFiles,
    ),
    false,
  );
  assert.equal(
    hasMaterialContextGap(
      [
        {
          subject: "closingIssuesReferences",
          material: true,
        },
      ],
      changedFiles,
    ),
    true,
  );
});

async function readJson(path: string): Promise<unknown> {
  return JSON.parse(await readFile(path, "utf8"));
}

const diff: TrustedDiffIndex = {
  changedFiles: ["src/publisher.ts"],
  materialFiles: ["src/publisher.ts"],
  anchors: [
    { path: "src/publisher.ts", side: "RIGHT", line: 42 },
    { path: "src/publisher.ts", side: "LEFT", line: 12 },
  ],
  snapshotFiles: [
    { path: "src/publisher.ts", lineCount: 100 },
    { path: "src/recovery.ts", lineCount: 50 },
  ],
  fullDiffDigest: `sha256:${"7".repeat(64)}`,
};

function requestFor(manifest: unknown): ReviewEngineRequest {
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
    policyHash: `sha256:${"1".repeat(64)}`,
    configurationHash: `sha256:${"2".repeat(64)}`,
    contextManifestDigest: digestJson(manifest),
    contextManifest: manifest as ReviewEngineRequest["contextManifest"],
    prompt: { content: "Review the exact pinned change.", digest: `sha256:${"4".repeat(64)}` },
    snapshot: {
      kind: "read_only_checkout",
      path: "/workspace/read-only/run-review-42",
      reviewArtifacts: {
        path: "/controller/run-review-42.diff",
        digest: diff.fullDiffDigest,
        byteLength: 0,
        inventory: [{ path: "src/publisher.ts", status: "modified", additions: 1, deletions: 0 }],
        inventoryDigest: `sha256:${"8".repeat(64)}`,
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

async function validCase(): Promise<{
  manifest: unknown;
  request: ReviewEngineRequest;
  engine: Awaited<ReturnType<typeof executeEngine>>["engine"];
  review: ReviewV5;
}> {
  const manifest = (await readJson("fixtures/context-manifest.v4/valid/pull-request.json")) as {
    change_inventory: { count: number; content_digest: string };
    sources: Array<{ id: string; content_digest: string }>;
  };
  manifest.change_inventory.count = 1;
  manifest.change_inventory.content_digest = `sha256:${"8".repeat(64)}`;
  const inventorySource = manifest.sources.find(({ id }) => id === "source-inventory");
  const diffSource = manifest.sources.find(({ id }) => id === "source-diff");
  assert.ok(inventorySource);
  assert.ok(diffSource);
  inventorySource.content_digest = manifest.change_inventory.content_digest;
  diffSource.content_digest = diff.fullDiffDigest;
  const request = requestFor(manifest);
  const result = await executeEngine(
    new FixtureReviewEngine(),
    request,
    new AbortController().signal,
    () => 1,
  );
  return {
    manifest,
    request,
    engine: result.engine,
    review: result.rawOutput as ReviewV5,
  };
}

function finding(
  tag: string,
  location: ReviewFindingV5["location"],
  actionability: ReviewFindingV5["actionability"] = "required",
): ReviewFindingV5 {
  return {
    severity: "high",
    actionability,
    category: "reliability",
    title: `Duplicate review on retry (${tag})`,
    body: "A retry creates a duplicate canonical review after the worker restarts, so the pull request receives duplicate GROM reviews.",
    suggestion: "Reconcile the canonical artifact before creating it.",
    location,
    confidence: 0.98,
  };
}

test("valid manifest and review pass parse, schema, and structural validation", async () => {
  const input = await validCase();
  const before = structuredClone(input);
  const manifestOutcome = validateContextManifest({
    request: input.request,
    diff,
  });
  assert.equal(manifestOutcome.ok, true);

  const outcome = validateReviewOutput({
    rawOutput: JSON.stringify(input.review),
    request: input.request,
    engine: input.engine,
    diff,
    knownSecrets: [],
  });
  assert.equal(outcome.ok, true);
  if (outcome.ok) {
    assert.equal(outcome.value.review.schema_version, "review.v5");
    assert.deepEqual(outcome.value.findings, []);
    assert.equal(outcome.value.changedFileCount, diff.changedFiles.length);
    assert.equal(Object.isFrozen(outcome.value.review), true);
  }
  assert.deepEqual(input, before);

  let headReads = 0;
  const statefulRequest = { ...input.request };
  Object.defineProperty(statefulRequest, "headSha", {
    enumerable: true,
    get() {
      headReads += 1;
      return headReads === 1 ? input.request.headSha : "d".repeat(40);
    },
  });
  const stateful = validateReviewOutput({
    rawOutput: input.review,
    request: statefulRequest,
    engine: input.engine,
    diff,
    knownSecrets: [],
  });
  assert.equal(stateful.ok, true);
  assert.equal(headReads, 1);

  const throwing = new Proxy(diff, {
    get() {
      throw new Error("must become a typed validation outcome");
    },
  });
  assert.doesNotThrow(() => {
    const invalid = validateReviewOutput({
      rawOutput: input.review,
      request: input.request,
      engine: input.engine,
      diff: throwing,
      knownSecrets: [],
    });
    assert.equal(invalid.ok, false);
    if (!invalid.ok) assert.equal(invalid.issues[0]?.code, "trusted_context_invalid");
  });
});

test("review conclusion is derived from coverage and finding actionability", async () => {
  const input = await validCase();
  const anchor = { type: "diff", path: "src/publisher.ts", side: "RIGHT", line: 42 } as const;
  const cases: readonly {
    readonly conclusion: ReviewV5["conclusion"];
    readonly coverage: ReviewV5["coverage"]["status"];
    readonly findings: readonly ReviewFindingV5[];
  }[] = [
    { conclusion: "CLEAN", coverage: "complete", findings: [] },
    {
      conclusion: "NO_BLOCKERS",
      coverage: "complete",
      findings: [finding("informational", anchor, "informational")],
    },
    {
      conclusion: "CHANGES_SUGGESTED",
      coverage: "complete",
      findings: [finding("suggested", anchor, "suggested")],
    },
    {
      conclusion: "CHANGES_REQUIRED",
      coverage: "complete",
      findings: [
        finding("suggested-with-required", anchor, "suggested"),
        finding("required", anchor, "required"),
      ],
    },
    {
      conclusion: "INSUFFICIENT_EVIDENCE",
      coverage: "partial",
      findings: [finding("partial-required", anchor, "required")],
    },
  ];

  for (const candidate of cases) {
    const review: ReviewV5 = {
      ...input.review,
      conclusion: candidate.conclusion,
      coverage: { ...input.review.coverage, status: candidate.coverage },
      findings: candidate.findings,
    };
    assert.equal(expectedReviewConclusion(review), candidate.conclusion);
    const outcome = validateReviewOutput({
      rawOutput: review,
      request: input.request,
      engine: input.engine,
      diff,
      knownSecrets: [],
    });
    assert.equal(outcome.ok, true, candidate.conclusion);
  }
});

test("unverified assumptions require insufficient evidence", async () => {
  const input = await validCase();
  const review: ReviewV5 = {
    ...input.review,
    conclusion: "INSUFFICIENT_EVIDENCE",
    unverified_assumptions: [
      { claim: "Runtime behavior is unknown", impact: "Safety is unproven" },
    ],
  };
  assert.equal(expectedReviewConclusion(review), "INSUFFICIENT_EVIDENCE");
  const outcome = validateReviewOutput({
    rawOutput: review,
    request: input.request,
    engine: input.engine,
    diff,
    knownSecrets: [],
  });
  assert.equal(outcome.ok, true);
});

test("a policy finding is downgraded and leaves merge unblocked", async () => {
  const input = await validCase();
  const policyFinding = {
    ...finding("policy", { type: "diff", path: "src/publisher.ts", side: "RIGHT", line: 42 }),
    category: "policy" as const,
  };
  for (const conclusion of ["CHANGES_REQUIRED", "CHANGES_SUGGESTED"] as const) {
    const outcome = validateReviewOutput({
      rawOutput: { ...input.review, conclusion, findings: [policyFinding] },
      request: input.request,
      engine: input.engine,
      diff,
      knownSecrets: [],
    });
    assert.equal(outcome.ok, true);
    if (!outcome.ok) return;
    assert.equal(outcome.value.review.conclusion, "CHANGES_SUGGESTED");
    assert.equal(outcome.value.review.findings[0]?.actionability, "suggested");
  }
});

test("artifact evidence can block only with a cited exact-head code observation", async () => {
  const { request, engine, review } = await validCase();
  const artifact = {
    runId: request.runId,
    headSha: request.headSha,
    evidenceId: "tool:artifact-1",
    provenanceClass: "operator_artifact",
    contentDigest: digestJson("artifact"),
    source: "operator_artifact:artifact-1",
    support: "supports",
    retrievedAtMs: 42,
    verifierId: "grom-repository-tool-broker",
    verifierVersion: "1",
  } as const;
  const code = {
    ...artifact,
    evidenceId: "tool:code-1",
    provenanceClass: "repository_observation",
    contentDigest: digestJson("code"),
    source: "src/publisher.ts",
  } as const;
  const screenshotCitation = {
    // Relabeling the image as code cannot change its observed provenance.
    provenance_class: "repository_observation",
    content_digest: artifact.contentDigest,
    source: artifact.source,
    claim: "The screenshot shows two stacked notices.",
  } as const;
  const codeCitation = {
    ...screenshotCitation,
    content_digest: code.contentDigest,
    source: code.source,
    claim: "Both render branches append the same notice.",
  };
  const candidate = finding("screenshot", {
    type: "diff",
    path: "src/publisher.ts",
    side: "RIGHT",
    line: 42,
  });
  const cases = [
    { evidence: [screenshotCitation], observations: [artifact, code], remainsRequired: false },
    {
      evidence: [{ ...screenshotCitation, exit_status: 0 }],
      observations: [artifact, code],
      remainsRequired: false,
    },
    {
      evidence: [{ ...codeCitation, provenance_class: "operator_artifact" }],
      observations: [{ ...code, support: "unavailable" as const }],
      remainsRequired: false,
    },
    {
      evidence: [screenshotCitation, { ...codeCitation, exit_status: 0 }],
      observations: [artifact, code],
      remainsRequired: false,
    },
    {
      evidence: [screenshotCitation, codeCitation],
      observations: [artifact],
      remainsRequired: false,
    },
    {
      evidence: [screenshotCitation, codeCitation],
      observations: [artifact, { ...code, headSha: "a".repeat(40) }],
      remainsRequired: false,
    },
    {
      evidence: [screenshotCitation, codeCitation],
      observations: [artifact, { ...code, runId: "another-run" }],
      remainsRequired: false,
    },
    {
      evidence: [screenshotCitation, codeCitation],
      observations: [artifact, { ...code, support: "unavailable" as const }],
      remainsRequired: false,
    },
    {
      evidence: [screenshotCitation, codeCitation],
      observations: [artifact, { ...code, source: "repo_changes:inventory" }],
      remainsRequired: false,
    },
    {
      evidence: [screenshotCitation, codeCitation],
      observations: [artifact, code],
      remainsRequired: true,
    },
  ];
  for (const { evidence, observations, remainsRequired } of cases) {
    const result = validateReviewOutput({
      rawOutput: {
        ...review,
        conclusion: "CHANGES_REQUIRED",
        findings: [{ ...candidate, evidence }],
      },
      request,
      engine,
      diff,
      knownSecrets: [],
      evidenceObservations: observations,
    });
    assert.ok(result.ok, JSON.stringify(result));
    assert.equal(
      result.value.review.conclusion,
      remainsRequired ? "CHANGES_REQUIRED" : "CHANGES_SUGGESTED",
    );
    assert.equal(
      result.value.review.findings[0]?.actionability,
      remainsRequired ? "required" : "suggested",
    );
  }
  const suggested = validateReviewOutput({
    rawOutput: {
      ...review,
      conclusion: "CHANGES_SUGGESTED",
      findings: [
        {
          ...candidate,
          actionability: "suggested",
          evidence: [{ ...screenshotCitation, provenance_class: "operator_artifact" }],
        },
      ],
    },
    request,
    engine,
    diff,
    knownSecrets: [],
    evidenceObservations: [artifact],
  });
  assert.equal(suggested.ok, true);
});

test("missing conclusion or actionability fails the review.v5 schema", async () => {
  const input = await validCase();
  const { conclusion: _conclusion, ...withoutConclusion } = input.review;
  const actionabilityFinding = finding("missing-actionability", {
    type: "diff",
    path: "src/publisher.ts",
    side: "RIGHT",
    line: 42,
  });
  const { actionability: _actionability, ...withoutActionability } = actionabilityFinding;

  for (const rawOutput of [
    withoutConclusion,
    {
      ...input.review,
      conclusion: "CHANGES_REQUIRED",
      findings: [withoutActionability],
    },
  ]) {
    const outcome = validateReviewOutput({
      rawOutput,
      request: input.request,
      engine: input.engine,
      diff,
      knownSecrets: [],
    });
    assert.equal(outcome.ok, false);
    if (!outcome.ok) {
      assert.equal(outcome.stage, "schema");
      assert.equal(outcome.issues[0]?.code, "schema_invalid");
    }
  }
});

test("inconsistent conclusion is invalid output", async () => {
  const input = await validCase();
  const anchor = { type: "diff", path: "src/publisher.ts", side: "RIGHT", line: 42 } as const;
  const cases: readonly ReviewV5[] = [
    { ...input.review, conclusion: "NO_BLOCKERS" },
    {
      ...input.review,
      conclusion: "CLEAN",
      findings: [finding("informational-mismatch", anchor, "informational")],
    },
    {
      ...input.review,
      conclusion: "NO_BLOCKERS",
      findings: [finding("suggested-mismatch", anchor, "suggested")],
    },
    {
      ...input.review,
      conclusion: "CHANGES_SUGGESTED",
      findings: [finding("required-mismatch", anchor, "required")],
    },
    {
      ...input.review,
      conclusion: "CLEAN",
      coverage: { ...input.review.coverage, status: "insufficient" },
    },
  ];

  for (const review of cases) {
    const outcome = validateReviewOutput({
      rawOutput: review,
      request: input.request,
      engine: input.engine,
      diff,
      knownSecrets: [],
    });
    assert.equal(outcome.ok, false);
    if (!outcome.ok) {
      assert.equal(outcome.stage, "structural");
      assert.equal(outcome.issues[0]?.code, "conclusion_mismatch");
      assert.equal(outcome.issues[0]?.path, "/conclusion");
    }
  }
});

test("embedded evidence needs no model-owned identifiers to validate", async () => {
  const input = await validCase();
  const anchor = { type: "diff", path: "src/publisher.ts", side: "RIGHT", line: 42 } as const;
  const evidence = {
    provenance_class: "repository_observation",
    claim: "The publisher writes the outbox row before the remote call.",
    source: "repo:src/publisher.ts",
    content_digest: digestJson({ evidence: "tool:call-1" }),
  } as const;
  const review: ReviewV5 = {
    ...input.review,
    conclusion: "CHANGES_REQUIRED",
    checks: [{ name: "Outbox ordering", status: "passed", evidence: [evidence] }],
    // Two otherwise identical findings differ only by position. The coordinator assigns their
    // identifiers so model-supplied IDs cannot collide.
    findings: [
      { ...finding("F", anchor), evidence: [evidence] },
      { ...finding("F", anchor), evidence: [evidence] },
    ],
  };
  const outcome = validateReviewOutput({
    rawOutput: review,
    request: input.request,
    engine: input.engine,
    diff,
    knownSecrets: [],
  });
  assert.equal(outcome.ok, true);
  if (outcome.ok) {
    assert.deepEqual(
      outcome.value.findings.map(({ status }) => status),
      ["structurally_valid", "structurally_valid"],
    );
  }
});

test("parse, schema, and exact identity failures reject the whole review deterministically", async () => {
  const input = await validCase();
  const { overview: _overview, ...withoutOverview } = input.review;
  const deeplyNested = `{"unknown":${"[".repeat(20_000)}null${"]".repeat(20_000)}}`;
  assert.doesNotThrow(() => {
    const outcome = validateReviewOutput({
      rawOutput: deeplyNested,
      request: input.request,
      engine: input.engine,
      diff,
      knownSecrets: [],
    });
    assert.equal(outcome.ok, false);
  });
  const cases: readonly [unknown, string][] = [
    ["{", "parse_invalid"],
    [{ ...input.review, schema_version: "review.v2" }, "schema_invalid"],
    [withoutOverview, "schema_invalid"],
    [
      {
        ...input.review,
        overview: {
          ...input.review.overview,
          files: [{ path: "src/not-changed.ts", role: "Not part of the pull request." }],
        },
      },
      "overview_file_out_of_scope",
    ],
    [{ ...input.review, installation_id: "99999" }, "target_mismatch"],
    [
      { ...input.review, repository: { ...input.review.repository, id: "99999" } },
      "target_mismatch",
    ],
    [{ ...input.review, pull_request: { number: 99 } }, "target_mismatch"],
    [{ ...input.review, run_id: "other-run" }, "target_mismatch"],
    [{ ...input.review, base_sha: "d".repeat(40) }, "target_mismatch"],
    [{ ...input.review, head_sha: "d".repeat(40) }, "target_mismatch"],
    [{ ...input.review, merge_base_sha: "d".repeat(40) }, "target_mismatch"],
    [{ ...input.review, policy_hash: `sha256:${"9".repeat(64)}` }, "policy_mismatch"],
    [{ ...input.review, configuration_hash: `sha256:${"9".repeat(64)}` }, "policy_mismatch"],
    [
      { ...input.review, engine: { ...input.review.engine, model: "other-model" } },
      "engine_mismatch",
    ],
    [{ ...input.review, engine: { ...input.review.engine, effort: "xhigh" } }, "engine_mismatch"],
  ];
  for (const [rawOutput, code] of cases) {
    const outcome = validateReviewOutput({
      rawOutput,
      request: input.request,
      engine: input.engine,
      diff,
      knownSecrets: [],
    });
    assert.equal(outcome.ok, false, code);
    if (!outcome.ok) assert.equal(outcome.issues[0]?.code, code);
  }

  const effortEngine = { ...input.engine, effort: "medium" as const };
  const omittedEffort = validateReviewOutput({
    rawOutput: input.review,
    request: input.request,
    engine: effortEngine,
    diff,
    knownSecrets: [],
  });
  assert.equal(omittedEffort.ok, true);
  const wrongEffort = validateReviewOutput({
    rawOutput: { ...input.review, engine: { ...input.review.engine, effort: "xhigh" } },
    request: input.request,
    engine: effortEngine,
    diff,
    knownSecrets: [],
  });
  assert.equal(wrongEffort.ok, false);
  if (!wrongEffort.ok) assert.equal(wrongEffort.issues[0]?.code, "engine_mismatch");
});

// The schema makes provider optional and supplies no required spelling to the model. The byline no
// longer reads it, so an unfamiliar value must not fail the pass.
test("a report naming a foreign provider is still accepted and never signs the run", async () => {
  const input = await validCase();
  for (const provider of ["claude", "anthropic", "openai"]) {
    const outcome = validateReviewOutput({
      rawOutput: { ...input.review, engine: { ...input.review.engine, provider } },
      request: input.request,
      engine: input.engine,
      diff,
      knownSecrets: [],
    });
    assert.equal(outcome.ok, true, provider);
  }
  const omitted = validateReviewOutput({
    rawOutput: { ...input.review, engine: input.review.engine },
    request: input.request,
    engine: input.engine,
    diff,
    knownSecrets: [],
  });
  assert.equal(omitted.ok, true);
});

test("overview file gates name the offending element", async () => {
  const input = await validCase();
  const cases: readonly [readonly { path: string; role: string }[], string][] = [
    [
      [
        { path: "src/publisher.ts", role: "Publishes the reviewed result." },
        { path: "src/publisher.ts", role: "Repeated entry for the same file." },
      ],
      "overview_file_duplicate",
    ],
    [
      [
        { path: "src/publisher.ts", role: "Publishes the reviewed result." },
        { path: "src/not-changed.ts", role: "Not part of the pull request." },
      ],
      "overview_file_out_of_scope",
    ],
  ];
  for (const [files, code] of cases) {
    const outcome = validateReviewOutput({
      rawOutput: { ...input.review, overview: { ...input.review.overview, files } },
      request: input.request,
      engine: input.engine,
      diff,
      knownSecrets: [],
    });
    assert.equal(outcome.ok, false, code);
    if (!outcome.ok) {
      assert.equal(outcome.stage, "structural");
      assert.deepEqual(outcome.issues, [{ code, path: "/overview/files/1/path" }]);
    }
  }
});

test("manifest references, base authority, and changed-file inventory are fail-closed", async () => {
  const input = await validCase();
  const manifest = structuredClone(input.manifest) as {
    revision: { full_diff_source_id: string };
    policy: { authoritative_base_sha: string };
    change_inventory: { count: number; content_digest: string };
    sources: { id: string; trust: string }[];
    target: { title: string };
  };
  const cases = [
    { ...manifest, revision: { ...manifest.revision, full_diff_source_id: "missing" } },
    { ...manifest, policy: { ...manifest.policy, authoritative_base_sha: "d".repeat(40) } },
    { ...manifest, change_inventory: { ...manifest.change_inventory, count: 0 } },
    {
      ...manifest,
      change_inventory: {
        ...manifest.change_inventory,
        content_digest: `sha256:${"9".repeat(64)}`,
      },
    },
  ];
  for (const candidate of cases) {
    const outcome = validateContextManifest({
      request: {
        ...input.request,
        contextManifest: candidate as ReviewEngineRequest["contextManifest"],
        contextManifestDigest: digestJson(candidate),
      },
      diff,
    });
    assert.equal(outcome.ok, false);
    if (!outcome.ok) assert.equal(outcome.stage, "structural");
  }

  const differentContext = {
    ...manifest,
    target: { ...manifest.target, title: "Different engine context" },
  };
  const mismatch = validateContextManifest({
    request: {
      ...input.request,
      contextManifest: differentContext as ReviewEngineRequest["contextManifest"],
    },
    diff,
  });
  assert.equal(mismatch.ok, false);
  if (!mismatch.ok) assert.equal(mismatch.issues[0]?.code, "context_mismatch");
});

test("one invalid anchor rejects only that candidate and preserves valid findings", async () => {
  const input = await validCase();
  const review: ReviewV5 = {
    ...input.review,
    conclusion: "CHANGES_REQUIRED",
    findings: [
      finding("valid", { type: "diff", path: "src/publisher.ts", side: "RIGHT", line: 42 }),
      finding("valid-left", {
        type: "diff",
        path: "src/publisher.ts",
        side: "LEFT",
        line: 12,
      }),
      finding("invalid", { type: "diff", path: "src/publisher.ts", side: "RIGHT", line: 41 }),
      finding("file", { type: "file", path: "src/recovery.ts", line: 15 }),
      finding("bad-file", { type: "file", path: "src/recovery.ts", line: 51 }),
      finding("intent", { type: "pull_request", field: "intent" }),
    ],
  };
  const outcome = validateReviewOutput({
    rawOutput: review,
    request: input.request,
    engine: input.engine,
    diff,
    knownSecrets: [],
  });
  assert.equal(outcome.ok, true);
  if (outcome.ok) {
    assert.deepEqual(
      outcome.value.findings.map(({ status }) => status),
      [
        "structurally_valid",
        "structurally_valid",
        "rejected",
        "structurally_valid",
        "rejected",
        "structurally_valid",
      ],
    );
    assert.equal(outcome.value.findings[2]?.issues[0]?.code, "diff_anchor_invalid");
    assert.equal(outcome.value.findings[4]?.issues[0]?.code, "file_location_invalid");
  }
});

test("a rejected candidate records every structural code it violated", async () => {
  const input = await validCase();
  const review: ReviewV5 = {
    ...input.review,
    conclusion: "CHANGES_REQUIRED",
    findings: [
      finding("anchor-only", { type: "diff", path: "src/publisher.ts", side: "RIGHT", line: 41 }),
      finding("both", { type: "diff", path: "src/publisher.ts", side: "RIGHT", line: 41 }),
      finding("file-line", { type: "file", path: "src/recovery.ts", line: 51 }),
    ],
  };
  const outcome = validateReviewOutput({
    rawOutput: review,
    request: input.request,
    engine: input.engine,
    diff,
    knownSecrets: [],
  });
  assert.equal(outcome.ok, true);
  if (outcome.ok) {
    assert.deepEqual(
      outcome.value.findings.map(({ issues }) => issues.map(({ code }) => code)),
      [["diff_anchor_invalid"], ["diff_anchor_invalid"], ["file_location_invalid"]],
      "each structural class must stay distinguishable",
    );
    for (const { issues } of outcome.value.findings) {
      for (const { code } of issues) {
        assert.ok(
          (structuralFindingIssueCodes as readonly string[]).includes(code),
          `${code} must belong to the closed structural code set`,
        );
      }
    }
  }
});

test("coordinator owns coverage identity regardless of model digest values", async () => {
  const input = await validCase();
  const {
    context_manifest_digest: _context,
    inventory_digest: _inventory,
    ...coverage
  } = input.review.coverage;
  const candidates = [
    {
      ...input.review,
      coverage: {
        ...coverage,
        context_manifest_digest: `sha256:${"9".repeat(64)}`,
        inventory_digest: `sha256:${"7".repeat(64)}`,
      },
    },
    { ...input.review, coverage },
  ];

  for (const rawOutput of candidates) {
    const outcome = validateReviewOutput({
      rawOutput,
      request: input.request,
      engine: input.engine,
      diff,
      knownSecrets: [],
    });
    assert.equal(outcome.ok, true);
    if (outcome.ok) {
      assert.equal(
        outcome.value.review.coverage.context_manifest_digest,
        input.request.contextManifestDigest,
      );
      assert.equal(
        outcome.value.review.coverage.inventory_digest,
        input.request.snapshot.reviewArtifacts.inventoryDigest,
      );
    }
  }
});

test("coordinator canonicalizes untrusted model evidence digests before schema validation", async () => {
  const input = await validCase();
  const evidence = {
    provenance_class: "inference" as const,
    claim: "The changed branch can publish the same review twice.",
    source: "model analysis",
    content_digest: "not-a-digest",
  };
  const outcome = validateReviewOutput({
    rawOutput: {
      ...input.review,
      checks: [{ name: "Digest carrier", status: "passed", evidence: [evidence] }],
    },
    request: input.request,
    engine: input.engine,
    diff,
    knownSecrets: [],
  });
  assert.equal(outcome.ok, true);
  if (outcome.ok) {
    assert.equal(
      outcome.value.review.checks[0]?.evidence?.[0]?.content_digest,
      digestJson({
        claim: evidence.claim,
        source: evidence.source,
        version: null,
        retrieved_at: null,
        exit_status: null,
      }),
    );
  }
});

test("coordinator preserves canonical evidence digests for trusted verifier matching", async () => {
  const input = await validCase();
  const evidence = {
    provenance_class: "repository_observation" as const,
    claim: "The changed branch reaches the publication path.",
    source: "src/publication.ts",
    content_digest: digestJson("trusted observation"),
  };
  const outcome = validateReviewOutput({
    rawOutput: {
      ...input.review,
      checks: [{ name: "Digest carrier", status: "passed", evidence: [evidence] }],
    },
    request: input.request,
    engine: input.engine,
    diff,
    knownSecrets: [],
  });
  assert.equal(outcome.ok, true);
  if (outcome.ok) {
    assert.equal(
      outcome.value.review.checks[0]?.evidence?.[0]?.content_digest,
      evidence.content_digest,
    );
  }
});

test("output is safe to store only when both raw and parsed forms are free of credentials", () => {
  const secret = "github_pat_1234567890abcdefghijklmnopqrstuvwxyz";
  assert.equal(secretFreeReviewOutput({ summary: "clean" }, []), true);
  assert.equal(secretFreeReviewOutput("not json at all", []), true);
  assert.equal(secretFreeReviewOutput({ summary: `Leaked ${secret}` }, []), false);
  assert.equal(
    secretFreeReviewOutput({ summary: "own token s3cr3t-value" }, ["s3cr3t-value"]),
    false,
  );
  // An escaped credential inside a JSON string becomes visible only after parsing.
  assert.equal(secretFreeReviewOutput(`{"summary":"\\u0067${secret.slice(1)}"}`, []), false);
  // An unusable credential list prevents verification.
  assert.equal(secretFreeReviewOutput({ summary: "clean" }, null as unknown as string[]), false);
});

test("secret exposure rejects before policy or persistence", async () => {
  const input = await validCase();

  const secret = "github_pat_1234567890abcdefghijklmnopqrstuvwxyz";
  const exposed = validateReviewOutput({
    rawOutput: { ...input.review, summary: `Leaked ${secret}` },
    request: input.request,
    engine: input.engine,
    diff,
    knownSecrets: [secret],
  });
  assert.equal(exposed.ok, false);
  if (!exposed.ok) {
    assert.equal(exposed.issues[0]?.code, "secret_exposure");
    assert.equal(JSON.stringify(exposed).includes(secret), false);
  }

  const secretKey = validateReviewOutput({
    rawOutput: { ...input.review, [secret]: "value" },
    request: input.request,
    engine: input.engine,
    diff,
    knownSecrets: [secret],
  });
  assert.equal(secretKey.ok, false);
  assert.equal(JSON.stringify(secretKey).includes(secret), false);

  const shortSecret = "abc1234";
  const shortExposure = validateReviewOutput({
    rawOutput: { ...input.review, summary: `Leaked ${shortSecret}` },
    request: input.request,
    engine: input.engine,
    diff,
    knownSecrets: [shortSecret],
  });
  assert.equal(shortExposure.ok, false);
  assert.equal(JSON.stringify(shortExposure).includes(shortSecret), false);
});

test("supplemental repository omissions cannot invalidate a supplied changed-file diff", async () => {
  const input = await validCase();
  const manifest = structuredClone(input.manifest) as {
    omissions: Array<{ subject: string; reason: string; material: boolean }>;
  };
  manifest.omissions.push({
    subject: "src/publisher.ts",
    reason: "Supplemental dependency context exceeded its byte budget.",
    material: true,
  });
  const request = requestFor(manifest);
  const review: ReviewV5 = {
    ...input.review,
    coverage: {
      ...input.review.coverage,
      status: "complete",
      context_manifest_digest: digestJson(manifest),
    },
  };
  const outcome = validateReviewOutput({
    rawOutput: review,
    request,
    engine: input.engine,
    diff,
    knownSecrets: [],
  });
  assert.equal(outcome.ok, true);
  if (outcome.ok) {
    assert.equal(outcome.value.review.coverage.status, "complete");
  }
});

async function validatedPass(
  input: Awaited<ReturnType<typeof validCase>>,
  review: Partial<ReviewV5>,
) {
  const candidate = { ...input.review, ...review } as ReviewV5;
  const outcome = validateReviewOutput({
    rawOutput: JSON.stringify({
      ...candidate,
      conclusion: expectedReviewConclusion(candidate),
    }),
    request: input.request,
    engine: input.engine,
    diff,
    knownSecrets: [],
  });
  assert.equal(outcome.ok, true, JSON.stringify(outcome));
  assert.ok(outcome.ok);
  return outcome.value;
}

const diffAnchor = { type: "diff", path: "src/publisher.ts", side: "RIGHT", line: 42 } as const;
const fileAnchor = { type: "file", path: "src/recovery.ts", line: 5 } as const;

test("merging passes combines findings and deduplicates by category and code location", async () => {
  const input = await validCase();
  const first = await validatedPass(input, {
    findings: [finding("first pass", diffAnchor)],
    risk: "low",
    summary: "First pass.",
    unverified_assumptions: [],
  });
  const second = await validatedPass(input, {
    findings: [
      finding("same defect worded differently", diffAnchor),
      finding("second pass only", fileAnchor),
    ],
    risk: "high",
    summary: "Second pass.",
    unverified_assumptions: [],
  });

  const merged = mergeStructurallyValidatedReviews([first, second], findingUnionKey, [1, 2]);
  assert.deepEqual(
    merged.review.findings.map(({ title }) => title),
    ["Duplicate review on retry (first pass)", "Duplicate review on retry (second pass only)"],
  );
  assert.equal(merged.findings.length, merged.review.findings.length);
  assert.equal(merged.review.risk, "high");
  assert.equal(merged.review.summary, "[1/2] First pass.\n\n[2/2] Second pass.");
  assert.equal(merged.review.conclusion, "CHANGES_REQUIRED");
  assert.equal(Object.isFrozen(merged.review), true);
  assert.equal(isTrustedStructurallyValidatedReview(merged), true);
  assert.equal(mergeStructurallyValidatedReviews([first], findingUnionKey, [1]), first);
});

test("merging preserves the highest multiplicity reported by any single pass", async () => {
  const input = await validCase();
  const single = await validatedPass(input, {
    findings: [finding("single", diffAnchor)],
    unverified_assumptions: [],
  });
  const pair = await validatedPass(input, {
    findings: [
      finding("first defect on line", diffAnchor),
      finding("second defect on line", diffAnchor),
    ],
    unverified_assumptions: [],
  });

  const merged = mergeStructurallyValidatedReviews([single, pair], findingUnionKey, [1, 2]);
  assert.deepEqual(
    merged.review.findings.map(({ title }) => title),
    [
      "Duplicate review on retry (first defect on line)",
      "Duplicate review on retry (second defect on line)",
    ],
  );
  assert.equal(merged.findings.length, 2);
});

test("equal key multiplicities deduplicate findings across passes", async () => {
  const input = await validCase();
  const left = await validatedPass(input, {
    findings: [finding("defect seen by first pass", diffAnchor)],
    unverified_assumptions: [],
  });
  const right = await validatedPass(input, {
    findings: [finding("another defect of same category at same point", diffAnchor)],
    unverified_assumptions: [],
  });

  // The merge key can collapse distinct claims at the same location. This test fixes the expected
  // behavior at that boundary.
  const merged = mergeStructurallyValidatedReviews([left, right], findingUnionKey, [1, 2]);
  assert.deepEqual(
    merged.review.findings.map(({ title }) => title),
    ["Duplicate review on retry (defect seen by first pass)"],
  );
});

test("diff and file anchors refer to the same location in the new file version", async () => {
  const input = await validCase();
  const viaDiff = await validatedPass(input, {
    findings: [finding("via diff", diffAnchor)],
    unverified_assumptions: [],
  });
  const viaFile = await validatedPass(input, {
    findings: [finding("via file", { type: "file", path: diffAnchor.path, line: diffAnchor.line })],
    unverified_assumptions: [],
  });
  const viaLeft = await validatedPass(input, {
    findings: [finding("via left side", { ...diffAnchor, side: "LEFT" })],
    unverified_assumptions: [],
  });

  assert.deepEqual(
    mergeStructurallyValidatedReviews(
      [viaDiff, viaFile],
      findingUnionKey,
      [1, 2],
    ).review.findings.map(({ title }) => title),
    ["Duplicate review on retry (via diff)"],
  );
  assert.deepEqual(
    mergeStructurallyValidatedReviews(
      [viaFile, viaDiff],
      findingUnionKey,
      [1, 2],
    ).review.findings.map(({ title }) => title),
    ["Duplicate review on retry (via diff)"],
  );
  assert.equal(
    mergeStructurallyValidatedReviews([viaFile, viaLeft], findingUnionKey, [1, 2]).review.findings
      .length,
    2,
  );
});

test("merging keeps a withdrawal reason with the status reported by its own pass", async () => {
  const input = await validCase();
  const fingerprint = digestJson("prior-finding");
  const withdrawn = await validatedPass(input, {
    findings: [],
    unverified_assumptions: [],
    prior_finding_statuses: [{ fingerprint, status: "withdrawn", reason: "Withdrawing: re-read." }],
  });
  const open = await validatedPass(input, {
    findings: [],
    unverified_assumptions: [],
    prior_finding_statuses: [{ fingerprint, status: "still_open" }],
  });

  const merged = mergeStructurallyValidatedReviews([withdrawn, open], findingUnionKey, [1, 2]);
  assert.deepEqual(merged.review.prior_finding_statuses, [{ fingerprint, status: "still_open" }]);
});

test("obligations are matched by obligation_id and coverage is merged into one set", async () => {
  const input = await validCase();
  const complete = await validatedPass(input, {
    findings: [],
    unverified_assumptions: [],
    checks: [{ obligation_id: "obligation-1", name: "Migration is reversible", status: "passed" }],
  });
  const partial = await validatedPass(input, {
    findings: [],
    unverified_assumptions: [],
    checks: [{ obligation_id: "obligation-1", name: "Migration is reversible", status: "failed" }],
    coverage: { ...input.review.coverage, status: "partial" },
  });

  const merged = mergeStructurallyValidatedReviews([complete, partial], findingUnionKey, [1, 2]);
  assert.deepEqual(
    merged.review.checks.map(({ obligation_id }) => obligation_id),
    ["obligation-1"],
  );
  // A successful pass must leave a neighboring failure observable.
  assert.equal(merged.review.checks[0]?.status, "failed");
  assert.equal(merged.review.coverage.status, "partial");
  assert.deepEqual(merged.review.coverage.omitted, partial.review.coverage.omitted);
  assert.deepEqual(merged.review.coverage.reviewed, partial.review.coverage.reviewed);
});

test("the summary of the verdict-setting pass appears first", async () => {
  const input = await validCase();
  const clean = await validatedPass(input, {
    findings: [],
    unverified_assumptions: [],
    summary: "No defects found.",
  });
  const required = await validatedPass(input, {
    findings: [finding("real defect", diffAnchor)],
    unverified_assumptions: [],
    summary: "Changes required.",
  });

  const merged = mergeStructurallyValidatedReviews([clean, required], findingUnionKey, [1, 2]);
  assert.equal(merged.review.conclusion, "CHANGES_REQUIRED");
  assert.equal(merged.review.summary, "[2/2] Changes required.\n\n[1/2] No defects found.");
});

test("matching summaries need no attribution and differing summaries identify their pass", async () => {
  const input = await validCase();
  const same = { findings: [], unverified_assumptions: [], summary: "Same conclusion." };
  const left = await validatedPass(input, same);
  const right = await validatedPass(input, same);
  assert.equal(
    mergeStructurallyValidatedReviews([left, right], findingUnionKey, [1, 2]).review.summary,
    "Same conclusion.",
  );

  const other = await validatedPass(input, {
    findings: [],
    unverified_assumptions: [],
    summary: "Different conclusion.",
  });
  assert.equal(
    mergeStructurallyValidatedReviews([left, other], findingUnionKey, [1, 2]).review.summary,
    "[1/2] Same conclusion.\n\n[2/2] Different conclusion.",
  );
});

test("file roles, assumption impacts, and check names preserve the wording of both passes", async () => {
  const input = await validCase();
  const left = await validatedPass(input, {
    findings: [],
    unverified_assumptions: [{ claim: "Same assumption.", impact: "Impact from first pass." }],
    checks: [{ obligation_id: "obligation-1", name: "First check name", status: "passed" }],
    overview: {
      purpose: "Single goal.",
      changes: [],
      files: [{ path: "src/publisher.ts", role: "Role per first pass." }],
    },
  });
  const right = await validatedPass(input, {
    findings: [],
    unverified_assumptions: [{ claim: "Same assumption.", impact: "Impact from second pass." }],
    checks: [{ obligation_id: "obligation-1", name: "Second check name", status: "failed" }],
    overview: {
      purpose: "Single goal.",
      changes: [],
      files: [{ path: "src/publisher.ts", role: "Role per second pass." }],
    },
  });

  const merged = mergeStructurallyValidatedReviews([left, right], findingUnionKey, [1, 2]);
  const [file] = merged.review.overview.files;
  assert.equal(file?.role, "[1/2] Role per first pass.\n\n[2/2] Role per second pass.");
  const [assumption] = merged.review.unverified_assumptions;
  assert.equal(
    assumption?.impact,
    "[1/2] Impact from first pass.\n\n[2/2] Impact from second pass.",
  );
  const [check] = merged.review.checks;
  assert.equal(check?.status, "failed");
  assert.equal(check?.name, "[1/2] First check name\n\n[2/2] Second check name");
});

test("each reader question is preserved with its pass attribution", async () => {
  const input = await validCase();
  const shared = { area: "Settlement", reason: "Does the settlement match the wire amount?" };
  const left = await validatedPass(input, {
    findings: [],
    unverified_assumptions: [],
    human_review_needs: [shared, { area: "Quarantine", reason: "Is the withdrawal idempotent?" }],
  });
  const right = await validatedPass(input, {
    findings: [],
    unverified_assumptions: [],
    human_review_needs: [
      shared,
      { area: "Withdrawal policy", reason: "Quarantine only, without re-triggering withdrawal?" },
    ],
  });

  const merged = mergeStructurallyValidatedReviews([left, right], findingUnionKey, [1, 2]);
  assert.deepEqual(merged.review.human_review_needs, [
    { area: "[1/2] Settlement", reason: shared.reason },
    { area: "[1/2] Quarantine", reason: "Is the withdrawal idempotent?" },
    {
      area: "[2/2] Withdrawal policy",
      reason: "Quarantine only, without re-triggering withdrawal?",
    },
  ]);
});

test("identical reader questions are rendered without pass attribution", async () => {
  const input = await validCase();
  const same = {
    findings: [],
    unverified_assumptions: [],
    human_review_needs: [{ area: "Settlement", reason: "Wire amount?" }],
  };
  const merged = mergeStructurallyValidatedReviews(
    [await validatedPass(input, same), await validatedPass(input, same)],
    findingUnionKey,
    [1, 2],
  );
  assert.deepEqual(merged.review.human_review_needs, same.human_review_needs);
});

test("the main changes list comes only from the first pass and is omitted if that pass is absent", async () => {
  const input = await validCase();
  const overview = (changes: string[]) => ({ ...input.review.overview, changes });
  const lead = await validatedPass(input, {
    findings: [],
    unverified_assumptions: [],
    overview: overview(["Change described by the first pass."]),
  });
  const second = await validatedPass(input, {
    findings: [],
    unverified_assumptions: [],
    overview: overview(["Change the second pass wrote despite the instruction."]),
  });

  assert.deepEqual(
    mergeStructurallyValidatedReviews([lead, second], findingUnionKey, [1, 2]).review.overview
      .changes,
    ["Change described by the first pass."],
  );
  assert.equal(mergeStructurallyValidatedReviews([lead], findingUnionKey, [1]), lead);
  const alone = mergeStructurallyValidatedReviews([second], findingUnionKey, [2]);
  assert.deepEqual(alone.review.overview.changes, []);
  assert.equal(alone.review.overview.purpose, second.review.overview.purpose);
  assert.equal(isTrustedStructurallyValidatedReview(alone), true);
  assert.deepEqual(
    mergeStructurallyValidatedReviews([second, second], findingUnionKey, [2, 3]).review.overview
      .changes,
    [],
  );
});

test("differing overview purposes retain their own wording", async () => {
  const input = await validCase();
  const left = await validatedPass(input, { findings: [], unverified_assumptions: [] });
  const right = await validatedPass(input, {
    findings: [],
    unverified_assumptions: [],
    overview: { purpose: "Different goal of this PR.", changes: [], files: [] },
  });

  const merged = mergeStructurallyValidatedReviews([left, right], findingUnionKey, [1, 2]);
  assert.match(merged.review.overview.purpose, /^\[1\/2\] /u);
  assert.match(merged.review.overview.purpose, /\n\n\[2\/2\] Different goal of this PR\.$/u);
});

test("a repeated summary appears once even when a third pass differs", async () => {
  const input = await validCase();
  const same = { findings: [], unverified_assumptions: [], summary: "Same conclusion." };
  const left = await validatedPass(input, same);
  const right = await validatedPass(input, same);
  const other = await validatedPass(input, {
    findings: [],
    unverified_assumptions: [],
    summary: "Different conclusion.",
  });

  assert.equal(
    mergeStructurallyValidatedReviews([left, right, other], findingUnionKey, [1, 2, 3]).review
      .summary,
    "[1/3] Same conclusion.\n\n[3/3] Different conclusion.",
  );
});

test("merging rejects mismatched inputs and identities", async () => {
  const input = await validCase();
  const pass = await validatedPass(input, { findings: [], unverified_assumptions: [] });
  assert.throws(
    () =>
      mergeStructurallyValidatedReviews(
        [pass, structuredClone(pass) as typeof pass],
        findingUnionKey,
        [1, 2],
      ),
    /trusted validation output/u,
  );
  const other = await validatedPass(input, {
    findings: [],
    unverified_assumptions: [{ claim: "Unverified", impact: "Coverage is incomplete" }],
  });
  assert.equal(other.review.conclusion, "INSUFFICIENT_EVIDENCE");
  const merged = mergeStructurallyValidatedReviews([pass, other], findingUnionKey, [1, 2]);
  assert.equal(merged.review.conclusion, "INSUFFICIENT_EVIDENCE");
  assert.deepEqual(merged.review.unverified_assumptions, other.review.unverified_assumptions);
});
