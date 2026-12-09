import { readFileSync } from "node:fs";
import {
  type EngineEffort,
  digestJson,
  engineAdapterProtocolVersion,
  type ReviewEngineRequest,
  reviewContractVersion,
  reviewSchemaId,
} from "./engines/contract.js";
import {
  computeReviewVerdict,
  digestReviewPolicy,
  type ResolvedReviewPolicy,
  type ReviewDecision,
  type ReviewDecisionFacts,
  reviewCategories,
  reviewSeverities,
  type TrustedEvidenceObservation,
} from "./review-policy.js";
import {
  type ReviewEvidenceV5,
  type ReviewFindingV5,
  type ReviewV5,
  type StructurallyValidatedReview,
  type TrustedDiffIndex,
  validateReviewOutput,
} from "./review-validation.js";

export const testDigest = (character: string): string => `sha256:${character.repeat(64)}`;

export function testEvidence(
  tag: string,
  provenanceClass: ReviewEvidenceV5["provenance_class"] = "repository_observation",
): ReviewEvidenceV5 {
  return {
    provenance_class: provenanceClass,
    claim: `Evidence claim ${tag}`,
    source: `source:${tag}`,
    content_digest: digestJson({ id: tag }),
  };
}

export function testFinding(
  tag: string,
  location: ReviewFindingV5["location"],
  evidence: readonly ReviewEvidenceV5[],
  title = `Finding ${tag}`,
): ReviewFindingV5 {
  return {
    severity: "high",
    actionability: "required",
    category: "reliability",
    title,
    body: `Claim ${tag}. Failure ${tag}. Impact ${tag}.`,
    suggestion: `Fix ${tag}`,
    location,
    confidence: 0.98,
    ...(evidence.length === 0 ? {} : { evidence }),
  };
}

export function testReviewPolicy(): ResolvedReviewPolicy {
  const value: Omit<ResolvedReviewPolicy, "policyHash"> = {
    configurationHash: testDigest("4"),
    rules: reviewCategories.flatMap((category) =>
      reviewSeverities.map((severity) => ({
        category,
        severity,
        disposition: "advisory" as const,
        evidenceAnyOf: ["repository_observation", "reproduced_test", "security_advisory"],
        minVerified: 1,
        onUnverified: "ignore" as const,
      })),
    ),
  };
  return { ...value, policyHash: digestReviewPolicy(value) };
}

interface TestReviewCaseOptions {
  readonly runId?: string;
  readonly pullRequestNumber?: number;
  readonly headSha?: string;
  readonly policy?: ResolvedReviewPolicy;
  readonly evidence?: readonly ReviewEvidenceV5[];
  readonly findings?: readonly ReviewFindingV5[];
  readonly invalidFindingIds?: readonly string[];
  readonly observedEvidenceIds?: readonly string[];
  readonly materialCoverageComplete?: boolean;
  readonly runCondition?: ReviewDecisionFacts["runCondition"];
  readonly summary?: string;
  readonly risk?: ReviewV5["risk"];
  readonly assumptions?: readonly { readonly claim: string; readonly impact: string }[];
  readonly humanReviewNeeds?: readonly { readonly area: string; readonly reason: string }[];
  readonly checks?: ReviewV5["checks"];
  readonly obligationIds?: readonly string[];
  readonly modelEffort?: EngineEffort;
  readonly priorFindingStatuses?: ReviewV5["prior_finding_statuses"];
}

export interface TestReviewCase {
  readonly policy: ResolvedReviewPolicy;
  readonly validatedReview: StructurallyValidatedReview;
  readonly decision: ReviewDecision;
  readonly observations: readonly TrustedEvidenceObservation[];
}

export function testContextManifest(input: {
  readonly runId: string;
  readonly pullRequestNumber?: number;
  readonly headSha: string;
  readonly policyHash: string;
  readonly configurationHash: string;
  readonly inventoryDigest: string;
  readonly fullDiffDigest: string;
}) {
  const manifest = structuredClone(
    JSON.parse(readFileSync("fixtures/context-manifest.v4/valid/pull-request.json", "utf8")),
  ) as {
    run_id: string;
    target: { number: number };
    revision: { head_sha: string };
    policy: { policy_hash: string; configuration_hash: string };
    change_inventory: { count: number; content_digest: string };
    sources: Array<{ id: string; content_digest: string }>;
  };
  manifest.run_id = input.runId;
  manifest.target.number = input.pullRequestNumber ?? 42;
  manifest.revision.head_sha = input.headSha;
  manifest.policy.policy_hash = input.policyHash;
  manifest.policy.configuration_hash = input.configurationHash;
  manifest.change_inventory.count = 1;
  manifest.change_inventory.content_digest = input.inventoryDigest;
  const inventorySource = manifest.sources.find(({ id }) => id === "source-inventory");
  const diffSource = manifest.sources.find(({ id }) => id === "source-diff");
  if (inventorySource === undefined || diffSource === undefined) {
    throw new Error("test context manifest sources are incomplete");
  }
  inventorySource.content_digest = input.inventoryDigest;
  diffSource.content_digest = input.fullDiffDigest;
  return manifest;
}

export function createTestReviewCase(options: TestReviewCaseOptions = {}): TestReviewCase {
  const runId = options.runId ?? "run-review-42";
  const policy = options.policy ?? testReviewPolicy();
  const evidence = options.evidence ?? [];
  const findings = options.findings ?? [];
  const invalidFindingIds = new Set(options.invalidFindingIds ?? []);
  const manifest = testContextManifest({
    runId,
    ...(options.pullRequestNumber === undefined
      ? {}
      : { pullRequestNumber: options.pullRequestNumber }),
    headSha: options.headSha ?? "b".repeat(40),
    policyHash: policy.policyHash,
    configurationHash: policy.configurationHash,
    inventoryDigest: testDigest("8"),
    fullDiffDigest: testDigest("7"),
  });
  const contextManifestDigest = digestJson(manifest);
  const coverageStatus = options.materialCoverageComplete === false ? "insufficient" : "complete";
  const conclusion =
    coverageStatus !== "complete"
      ? "INSUFFICIENT_EVIDENCE"
      : findings.some(({ actionability }) => actionability === "required")
        ? "CHANGES_REQUIRED"
        : findings.some(({ actionability }) => actionability === "suggested")
          ? "CHANGES_SUGGESTED"
          : findings.length > 0
            ? "NO_BLOCKERS"
            : "CLEAN";
  const review: ReviewV5 = {
    schema_version: "review.v5",
    installation_id: "10001",
    repository: { id: "20002", owner: "acme", name: "service" },
    pull_request: { number: options.pullRequestNumber ?? 42 },
    run_id: runId,
    merge_base_sha: "c".repeat(40),
    base_sha: "a".repeat(40),
    head_sha: options.headSha ?? "b".repeat(40),
    policy_hash: policy.policyHash,
    configuration_hash: policy.configurationHash,
    engine: {
      adapter: "fixture",
      adapter_version: "1.0.0",
      model: "deterministic-fixture",
      credential_mode: "none",
      ...(options.modelEffort === undefined ? {} : { effort: options.modelEffort }),
    },
    conclusion,
    overview: {
      purpose: "Publish deterministic review behavior.",
      changes: ["Exercise the shared review renderer."],
      files: [{ path: "src/publisher.ts", role: "Publishes the reviewed result." }],
    },
    summary: options.summary ?? "Deterministic renderer fixture",
    risk: options.risk ?? (findings.length > 0 ? "high" : "none"),
    coverage: {
      status: coverageStatus,
      context_manifest_digest: contextManifestDigest,
      inventory_digest: testDigest("8"),
      reviewed: { count: 1, digest: digestJson(["src/publisher.ts"]) },
      omitted: { count: 0, digest: digestJson([]) },
    },
    checks: options.checks ?? [],
    unverified_assumptions: options.assumptions ?? [],
    human_review_needs: options.humanReviewNeeds ?? [],
    ...(options.priorFindingStatuses === undefined
      ? {}
      : { prior_finding_statuses: options.priorFindingStatuses }),
    findings,
  };
  const request: ReviewEngineRequest = {
    protocolVersion: engineAdapterProtocolVersion,
    workflow: "pull_request_review",
    outputContractVersion: reviewContractVersion,
    outputSchemaId: reviewSchemaId,
    invocationId: "invocation-1",
    runId: review.run_id,
    attemptId: "attempt-1",
    attemptNumber: 1,
    idempotencyKey: `review:10001:20002:${String(review.pull_request.number)}:bbbb`,
    installationId: review.installation_id,
    repository: review.repository,
    pullRequestNumber: review.pull_request.number,
    baseSha: review.base_sha,
    headSha: review.head_sha,
    mergeBaseSha: review.merge_base_sha,
    policyHash: review.policy_hash,
    configurationHash: review.configuration_hash,
    contextManifestDigest,
    contextManifest: manifest as ReviewEngineRequest["contextManifest"],
    prompt: { content: "Review exact head.", digest: testDigest("6") },
    snapshot: {
      kind: "read_only_checkout",
      path: `/workspace/read-only/${runId}`,
      reviewArtifacts: {
        path: `/controller/${runId}.diff`,
        digest: testDigest("7"),
        byteLength: 0,
        inventory: [{ path: "src/publisher.ts", status: "modified", additions: 1, deletions: 0 }],
        inventoryDigest: testDigest("8"),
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
  // Put the finding tag in the fixture body (Claim <tag>. ...) so tests can override the title
  // independently.
  const findingTag = (finding: ReviewFindingV5): string =>
    finding.body.replace(/^Claim /u, "").split(".")[0] ?? "";
  const anchors = findings.flatMap((finding) =>
    finding.location.type === "diff" && !invalidFindingIds.has(findingTag(finding))
      ? [finding.location]
      : [],
  );
  const diff: TrustedDiffIndex = {
    changedFiles: ["src/publisher.ts"],
    materialFiles: ["src/publisher.ts"],
    anchors,
    snapshotFiles: [
      { path: "src/publisher.ts", lineCount: 200 },
      { path: "src/recovery.ts", lineCount: 200 },
    ],
    fullDiffDigest: testDigest("7"),
  };
  const validation = validateReviewOutput({
    rawOutput: review,
    request,
    engine: {
      adapterId: "fixture",
      adapterVersion: "1.0.0",
      model: "deterministic-fixture",
      credentialMode: "none",
      quotaVisibility: "not_applicable",
      ...(options.modelEffort === undefined ? {} : { effort: options.modelEffort }),
    },
    diff,
    knownSecrets: [],
  });
  if (!validation.ok)
    throw new Error(`test review validation failed: ${JSON.stringify(validation)}`);
  const observed = new Set(
    (options.observedEvidenceIds ?? evidence.map(({ source }) => source)).map((tag) =>
      tag.startsWith("source:") ? tag : `source:${tag}`,
    ),
  );
  const observations = evidence
    .filter(({ source }) => observed.has(source))
    .map(
      (item): TrustedEvidenceObservation => ({
        runId: review.run_id,
        headSha: review.head_sha,
        evidenceId: item.source,
        provenanceClass: item.provenance_class,
        source: item.source,
        contentDigest: item.content_digest,
        support: "supports",
        retrievedAtMs: 1,
        verifierId: "fixture-verifier",
        verifierVersion: "1.0.0",
      }),
    );
  const decision = computeReviewVerdict({
    validatedReview: validation.value,
    observations,
    policy,
    facts: {
      runId: review.run_id,
      headSha: review.head_sha,
      policyHash: policy.policyHash,
      configurationHash: policy.configurationHash,
      runCondition: options.runCondition ?? "complete",
      materialCoverageComplete: options.materialCoverageComplete ?? true,
      ...(options.obligationIds === undefined ? {} : { obligationIds: options.obligationIds }),
    },
  });
  return { policy, validatedReview: validation.value, decision, observations };
}
