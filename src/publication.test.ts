import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { FakeGitHubPublicationTransport } from "./publication.test-helper.js";
import {
  assertPublicationMutationAllowed,
  type GitHubPublicationTransport,
  type PublicationAuthority,
  type PublicationObservationFailure,
  PublicationTransportError,
  TrustedPublicationWorker,
} from "./publication.js";
import { createReviewPublicationPlan } from "./review-renderer.js";
import type { ReviewFindingV5 } from "./review-validation.js";
import {
  createTestReviewCase,
  type TestReviewCase,
  testDigest,
  testEvidence,
  testFinding,
  testReviewPolicy,
} from "./review-workflow.test-helper.js";
import { applyMigrations } from "./storage/migrations.js";
import {
  type ClaimedPublicationOutbox,
  type CoordinatorRepository,
  type PublicationAuthorityObservation,
  type RejectPublicationOutbox,
  TransitionConflictError,
} from "./storage/repository.js";
import { openCoordinatorRepository } from "./storage/sqlite-repository.js";

const resultDigest = testDigest("8");

function createDatabasePath(): { readonly path: string; close(): void } {
  const directory = mkdtempSync(join(tmpdir(), "grom-publication-"));
  return {
    path: join(directory, "grom.sqlite"),
    close: () => rmSync(directory, { recursive: true, force: true }),
  };
}

function insertValidatingRun(
  path: string,
  reviewCase: TestReviewCase,
  maxAttempts = 3,
  maxRetryBackoffMs = 1_000,
): void {
  const review = reviewCase.validatedReview.review;
  const database = new Database(path);
  database.pragma("foreign_keys = ON");
  applyMigrations(database);
  database
    .prepare(
      `INSERT INTO deliveries (
        id, github_delivery_id, installation_id, repository_id, event_name, action,
        subject_type, subject_number, payload_json, payload_digest,
        admission_state, disposition, policy_hash, received_at_ms
      ) VALUES (?, ?, ?, ?, 'pull_request', 'synchronize', 'pull_request', ?, '{}', ?,
        'decided', 'admitted', ?, 1)`,
    )
    .run(
      `${review.run_id}:delivery`,
      `${review.run_id}:github-delivery`,
      review.installation_id,
      review.repository.id,
      review.pull_request.number,
      testDigest("9"),
      review.policy_hash,
    );
  database
    .prepare(
      `INSERT INTO runs (
        id, delivery_id, workflow, installation_id, repository_id,
        subject_type, subject_number, state, state_version, max_attempts,
        max_retry_backoff_ms, base_sha, head_sha, merge_base_sha,
        policy_hash, configuration_hash, idempotency_key, budgets_json,
        context_manifest_digest, result_digest, available_at_ms,
        created_at_ms, updated_at_ms
      ) VALUES (?, ?, 'pull_request_review', ?, ?, 'pull_request', ?, 'validating', 3,
        ?, ?, ?, ?, ?, ?, ?, ?, '{}', ?, ?, 1, 1, 1)`,
    )
    .run(
      review.run_id,
      `${review.run_id}:delivery`,
      review.installation_id,
      review.repository.id,
      review.pull_request.number,
      maxAttempts,
      maxRetryBackoffMs,
      review.base_sha,
      review.head_sha,
      review.merge_base_sha,
      review.policy_hash,
      review.configuration_hash,
      `${review.run_id}:idempotency`,
      review.coverage.context_manifest_digest,
      resultDigest,
    );
  database.close();
}

function exactObservation(claim: ClaimedPublicationOutbox): PublicationAuthorityObservation {
  return {
    installationId: claim.installationId,
    repositoryId: claim.repositoryId,
    subjectNumber: claim.subjectNumber,
    baseSha: claim.baseSha,
    headSha: claim.headSha,
    mergeBaseSha: claim.mergeBaseSha,
    policyHash: claim.policyHash,
    configurationHash: claim.configurationHash,
    targetEligible: true,
    canDismissOwnReview: true,
  };
}

function inlineArtifacts(claim: ClaimedPublicationOutbox) {
  if (claim.kind !== "review") return undefined;
  const review = claim.payload.review as Record<string, unknown>;
  const comments = review.inlineComments as Array<Record<string, unknown>>;
  return comments.map((comment) => ({
    findingId: String(comment.findingId),
    remoteCommentId: `remote-inline:${String(comment.findingId)}`,
  }));
}

class FixtureAuthority implements PublicationAuthority {
  readonly #modify: (value: PublicationAuthorityObservation) => PublicationAuthorityObservation;

  constructor(
    modify: (value: PublicationAuthorityObservation) => PublicationAuthorityObservation = (value) =>
      value,
  ) {
    this.#modify = modify;
  }

  async observe(claim: ClaimedPublicationOutbox): Promise<PublicationAuthorityObservation> {
    return this.#modify(exactObservation(claim));
  }
}

function publicationPlan(
  reviewCase: TestReviewCase,
  priorSubject?: Parameters<typeof createReviewPublicationPlan>[0]["presentation"]["priorSubject"],
) {
  const outcome = createReviewPublicationPlan({
    validatedReview: reviewCase.validatedReview,
    decision: reviewCase.decision,
    policy: reviewCase.policy,
    presentation: {
      language: "en",
      visualStyle: "restrained",
      openedDocuments: [],
      linkedIssue: null,
      ...(priorSubject === undefined ? {} : { priorSubject }),
    },
  });
  assert.equal(outcome.ok, true);
  if (!outcome.ok) throw new Error("expected publication plan");
  return outcome.value;
}

function commitPlan(
  repository: CoordinatorRepository,
  reviewCase: TestReviewCase,
  atMs = 10,
  suppressedFindings: readonly ReviewFindingV5[] = [],
  plan = publicationPlan(reviewCase),
): void {
  const review = reviewCase.validatedReview.review;
  repository.commitReviewPublication({
    eventId: `${review.run_id}:publishing`,
    runId: review.run_id,
    expectedVersion: 3,
    resultDigest,
    observation: {
      baseSha: review.base_sha,
      headSha: review.head_sha,
      mergeBaseSha: review.merge_base_sha,
      policyHash: review.policy_hash,
      targetEligible: true,
    },
    validatedReview: reviewCase.validatedReview,
    decision: reviewCase.decision,
    plan,
    reviewPublicationId: `${review.run_id}:publication:review`,
    checkPublicationId: `${review.run_id}:publication:check`,
    reviewOutboxId: `${review.run_id}:outbox:review`,
    checkOutboxId: `${review.run_id}:outbox:check`,
    suppressedFindings: suppressedFindings.map((candidate) => ({
      candidate,
      code: "policy_citation_missing" as const,
      evidence: [],
    })),
    atMs,
  });
}

function blockingCase(
  runId = "run-review-42",
  summary?: string,
  policy = testReviewPolicy(),
): TestReviewCase {
  const item = testEvidence(`${runId}:evidence`);
  return createTestReviewCase({
    runId,
    policy,
    ...(summary === undefined ? {} : { summary }),
    evidence: [item],
    findings: [
      testFinding(
        `${runId}:finding`,
        { type: "diff", path: "src/publisher.ts", side: "RIGHT", line: 42 },
        [item],
      ),
    ],
  });
}

function lifecycleCase(runId: string, headSha: string, finding: boolean): TestReviewCase {
  const item = testEvidence(`${runId}:evidence`);
  return createTestReviewCase({
    runId,
    headSha,
    evidence: finding ? [item] : [],
    findings: finding
      ? [
          testFinding(
            "stable-finding",
            { type: "diff", path: "src/publisher.ts", side: "RIGHT", line: 42 },
            [item],
          ),
        ]
      : [],
  });
}

function worker(
  repository: CoordinatorRepository,
  authority: PublicationAuthority,
  transport: GitHubPublicationTransport,
  observationFailures?: PublicationObservationFailure[],
): TrustedPublicationWorker {
  return new TrustedPublicationWorker(repository, authority, transport, {
    leaseOwner: "publisher-1",
    leaseDurationMs: 10,
    retryBackoffMs: 5,
    now: () => 0,
    ...(observationFailures === undefined
      ? {}
      : { onObservationFailure: (failure) => observationFailures.push(failure) }),
  });
}

test("review publication records the structural code of every rejected candidate", async () => {
  const fixture = createDatabasePath();
  const item = testEvidence("run-structural:evidence");
  const reviewCase = createTestReviewCase({
    runId: "run-structural",
    evidence: [item],
    findings: [
      testFinding("kept", { type: "diff", path: "src/publisher.ts", side: "RIGHT", line: 42 }, [
        item,
      ]),
      testFinding(
        "off-anchor",
        { type: "diff", path: "src/publisher.ts", side: "RIGHT", line: 43 },
        [item],
      ),
    ],
    invalidFindingIds: ["off-anchor"],
  });
  insertValidatingRun(fixture.path, reviewCase);
  const repository = await openCoordinatorRepository(fixture.path);
  commitPlan(repository, reviewCase);

  const observer = new Database(fixture.path, { readonly: true });
  assert.deepEqual(
    observer
      .prepare(
        `SELECT f.local_id AS localId, i.code AS code, i.path AS path
          FROM finding_structural_issues i JOIN findings f ON f.run_id = i.run_id AND f.id = i.finding_id
          ORDER BY f.local_id, i.code`,
      )
      .all(),
    [{ localId: "f-2", code: "diff_anchor_invalid", path: "/findings/1/location" }],
    "a rejected candidate must name which structural rule it violated",
  );
  observer.close();
  await repository.close();
  fixture.close();
});

test("a suppression target carries the claim, category and anchor of its published finding", async () => {
  const fixture = createDatabasePath();
  const reviewCase = blockingCase("run-target");
  insertValidatingRun(fixture.path, reviewCase);
  const repository = await openCoordinatorRepository(fixture.path);
  commitPlan(repository, reviewCase);
  const publisher = worker(
    repository,
    new FixtureAuthority(),
    new FakeGitHubPublicationTransport(),
  );
  assert.equal(await publisher.publishNext(11), true);
  assert.equal(await publisher.publishNext(12), true);

  const targets = repository.listReviewFeedbackTargets({
    installationId: "10001",
    repositoryId: "20002",
    subjectNumber: 42,
  });
  assert.equal(targets.length, 1);
  assert.equal(
    targets[0]?.claim,
    "Claim run-target:finding. Failure run-target:finding. Impact run-target:finding.",
  );
  assert.equal(targets[0]?.category, "reliability");
  assert.deepEqual(JSON.parse(targets[0]?.locationJson ?? "null"), {
    type: "diff",
    path: "src/publisher.ts",
    side: "RIGHT",
    line: 42,
  });
  await repository.close();
  fixture.close();
});

test("one inline comment yields exactly one suppression target across earlier runs", async () => {
  const fixture = createDatabasePath();
  const shared = (runId: string): TestReviewCase => {
    const item = testEvidence(`${runId}:evidence`);
    return createTestReviewCase({
      runId,
      evidence: [item],
      findings: [
        testFinding(
          "shared-finding",
          { type: "diff", path: "src/publisher.ts", side: "RIGHT", line: 42 },
          [item],
        ),
      ],
    });
  };
  const first = shared("run-shared-1");
  insertValidatingRun(fixture.path, first);
  const repository = await openCoordinatorRepository(fixture.path);
  commitPlan(repository, first);
  const publisher = worker(
    repository,
    new FixtureAuthority(),
    new FakeGitHubPublicationTransport(),
  );
  assert.equal(await publisher.publishNext(11), true);
  assert.equal(await publisher.publishNext(12), true);

  const targets = repository.listReviewFeedbackTargets({
    installationId: "10001",
    repositoryId: "20002",
    subjectNumber: 42,
  });
  assert.equal(
    new Set(targets.map(({ remoteCommentId }) => remoteCommentId)).size,
    targets.length,
    "one reaction authorizes one claim, so a comment must never expand into several targets",
  );
  await repository.close();
  fixture.close();
});

test("feedback target storage returns every published finding without a count cap", async () => {
  const fixture = createDatabasePath();
  const item = testEvidence("run-many-targets:evidence");
  const reviewCase = createTestReviewCase({
    runId: "run-many-targets",
    evidence: [item],
    findings: Array.from({ length: 65 }, (_, index) =>
      testFinding(
        `finding-${String(index)}`,
        { type: "diff", path: "src/publisher.ts", side: "RIGHT", line: 42 },
        [item],
      ),
    ),
  });
  insertValidatingRun(fixture.path, reviewCase);
  const repository = await openCoordinatorRepository(fixture.path);
  commitPlan(repository, reviewCase);
  const publisher = worker(
    repository,
    new FixtureAuthority(),
    new FakeGitHubPublicationTransport(),
  );
  assert.equal(await publisher.publishNext(11), true);
  assert.equal(await publisher.publishNext(12), true);

  const targets = repository.listReviewFeedbackTargets({
    installationId: "10001",
    repositoryId: "20002",
    subjectNumber: 42,
  });
  assert.equal(targets.length, 65);

  await repository.close();
  fixture.close();
});

test("a structurally valid candidate records no structural issue", async () => {
  const fixture = createDatabasePath();
  const reviewCase = blockingCase("run-clean");
  insertValidatingRun(fixture.path, reviewCase);
  const repository = await openCoordinatorRepository(fixture.path);
  commitPlan(repository, reviewCase);

  const observer = new Database(fixture.path, { readonly: true });
  assert.equal(observer.prepare("SELECT COUNT(*) FROM finding_structural_issues").pluck().get(), 0);
  observer.close();
  await repository.close();
  fixture.close();
});

test("atomic publication commit reaches one Review and Check Run without duplicates", async () => {
  const fixture = createDatabasePath();
  const reviewCase = blockingCase();
  insertValidatingRun(fixture.path, reviewCase);
  const repository = await openCoordinatorRepository(fixture.path);
  commitPlan(repository, reviewCase);
  const before = new Database(fixture.path, { readonly: true });
  assert.deepEqual(
    before
      .prepare(
        `SELECT
          (SELECT state FROM runs) AS state,
          (SELECT COUNT(*) FROM evidence) AS evidenceCount,
          (SELECT COUNT(*) FROM findings) AS findingCount,
          (SELECT COUNT(*) FROM finding_evidence) AS linkCount,
          (SELECT COUNT(*) FROM publications) AS publicationCount,
          (SELECT COUNT(*) FROM publication_outbox) AS outboxCount`,
      )
      .get(),
    {
      state: "publishing",
      evidenceCount: 1,
      findingCount: 1,
      linkCount: 1,
      publicationCount: 2,
      outboxCount: 2,
    },
  );
  before.close();

  const transport = new FakeGitHubPublicationTransport();
  transport.seedHumanArtifact({
    remoteArtifactId: "human-review-1",
    kind: "review",
    installationId: "10001",
    repositoryId: "20002",
    subjectNumber: 42,
    headSha: "b".repeat(40),
    payloadDigest: testDigest("a"),
  });
  const publisher = worker(repository, new FixtureAuthority(), transport);
  assert.equal(await publisher.publishNext(11), true);
  assert.equal(await publisher.publishNext(12), true);
  assert.equal(await publisher.publishNext(13), false);
  assert.equal(await publisher.publishNext(14), false);

  const observer = new Database(fixture.path, { readonly: true });
  assert.deepEqual(observer.prepare("SELECT state, verdict FROM runs").get(), {
    state: "completed",
    verdict: "CHANGES_REQUIRED",
  });
  assert.deepEqual(
    observer.prepare("SELECT workflow, subject_number AS subjectNumber, state FROM runs").get(),
    { workflow: "pull_request_review", subjectNumber: 42, state: "completed" },
    "a delivered review completes its run",
  );
  assert.equal(
    observer.prepare("SELECT COUNT(*) FROM publications WHERE state = 'active'").pluck().get(),
    2,
  );
  assert.equal(
    observer
      .prepare("SELECT COUNT(*) FROM publication_outbox WHERE state = 'delivered'")
      .pluck()
      .get(),
    2,
  );
  observer.close();
  const artifacts = transport.snapshot();
  assert.equal(artifacts.filter(({ owner }) => owner === "grom").length, 2);
  assert.deepEqual(
    artifacts.find(({ remoteArtifactId }) => remoteArtifactId === "human-review-1"),
    {
      remoteArtifactId: "human-review-1",
      owner: "human",
      kind: "review",
      installationId: "10001",
      repositoryId: "20002",
      subjectNumber: 42,
      headSha: "b".repeat(40),
      payloadDigest: testDigest("a"),
      state: "active",
    },
  );
  await repository.close();
  fixture.close();
});

test("new coordinator ownership immediately reclaims an interrupted publication lease", async () => {
  const fixture = createDatabasePath();
  const reviewCase = blockingCase("run-interrupted-publication");
  insertValidatingRun(fixture.path, reviewCase);
  const repository = await openCoordinatorRepository(fixture.path);
  try {
    commitPlan(repository, reviewCase);
    const interrupted = repository.claimPublicationOutbox({
      workflow: "pull_request_review",
      leaseOwner: "dead-publisher",
      leaseExpiresAtMs: 10_000,
      atMs: 11,
    });
    assert.notEqual(interrupted, null);
    assert.deepEqual(repository.reclaimInterruptedMutationLeases(12), {
      publicationOutbox: 1,
      runStatusComments: 0,
    });
    const recovered = repository.claimPublicationOutbox({
      workflow: "pull_request_review",
      leaseOwner: "recovery-publisher",
      leaseExpiresAtMs: 10_012,
      atMs: 12,
    });
    assert.equal(recovered?.outboxId, interrupted?.outboxId);
    assert.notEqual(recovered?.leaseToken, interrupted?.leaseToken);
  } finally {
    await repository.close();
    fixture.close();
  }
});

test("publisher withholds stale head before fake GitHub mutation", async () => {
  const fixture = createDatabasePath();
  const reviewCase = blockingCase();
  insertValidatingRun(fixture.path, reviewCase);
  const repository = await openCoordinatorRepository(fixture.path);
  commitPlan(repository, reviewCase);
  const transport = new FakeGitHubPublicationTransport();
  const publisher = worker(
    repository,
    new FixtureAuthority((value) => ({ ...value, headSha: "d".repeat(40) })),
    transport,
  );
  assert.equal(await publisher.publishNext(11), true);
  assert.deepEqual(transport.snapshot(), []);
  const observer = new Database(fixture.path, { readonly: true });
  assert.deepEqual(observer.prepare("SELECT state, reason_code FROM runs").get(), {
    state: "superseded",
    reason_code: "stale_head",
  });
  assert.equal(
    observer
      .prepare("SELECT COUNT(*) FROM publication_outbox WHERE state = 'terminal_failed'")
      .pluck()
      .get(),
    2,
  );
  observer.close();
  await repository.close();
  fixture.close();
});

test("publisher withholds every stale authority identity before transport", async () => {
  const cases: readonly {
    readonly name: string;
    readonly reason: string;
    readonly modify: (value: PublicationAuthorityObservation) => PublicationAuthorityObservation;
  }[] = [
    {
      name: "base",
      reason: "stale_base",
      modify: (value) => ({ ...value, baseSha: "d".repeat(40) }),
    },
    {
      name: "merge-base",
      reason: "stale_base",
      modify: (value) => ({ ...value, mergeBaseSha: "d".repeat(40) }),
    },
    {
      name: "installation",
      reason: "stale_policy",
      modify: (value) => ({ ...value, installationId: "other-installation" }),
    },
    {
      name: "repository",
      reason: "stale_policy",
      modify: (value) => ({ ...value, repositoryId: "other-repository" }),
    },
    {
      name: "subject",
      reason: "stale_policy",
      modify: (value) => ({ ...value, subjectNumber: 43 }),
    },
    {
      name: "policy",
      reason: "stale_policy",
      modify: (value) => ({ ...value, policyHash: testDigest("d") }),
    },
    {
      name: "configuration",
      reason: "stale_policy",
      modify: (value) => ({ ...value, configurationHash: testDigest("d") }),
    },
    {
      name: "eligibility",
      reason: "target_ineligible",
      modify: (value) => ({ ...value, targetEligible: false }),
    },
    {
      name: "discussion",
      reason: "stale_discussion",
      modify: (value) => ({ ...value, discussionFresh: false }),
    },
  ];
  for (const testCase of cases) {
    const fixture = createDatabasePath();
    const reviewCase = blockingCase(`run-${testCase.name}`);
    insertValidatingRun(fixture.path, reviewCase);
    const repository = await openCoordinatorRepository(fixture.path);
    try {
      commitPlan(repository, reviewCase);
      const transport = new FakeGitHubPublicationTransport();
      const publisher = worker(repository, new FixtureAuthority(testCase.modify), transport);
      assert.equal(await publisher.publishNext(11), true, testCase.name);
      assert.equal(publisher.lastStopReason, testCase.reason);
      assert.deepEqual(transport.snapshot(), [], testCase.name);
      const observer = new Database(fixture.path, { readonly: true });
      assert.deepEqual(
        observer.prepare("SELECT state, reason_code AS reasonCode FROM runs").get(),
        { state: "superseded", reasonCode: testCase.reason },
        testCase.name,
      );
      observer.close();
    } finally {
      await repository.close();
      fixture.close();
    }
  }
});

test("a changed subject revision is its own stale reason, not stale_policy", async () => {
  const fixture = createDatabasePath();
  const reviewCase = blockingCase("run-stale-revision-reason");
  insertValidatingRun(fixture.path, reviewCase);
  const repository = await openCoordinatorRepository(fixture.path);
  try {
    commitPlan(repository, reviewCase);
    const claimed = repository.claimPublicationOutbox({
      leaseOwner: "guard",
      leaseExpiresAtMs: 20,
      atMs: 11,
    });
    assert.ok(claimed);
    const claim: ClaimedPublicationOutbox = {
      ...claimed,
      kind: "issue_comment",
      headSha: claimed.baseSha,
      targetRevisionDigest: testDigest("a"),
    };
    const observation: PublicationAuthorityObservation = {
      ...exactObservation(claim),
      headSha: null,
      targetRevisionDigest: testDigest("b"),
    };
    assert.throws(
      () => assertPublicationMutationAllowed(claim, observation, () => true),
      (error: unknown) => (error as { readonly reason?: string }).reason === "stale_revision",
    );
  } finally {
    await repository.close();
    fixture.close();
  }
});

test("stale_policy no longer accepts a subject revision change as its evidence", async () => {
  const fixture = createDatabasePath();
  const reviewCase = blockingCase("run-stale-policy-narrowed");
  insertValidatingRun(fixture.path, reviewCase);
  const repository = await openCoordinatorRepository(fixture.path);
  try {
    commitPlan(repository, reviewCase);
    const claim = repository.claimPublicationOutbox({
      leaseOwner: "guard",
      leaseExpiresAtMs: 20,
      atMs: 11,
    });
    assert.ok(claim);
    const reject =
      (
        reasonCode: RejectPublicationOutbox["reasonCode"],
        observation: PublicationAuthorityObservation,
      ) =>
      () =>
        repository.rejectPublicationOutbox({
          outboxId: claim.outboxId,
          leaseOwner: "guard",
          leaseToken: claim.leaseToken,
          eventId: `${claim.outboxId}:${reasonCode}`,
          reasonCode,
          observation,
          atMs: 12,
        });
    const revisionChanged = { ...exactObservation(claim), targetRevisionDigest: testDigest("d") };
    const policyChanged = { ...exactObservation(claim), policyHash: testDigest("d") };
    assert.throws(reject("stale_policy", revisionChanged), TransitionConflictError);
    // A row without a revision cannot establish that the revision changed.
    assert.throws(reject("stale_revision", revisionChanged), TransitionConflictError);
    assert.throws(reject("stale_revision", policyChanged), TransitionConflictError);
    reject("stale_policy", policyChanged)();
    const observer = new Database(fixture.path, { readonly: true });
    assert.deepEqual(observer.prepare("SELECT state, reason_code AS reasonCode FROM runs").get(), {
      state: "superseded",
      reasonCode: "stale_policy",
    });
    observer.close();
  } finally {
    await repository.close();
    fixture.close();
  }
});

test("the generic run transition cannot prove a revision change and refuses stale_revision", async () => {
  const fixture = createDatabasePath();
  const reviewCase = blockingCase("run-stale-revision-generic");
  insertValidatingRun(fixture.path, reviewCase);
  const repository = await openCoordinatorRepository(fixture.path);
  try {
    const review = reviewCase.validatedReview.review;
    assert.throws(
      () =>
        repository.transitionRun({
          eventId: `${review.run_id}:stale-revision`,
          runId: review.run_id,
          expectedState: "validating",
          expectedVersion: 3,
          to: "superseded",
          reasonCode: "stale_revision",
          observation: {
            baseSha: review.base_sha,
            headSha: review.head_sha,
            mergeBaseSha: review.merge_base_sha,
            policyHash: review.policy_hash,
            targetEligible: true,
          },
          atMs: 12,
        }),
      TransitionConflictError,
    );
    const observer = new Database(fixture.path, { readonly: true });
    assert.deepEqual(observer.prepare("SELECT state, reason_code AS reasonCode FROM runs").get(), {
      state: "validating",
      reasonCode: null,
    });
    observer.close();
  } finally {
    await repository.close();
    fixture.close();
  }
});

test("transport-side live precondition catches a head change after worker observation", async () => {
  const fixture = createDatabasePath();
  const reviewCase = blockingCase();
  insertValidatingRun(fixture.path, reviewCase);
  const repository = await openCoordinatorRepository(fixture.path);
  commitPlan(repository, reviewCase);
  let observations = 0;
  const authority: PublicationAuthority = {
    async observe(claim) {
      observations += 1;
      const exact = exactObservation(claim);
      return observations === 1 ? exact : { ...exact, headSha: "d".repeat(40) };
    },
  };
  const transport = new FakeGitHubPublicationTransport();
  const publisher = worker(repository, authority, transport);
  assert.equal(await publisher.publishNext(11), true);
  assert.equal(observations, 2);
  assert.deepEqual(transport.snapshot(), []);
  const observer = new Database(fixture.path, { readonly: true });
  assert.deepEqual(observer.prepare("SELECT state, reason_code AS reasonCode FROM runs").get(), {
    state: "superseded",
    reasonCode: "stale_head",
  });
  observer.close();
  await repository.close();
  fixture.close();
});

const reviewOutbox = (path: string) => {
  const observer = new Database(path, { readonly: true });
  const row = observer
    .prepare(
      `SELECT outbox.state, outbox.last_error AS lastError,
        outbox.authority_failure_count AS authorityFailureCount
      FROM publication_outbox AS outbox
      JOIN publications AS publication ON publication.id = outbox.publication_id
      WHERE publication.kind = 'review'`,
    )
    .get();
  observer.close();
  return row;
};

const runOutcome = (path: string) => {
  const observer = new Database(path, { readonly: true });
  const row = observer.prepare("SELECT state, reason_code AS reasonCode FROM runs").get();
  observer.close();
  return row;
};

const observed = (failures: readonly PublicationObservationFailure[]) =>
  failures.map(({ kind, errorCode, outcome }) => ({ kind, errorCode, outcome }));

test("an authority outage keeps its HTTP cause in last_error", async (context) => {
  const fixture = createDatabasePath();
  const reviewCase = blockingCase("run-authority-cause");
  insertValidatingRun(fixture.path, reviewCase);
  const repository = await openCoordinatorRepository(fixture.path);
  context.after(async () => {
    await repository.close();
    fixture.close();
  });
  commitPlan(repository, reviewCase);
  const authority: PublicationAuthority = {
    async observe() {
      throw Object.assign(new Error("GitHub API request failed: 502"), { status: 502 });
    },
  };
  const publisher = worker(repository, authority, new FakeGitHubPublicationTransport());
  assert.equal(await publisher.publishNext(11), true);
  assert.equal(publisher.lastStopReason, "authority_unavailable");
  assert.deepEqual(reviewOutbox(fixture.path), {
    state: "retryable_failed",
    lastError: "authority_unavailable:github_http_502",
    authorityFailureCount: 1,
  });
});

test("a non-retryable failure of the live observation is not an authority outage", async (context) => {
  const fixture = createDatabasePath();
  const reviewCase = blockingCase("run-authority-terminal");
  insertValidatingRun(fixture.path, reviewCase);
  const repository = await openCoordinatorRepository(fixture.path);
  context.after(async () => {
    await repository.close();
    fixture.close();
  });
  commitPlan(repository, reviewCase);
  let calls = 0;
  const authority: PublicationAuthority = {
    async observe(claim) {
      calls += 1;
      if (calls === 2) throw new PublicationTransportError("invalid_review_discussion", false);
      return exactObservation(claim);
    },
  };
  assert.equal(
    await worker(repository, authority, new FakeGitHubPublicationTransport()).publishNext(11),
    true,
  );
  assert.deepEqual(reviewOutbox(fixture.path), {
    state: "terminal_failed",
    lastError: "invalid_review_discussion",
    authorityFailureCount: 0,
  });
  assert.deepEqual(runOutcome(fixture.path), { state: "failed", reasonCode: "publication_failed" });
});

for (const [name, failure, cause] of [
  [
    "a non-retryable preflight failure",
    () => new PublicationTransportError("invalid_review_discussion", false),
    "invalid_review_discussion",
  ],
  [
    "a non-retryable GitHub answer",
    () =>
      Object.assign(new Error("GitHub API request failed: 404"), { status: 404, retryable: false }),
    "github_http_404",
  ],
] as const) {
  test(`${name} ends the publication with its own code instead of waiting as an outage`, async (context) => {
    const fixture = createDatabasePath();
    const reviewCase = blockingCase(`run-preflight-${cause}`);
    insertValidatingRun(fixture.path, reviewCase);
    const repository = await openCoordinatorRepository(fixture.path);
    context.after(async () => {
      await repository.close();
      fixture.close();
    });
    commitPlan(repository, reviewCase);
    const failures: PublicationObservationFailure[] = [];
    const publisher = worker(
      repository,
      {
        async observe() {
          throw failure();
        },
      },
      new FakeGitHubPublicationTransport(),
      failures,
    );
    assert.equal(await publisher.publishNext(11), true);
    assert.equal(publisher.lastStopReason, cause);
    assert.deepEqual(reviewOutbox(fixture.path), {
      state: "terminal_failed",
      lastError: cause,
      authorityFailureCount: 0,
    });
    assert.deepEqual(runOutcome(fixture.path), {
      state: "failed",
      reasonCode: "publication_failed",
    });
    assert.deepEqual(observed(failures), [{ kind: "review", errorCode: cause, outcome: "failed" }]);
  });
}

test("a rate-limited preflight (403) waits for a retry instead of ending the publication", async (context) => {
  const fixture = createDatabasePath();
  const reviewCase = blockingCase("run-preflight-403");
  insertValidatingRun(fixture.path, reviewCase);
  const repository = await openCoordinatorRepository(fixture.path);
  context.after(async () => {
    await repository.close();
    fixture.close();
  });
  commitPlan(repository, reviewCase);
  const failures: PublicationObservationFailure[] = [];
  const publisher = worker(
    repository,
    {
      async observe() {
        throw Object.assign(new Error("GitHub API request failed: 403"), {
          status: 403,
          retryable: false,
        });
      },
    },
    new FakeGitHubPublicationTransport(),
    failures,
  );
  assert.equal(await publisher.publishNext(11), true);
  assert.equal(publisher.lastStopReason, "authority_unavailable");
  assert.deepEqual(reviewOutbox(fixture.path), {
    state: "retryable_failed",
    lastError: "authority_unavailable:github_http_403",
    authorityFailureCount: 1,
  });
  assert.deepEqual(observed(failures), [
    { kind: "review", errorCode: "authority_unavailable:github_http_403", outcome: "retry" },
  ]);
});

test("an exhausted authority budget keeps the outage cause in last_error", async (context) => {
  const fixture = createDatabasePath();
  const reviewCase = blockingCase("run-authority-exhausted");
  insertValidatingRun(fixture.path, reviewCase);
  const repository = await openCoordinatorRepository(fixture.path);
  context.after(async () => {
    await repository.close();
    fixture.close();
  });
  commitPlan(repository, reviewCase);
  const failures: PublicationObservationFailure[] = [];
  const publisher = worker(
    repository,
    {
      async observe() {
        throw Object.assign(new Error("GitHub API request failed: 502"), { status: 502 });
      },
    },
    new FakeGitHubPublicationTransport(),
    failures,
  );
  for (
    let atMs = 11;
    (reviewOutbox(fixture.path) as { state: string }).state !== "terminal_failed";
    atMs += 100
  ) {
    assert.ok(atMs < 10_000, "authority budget never ran out");
    await publisher.publishNext(atMs);
  }
  assert.equal(
    (reviewOutbox(fixture.path) as { lastError: string }).lastError,
    "authority_unavailable:github_http_502",
  );
  assert.deepEqual(observed(failures).at(-1), {
    kind: "review",
    errorCode: "authority_unavailable:github_http_502",
    outcome: "degraded",
  });
});

test("transport-side authority outages do not consume remote mutation attempts", async (context) => {
  const fixture = createDatabasePath();
  const reviewCase = blockingCase("run-live-authority-outage");
  insertValidatingRun(fixture.path, reviewCase);
  const repository = await openCoordinatorRepository(fixture.path);
  context.after(async () => {
    await repository.close();
    fixture.close();
  });
  commitPlan(repository, reviewCase);
  const transport = new FakeGitHubPublicationTransport();
  assert.equal(await worker(repository, new FixtureAuthority(), transport).publishNext(11), true);

  let calls = 0;
  let liveFailures = 0;
  const authority: PublicationAuthority = {
    async observe(claim) {
      calls += 1;
      if (calls % 2 === 0 && liveFailures < 3) {
        liveFailures += 1;
        throw new Error("fake transport-boundary authority outage");
      }
      return exactObservation(claim);
    },
  };
  const publisher = worker(repository, authority, transport);
  for (const atMs of [21, 26, 31]) {
    assert.equal(await publisher.publishNext(atMs), true);
  }
  assert.equal(await publisher.publishNext(32), false);
  // The caller needs the actual cause to distinguish this outcome from a generic publication
  // failure.
  assert.equal(publisher.lastStopReason, "authority_unavailable");
  const waiting = new Database(fixture.path, { readonly: true });
  assert.deepEqual(
    waiting
      .prepare(
        `SELECT outbox.state, outbox.attempt_count AS attemptCount,
          outbox.authority_failure_count AS authorityFailureCount
        FROM publication_outbox AS outbox
        JOIN publications AS publication ON publication.id = outbox.publication_id
        WHERE publication.kind = 'check_run'`,
      )
      .get(),
    { state: "retryable_failed", attemptCount: 0, authorityFailureCount: 3 },
  );
  assert.equal(waiting.prepare("SELECT state FROM runs").pluck().get(), "publishing");
  waiting.close();
  assert.deepEqual(
    transport.snapshot().map(({ kind, state }) => ({ kind, state })),
    [{ kind: "review", state: "active" }],
  );

  assert.equal(await publisher.publishNext(36), true);
  assert.equal(await publisher.publishNext(37), false);
  const completed = new Database(fixture.path, { readonly: true });
  assert.deepEqual(
    completed
      .prepare(
        `SELECT outbox.attempt_count AS attemptCount,
          outbox.authority_failure_count AS authorityFailureCount
        FROM publication_outbox AS outbox
        JOIN publications AS publication ON publication.id = outbox.publication_id
        WHERE publication.kind = 'check_run'`,
      )
      .get(),
    { attemptCount: 1, authorityFailureCount: 3 },
  );
  assert.equal(completed.prepare("SELECT state FROM runs").pluck().get(), "completed");
  completed.close();
});

test("same-head rerun creates a submitted Review and updates the Check", async () => {
  const fixture = createDatabasePath();
  const first = blockingCase("run-review-42", "First summary");
  insertValidatingRun(fixture.path, first);
  let repository = await openCoordinatorRepository(fixture.path);
  commitPlan(repository, first);
  const transport = new FakeGitHubPublicationTransport();
  let publisher = worker(repository, new FixtureAuthority(), transport);
  await publisher.publishNext(11);
  await publisher.publishNext(12);
  const firstIds = new Map(
    transport
      .snapshot()
      .filter(({ owner }) => owner === "grom")
      .map(({ kind, remoteArtifactId }) => [kind, remoteArtifactId]),
  );
  await repository.close();

  const second = blockingCase("run-review-43", "Second summary");
  insertValidatingRun(fixture.path, second);
  repository = await openCoordinatorRepository(fixture.path);
  commitPlan(repository, second, 20);
  publisher = worker(repository, new FixtureAuthority(), transport);
  await publisher.publishNext(21);
  await publisher.publishNext(22);
  const observer = new Database(fixture.path, { readonly: true });
  const secondPublications = observer
    .prepare(
      `SELECT publication.kind, publication.github_artifact_id AS remoteArtifactId,
        publication.payload_digest AS payloadDigest,
        publication.predecessor_publication_id AS predecessorPublicationId,
        outbox.operation, outbox.state AS outboxState
      FROM publications AS publication
      JOIN publication_outbox AS outbox ON outbox.publication_id = publication.id
      WHERE publication.run_id = ?
      ORDER BY publication.kind`,
    )
    .all(second.validatedReview.review.run_id) as Array<{
    kind: "check_run" | "review";
    remoteArtifactId: string;
    payloadDigest: string;
    predecessorPublicationId: string;
    operation: string;
    outboxState: string;
  }>;
  assert.deepEqual(
    secondPublications.map(({ kind, predecessorPublicationId, operation, outboxState }) => ({
      kind,
      predecessorPublicationId,
      operation,
      outboxState,
    })),
    [
      {
        kind: "check_run",
        predecessorPublicationId: `${first.validatedReview.review.run_id}:publication:check`,
        operation: "update",
        outboxState: "delivered",
      },
      {
        kind: "review",
        predecessorPublicationId: `${first.validatedReview.review.run_id}:publication:review`,
        operation: "create",
        outboxState: "delivered",
      },
    ],
  );
  assert.equal(
    secondPublications.find(({ kind }) => kind === "check_run")?.remoteArtifactId,
    firstIds.get("check_run"),
  );
  assert.notEqual(
    secondPublications.find(({ kind }) => kind === "review")?.remoteArtifactId,
    firstIds.get("review"),
  );
  const activeRemote = new Map(
    transport
      .snapshot()
      .filter(({ owner, state }) => owner === "grom" && state === "active")
      .map((artifact) => [artifact.remoteArtifactId, artifact]),
  );
  for (const publication of secondPublications) {
    assert.equal(
      activeRemote.get(publication.remoteArtifactId)?.payloadDigest,
      publication.payloadDigest,
    );
  }
  assert.equal(
    observer
      .prepare("SELECT state FROM runs WHERE id = ?")
      .pluck()
      .get(second.validatedReview.review.run_id),
    "completed",
  );
  assert.deepEqual(
    observer
      .prepare("SELECT state, COUNT(*) AS count FROM publications GROUP BY state ORDER BY state")
      .all(),
    [
      { state: "active", count: 2 },
      { state: "superseded", count: 2 },
    ],
  );
  assert.deepEqual(
    observer
      .prepare(
        "SELECT lifecycle_status AS status, COUNT(*) AS count FROM findings GROUP BY lifecycle_status ORDER BY lifecycle_status",
      )
      .all(),
    [
      { status: "open", count: 1 },
      { status: "superseded", count: 1 },
    ],
  );
  observer.close();
  await repository.close();
  fixture.close();
});

test("later heads retain stable finding IDs and resolve findings that disappear", async () => {
  const fixture = createDatabasePath();
  const first = lifecycleCase("run-review-head-1", "b".repeat(40), true);
  const second = lifecycleCase("run-review-head-2", "d".repeat(40), true);
  const third = lifecycleCase("run-review-head-3", "e".repeat(40), false);
  const transport = new FakeGitHubPublicationTransport();
  for (const [index, reviewCase] of [first, second, third].entries()) {
    insertValidatingRun(fixture.path, reviewCase);
    const repository = await openCoordinatorRepository(fixture.path);
    commitPlan(repository, reviewCase, 10 + index * 10);
    const publisher = worker(repository, new FixtureAuthority(), transport);
    assert.equal(await publisher.publishNext(11 + index * 10), true);
    assert.equal(await publisher.publishNext(12 + index * 10), true);
    await repository.close();
  }
  const observer = new Database(fixture.path, { readonly: true });
  assert.equal(
    observer.prepare("SELECT COUNT(DISTINCT finding_id) FROM findings").pluck().get(),
    1,
  );
  assert.deepEqual(
    observer
      .prepare(
        `SELECT lifecycle_status AS status, COUNT(*) AS count
        FROM findings GROUP BY lifecycle_status ORDER BY lifecycle_status`,
      )
      .all(),
    [{ status: "resolved", count: 2 }],
  );
  assert.equal(
    observer
      .prepare("SELECT COUNT(*) FROM publications WHERE kind = 'review' AND state = 'active'")
      .pluck()
      .get(),
    3,
  );
  observer.close();
  fixture.close();
});

test("crash after remote mutation acknowledges the exact Review even when discussion changed", async () => {
  const fixture = createDatabasePath();
  const reviewCase = blockingCase();
  insertValidatingRun(fixture.path, reviewCase);
  const repository = await openCoordinatorRepository(fixture.path);
  commitPlan(repository, reviewCase);
  const transport = new FakeGitHubPublicationTransport();

  const crashedClaim = repository.claimPublicationOutbox({
    leaseOwner: "crashed-publisher",
    leaseExpiresAtMs: 20,
    atMs: 11,
  });
  assert.ok(crashedClaim);
  assert.equal(Object.isFrozen(crashedClaim), true);
  assert.equal(Object.isFrozen(crashedClaim.payload), true);
  const remote = await transport.execute(
    crashedClaim,
    async () => exactObservation(crashedClaim),
    () => true,
  );

  const recovered = worker(
    repository,
    {
      async observe(claim) {
        return { ...exactObservation(claim), discussionFresh: claim.kind !== "review" };
      },
    },
    transport.reconnect(),
  );
  assert.equal(await recovered.publishNext(21), true);
  assert.equal(await recovered.publishNext(22), true);
  assert.equal(await recovered.publishNext(23), false);
  const active = transport
    .snapshot()
    .filter(({ owner, state }) => owner === "grom" && state === "active");
  assert.equal(active.length, 2);
  assert.equal(
    active.some(({ remoteArtifactId }) => remoteArtifactId === remote.remoteArtifactId),
    true,
  );
  const observer = new Database(fixture.path, { readonly: true });
  assert.equal(observer.prepare("SELECT state FROM runs").pluck().get(), "completed");
  assert.equal(
    observer.prepare("SELECT SUM(attempt_count) FROM publication_outbox").pluck().get(),
    3,
  );
  observer.close();
  await repository.close();
  fixture.close();
});

test("recovery-only terminalizes a missing artifact after authority changes", async (context) => {
  const fixture = createDatabasePath();
  const reviewCase = blockingCase();
  insertValidatingRun(fixture.path, reviewCase);
  const repository = await openCoordinatorRepository(fixture.path);
  context.after(async () => {
    await repository.close();
    fixture.close();
  });
  commitPlan(repository, reviewCase);
  for (const atMs of [11, 12, 13]) {
    const claim = repository.claimPublicationOutbox({
      leaseOwner: `crashed-${String(atMs)}`,
      leaseExpiresAtMs: atMs + 1,
      atMs,
    });
    assert.ok(claim);
    assert.equal(claim.kind, "review");
  }
  const transport = new FakeGitHubPublicationTransport();
  const unavailable: PublicationAuthority = {
    async observe() {
      throw new Error("fake recovery authority unavailable");
    },
  };
  const waiting = worker(repository, unavailable, transport);
  assert.equal(await waiting.publishNext(14), true);
  const pending = new Database(fixture.path, { readonly: true });
  assert.deepEqual(
    pending
      .prepare(
        `SELECT outbox.state, outbox.attempt_count AS attemptCount,
          outbox.authority_failure_count AS authorityFailureCount
        FROM publication_outbox AS outbox
        JOIN publications AS publication ON publication.id = outbox.publication_id
        WHERE publication.kind = 'review'`,
      )
      .get(),
    { state: "retryable_failed", attemptCount: 3, authorityFailureCount: 1 },
  );
  assert.equal(pending.prepare("SELECT state FROM runs").pluck().get(), "publishing");
  pending.close();

  const publisher = worker(
    repository,
    new FixtureAuthority((value) => ({
      ...value,
      headSha: "d".repeat(40),
      targetRevisionDigest: testDigest("d"),
    })),
    transport,
  );
  assert.equal(await publisher.publishNext(19), true);
  assert.equal(await publisher.publishNext(20), false);
  assert.deepEqual(transport.snapshot(), []);
  const observer = new Database(fixture.path, { readonly: true });
  assert.deepEqual(observer.prepare("SELECT state, reason_code AS reasonCode FROM runs").get(), {
    state: "failed",
    reasonCode: "publication_failed",
  });
  assert.equal(
    observer.prepare("SELECT MAX(attempt_count) FROM publication_outbox").pluck().get(),
    3,
  );
  observer.close();
});

test("non-recovery failure rejects a changed authority observation", async (context) => {
  const fixture = createDatabasePath();
  const reviewCase = blockingCase("run-strict-failure-observation");
  insertValidatingRun(fixture.path, reviewCase);
  const repository = await openCoordinatorRepository(fixture.path);
  context.after(async () => {
    await repository.close();
    fixture.close();
  });
  commitPlan(repository, reviewCase);
  const claim = repository.claimPublicationOutbox({
    leaseOwner: "strict-failure",
    leaseExpiresAtMs: 20,
    atMs: 11,
  });
  assert.ok(claim);
  assert.equal(claim.recoveryOnly, false);
  assert.throws(
    () =>
      repository.failPublicationOutbox({
        outboxId: claim.outboxId,
        leaseOwner: "strict-failure",
        leaseToken: claim.leaseToken,
        eventId: `${claim.outboxId}:failed:1`,
        errorCode: "fake_permanent",
        observation: { ...exactObservation(claim), headSha: "d".repeat(40) },
        compensatedSiblingPublicationId: null,
        atMs: 12,
      }),
    TransitionConflictError,
  );
});

test("max-attempt recovery-only reconciles an existing remote artifact after revision change", async () => {
  const fixture = createDatabasePath();
  const reviewCase = blockingCase("run-recovery-only");
  insertValidatingRun(fixture.path, reviewCase);
  const repository = await openCoordinatorRepository(fixture.path);
  commitPlan(repository, reviewCase);
  for (const atMs of [11, 12]) {
    const claim = repository.claimPublicationOutbox({
      leaseOwner: `crashed-${String(atMs)}`,
      leaseExpiresAtMs: atMs + 1,
      atMs,
    });
    assert.ok(claim);
    assert.equal(claim.recoveryOnly, false);
  }
  const transport = new FakeGitHubPublicationTransport();
  const finalMutation = repository.claimPublicationOutbox({
    leaseOwner: "crashed-final-mutation",
    leaseExpiresAtMs: 14,
    atMs: 13,
  });
  assert.ok(finalMutation);
  assert.equal(finalMutation.attemptCount, 3);
  await transport.execute(
    finalMutation,
    async () => exactObservation(finalMutation),
    () => true,
  );

  let recoveryObservations = 0;
  const recovery = worker(
    repository,
    new FixtureAuthority((value) => {
      recoveryObservations += 1;
      return recoveryObservations <= 2
        ? {
            ...value,
            headSha: "d".repeat(40),
            targetRevisionDigest: testDigest("d"),
          }
        : value;
    }),
    transport.reconnect(),
  );
  assert.equal(await recovery.publishNext(14), true);
  assert.equal(await recovery.publishNext(15), true);
  assert.equal(await recovery.publishNext(16), false);
  assert.equal(
    transport.snapshot().filter(({ owner, state }) => owner === "grom" && state === "active")
      .length,
    2,
  );
  const observer = new Database(fixture.path, { readonly: true });
  assert.deepEqual(
    observer
      .prepare(
        `SELECT publication.kind, outbox.attempt_count AS attemptCount
        FROM publication_outbox AS outbox
        JOIN publications AS publication ON publication.id = outbox.publication_id
        ORDER BY publication.kind`,
      )
      .all(),
    [
      { kind: "check_run", attemptCount: 1 },
      { kind: "review", attemptCount: 3 },
    ],
  );
  assert.equal(observer.prepare("SELECT state FROM runs").pluck().get(), "completed");
  observer.close();
  await repository.close();
  fixture.close();
});

test("worker uses fresh time after transport and never acknowledges an expired lease", async () => {
  const fixture = createDatabasePath();
  const reviewCase = blockingCase();
  insertValidatingRun(fixture.path, reviewCase);
  const repository = await openCoordinatorRepository(fixture.path);
  commitPlan(repository, reviewCase);
  const fake = new FakeGitHubPublicationTransport();
  let clock = 11;
  const slowTransport: GitHubPublicationTransport = {
    async execute(claim, observe, leaseIsValid) {
      const result = await fake.execute(claim, observe, leaseIsValid);
      clock = 25;
      return result;
    },
  };
  const slowWorker = new TrustedPublicationWorker(
    repository,
    new FixtureAuthority(),
    slowTransport,
    {
      leaseOwner: "slow-publisher",
      leaseDurationMs: 10,
      retryBackoffMs: 5,
      now: () => clock,
    },
  );
  assert.equal(await slowWorker.publishNext(11), true);
  const afterSlow = new Database(fixture.path, { readonly: true });
  assert.deepEqual(
    afterSlow
      .prepare(
        `SELECT outbox.state, outbox.attempt_count AS attempts
        FROM publication_outbox AS outbox
        JOIN publications AS publication ON publication.id = outbox.publication_id
        ORDER BY CASE publication.kind WHEN 'review' THEN 0 ELSE 1 END`,
      )
      .all(),
    [
      { state: "leased", attempts: 1 },
      { state: "pending", attempts: 0 },
    ],
  );
  afterSlow.close();
  const recovery = new TrustedPublicationWorker(repository, new FixtureAuthority(), fake, {
    leaseOwner: "recovery-publisher",
    leaseDurationMs: 10,
    retryBackoffMs: 5,
    now: () => clock,
  });
  assert.equal(await recovery.publishNext(25), true);
  assert.equal(fake.snapshot().length, 1);
  await repository.close();
  fixture.close();
});

test("reserved Check receives a full lease after a slow Review publication", async (context) => {
  const fixture = createDatabasePath();
  const reviewCase = blockingCase("run-fresh-check-lease");
  insertValidatingRun(fixture.path, reviewCase);
  const repository = await openCoordinatorRepository(fixture.path);
  context.after(async () => {
    await repository.close();
    fixture.close();
  });
  commitPlan(repository, reviewCase);
  const fake = new FakeGitHubPublicationTransport();
  let clock = 11;
  const slowPair: GitHubPublicationTransport = {
    async execute(claim, observe, leaseIsValid) {
      const result = await fake.execute(claim, observe, leaseIsValid);
      clock = claim.kind === "review" ? 19 : 28;
      return result;
    },
  };
  const publisher = new TrustedPublicationWorker(repository, new FixtureAuthority(), slowPair, {
    leaseOwner: "slow-pair-publisher",
    leaseDurationMs: 10,
    retryBackoffMs: 5,
    now: () => clock,
  });

  assert.equal(await publisher.publishNext(11), true);
  const observer = new Database(fixture.path, { readonly: true });
  assert.deepEqual(
    observer
      .prepare(
        `SELECT publication.kind, outbox.lease_expires_at_ms AS leaseExpiresAtMs
        FROM publication_outbox AS outbox
        JOIN publications AS publication ON publication.id = outbox.publication_id
        WHERE outbox.state = 'leased'`,
      )
      .get(),
    { kind: "check_run", leaseExpiresAtMs: 29 },
  );
  assert.equal(await publisher.publishNext(19), true);
  assert.equal(observer.prepare("SELECT state FROM runs").pluck().get(), "completed");
  observer.close();
});

test("transport rechecks lease after live authority observation and before remote mutation", async () => {
  const fixture = createDatabasePath();
  const reviewCase = blockingCase("run-transport-lease");
  insertValidatingRun(fixture.path, reviewCase);
  const repository = await openCoordinatorRepository(fixture.path);
  commitPlan(repository, reviewCase);
  let clock = 11;
  let observations = 0;
  const authority: PublicationAuthority = {
    async observe(claim) {
      observations += 1;
      if (observations === 2) clock = 25;
      return exactObservation(claim);
    },
  };
  const transport = new FakeGitHubPublicationTransport();
  const publisher = new TrustedPublicationWorker(repository, authority, transport, {
    leaseOwner: "expiring-transport",
    leaseDurationMs: 10,
    retryBackoffMs: 5,
    now: () => clock,
  });
  assert.equal(await publisher.publishNext(11), true);
  assert.equal(observations, 2);
  assert.deepEqual(transport.snapshot(), []);
  const observer = new Database(fixture.path, { readonly: true });
  assert.deepEqual(
    observer
      .prepare("SELECT state, attempt_count AS attemptCount FROM publication_outbox ORDER BY id")
      .all(),
    [
      { state: "pending", attemptCount: 0 },
      { state: "leased", attemptCount: 1 },
    ],
  );
  assert.equal(observer.prepare("SELECT state FROM runs").pluck().get(), "publishing");
  observer.close();
  await repository.close();
  fixture.close();
});

test("transient Review failure keeps Check unavailable until the ordered retry succeeds", async (context) => {
  const fixture = createDatabasePath();
  const reviewCase = blockingCase();
  insertValidatingRun(fixture.path, reviewCase);
  const repository = await openCoordinatorRepository(fixture.path);
  context.after(async () => {
    await repository.close();
    fixture.close();
  });
  commitPlan(repository, reviewCase);
  const fake = new FakeGitHubPublicationTransport();
  let calls = 0;
  const transport: GitHubPublicationTransport = {
    async execute(claim, observation, leaseIsValid) {
      calls += 1;
      if (calls === 1) throw new PublicationTransportError("fake_transient", true);
      return fake.execute(claim, observation, leaseIsValid);
    },
  };
  const publisher = worker(repository, new FixtureAuthority(), transport);

  assert.equal(await publisher.publishNext(11), true);
  assert.equal(
    repository.claimPublicationOutbox({
      leaseOwner: "startup-recovery",
      leaseExpiresAtMs: 22,
      atMs: 12,
    }),
    null,
  );
  assert.equal(await publisher.publishNext(12), false);
  assert.equal(await publisher.publishNext(13), false);
  assert.equal(await publisher.publishNext(16), true);
  assert.equal(await publisher.publishNext(17), true);
  assert.equal(calls, 3);
  const observer = new Database(fixture.path, { readonly: true });
  assert.equal(observer.prepare("SELECT state FROM runs").pluck().get(), "completed");
  assert.deepEqual(
    observer
      .prepare("SELECT attempt_count AS attempts FROM publication_outbox ORDER BY attempt_count")
      .all(),
    [{ attempts: 1 }, { attempts: 2 }],
  );
  observer.close();
});

test("invalid atomic publication command leaves validation state unchanged", async () => {
  const fixture = createDatabasePath();
  const reviewCase = blockingCase();
  insertValidatingRun(fixture.path, reviewCase);
  const repository = await openCoordinatorRepository(fixture.path);
  const review = reviewCase.validatedReview.review;
  assert.throws(
    () =>
      repository.commitReviewPublication({
        eventId: `${review.run_id}:publishing`,
        runId: review.run_id,
        expectedVersion: 3,
        resultDigest: testDigest("0"),
        observation: {
          baseSha: review.base_sha,
          headSha: review.head_sha,
          mergeBaseSha: review.merge_base_sha,
          policyHash: review.policy_hash,
          targetEligible: true,
        },
        validatedReview: reviewCase.validatedReview,
        decision: reviewCase.decision,
        plan: publicationPlan(reviewCase),
        reviewPublicationId: `${review.run_id}:publication:review`,
        checkPublicationId: `${review.run_id}:publication:check`,
        reviewOutboxId: `${review.run_id}:outbox:review`,
        checkOutboxId: `${review.run_id}:outbox:check`,
        atMs: 10,
      }),
    /transition conflicts/,
  );
  const observer = new Database(fixture.path, { readonly: true });
  assert.deepEqual(
    observer
      .prepare(
        `SELECT state,
          (SELECT COUNT(*) FROM evidence) AS evidenceCount,
          (SELECT COUNT(*) FROM publications) AS publicationCount,
          (SELECT COUNT(*) FROM publication_outbox) AS outboxCount
        FROM runs`,
      )
      .get(),
    { state: "validating", evidenceCount: 0, publicationCount: 0, outboxCount: 0 },
  );
  observer.close();
  await repository.close();
  fixture.close();
});

test("late atomic publication failure rolls back evidence, artifacts, and transition", async () => {
  const fixture = createDatabasePath();
  const reviewCase = blockingCase();
  insertValidatingRun(fixture.path, reviewCase);
  const repository = await openCoordinatorRepository(fixture.path);
  const review = reviewCase.validatedReview.review;
  assert.throws(
    () =>
      repository.commitReviewPublication({
        eventId: `${review.run_id}:publishing`,
        runId: review.run_id,
        expectedVersion: 3,
        resultDigest,
        observation: {
          baseSha: review.base_sha,
          headSha: review.head_sha,
          mergeBaseSha: review.merge_base_sha,
          policyHash: review.policy_hash,
          targetEligible: true,
        },
        validatedReview: reviewCase.validatedReview,
        decision: reviewCase.decision,
        plan: publicationPlan(reviewCase),
        reviewPublicationId: `${review.run_id}:publication:review`,
        checkPublicationId: `${review.run_id}:publication:check`,
        reviewOutboxId: `${review.run_id}:outbox:duplicate`,
        checkOutboxId: `${review.run_id}:outbox:duplicate`,
        atMs: 10,
      }),
    /UNIQUE constraint failed/,
  );
  const observer = new Database(fixture.path, { readonly: true });
  assert.deepEqual(
    observer
      .prepare(
        `SELECT state, state_version AS stateVersion, verdict,
          (SELECT COUNT(*) FROM evidence) AS evidenceCount,
          (SELECT COUNT(*) FROM findings) AS findingCount,
          (SELECT COUNT(*) FROM finding_evidence) AS linkCount,
          (SELECT COUNT(*) FROM publications) AS publicationCount,
          (SELECT COUNT(*) FROM publication_outbox) AS outboxCount,
          (SELECT COUNT(*) FROM run_transition_events) AS eventCount
        FROM runs`,
      )
      .get(),
    {
      state: "validating",
      stateVersion: 3,
      verdict: null,
      evidenceCount: 0,
      findingCount: 0,
      linkCount: 0,
      publicationCount: 0,
      outboxCount: 0,
      eventCount: 0,
    },
  );
  observer.close();
  await repository.close();
  fixture.close();
});

test("finding with unobserved embedded evidence persists with its link and unverified status", async (context) => {
  const fixture = createDatabasePath();
  const item = testEvidence("known-evidence");
  const reviewCase = createTestReviewCase({
    evidence: [item],
    observedEvidenceIds: [],
    findings: [
      testFinding(
        "unverified-finding",
        { type: "diff", path: "src/publisher.ts", side: "RIGHT", line: 42 },
        [testEvidence("unobserved-evidence")],
      ),
    ],
  });
  insertValidatingRun(fixture.path, reviewCase);
  const repository = await openCoordinatorRepository(fixture.path);
  context.after(async () => {
    await repository.close();
    fixture.close();
  });
  commitPlan(repository, reviewCase);
  const observer = new Database(fixture.path, { readonly: true });
  assert.deepEqual(
    observer
      .prepare(
        `SELECT evidence_status AS evidenceStatus,
          (SELECT COUNT(*) FROM finding_evidence) AS linkCount
        FROM findings`,
      )
      .get(),
    { evidenceStatus: "unverified", linkCount: 1 },
  );
  observer.close();
});

test("publication retry exhaustion fails the run without creating remote artifacts", async (context) => {
  const fixture = createDatabasePath();
  const reviewCase = blockingCase();
  insertValidatingRun(fixture.path, reviewCase);
  const repository = await openCoordinatorRepository(fixture.path);
  context.after(async () => {
    await repository.close();
    fixture.close();
  });
  commitPlan(repository, reviewCase);
  let calls = 0;
  const transport: GitHubPublicationTransport = {
    async execute() {
      calls += 1;
      throw new PublicationTransportError("fake_transient", true);
    },
  };
  const publisher = worker(repository, new FixtureAuthority(), transport);
  assert.equal(await publisher.publishNext(11), true);
  assert.equal(await publisher.publishNext(12), false);
  assert.equal(await publisher.publishNext(16), true);
  assert.equal(await publisher.publishNext(17), false);
  assert.equal(await publisher.publishNext(21), true);
  assert.equal(calls, 3);
  const observer = new Database(fixture.path, { readonly: true });
  assert.deepEqual(observer.prepare("SELECT state, reason_code AS reasonCode FROM runs").get(), {
    state: "failed",
    reasonCode: "publication_failed",
  });
  assert.equal(
    observer
      .prepare("SELECT COUNT(*) FROM publication_outbox WHERE state = 'terminal_failed'")
      .pluck()
      .get(),
    2,
  );
  assert.equal(
    observer.prepare("SELECT COUNT(*) FROM publications WHERE state = 'failed'").pluck().get(),
    2,
  );
  observer.close();
});

test("terminal failure of the second artifact compensates the delivered sibling", async (context) => {
  const fixture = createDatabasePath();
  const reviewCase = blockingCase();
  insertValidatingRun(fixture.path, reviewCase);
  const repository = await openCoordinatorRepository(fixture.path);
  context.after(async () => {
    await repository.close();
    fixture.close();
  });
  commitPlan(repository, reviewCase);
  const fake = new FakeGitHubPublicationTransport();
  const transport: GitHubPublicationTransport = {
    async execute(claim, observation, leaseIsValid) {
      if (claim.kind === "check_run") {
        throw new PublicationTransportError("fake_permanent", false);
      }
      return fake.execute(claim, observation, leaseIsValid);
    },
    async compensate(claim, sibling, observe, leaseIsValid) {
      return fake.compensate(claim, sibling, observe, leaseIsValid);
    },
  };
  const publisher = worker(repository, new FixtureAuthority(), transport);
  assert.equal(await publisher.publishNext(11), true);
  assert.equal(await publisher.publishNext(12), true);
  assert.deepEqual(
    fake.snapshot().map(({ kind, state }) => ({ kind, state })),
    [{ kind: "review", state: "dismissed" }],
  );
  const observer = new Database(fixture.path, { readonly: true });
  assert.deepEqual(observer.prepare("SELECT state, reason_code AS reasonCode FROM runs").get(), {
    state: "failed",
    reasonCode: "publication_failed",
  });
  assert.deepEqual(observer.prepare("SELECT kind, state FROM publications ORDER BY kind").all(), [
    { kind: "check_run", state: "failed" },
    { kind: "review", state: "dismissed" },
  ]);
  assert.equal(
    observer.prepare("SELECT COUNT(*) FROM publications WHERE state = 'active'").pluck().get(),
    0,
  );
  observer.close();
});

test("compensation replay is idempotent after remote success and local crash", async (context) => {
  const fixture = createDatabasePath();
  const reviewCase = blockingCase();
  insertValidatingRun(fixture.path, reviewCase);
  const repository = await openCoordinatorRepository(fixture.path);
  context.after(async () => {
    await repository.close();
    fixture.close();
  });
  commitPlan(repository, reviewCase);
  const fake = new FakeGitHubPublicationTransport();
  const publisher = worker(repository, new FixtureAuthority(), fake);
  assert.equal(await publisher.publishNext(11), true);
  const crashedClaim = repository.claimPublicationOutbox({
    leaseOwner: "crashed-compensator",
    leaseExpiresAtMs: 31,
    atMs: 21,
  });
  assert.ok(crashedClaim?.activeSibling);
  await fake.compensate(
    crashedClaim,
    crashedClaim.activeSibling,
    async () => exactObservation(crashedClaim),
    () => true,
  );

  const failingTransport: GitHubPublicationTransport = {
    async execute() {
      throw new PublicationTransportError("fake_permanent", false);
    },
    async compensate(claim, sibling, observe, leaseIsValid) {
      return fake.compensate(claim, sibling, observe, leaseIsValid);
    },
  };
  const recovery = worker(repository, new FixtureAuthority(), failingTransport);
  assert.equal(await recovery.publishNext(31), true);
  assert.deepEqual(
    fake.snapshot().map(({ kind, state }) => ({ kind, state })),
    [{ kind: "review", state: "dismissed" }],
  );
  const observer = new Database(fixture.path, { readonly: true });
  assert.equal(observer.prepare("SELECT state FROM runs").pluck().get(), "failed");
  assert.equal(
    observer.prepare("SELECT COUNT(*) FROM publications WHERE state = 'active'").pluck().get(),
    0,
  );
  observer.close();
});

test("expired worker cannot compensate a sibling after a delayed terminal error", async (context) => {
  const fixture = createDatabasePath();
  const reviewCase = blockingCase();
  insertValidatingRun(fixture.path, reviewCase);
  const repository = await openCoordinatorRepository(fixture.path);
  context.after(async () => {
    await repository.close();
    fixture.close();
  });
  commitPlan(repository, reviewCase);
  const fake = new FakeGitHubPublicationTransport();
  const first = worker(repository, new FixtureAuthority(), fake);
  assert.equal(await first.publishNext(11), true);
  let clock = 21;
  const delayedFailure: GitHubPublicationTransport = {
    async execute() {
      clock = 35;
      throw new PublicationTransportError("delayed_permanent", false);
    },
    async compensate(claim, sibling, observe, leaseIsValid) {
      return fake.compensate(claim, sibling, observe, leaseIsValid);
    },
  };
  const staleWorker = new TrustedPublicationWorker(
    repository,
    new FixtureAuthority(),
    delayedFailure,
    {
      leaseOwner: "stale-compensator",
      leaseDurationMs: 10,
      retryBackoffMs: 5,
      now: () => clock,
    },
  );
  assert.equal(await staleWorker.publishNext(21), true);
  assert.deepEqual(
    fake.snapshot().map(({ kind, state }) => ({ kind, state })),
    [{ kind: "review", state: "active" }],
  );
  const observer = new Database(fixture.path, { readonly: true });
  assert.equal(observer.prepare("SELECT state FROM runs").pluck().get(), "publishing");
  assert.equal(
    observer.prepare("SELECT state FROM publication_outbox WHERE state = 'leased'").pluck().get(),
    "leased",
  );
  observer.close();
});

test("compensation failure uses fresh time and cannot retry through an expired lease", async (context) => {
  const fixture = createDatabasePath();
  const reviewCase = blockingCase("run-expired-compensation");
  insertValidatingRun(fixture.path, reviewCase);
  const repository = await openCoordinatorRepository(fixture.path);
  context.after(async () => {
    await repository.close();
    fixture.close();
  });
  commitPlan(repository, reviewCase);
  const fake = new FakeGitHubPublicationTransport();
  assert.equal(await worker(repository, new FixtureAuthority(), fake).publishNext(11), true);
  let clock = 21;
  const transport: GitHubPublicationTransport = {
    async execute() {
      throw new PublicationTransportError("terminal_check_failure", false);
    },
    async compensate() {
      clock = 35;
      throw new PublicationTransportError("delayed_compensation_failure", true);
    },
  };
  const publisher = new TrustedPublicationWorker(repository, new FixtureAuthority(), transport, {
    leaseOwner: "expiring-compensator",
    leaseDurationMs: 10,
    retryBackoffMs: 5,
    now: () => clock,
  });
  assert.equal(await publisher.publishNext(21), true);
  assert.deepEqual(
    fake.snapshot().map(({ kind, state }) => ({ kind, state })),
    [{ kind: "review", state: "active" }],
  );
  const observer = new Database(fixture.path, { readonly: true });
  assert.deepEqual(
    observer
      .prepare(
        `SELECT publication.kind, outbox.state, outbox.last_error AS lastError
        FROM publication_outbox AS outbox
        JOIN publications AS publication ON publication.id = outbox.publication_id
        ORDER BY publication.kind`,
      )
      .all(),
    [
      { kind: "check_run", state: "leased", lastError: null },
      { kind: "review", state: "delivered", lastError: null },
    ],
  );
  assert.equal(observer.prepare("SELECT state FROM runs").pluck().get(), "publishing");
  observer.close();
});

test("authority retry exhaustion degrades with an explicit unavailable observation", async (context) => {
  const fixture = createDatabasePath();
  const reviewCase = blockingCase();
  insertValidatingRun(fixture.path, reviewCase);
  const repository = await openCoordinatorRepository(fixture.path);
  context.after(async () => {
    await repository.close();
    fixture.close();
  });
  commitPlan(repository, reviewCase);
  let observations = 0;
  const authority: PublicationAuthority = {
    async observe() {
      observations += 1;
      throw new Error("fake authority unavailable");
    },
  };
  const transport = new FakeGitHubPublicationTransport();
  const publisher = worker(repository, authority, transport);
  assert.equal(await publisher.publishNext(11), true);
  assert.equal(await publisher.publishNext(12), false);
  assert.equal(await publisher.publishNext(16), true);
  assert.equal(await publisher.publishNext(17), false);
  assert.equal(await publisher.publishNext(21), true);
  assert.equal(observations, 3);
  assert.deepEqual(transport.snapshot(), []);
  const observer = new Database(fixture.path, { readonly: true });
  assert.deepEqual(observer.prepare("SELECT state, reason_code AS reasonCode FROM runs").get(), {
    state: "degraded",
    reasonCode: "provider_unavailable",
  });
  assert.deepEqual(
    observer
      .prepare(
        `SELECT observation_available AS observationAvailable, target_eligible AS targetEligible
        FROM run_transition_events ORDER BY sequence DESC LIMIT 1`,
      )
      .get(),
    { observationAvailable: 0, targetEligible: 0 },
  );
  assert.equal(
    observer
      .prepare("SELECT COUNT(*) FROM publication_outbox WHERE state = 'terminal_failed'")
      .pluck()
      .get(),
    2,
  );
  observer.close();
});

test("authority exhaustion with one delivered sibling stays recoverable until authority returns", async (context) => {
  const fixture = createDatabasePath();
  const reviewCase = blockingCase("run-partial-authority");
  insertValidatingRun(fixture.path, reviewCase);
  const repository = await openCoordinatorRepository(fixture.path);
  context.after(async () => {
    await repository.close();
    fixture.close();
  });
  commitPlan(repository, reviewCase);
  const transport = new FakeGitHubPublicationTransport();
  let unavailable = false;
  const authority: PublicationAuthority = {
    async observe(claim) {
      if (!unavailable) return exactObservation(claim);
      throw new Error("fake authority unavailable");
    },
  };
  const publisher = worker(repository, authority, transport);
  assert.equal(await publisher.publishNext(11), true);
  unavailable = true;
  for (const atMs of [12, 17, 22]) {
    assert.equal(await publisher.publishNext(atMs), true);
  }
  assert.equal(await publisher.publishNext(23), false);
  assert.deepEqual(
    transport.snapshot().map(({ kind, state }) => ({ kind, state })),
    [{ kind: "review", state: "active" }],
  );
  const observer = new Database(fixture.path, { readonly: true });
  assert.deepEqual(observer.prepare("SELECT state, reason_code AS reasonCode FROM runs").get(), {
    state: "publishing",
    reasonCode: null,
  });
  assert.deepEqual(
    observer
      .prepare(
        `SELECT publication.kind, publication.state, outbox.state AS outboxState,
          outbox.attempt_count AS attemptCount,
          outbox.authority_failure_count AS authorityFailureCount,
          outbox.last_error AS lastError
        FROM publications AS publication
        JOIN publication_outbox AS outbox ON outbox.publication_id = publication.id
        ORDER BY publication.kind`,
      )
      .all(),
    [
      {
        kind: "check_run",
        state: "planned",
        outboxState: "retryable_failed",
        attemptCount: 0,
        authorityFailureCount: 3,
        lastError: "authority_unavailable",
      },
      {
        kind: "review",
        state: "active",
        outboxState: "delivered",
        attemptCount: 1,
        authorityFailureCount: 0,
        lastError: null,
      },
    ],
  );
  observer.close();

  const recovered = worker(repository, new FixtureAuthority(), transport);
  assert.equal(await recovered.publishNext(27), true);
  assert.equal(await recovered.publishNext(28), false);
  const completed = new Database(fixture.path, { readonly: true });
  assert.equal(completed.prepare("SELECT state FROM runs").pluck().get(), "completed");
  assert.equal(
    completed
      .prepare(
        `SELECT attempt_count FROM publication_outbox
        WHERE state = 'delivered' ORDER BY attempt_count DESC`,
      )
      .pluck()
      .get(),
    1,
  );
  completed.close();
});

test("publication lease token fences expiry and same-owner ABA reclaim", async (context) => {
  const fixture = createDatabasePath();
  const reviewCase = blockingCase();
  insertValidatingRun(fixture.path, reviewCase);
  const repository = await openCoordinatorRepository(fixture.path);
  context.after(async () => {
    await repository.close();
    fixture.close();
  });
  commitPlan(repository, reviewCase);
  const first = repository.claimPublicationOutbox({
    leaseOwner: "same-owner",
    leaseExpiresAtMs: 20,
    atMs: 11,
  });
  assert.ok(first);
  assert.equal(
    repository.claimPublicationOutbox({
      leaseOwner: "same-owner",
      leaseExpiresAtMs: 21,
      atMs: 12,
    })?.outboxId === first.outboxId,
    false,
  );
  assert.throws(
    () =>
      repository.completePublicationOutbox({
        outboxId: first.outboxId,
        leaseOwner: "same-owner",
        leaseToken: first.leaseToken,
        remoteArtifactId: "late-remote",
        completionEventId: "late-completion",
        observation: exactObservation(first),
        atMs: 20,
      }),
    /not leased/,
  );
  const reclaimed = repository.claimPublicationOutbox({
    leaseOwner: "same-owner",
    leaseExpiresAtMs: 30,
    atMs: 20,
  });
  assert.ok(reclaimed);
  assert.equal(reclaimed.outboxId, first.outboxId);
  assert.notEqual(reclaimed.leaseToken, first.leaseToken);
  assert.equal(reclaimed.attemptCount, 2);
  assert.throws(
    () =>
      repository.retryPublicationOutbox({
        outboxId: first.outboxId,
        leaseOwner: "same-owner",
        leaseToken: first.leaseToken,
        errorCode: "stale-worker",
        releaseUnmutatedAttempt: false,
        availableAtMs: 21,
        atMs: 21,
      }),
    /not leased/,
  );
  const reclaimedInlineArtifacts = inlineArtifacts(reclaimed);
  const reservedCheck = repository.completePublicationOutbox({
    outboxId: reclaimed.outboxId,
    leaseOwner: "same-owner",
    leaseToken: reclaimed.leaseToken,
    remoteArtifactId: `remote-${reclaimed.kind}`,
    ...(reclaimedInlineArtifacts === undefined
      ? {}
      : { inlineArtifacts: reclaimedInlineArtifacts }),
    completionEventId: "reclaimed-completion",
    observation: exactObservation(reclaimed),
    siblingLeaseExpiresAtMs: 31,
    atMs: 21,
  });
  assert.ok(reservedCheck);
});

test("review delivery reserves its check against recovery until the same publisher claims it", async (context) => {
  const fixture = createDatabasePath();
  const reviewCase = blockingCase("run-live-publisher");
  insertValidatingRun(fixture.path, reviewCase);
  const repository = await openCoordinatorRepository(fixture.path);
  context.after(async () => {
    await repository.close();
    fixture.close();
  });
  commitPlan(repository, reviewCase);

  const localReview = repository.claimPublicationOutbox({
    runId: reviewCase.validatedReview.review.run_id,
    leaseOwner: "local-publisher",
    leaseExpiresAtMs: 20,
    atMs: 11,
  });
  assert.ok(localReview);
  assert.equal(localReview.kind, "review");

  assert.equal(
    repository.claimPublicationOutbox({
      leaseOwner: "startup-recovery",
      leaseExpiresAtMs: 21,
      atMs: 12,
    }),
    null,
  );

  assert.equal(
    repository.claimPublicationOutbox({
      runId: reviewCase.validatedReview.review.run_id,
      leaseOwner: "local-publisher",
      leaseExpiresAtMs: 21,
      atMs: 12,
    }),
    null,
  );

  const reviewInlineArtifacts = inlineArtifacts(localReview);
  const reservedCheck = repository.completePublicationOutbox({
    outboxId: localReview.outboxId,
    leaseOwner: "local-publisher",
    leaseToken: localReview.leaseToken,
    remoteArtifactId: "remote-review",
    ...(reviewInlineArtifacts === undefined ? {} : { inlineArtifacts: reviewInlineArtifacts }),
    completionEventId: "review-completed",
    observation: exactObservation(localReview),
    siblingLeaseExpiresAtMs: 23,
    atMs: 13,
  });
  assert.ok(reservedCheck);

  assert.equal(
    repository.claimPublicationOutbox({
      leaseOwner: "startup-recovery",
      leaseExpiresAtMs: 22,
      atMs: 14,
    }),
    null,
  );

  assert.equal(reservedCheck.kind, "check_run");
  assert.equal(reservedCheck.attemptCount, 0);
  assert.equal(
    repository.claimPublicationOutbox({
      runId: reviewCase.validatedReview.review.run_id,
      leaseOwner: "local-publisher",
      leaseExpiresAtMs: 23,
      atMs: 14,
    }),
    null,
  );
});

test("review acknowledgement reconciles every recoverable legacy Check state", async () => {
  for (const siblingState of [
    "expired_lease",
    "retryable_failed",
    "retryable_exhausted",
    "delivered",
  ] as const) {
    const fixture = createDatabasePath();
    const reviewCase = blockingCase(`run-legacy-${siblingState}`);
    insertValidatingRun(fixture.path, reviewCase);
    const repository = await openCoordinatorRepository(fixture.path);
    try {
      commitPlan(repository, reviewCase);
      const review = repository.claimPublicationOutbox({
        runId: reviewCase.validatedReview.review.run_id,
        leaseOwner: "upgrade-recovery",
        leaseExpiresAtMs: 20,
        atMs: 11,
      });
      assert.ok(review);
      assert.equal(review.kind, "review");
      const legacy = new Database(fixture.path);
      const check = legacy
        .prepare(
          `SELECT outbox.id AS outboxId, publication.id AS publicationId
          FROM publication_outbox AS outbox
          JOIN publications AS publication ON publication.id = outbox.publication_id
          WHERE publication.run_id = ? AND publication.kind = 'check_run'`,
        )
        .get(review.runId) as { readonly outboxId: string; readonly publicationId: string };
      if (siblingState === "expired_lease") {
        legacy
          .prepare(
            `UPDATE publication_outbox SET state = 'leased', attempt_count = 1,
              lease_owner = 'legacy-recovery', lease_token = 'legacy-token',
              lease_expires_at_ms = 12, updated_at_ms = 12 WHERE id = ?`,
          )
          .run(check.outboxId);
      } else if (siblingState === "retryable_failed" || siblingState === "retryable_exhausted") {
        legacy
          .prepare(
            `UPDATE publication_outbox SET state = 'retryable_failed', attempt_count = 1,
              available_at_ms = 12, last_error = 'legacy-transient', updated_at_ms = 12
            WHERE id = ?`,
          )
          .run(check.outboxId);
        if (siblingState === "retryable_exhausted") {
          legacy
            .prepare("UPDATE publication_outbox SET attempt_count = 3 WHERE id = ?")
            .run(check.outboxId);
        }
      } else {
        legacy
          .prepare(
            `UPDATE publications SET state = 'active', github_artifact_id = 'legacy-check',
              updated_at_ms = 12 WHERE id = ?`,
          )
          .run(check.publicationId);
        legacy
          .prepare(
            `UPDATE publication_outbox SET state = 'delivered', attempt_count = 1,
              delivered_at_ms = 12, updated_at_ms = 12 WHERE id = ?`,
          )
          .run(check.outboxId);
      }
      legacy.close();

      const reviewInlineArtifacts = inlineArtifacts(review);
      const continuation = repository.completePublicationOutbox({
        outboxId: review.outboxId,
        leaseOwner: "upgrade-recovery",
        leaseToken: review.leaseToken,
        remoteArtifactId: "recovered-review",
        ...(reviewInlineArtifacts === undefined ? {} : { inlineArtifacts: reviewInlineArtifacts }),
        completionEventId: `review-completed-${siblingState}`,
        observation: exactObservation(review),
        siblingLeaseExpiresAtMs: 23,
        atMs: 13,
      });
      if (siblingState === "delivered") {
        assert.equal(continuation, null);
        const observer = new Database(fixture.path, { readonly: true });
        assert.equal(observer.prepare("SELECT state FROM runs").pluck().get(), "completed");
        observer.close();
      } else {
        assert.ok(continuation);
        assert.equal(continuation.kind, "check_run");
        assert.equal(continuation.attemptCount, siblingState === "retryable_exhausted" ? 3 : 1);
        assert.equal(continuation.leaseExpiresAtMs, 23);
        assert.equal(continuation.recoveryOnly, siblingState === "retryable_exhausted");
      }
    } finally {
      await repository.close();
      fixture.close();
    }
  }
});

test("review acknowledgement preserves a legacy Check retry deadline", async (context) => {
  const fixture = createDatabasePath();
  const reviewCase = blockingCase("run-legacy-check-backoff");
  insertValidatingRun(fixture.path, reviewCase);
  const repository = await openCoordinatorRepository(fixture.path);
  context.after(async () => {
    await repository.close();
    fixture.close();
  });
  commitPlan(repository, reviewCase);
  const review = repository.claimPublicationOutbox({
    runId: reviewCase.validatedReview.review.run_id,
    leaseOwner: "upgrade-recovery",
    leaseExpiresAtMs: 50,
    atMs: 11,
  });
  assert.ok(review);
  const legacy = new Database(fixture.path);
  legacy
    .prepare(
      `UPDATE publication_outbox SET state = 'retryable_failed', attempt_count = 1,
        available_at_ms = 30, last_error = 'legacy-transient', updated_at_ms = 12
      WHERE publication_id = (
        SELECT id FROM publications WHERE run_id = ? AND kind = 'check_run'
      )`,
    )
    .run(review.runId);
  legacy.close();
  const reviewInlineArtifacts = inlineArtifacts(review);
  const completion = (atMs: number, siblingLeaseExpiresAtMs: number) =>
    repository.completePublicationOutbox({
      outboxId: review.outboxId,
      leaseOwner: "upgrade-recovery",
      leaseToken: review.leaseToken,
      remoteArtifactId: "recovered-review",
      ...(reviewInlineArtifacts === undefined ? {} : { inlineArtifacts: reviewInlineArtifacts }),
      completionEventId: "review-completed-after-check-backoff",
      observation: exactObservation(review),
      siblingLeaseExpiresAtMs,
      atMs,
    });

  assert.equal(completion(13, 40), null);
  assert.equal(
    repository.getNextPublicationOutboxWakeAt({
      workflow: "pull_request_review",
      afterMs: 13,
    }),
    30,
  );
  const continuation = repository.claimPublicationOutbox({
    runId: review.runId,
    leaseOwner: "upgrade-recovery",
    leaseExpiresAtMs: 40,
    atMs: 30,
  });
  assert.ok(continuation);
  assert.equal(continuation.attemptCount, 2);
});

test("restart after Check reservation retains its only mutation attempt", async (context) => {
  const fixture = createDatabasePath();
  const reviewCase = blockingCase("run-reserved-check-restart");
  insertValidatingRun(fixture.path, reviewCase, 1);
  const repository = await openCoordinatorRepository(fixture.path);
  context.after(async () => {
    await repository.close();
    fixture.close();
  });
  commitPlan(repository, reviewCase);
  const review = repository.claimPublicationOutbox({
    runId: reviewCase.validatedReview.review.run_id,
    leaseOwner: "local-publisher",
    leaseExpiresAtMs: 20,
    atMs: 11,
  });
  assert.ok(review);
  const reviewInlineArtifacts = inlineArtifacts(review);
  const reservedCheck = repository.completePublicationOutbox({
    outboxId: review.outboxId,
    leaseOwner: "local-publisher",
    leaseToken: review.leaseToken,
    remoteArtifactId: "remote-review",
    ...(reviewInlineArtifacts === undefined ? {} : { inlineArtifacts: reviewInlineArtifacts }),
    completionEventId: "review-completed-before-restart",
    observation: exactObservation(review),
    siblingLeaseExpiresAtMs: 20,
    atMs: 12,
  });
  assert.ok(reservedCheck);
  assert.equal(reservedCheck.attemptCount, 0);
  assert.equal(
    repository.getNextPublicationOutboxWakeAt({
      workflow: "pull_request_review",
      afterMs: 12,
    }),
    20,
  );

  const transport = new FakeGitHubPublicationTransport();
  assert.equal(await worker(repository, new FixtureAuthority(), transport).publishNext(21), true);
  const observer = new Database(fixture.path, { readonly: true });
  assert.deepEqual(
    observer
      .prepare(
        `SELECT outbox.attempt_count AS attemptCount, run.state
        FROM publication_outbox AS outbox
        JOIN publications AS publication ON publication.id = outbox.publication_id
        JOIN runs AS run ON run.id = outbox.run_id
        WHERE publication.kind = 'check_run'`,
      )
      .get(),
    { attemptCount: 1, state: "completed" },
  );
  observer.close();
});

test("a second worker with the same owner cannot steal the reserved Check token", async (context) => {
  const fixture = createDatabasePath();
  const reviewCase = blockingCase("run-parallel-same-owner");
  insertValidatingRun(fixture.path, reviewCase);
  const repository = await openCoordinatorRepository(fixture.path);
  context.after(async () => {
    await repository.close();
    fixture.close();
  });
  commitPlan(repository, reviewCase);
  const transport = new FakeGitHubPublicationTransport();
  const first = worker(repository, new FixtureAuthority(), transport);
  const second = worker(repository, new FixtureAuthority(), transport);

  assert.equal(await first.publishNext(11), true);
  assert.equal(await second.publishNext(12), false);
  assert.equal(await first.publishNext(12), true);
  assert.deepEqual(
    transport.snapshot().map(({ kind, state }) => ({ kind, state })),
    [
      { kind: "check_run", state: "active" },
      { kind: "review", state: "active" },
    ],
  );
});

test("subject fence rejects a second active same-head run before publication planning", async () => {
  const fixture = createDatabasePath();
  const first = blockingCase("run-review-42", "First pending");
  const second = blockingCase("run-review-43", "Second pending");
  insertValidatingRun(fixture.path, first);
  assert.throws(() => insertValidatingRun(fixture.path, second), /UNIQUE constraint failed/);
  const repository = await openCoordinatorRepository(fixture.path);
  commitPlan(repository, first);
  const observer = new Database(fixture.path, { readonly: true });
  assert.deepEqual(observer.prepare("SELECT id, state FROM runs ORDER BY id").all(), [
    { id: "run-review-42", state: "publishing" },
  ]);
  assert.equal(observer.prepare("SELECT COUNT(*) FROM publications").pluck().get(), 2);
  assert.equal(observer.prepare("SELECT COUNT(*) FROM publication_outbox").pluck().get(), 2);
  observer.close();
  await repository.close();
  fixture.close();
});

test("fake update refuses a human-owned predecessor without mutating it", async () => {
  const fixture = createDatabasePath();
  const first = blockingCase("run-review-42", "First");
  insertValidatingRun(fixture.path, first);
  let repository = await openCoordinatorRepository(fixture.path);
  const transport = new FakeGitHubPublicationTransport();
  commitPlan(repository, first);
  let publisher = worker(repository, new FixtureAuthority(), transport);
  await publisher.publishNext(11);
  await publisher.publishNext(12);
  await repository.close();

  transport.seedHumanArtifact({
    remoteArtifactId: "human-predecessor",
    kind: "review",
    installationId: "10001",
    repositoryId: "20002",
    subjectNumber: 42,
    headSha: "b".repeat(40),
    payloadDigest: testDigest("e"),
  });
  const tamper = new Database(fixture.path);
  tamper
    .prepare(
      `UPDATE publications SET github_artifact_id = 'human-predecessor'
      WHERE kind = 'review' AND state = 'active'`,
    )
    .run();
  tamper.close();
  const humanBefore = transport
    .snapshot()
    .find(({ remoteArtifactId }) => remoteArtifactId === "human-predecessor");

  const second = blockingCase("run-review-43", "Second");
  insertValidatingRun(fixture.path, second);
  repository = await openCoordinatorRepository(fixture.path);
  commitPlan(repository, second, 20);
  publisher = worker(repository, new FixtureAuthority(), transport);
  assert.equal(await publisher.publishNext(21), true);
  assert.deepEqual(
    transport.snapshot().find(({ remoteArtifactId }) => remoteArtifactId === "human-predecessor"),
    humanBefore,
  );
  const observer = new Database(fixture.path, { readonly: true });
  assert.deepEqual(
    observer
      .prepare("SELECT state, reason_code AS reasonCode FROM runs WHERE id = ?")
      .get(second.validatedReview.review.run_id),
    { state: "failed", reasonCode: "publication_failed" },
  );
  observer.close();
  await repository.close();
  fixture.close();
});

// The review number corresponds to artifacts visible on the PR, so only published runs count toward
// it.
test("published review runs are counted per subject without the asking run", async () => {
  const fixture = createDatabasePath();
  const reviewCase = blockingCase("run-iteration");
  insertValidatingRun(fixture.path, reviewCase);
  const repository = await openCoordinatorRepository(fixture.path);
  const subject = { installationId: "10001", repositoryId: "20002", subjectNumber: 42 };
  commitPlan(repository, reviewCase);
  assert.equal(
    repository.countPublishedReviewRuns({ ...subject, excludingRunId: "run-next" }),
    0,
    "a planned publication has not yet left a comment on the PR",
  );
  const publisher = worker(
    repository,
    new FixtureAuthority(),
    new FakeGitHubPublicationTransport(),
  );
  assert.equal(await publisher.publishNext(11), true);
  assert.equal(await publisher.publishNext(12), true);

  assert.equal(repository.countPublishedReviewRuns({ ...subject, excludingRunId: "run-next" }), 1);
  assert.equal(
    repository.countPublishedReviewRuns({ ...subject, excludingRunId: "run-iteration" }),
    0,
    "a run does not count itself in its own prior run index",
  );
  assert.equal(
    repository.countPublishedReviewRuns({
      ...subject,
      subjectNumber: 43,
      excludingRunId: "run-next",
    }),
    0,
  );
  await repository.close();
  fixture.close();
});

// A prior finding gets a visible status only if its publication reached the PR.
test("prior subject findings are read from delivered publications with their inline comment", async () => {
  const fixture = createDatabasePath();
  const first = blockingCase("run-prior-1");
  insertValidatingRun(fixture.path, first);
  const repository = await openCoordinatorRepository(fixture.path);
  const subject = { installationId: "10001", repositoryId: "20002", subjectNumber: 42 };
  commitPlan(repository, first);
  assert.deepEqual(
    repository.listPriorSubjectFindings({ ...subject, excludingRunId: "run-next" }),
    { priorHeadSha: null, findings: [], seenPoints: [] },
    "a planned but undelivered publication yields no prior findings",
  );
  const publisher = worker(
    repository,
    new FixtureAuthority(),
    new FakeGitHubPublicationTransport(),
  );
  assert.equal(await publisher.publishNext(11), true);
  assert.equal(await publisher.publishNext(12), true);

  const prior = repository.listPriorSubjectFindings({ ...subject, excludingRunId: "run-next" });
  assert.equal(prior.priorHeadSha, first.validatedReview.review.head_sha);
  assert.equal(prior.findings.length, 1);
  assert.deepEqual(prior.findings[0]?.location, {
    type: "diff",
    path: "src/publisher.ts",
    side: "RIGHT",
    line: 42,
  });
  assert.equal(prior.findings[0]?.category, "reliability");
  assert.match(prior.findings[0]?.fingerprint ?? "", /^sha256:[0-9a-f]{64}$/u);
  assert.match(prior.findings[0]?.remoteCommentId ?? "", /:inline:grom-/u);
  assert.deepEqual(
    repository.listPriorSubjectFindings({ ...subject, excludingRunId: "run-prior-1" }),
    { priorHeadSha: null, findings: [], seenPoints: [] },
    "a run does not become a prior finding for itself",
  );
  assert.deepEqual(
    repository.listPriorSubjectFindings({
      ...subject,
      subjectNumber: 43,
      excludingRunId: "run-next",
    }),
    { priorHeadSha: null, findings: [], seenPoints: [] },
  );
  await repository.close();
  fixture.close();
});

// Quarantined and policy-suppressed findings have visible locations but no prior status. A later
// run must not count them as missed findings.
test("a finding suppressed by a policy citation leaves unrelated inline findings eligible for supersession", async () => {
  const fixture = createDatabasePath();
  const head = "b".repeat(40);
  const first = lifecycleCase("run-inline-first", head, true);
  insertValidatingRun(fixture.path, first);
  let repository = await openCoordinatorRepository(fixture.path);
  commitPlan(repository, first);
  const transport = new FakeGitHubPublicationTransport();
  let publisher = worker(repository, new FixtureAuthority(), transport);
  assert.equal(await publisher.publishNext(11), true);
  assert.equal(await publisher.publishNext(12), true);
  await repository.close();
  const observer = new Database(fixture.path, { readonly: true });
  const priorArtifact = observer
    .prepare("SELECT finding_id AS findingId FROM finding_inline_artifacts")
    .pluck()
    .get() as string;

  const item = testEvidence("run-inline-second:evidence");
  const second = createTestReviewCase({
    runId: "run-inline-second",
    headSha: head,
    evidence: [item],
    findings: [
      testFinding(
        "run-inline-second:finding",
        { type: "diff", path: "src/quota.ts", side: "RIGHT", line: 7 },
        [item],
      ),
    ],
  });
  insertValidatingRun(fixture.path, second);
  repository = await openCoordinatorRepository(fixture.path);
  commitPlan(repository, second, 20, [
    testFinding("run-inline-second:suppressed", { type: "file", path: "src/policy.ts", line: 3 }, [
      item,
    ]),
  ]);
  publisher = worker(repository, new FixtureAuthority(), transport);
  assert.equal(await publisher.publishNext(21), true);
  assert.equal(await publisher.publishNext(22), true);

  // A suppressed finding has a null finding_id. Exclude nulls from the NOT IN subquery or the prior
  // inline finding will never be superseded.
  assert.deepEqual(
    observer
      .prepare("SELECT finding_id AS findingId, state FROM finding_inline_artifacts ORDER BY state")
      .all()
      .map((row) => {
        const artifact = row as { readonly findingId: string; readonly state: string };
        return { prior: artifact.findingId === priorArtifact, state: artifact.state };
      }),
    [
      { prior: false, state: "active" },
      { prior: true, state: "superseded" },
    ],
  );
  observer.close();
  await repository.close();
  fixture.close();
});

// A prior finding gets its later status once. Republishing the area must not add another delta
// entry for the same defect.
test("prior findings keep only the latest word on each area and forget closed ones", async () => {
  const fixture = createDatabasePath();
  const subject = { installationId: "10001", repositoryId: "20002", subjectNumber: 42 };
  const transport = new FakeGitHubPublicationTransport();
  const observer = new Database(fixture.path);
  const publish = async (
    reviewCase: TestReviewCase,
    createdAtMs: number,
    priorSubject?: Parameters<typeof publicationPlan>[1],
  ) => {
    insertValidatingRun(fixture.path, reviewCase);
    observer
      .prepare("UPDATE runs SET created_at_ms = ?, updated_at_ms = ? WHERE id = ?")
      .run(createdAtMs, createdAtMs, reviewCase.validatedReview.review.run_id);
    const repository = await openCoordinatorRepository(fixture.path);
    const outboxAt = createdAtMs + 10;
    commitPlan(repository, reviewCase, outboxAt, [], publicationPlan(reviewCase, priorSubject));
    const publisher = worker(repository, new FixtureAuthority(), transport);
    assert.equal(await publisher.publishNext(outboxAt + 1), true);
    assert.equal(await publisher.publishNext(outboxAt + 2), true);
    await repository.close();
  };
  const prior = async () => {
    const repository = await openCoordinatorRepository(fixture.path);
    const value = repository.listPriorSubjectFindings({ ...subject, excludingRunId: "run-next" });
    await repository.close();
    return value;
  };
  const at = (path: string, line: number) => ({ type: "diff", path, side: "RIGHT", line }) as const;

  const firstItem = testEvidence("run-area-1:evidence");
  await publish(
    createTestReviewCase({
      runId: "run-area-1",
      headSha: "1".repeat(40),
      evidence: [firstItem],
      findings: [
        testFinding("area-first", at("src/publisher.ts", 42), [firstItem]),
        testFinding("area-untouched", at("src/quota.ts", 7), [firstItem]),
      ],
    }),
    100,
  );
  const afterFirst = await prior();
  const untouched = afterFirst.findings.find(({ location }) =>
    location.type === "diff" ? location.path === "src/quota.ts" : false,
  );
  assert.ok(untouched);

  const secondItem = testEvidence("run-area-2:evidence");
  await publish(
    createTestReviewCase({
      runId: "run-area-2",
      headSha: "2".repeat(40),
      evidence: [secondItem],
      findings: [testFinding("area-restated", at("src/publisher.ts", 44), [secondItem])],
    }),
    200,
  );
  const afterSecond = await prior();
  assert.deepEqual(
    afterSecond.findings.map(({ title }) => title).sort(),
    ["Finding area-restated", "Finding area-untouched"],
    "restating an area replaces the prior finding in that area",
  );
  const restated = afterSecond.findings.find(({ title }) => title === "Finding area-restated");
  assert.ok(restated);
  assert.match(restated.remoteCommentId ?? "", /:inline:grom-/u);

  const thirdItem = testEvidence("run-area-3:evidence");
  await publish(
    createTestReviewCase({
      runId: "run-area-3",
      headSha: "3".repeat(40),
      evidence: [thirdItem],
      findings: [],
      priorFindingStatuses: [
        { fingerprint: restated.fingerprint, status: "fixed", evidence: [thirdItem] },
        { fingerprint: untouched.fingerprint, status: "still_open" },
      ],
    }),
    300,
    {
      ...subject,
      subjectUrl: "https://github.com/acme/widgets/pull/42",
      findings: afterSecond.findings,
      seenPoints: afterSecond.seenPoints,
      changedPathsSincePriorHead: null,
    },
  );
  assert.deepEqual(
    (await prior()).findings.map(({ title }) => title),
    ["Finding area-untouched"],
    "a closed prior finding is removed while an open un-restated one stays",
  );
  assert.equal((await prior()).seenPoints.length, 3);
  observer.close();
  fixture.close();
});

test("a quarantined later finding does not take over the area of a live prior one", async () => {
  const fixture = createDatabasePath();
  const subject = { installationId: "10001", repositoryId: "20002", subjectNumber: 42 };
  const transport = new FakeGitHubPublicationTransport();
  const observer = new Database(fixture.path);
  const publish = async (reviewCase: TestReviewCase, createdAtMs: number) => {
    insertValidatingRun(fixture.path, reviewCase);
    observer
      .prepare("UPDATE runs SET created_at_ms = ?, updated_at_ms = ? WHERE id = ?")
      .run(createdAtMs, createdAtMs, reviewCase.validatedReview.review.run_id);
    const repository = await openCoordinatorRepository(fixture.path);
    const outboxAt = createdAtMs + 10;
    commitPlan(repository, reviewCase, outboxAt);
    const publisher = worker(repository, new FixtureAuthority(), transport);
    assert.equal(await publisher.publishNext(outboxAt + 1), true);
    assert.equal(await publisher.publishNext(outboxAt + 2), true);
    await repository.close();
  };
  const at = (path: string, line: number) => ({ type: "diff", path, side: "RIGHT", line }) as const;
  const firstItem = testEvidence("run-live-1:evidence");
  await publish(
    createTestReviewCase({
      runId: "run-live-1",
      headSha: "1".repeat(40),
      evidence: [firstItem],
      findings: [testFinding("live-prior", at("src/publisher.ts", 42), [firstItem])],
    }),
    100,
  );
  const secondItem = testEvidence("run-live-2:evidence");
  await publish(
    createTestReviewCase({
      runId: "run-live-2",
      headSha: "2".repeat(40),
      evidence: [secondItem],
      findings: [
        testFinding("live-elsewhere", at("src/quota.ts", 7), [secondItem]),
        testFinding("live-quarantined", at("src/publisher.ts", 44), [secondItem]),
      ],
      invalidFindingIds: ["live-quarantined"],
    }),
    200,
  );
  const repository = await openCoordinatorRepository(fixture.path);
  const prior = repository.listPriorSubjectFindings({ ...subject, excludingRunId: "run-next" });
  await repository.close();
  assert.deepEqual(prior.findings.map(({ title }) => title).sort(), [
    "Finding live-elsewhere",
    "Finding live-prior",
  ]);
  observer.close();
  fixture.close();
});

test("prior seen points include the quarantined and the policy-suppressed finding", async () => {
  const fixture = createDatabasePath();
  const item = testEvidence("run-seen:evidence");
  const reviewCase = createTestReviewCase({
    runId: "run-seen",
    evidence: [item],
    findings: [
      testFinding(
        "run-seen:finding",
        { type: "diff", path: "src/publisher.ts", side: "RIGHT", line: 42 },
        [item],
      ),
      testFinding("run-seen:quarantined", { type: "file", path: "src/quota.ts", line: 7 }, [item]),
    ],
    invalidFindingIds: ["run-seen:quarantined"],
  });
  const suppressed = testFinding(
    "run-seen:suppressed",
    { type: "file", path: "src/policy.ts", line: 3 },
    [item],
  );
  insertValidatingRun(fixture.path, reviewCase);
  const repository = await openCoordinatorRepository(fixture.path);
  const subject = { installationId: "10001", repositoryId: "20002", subjectNumber: 42 };
  commitPlan(repository, reviewCase, 10, [suppressed]);
  const publisher = worker(
    repository,
    new FixtureAuthority(),
    new FakeGitHubPublicationTransport(),
  );
  assert.equal(await publisher.publishNext(11), true);
  assert.equal(await publisher.publishNext(12), true);

  const prior = repository.listPriorSubjectFindings({ ...subject, excludingRunId: "run-next" });
  assert.deepEqual(
    prior.findings.map(({ location }) => location),
    [{ type: "diff", path: "src/publisher.ts", side: "RIGHT", line: 42 }],
    "only findings that passed evidence validation receive a prior fate",
  );
  assert.deepEqual(
    [...prior.seenPoints]
      .map(({ location }) =>
        location.type === "diff" || location.type === "file" ? location.path : "",
      )
      .sort(),
    ["src/policy.ts", "src/publisher.ts", "src/quota.ts"],
  );
  await repository.close();
  fixture.close();
});

test("TrustedPublicationWorker honors claim maxRetryBackoffMs when retryBackoffMs is omitted", async () => {
  const fixture = createDatabasePath();
  const reviewCase = blockingCase("run-backoff-15s");
  insertValidatingRun(fixture.path, reviewCase, 3, 15_000);
  const repository = await openCoordinatorRepository(fixture.path);
  commitPlan(repository, reviewCase, 10);
  const failingTransport = new FakeGitHubPublicationTransport();
  failingTransport.execute = async () => {
    throw new PublicationTransportError("github_http_502", true);
  };
  const publisher = new TrustedPublicationWorker(
    repository,
    new FixtureAuthority(),
    failingTransport,
    {
      leaseOwner: "publisher-1",
      leaseDurationMs: 60_000,
      workflow: "pull_request_review",
      runId: "run-backoff-15s",
      now: () => 100,
    },
  );
  assert.equal(await publisher.publishNext(100), true);
  assert.equal(publisher.lastStopReason, "publication_retry_scheduled");
  assert.equal(
    repository.getNextPublicationOutboxWakeAt({
      workflow: "pull_request_review",
      afterMs: 100,
      runId: "run-backoff-15s",
    }),
    15_100,
  );
  await repository.close();
  fixture.close();
});
