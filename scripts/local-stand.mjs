#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { claudeMessagesGatewayReady } from "../dist/engines/claude-auth-status.js";
import { ClaudeSubscriptionEngine } from "../dist/engines/claude-subscription-engine.js";
import { CodexSubscriptionEngine } from "../dist/engines/codex-subscription-engine.js";
import {
  digestJson,
  executeEngine,
  issueSpecificationContractVersion,
  issueSpecificationSchemaId,
  triageContractVersion,
  triageSchemaId,
} from "../dist/engines/contract.js";
import { anthropicGatewayHeaderSecrets } from "../dist/engines/local-review-engine.js";
import { createLocalGitReviewSource } from "../dist/git-review-source.js";
import {
  addDuplicateEvidenceToGitHubTriageContext,
  buildGitHubTriageContext,
  computeIssueRevisionDigests,
  enrichGitHubTriageContext,
  issueSpecificationPromptContent,
} from "../dist/github-triage-context.js";
import { resolveRepositoryEnvironment } from "../dist/github-repository-snapshot.js";
import {
  normalizedFindingFingerprint,
  reducedFindingLocation,
} from "../dist/finding-fingerprint.js";
import {
  buildGitHubReviewContext,
  enrichGitHubReviewContext,
  enrichGitHubReviewConversation,
  withGitHubReviewPriorFindings,
} from "../dist/github-review-context.js";
import { parseGromConfig, resolveOutputLanguage } from "../dist/grom-config.js";
import {
  renderIssueAnalysis,
  restoreIssueAnalysis,
  validateIssueAnalysisResult,
} from "../dist/issue-analysis.js";
import { validateIssueSpecificationResult } from "../dist/issue-specification-v2.js";
import {
  cleanupStandSnapshot,
  commitStandSnapshot,
  reserveStandSnapshot,
  StandSnapshotReservationChangedError,
  StandSnapshotReservationIdentityError,
} from "./local-stand-snapshot.mjs";
import {
  issueTriagePolicyHash,
  resolveSpecificationOutputLanguage,
} from "../dist/live-issue-triage-processor.js";
import { priorStatusRefusal, subjectEvidence } from "../dist/review-delivery.js";
import { evaluateReviewRun } from "../dist/review-eval.js";
import { createReviewPolicy } from "../dist/review-policy.js";
import { validateContextManifest, validateReviewOutput } from "../dist/review-validation.js";

class StandFailure extends Error {}

process.on("uncaughtException", (error) => {
  if (!(error instanceof StandFailure)) throw error;
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 2;
});

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const option = (name, fallback = null) =>
  argv.find((value) => value.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const stage = option("stage", "review");
const evalCaseId = option("eval-case");
const evalVariant = option("eval-variant", "faulty");
const engineKind = option("engine", "claude");
const configPath = option("config", "fixtures/stand/instance.yaml");
const repositoryRoot = resolve(option("repo-root", root));
const issueInputPath = option("issue-input");
const analysisCaseVersion = "stand-issue-analysis-case.v1";
const specificationCaseVersion = "stand-issue-specification-case.v1";
const issueInput =
  issueInputPath === null
    ? null
    : validateIssueInput(JSON.parse(readFileSync(issueInputPath, "utf8")));
const reconsiderationPath = option("reconsideration-from");
const previousSnapshot =
  reconsiderationPath === null ? null : JSON.parse(readFileSync(reconsiderationPath, "utf8"));
const priorPath = option("prior-from");
const priorSnapshot = priorPath === null ? null : JSON.parse(readFileSync(priorPath, "utf8"));
const discussionPath = option("discussion");
const discussion = discussionPath === null ? [] : JSON.parse(readFileSync(discussionPath, "utf8"));
const runId = previousSnapshot === null ? "stand" : `stand-reconsideration-${Date.now()}`;
const corpus = JSON.parse(readFileSync(join(root, "fixtures/stand/corpus.v1.json"), "utf8"));
const selectedCase = evalCaseId === null ? null : corpus.cases.find(({ id }) => id === evalCaseId);
const sha256Text = (value) => createHash("sha256").update(value).digest("hex");

if (!["source", "context", "review", "analysis", "specification"].includes(stage))
  fail("--stage must be source, context, review, analysis or specification");
if (!["faulty", "fixed"].includes(evalVariant)) fail("--eval-variant must be faulty or fixed");
if (!["codex", "claude"].includes(engineKind)) fail("--engine must be codex or claude");
const claudeCredential = process.env.GROM_STAND_CLAUDE_CREDENTIAL || "gateway";
const claudeRuntime = process.env.GROM_STAND_CLAUDE_RUNTIME || "agent_sdk";
const codexCredential = process.env.GROM_STAND_CODEX_CREDENTIAL || "subscription";
if (!["gateway", "api_key"].includes(claudeCredential)) {
  fail("GROM_STAND_CLAUDE_CREDENTIAL must be gateway or api_key");
}
if (!["agent_sdk", "messages_api"].includes(claudeRuntime)) {
  fail("GROM_STAND_CLAUDE_RUNTIME must be agent_sdk or messages_api");
}
if (!["subscription", "api_key"].includes(codexCredential)) {
  fail("GROM_STAND_CODEX_CREDENTIAL must be subscription or api_key");
}
if (evalCaseId !== null && selectedCase === undefined) fail(`unknown eval case: ${evalCaseId}`);
if (evalVariant === "fixed" && selectedCase?.fixed_head_sha === undefined) {
  fail(`eval case ${evalCaseId} has no fixed twin`);
}
if (
  priorSnapshot !== null &&
  (typeof priorSnapshot.review?.head_sha !== "string" ||
    !Array.isArray(priorSnapshot.review.findings))
) {
  fail("--prior-from must be a stand snapshot written by --snapshot-output");
}
if (priorPath !== null && reconsiderationPath !== null) {
  fail("--prior-from cannot be combined with --reconsideration-from");
}
if (
  issueInput !== null &&
  (evalCaseId !== null ||
    reconsiderationPath !== null ||
    discussionPath !== null ||
    priorPath !== null)
) {
  fail("--issue-input cannot be combined with review eval or reconsideration options");
}
if (stage === "specification" && issueInput?.schema_version !== specificationCaseVersion) {
  fail(`specification stage requires --issue-input=<path> of ${specificationCaseVersion}`);
}
if (stage === "analysis" && issueInput?.schema_version !== analysisCaseVersion) {
  fail(`analysis stage requires --issue-input=<path> of ${analysisCaseVersion}`);
}
if (stage === "review" && issueInput !== null) {
  fail("review stage cannot use --issue-input");
}
if (issueInput !== null && option("repository") !== null) {
  fail("--repository cannot be combined with --issue-input; repository identity belongs to input");
}

const positional = argv.filter((value) => !value.startsWith("--"));
const baseSha = selectedCase?.base_sha ?? positional[0];
const headSha =
  issueInput !== null
    ? baseSha
    : selectedCase === null
      ? positional[1]
      : evalVariant === "fixed"
        ? selectedCase.fixed_head_sha
        : selectedCase.faulty_head_sha;
if (baseSha === undefined || headSha === undefined) {
  fail(
    "usage: local-stand.mjs <baseSha> <headSha> [--repo-root=<path>] or " +
      "--eval-case=<id> --eval-variant=faulty|fixed --repo-root=<path> or " +
      "local-stand.mjs <baseSha> --issue-input=<path> --stage=analysis|specification --repo-root=<path>",
  );
}

const repositorySlug =
  issueInput === null
    ? (selectedCase?.repository ?? option("repository", "example/repo"))
    : `${issueInput.repository.owner}/${issueInput.repository.name}`;
const coordinates = repositorySlug.split("/");
if (coordinates.length !== 2 || coordinates.some((value) => value.length === 0)) {
  fail("--repository must be owner/name");
}
const [owner, name] = coordinates;
const controller = new AbortController();
const source = await createLocalGitReviewSource({
  repositoryPath: repositoryRoot,
  baseSha,
  headSha,
  knownSecrets: forbiddenCredentials(),
  signal: controller.signal,
});
process.once("SIGINT", () => controller.abort());
process.once("SIGTERM", () => controller.abort());
let isolatedCredentialDirectory = null;
let reservedSnapshot = null;
process.once("exit", () => {
  try {
    cleanupRuntimeArtifacts();
  } catch {}
});

try {
  if (
    selectedCase?.minimum_changed_files !== undefined &&
    source.diff.inventory.length < selectedCase.minimum_changed_files
  ) {
    fail(
      `eval case requires at least ${String(selectedCase.minimum_changed_files)} changed files; ` +
        `source has ${String(source.diff.inventory.length)}`,
    );
  }
  if (
    selectedCase?.minimum_diff_bytes !== undefined &&
    source.diff.byteLength < selectedCase.minimum_diff_bytes
  ) {
    fail(
      `eval case requires at least ${String(selectedCase.minimum_diff_bytes)} diff bytes; ` +
        `source has ${String(source.diff.byteLength)}`,
    );
  }
  say(
    JSON.stringify({
      stage: "source",
      repository: repositorySlug,
      baseSha: source.baseSha,
      headSha: source.headSha,
      mergeBaseSha: source.mergeBaseSha,
      changedFiles: source.diff.inventory.length,
      inventoryDigest: source.diff.inventoryDigest,
      diffBytes: source.diff.byteLength,
      diffDigest: source.diff.digest,
      omissions: source.omissions,
    }),
  );
  if (stage !== "source") {
    if (issueInput === null) await runContextOrReview();
    else await runContextOrSpecification();
  }
} finally {
  source.dispose();
  cleanupRuntimeArtifacts();
}

async function runContextOrReview() {
  const instanceConfig = parseGromConfig(readFileSync(resolve(root, configPath), "utf8"));
  const environment = await resolveRepositoryEnvironment({
    snapshot: source.baseSnapshot,
    changedPaths: source.diff.inventory.map(({ path }) => path),
    instanceConfig,
  });
  const policy = createReviewPolicy(environment.configurationDigest);
  const title = selectedCase?.title ?? `Review ${source.headSha}`;
  const body = selectedCase?.body ?? "Local semantic review.";
  const pullRequestNumber = selectedCase?.pull_request_number ?? 1;
  const baseRef = selectedCase?.base_ref ?? "main";
  const headRef = selectedCase?.head_ref ?? "stand";
  const pullRequestAuthor = selectedCase?.pull_request_author ?? {
    id: 1,
    login: "local",
    type: "User",
  };
  const linkedIssue = selectedCase?.linked_issue ?? null;
  const linkedIssueComments = selectedCase?.linked_issue_comments ?? [];
  const mentionedIssues = selectedCase?.mentioned_issues ?? [];
  const repositoryPermissions = selectedCase?.repository_permissions ?? [];
  const retrievedAtMs = Date.parse(selectedCase?.context_retrieved_at ?? "1970-01-01T00:00:00Z");
  if (!Number.isFinite(retrievedAtMs))
    fail("eval case context_retrieved_at must be an ISO timestamp");
  const observed = {
    repository: { id: "1", owner, name },
    baseRef,
    headRef,
    observation: {
      installationId: "1",
      repositoryId: "1",
      subjectNumber: pullRequestNumber,
      baseSha: source.baseSha,
      headSha: source.headSha,
      mergeBaseSha: source.mergeBaseSha,
      policyHash: policy.policyHash,
      configurationHash: policy.configurationHash,
      targetRevisionDigest: digestJson({ title, body }),
      targetEligible: true,
      canDismissOwnReview: false,
    },
  };
  const api = localContextApi({
    title,
    body,
    pullRequestNumber,
    baseRef,
    headRef,
    pullRequestAuthor,
    linkedIssue,
    linkedIssueComments,
    mentionedIssues,
    repositoryPermissions,
  });
  let context = await buildGitHubReviewContext({
    api,
    observed,
    runId,
    policy,
    retrievedAtMs,
    revision: {
      mergeBaseSha: source.mergeBaseSha,
      inventory: source.diff.inventory,
      inventoryDigest: source.diff.inventoryDigest,
      diffDigest: source.diff.digest,
      diffBytes: source.diff.byteLength,
      anchorRanges: source.diff.anchorRanges,
      snapshotFiles: source.snapshotFiles,
    },
  });
  context = enrichGitHubReviewContext(context, environment, policy, null, retrievedAtMs);
  context = await enrichGitHubReviewConversation(context, {
    api,
    observed,
    appSlug: "grom-app",
    limits: environment.config.review.conversation,
    retrievedAtMs,
  });
  if (priorSnapshot !== null && !environment.config.review.sections.delta) {
    fail("--prior-from requires review.sections.delta in the stand config");
  }
  const priorFindings = priorSubjectFindings(pullRequestNumber);
  context = withGitHubReviewPriorFindings(context, priorFindings, retrievedAtMs);
  const manifest = context.contextManifest;
  if (selectedCase?.linked_issue !== undefined) {
    const prompt = JSON.parse(context.promptContent);
    const target = manifest.target;
    const conversation = manifest.conversation;
    const projectedComments = conversation.items.map(
      ({ kind, author_role, actor_id, actor_login, created_at, body }) => ({
        kind,
        author_role,
        actor_id,
        actor_login,
        created_at,
        body,
      }),
    );
    // Author roles are computed via `conversationAuthorRole` because context verification compares projections directly.
    const expectedAuthorRole = (login, association) =>
      login === "grom-app[bot]"
        ? "grom"
        : login === pullRequestAuthor.login
          ? "author"
          : ["OWNER", "MEMBER", "COLLABORATOR"].includes(association)
            ? "maintainer"
            : ["CONTRIBUTOR", "FIRST_TIMER", "FIRST_TIME_CONTRIBUTOR"].includes(association)
              ? "contributor"
              : "other";
    const expectedComments = linkedIssueComments.map(
      ({ body, created_at, user, author_association: association }) => ({
        kind: user.login === "grom-app[bot]" ? "prior_grom_artifact" : "linked_issue_comment",
        author_role: expectedAuthorRole(user.login, association),
        actor_id: String(user.id),
        actor_login: user.login,
        created_at,
        body,
      }),
    );
    if (
      digestJson(context.linkedIssueNumbers) !== digestJson([selectedCase.linked_issue.number]) ||
      manifest.intent.status !== "linked_issues" ||
      target.number !== pullRequestNumber ||
      target.title !== title ||
      target.body !== body ||
      prompt.linked_issues?.length !== 1 ||
      prompt.linked_issues[0]?.number !== selectedCase.linked_issue.number ||
      prompt.linked_issues[0]?.title !== selectedCase.linked_issue.title ||
      prompt.linked_issues[0]?.body !== selectedCase.linked_issue.body ||
      digestJson(projectedComments) !== digestJson(expectedComments) ||
      digestJson(prompt.conversation) !== digestJson(conversation) ||
      conversation.omitted_count !== 0 ||
      conversation.truncated !== false
    ) {
      fail("eval case context does not reproduce its recorded GitHub input");
    }
  }
  if (mentionedIssues.length > 0) {
    const project = (issues) => issues.map(({ number, title, body }) => ({ number, title, body }));
    const prompt = JSON.parse(context.promptContent);
    if (
      digestJson(project(prompt.mentioned_issues ?? [])) !== digestJson(project(mentionedIssues))
    ) {
      fail("eval case context does not reproduce its mentioned issues");
    }
  }
  say(
    JSON.stringify({
      stage: "context",
      manifestDigest: digestJson(manifest),
      promptBytes: Buffer.byteLength(context.promptContent),
      instructionManifestDigest: environment.instructionManifestDigest,
      instructionPaths: environment.instructionManifest.entries.map(({ path }) => path),
      pullRequestNumber,
      intent: manifest.intent,
      conversationItems: manifest.conversation.items.length,
      conversationOmittedCount: manifest.conversation.omitted_count,
      conversationTruncated: manifest.conversation.truncated,
      priorFindings: priorFindings.map(({ fingerprint, point_unchanged_since_prior_head }) => ({
        fingerprint,
        point_unchanged_since_prior_head,
      })),
      pullRequestBody: { bytes: Buffer.byteLength(body), sha256: sha256Text(body) },
      linkedIssue:
        linkedIssue === null
          ? null
          : {
              number: linkedIssue.number,
              titleSha256: sha256Text(linkedIssue.title),
              bodyBytes: Buffer.byteLength(linkedIssue.body),
              bodySha256: sha256Text(linkedIssue.body),
            },
      linkedIssueComments: linkedIssueComments.map(({ id, body }) => ({
        id,
        bytes: Buffer.byteLength(body),
        sha256: sha256Text(body),
      })),
      mentionedIssues: mentionedIssues.map(({ number, title, body }) => ({
        number,
        titleSha256: sha256Text(title),
        bodyBytes: Buffer.byteLength(body),
        bodySha256: sha256Text(body),
      })),
    }),
  );
  if (stage === "context") return;

  const snapshotOutput = reserveSnapshotOutput();
  const { engine, providerImage, computeImage } = createStandEngine(environment, "review");
  const budgets = environment.config.review.budgets;
  const request = {
    ...(previousSnapshot === null
      ? {}
      : {
          reconsideration: {
            review: previousSnapshot.review,
            sourceReviewUrl: `https://github.com/${repositorySlug}/pull/${pullRequestNumber}`,
            newComments: context.humanDiscussion ?? [],
          },
        }),
    protocolVersion: "engine-adapter.v1",
    workflow: "pull_request_review",
    outputContractVersion: "review.v5",
    outputSchemaId: "urn:grom:schema:review:v5",
    invocationId: "stand:invocation:1",
    runId,
    attemptId: "stand:attempt:1",
    attemptNumber: 1,
    idempotencyKey: `stand:${source.headSha}`,
    installationId: "1",
    repository: observed.repository,
    pullRequestNumber,
    baseSha: source.baseSha,
    headSha: source.headSha,
    mergeBaseSha: source.mergeBaseSha,
    policyHash: policy.policyHash,
    configurationHash: policy.configurationHash,
    outputLanguage:
      environment.config.output.language === "auto" ? "ru" : environment.config.output.language,
    contextManifestDigest: digestJson(context.contextManifest),
    contextManifest: context.contextManifest,
    prompt: { content: context.promptContent, digest: digestJson(context.promptContent) },
    snapshot: {
      kind: "read_only_checkout",
      path: source.workspacePath,
      reviewArtifacts: source.diff.descriptor(),
    },
    requestedEngine: {
      adapterId: engine.descriptor.adapterId,
      model: engine.descriptor.model,
      credentialMode: engine.descriptor.credentialMode,
    },
    budgets: {
      deadlineAtMs: Date.now() + budgets.timeoutMs,
      maxOutputBytes: budgets.maxOutputBytes,
      maxWeightedTokens: budgets.maxWeightedTokens,
      maxCostMicrounits: 0,
    },
  };
  const contextValidation = validateContextManifest({ request, diff: context.diff });
  if (!contextValidation.ok) {
    fail(`context validation failed before inference: ${JSON.stringify(contextValidation)}`);
  }
  const analysis = await executeEngine(engine, request, standSignal(budgets.timeoutMs));
  const validation = validateReviewOutput({
    rawOutput: analysis.rawOutput,
    request,
    engine: analysis.engine,
    diff: context.diff,
    knownSecrets: forbiddenCredentials(),
  });
  if (!validation.ok) fail(`review validation failed: ${JSON.stringify(validation)}`);
  const review = validation.value.review;
  if (snapshotOutput !== null) {
    commitSnapshotOutput(snapshotOutput, {
      review,
      observations: [
        ...(previousSnapshot?.observations ?? []),
        ...(analysis.evidenceObservations ?? []),
      ],
    });
  }
  say(
    JSON.stringify({
      stage: "review",
      repository: repositorySlug,
      baseSha: source.baseSha,
      headSha: source.headSha,
      mergeBaseSha: source.mergeBaseSha,
      configurationHash: policy.configurationHash,
      promptDigest: request.prompt.digest,
      inventoryDigest: source.diff.inventoryDigest,
      diffDigest: source.diff.digest,
      providerImage,
      computeImage,
      providerPromptDigest: analysis.providerPromptDigest,
      analysisCondition: analysis.analysisCondition ?? "complete",
      conclusion: review.conclusion,
      coverageStatus: review.coverage?.status,
      unverifiedAssumptions: review.unverified_assumptions ?? [],
      priorStatuses: priorStatusVerdicts(priorFindings, review, analysis, manifest),
      candidateStatuses: validation.value.findings.map(({ status, issues }, index) => ({
        position: index + 1,
        status,
        issues,
      })),
      toolCalls: analysis.usage.toolCalls,
      weightedTokens: analysis.usage.weightedTokens,
      toolTraceDigest: analysis.toolTraceDigest,
      toolNames: Object.fromEntries(
        (analysis.toolTrace ?? []).reduce((counts, item) => {
          const name = item?.tool ?? "unknown";
          return counts.set(name, (counts.get(name) ?? 0) + 1);
        }, new Map()),
      ),
      findings: review.findings?.map(
        ({ severity, title: findingTitle, body: findingBody, suggestion, location }, index) => ({
          position: index + 1,
          severity,
          title: findingTitle,
          body: findingBody,
          suggestion,
          location,
        }),
      ),
    }),
  );
  if (selectedCase !== null) {
    evaluate(selectedCase, review, analysis, environment.instructionManifest.entries);
  }
}

// Prior findings are built the same way the live processor feeds them: production fingerprint, normalized
// point, and whether the point is unchanged since the prior head via git diff between heads.
function priorSubjectFindings(subjectNumber) {
  if (priorSnapshot === null) return [];
  let changedPaths = null;
  try {
    changedPaths = new Set(
      execFileSync(
        "git",
        [
          "diff",
          "--name-only",
          "-z",
          "--no-renames",
          priorSnapshot.review.head_sha,
          source.headSha,
        ],
        { cwd: repositoryRoot, encoding: "utf8" },
      )
        .split("\0")
        .filter((path) => path.length > 0),
    );
  } catch {}
  return priorSnapshot.review.findings.map((finding) => {
    const location = reducedFindingLocation(finding.location);
    const path = location.type === "diff" || location.type === "file" ? location.path : null;
    return {
      fingerprint: normalizedFindingFingerprint({
        installationId: "1",
        repositoryId: "1",
        subjectNumber,
        finding,
      }),
      category: finding.category,
      title: finding.title,
      location,
      claim: finding.body,
      comment_url: null,
      point_unchanged_since_prior_head:
        changedPaths === null || path === null ? null : !changedPaths.has(path),
    };
  });
}

// Mirrors production: one verdict per model status record, and `null` for prior findings the model omitted.
function priorStatusVerdicts(priorFindings, review, analysis, manifest) {
  const known = new Set(priorFindings.map(({ fingerprint }) => fingerprint));
  const observed = new Set(
    (analysis.evidenceObservations ?? []).map(({ contentDigest }) => contentDigest),
  );
  const subject = subjectEvidence(priorFindings, manifest.sources);
  const statuses = review.prior_finding_statuses ?? [];
  const answered = new Set(statuses.map(({ fingerprint }) => fingerprint));
  return [
    ...statuses.map((entry) => ({
      fingerprint: entry.fingerprint,
      status: entry.status,
      refusal: priorStatusRefusal(entry, known, observed, subject) ?? null,
    })),
    ...priorFindings
      .filter(({ fingerprint }) => !answered.has(fingerprint))
      .map(({ fingerprint }) => ({ fingerprint, status: null, refusal: null })),
  ];
}

async function runContextOrSpecification() {
  const input = issueInput;
  const issue = input.issue;
  const repository = input.repository;
  const installationId = requiredText(input.installation_id, "installation_id");
  const repositoryId = requiredText(repository.id, "repository.id");
  const expectedBaseSha = requiredText(input.expected_base_sha, "expected_base_sha");
  if (source.baseSha !== expectedBaseSha) {
    fail(`issue input expected base ${expectedBaseSha}, received ${source.baseSha}`);
  }
  const issueNumber = positiveInteger(issue.number, "issue.number");
  const title = requiredText(issue.title, "issue.title");
  const body = text(issue.body, "issue.body");
  if (issue.state !== "open") fail("issue.state must be open");
  const labels = textArray(issue.labels, "issue.labels");
  const assignees = textArray(issue.assignees, "issue.assignees");
  const milestone = parseMilestone(issue.milestone);
  const relationships = parseRelationships(issue.relationships);
  const comments = array(issue.comments, "issue.comments").map((value, index) => {
    const comment = record(value, `issue.comments[${String(index)}]`);
    return {
      id: requiredText(comment.id, `issue.comments[${String(index)}].id`),
      author: requiredText(comment.author, `issue.comments[${String(index)}].author`),
      body: text(comment.body, `issue.comments[${String(index)}].body`),
      updatedAt: nullableText(comment.updated_at, `issue.comments[${String(index)}].updated_at`),
    };
  });
  const priorGromComments = array(issue.prior_grom_comments, "issue.prior_grom_comments").map(
    (value, index) => {
      const comment = record(value, `issue.prior_grom_comments[${String(index)}]`);
      return {
        id: requiredText(comment.id, `issue.prior_grom_comments[${String(index)}].id`),
        body: text(comment.body, `issue.prior_grom_comments[${String(index)}].body`),
        updatedAt: nullableText(
          comment.updated_at,
          `issue.prior_grom_comments[${String(index)}].updated_at`,
        ),
      };
    },
  );
  const retrievedAtMs = Date.parse(
    requiredText(input.context_retrieved_at, "context_retrieved_at"),
  );
  if (!Number.isFinite(retrievedAtMs)) fail("context_retrieved_at must be an ISO timestamp");
  const productionRunId = requiredText(input.production_run_id, "production_run_id");
  const priorSubjectState = input.prior_subject_state;
  const duplicateEvidence = parseDuplicateEvidence(
    input.duplicate_evidence,
    input.schema_version === specificationCaseVersion,
  );
  const instanceConfig = parseGromConfig(readFileSync(resolve(root, configPath), "utf8"));
  const environment = await resolveRepositoryEnvironment({
    snapshot: source.baseSnapshot,
    instanceConfig,
  });
  const revisionDigests = computeIssueRevisionDigests({
    installationId,
    repositoryId,
    issueNumber,
    title,
    body,
    state: issue.state,
    comments,
    relationships,
  });
  const targetRevisionDigest = revisionDigests.targetRevisionDigest;
  const expectedTargetRevisionDigest = requiredText(
    input.target_revision_digest,
    "target_revision_digest",
  );
  if (targetRevisionDigest !== expectedTargetRevisionDigest) {
    fail(
      `issue input expected target revision ${expectedTargetRevisionDigest}, ` +
        `received ${targetRevisionDigest}`,
    );
  }
  const observed = {
    repository: { id: repositoryId, owner: repository.owner, name: repository.name },
    defaultBranch: repository.default_branch,
    title,
    body,
    labels,
    assignees,
    milestone,
    relationships,
    comments,
    priorGromComments,
    publishedRevisionDigests: [],
    compatibleRevisionDigests: revisionDigests.compatibleRevisionDigests,
    observation: {
      installationId,
      repositoryId,
      subjectNumber: issueNumber,
      baseSha: source.baseSha,
      headSha: null,
      mergeBaseSha: null,
      policyHash: issueTriagePolicyHash,
      configurationHash: environment.configurationDigest,
      targetEligible: true,
      canDismissOwnReview: false,
      targetRevisionDigest,
    },
  };
  let repositoryContext = await buildGitHubTriageContext({
    api: localIssueContextApi(),
    observed,
    runId: productionRunId,
    retrievedAtMs,
  });
  repositoryContext = {
    ...repositoryContext,
    ...enrichGitHubTriageContext(
      repositoryContext,
      environment,
      {
        policyHash: issueTriagePolicyHash,
        configurationHash: environment.configurationDigest,
      },
      priorSubjectState,
      retrievedAtMs,
    ),
  };
  repositoryContext = {
    ...repositoryContext,
    ...addDuplicateEvidenceToGitHubTriageContext(
      repositoryContext,
      duplicateEvidence.items,
      duplicateEvidence.retrievedAtMs,
    ),
  };
  if (input.schema_version === analysisCaseVersion) {
    await runIssueAnalysis({
      input,
      environment,
      observed,
      repositoryContext,
      productionRunId,
      issueNumber,
      title,
      body,
      comments,
      targetRevisionDigest,
    });
    return;
  }
  const revision = positiveInteger(input.specification_revision, "specification_revision");
  const analysis = restoreIssueAnalysis({
    value: input.issue_analysis,
    identity: {
      installationId,
      repositoryId,
      issueNumber,
      runId: productionRunId,
      baseSha: source.baseSha,
      policyHash: issueTriagePolicyHash,
      configurationHash: environment.configurationDigest,
    },
    knownSecrets: forbiddenCredentials(),
  });
  if (analysis.value.disposition !== "ready_for_specification") {
    fail("issue_analysis disposition must be ready_for_specification");
  }
  const contextManifest = {
    repository_context: repositoryContext.contextManifest,
    issue_analysis: analysis.value,
    specification_identity: {
      revision,
      issue_digest: targetRevisionDigest,
      instruction_manifest_digest: environment.instructionManifestDigest,
    },
  };
  const contextManifestDigest = digestJson(contextManifest);
  const expectedContextManifestDigest = input.expected_context_manifest_digest;
  if (expectedContextManifestDigest === null) {
    if (stage !== "context") {
      fail("expected_context_manifest_digest is required before --stage=specification");
    }
  } else if (contextManifestDigest !== expectedContextManifestDigest) {
    fail(
      `issue input expected context manifest ${expectedContextManifestDigest}, ` +
        `received ${contextManifestDigest}`,
    );
  }
  const promptContent = issueSpecificationPromptContent({
    instructionOverride: environment.promptOverrides.specification,
    sourcesAdvisory: environment.sourcesAdvisory,
  });
  say(
    JSON.stringify({
      stage: "context",
      workflow: "issue_specification",
      repository: repositorySlug,
      issueNumber,
      baseSha: source.baseSha,
      targetRevisionDigest,
      manifestDigest: contextManifestDigest,
      instructionManifestDigest: environment.instructionManifestDigest,
      instructionPaths: environment.instructionManifest.entries.map(({ path }) => path),
      issueBody: { bytes: Buffer.byteLength(body), sha256: sha256Text(body) },
      comments: comments.map(({ id, body: commentBody }) => ({
        id,
        bytes: Buffer.byteLength(commentBody),
        sha256: sha256Text(commentBody),
      })),
      analysisDigest: digestJson(analysis.value),
    }),
  );
  if (stage === "context") return;

  const snapshotOutput = reserveSnapshotOutput();
  const { engine, providerImage, computeImage } = createStandEngine(environment, "specification");
  const budgets = environment.config.triage.budgets.deep;
  const request = {
    protocolVersion: "engine-adapter.v1",
    workflow: "issue_specification",
    outputContractVersion: issueSpecificationContractVersion,
    outputSchemaId: issueSpecificationSchemaId,
    invocationId: `${productionRunId}:specification:invocation:1`,
    runId: productionRunId,
    attemptId: `${productionRunId}:attempt:1`,
    attemptNumber: 1,
    idempotencyKey: `specification:${installationId}:${repositoryId}:${String(issueNumber)}:${targetRevisionDigest}:${String(revision)}:${productionRunId}`,
    installationId,
    repository: observed.repository,
    issueNumber,
    baseSha: source.baseSha,
    policyHash: issueTriagePolicyHash,
    configurationHash: environment.configurationDigest,
    outputLanguage: resolveSpecificationOutputLanguage({
      configuredLanguage: environment.config.output.language,
      issueTitle: title,
      issueBody: body,
    }),
    contextManifestDigest,
    contextManifest,
    prompt: { content: promptContent, digest: digestJson(promptContent) },
    snapshot: { kind: "read_only_checkout", path: source.workspacePath },
    requestedEngine: {
      adapterId: engine.descriptor.adapterId,
      model: engine.descriptor.model,
      credentialMode: engine.descriptor.credentialMode,
    },
    budgets: {
      deadlineAtMs: Date.now() + budgets.timeoutMs,
      maxOutputBytes: budgets.maxOutputBytes,
      maxWeightedTokens: budgets.maxWeightedTokens,
      maxCostMicrounits: 0,
    },
  };
  const result = await executeEngine(engine, request, standSignal(budgets.timeoutMs));
  const validation = validateIssueSpecificationResult({
    request,
    result,
    knownSecrets: forbiddenCredentials(),
  });
  if (!validation.ok) {
    fail(`specification validation failed: ${JSON.stringify(validation)}`);
  }
  const specification = validation.value.value;
  if (snapshotOutput !== null) {
    commitSnapshotOutput(snapshotOutput, {
      specification,
      observations: result.evidenceObservations ?? [],
    });
  }
  say(
    JSON.stringify({
      stage: "specification",
      repository: repositorySlug,
      issueNumber,
      baseSha: source.baseSha,
      targetRevisionDigest,
      configurationHash: environment.configurationDigest,
      promptDigest: request.prompt.digest,
      providerImage,
      computeImage,
      providerPromptDigest: result.providerPromptDigest,
      analysisCondition: result.analysisCondition ?? "complete",
      toolCalls: result.usage.toolCalls,
      weightedTokens: result.usage.weightedTokens,
      toolTraceDigest: result.toolTraceDigest,
      toolNames: Object.fromEntries(
        (result.toolTrace ?? []).reduce((counts, item) => {
          const name = item?.tool ?? "unknown";
          return counts.set(name, (counts.get(name) ?? 0) + 1);
        }, new Map()),
      ),
      specification,
    }),
  );
}

async function runIssueAnalysis({
  input,
  environment,
  observed,
  repositoryContext,
  productionRunId,
  issueNumber,
  title,
  body,
  comments,
  targetRevisionDigest,
}) {
  const contextManifestDigest = digestJson(repositoryContext.contextManifest);
  const expectedContextManifestDigest = input.expected_context_manifest_digest;
  if (expectedContextManifestDigest === null) {
    if (stage !== "context") {
      fail("expected_context_manifest_digest is required before --stage=analysis");
    }
  } else if (contextManifestDigest !== expectedContextManifestDigest) {
    fail(
      `issue input expected context manifest ${expectedContextManifestDigest}, ` +
        `received ${contextManifestDigest}`,
    );
  }
  say(
    JSON.stringify({
      stage: "context",
      workflow: "issue_triage",
      repository: repositorySlug,
      issueNumber,
      baseSha: source.baseSha,
      targetRevisionDigest,
      manifestDigest: contextManifestDigest,
      promptDigest: digestJson(repositoryContext.promptContent),
      instructionManifestDigest: environment.instructionManifestDigest,
      instructionPaths: environment.instructionManifest.entries.map(({ path }) => path),
      issueBody: { bytes: Buffer.byteLength(body), sha256: sha256Text(body) },
      comments: comments.map(({ id, body: commentBody }) => ({
        id,
        bytes: Buffer.byteLength(commentBody),
        sha256: sha256Text(commentBody),
      })),
    }),
  );
  if (stage === "context") return;

  const snapshotOutput = reserveSnapshotOutput();
  const { engine, providerImage, computeImage } = createStandEngine(environment, "triage");
  const budgets = environment.config.triage.budgets.deep;
  const language = resolveOutputLanguage(environment.config.output.language, `${title}\n${body}`);
  const request = {
    protocolVersion: "engine-adapter.v1",
    workflow: "issue_triage",
    outputContractVersion: triageContractVersion,
    outputSchemaId: triageSchemaId,
    invocationId: `${productionRunId}:invocation:1`,
    runId: productionRunId,
    attemptId: `${productionRunId}:attempt:1`,
    attemptNumber: 1,
    idempotencyKey: `triage:${observed.observation.installationId}:${observed.repository.id}:${String(issueNumber)}:${source.baseSha}:${productionRunId}`,
    installationId: observed.observation.installationId,
    repository: observed.repository,
    issueNumber,
    baseSha: source.baseSha,
    policyHash: issueTriagePolicyHash,
    configurationHash: environment.configurationDigest,
    outputLanguage: language,
    contextManifestDigest,
    contextManifest: repositoryContext.contextManifest,
    prompt: {
      content: repositoryContext.promptContent,
      digest: digestJson(repositoryContext.promptContent),
    },
    snapshot: { kind: "read_only_checkout", path: source.workspacePath },
    requestedEngine: {
      adapterId: engine.descriptor.adapterId,
      model: engine.descriptor.model,
      credentialMode: engine.descriptor.credentialMode,
    },
    budgets: {
      deadlineAtMs: Date.now() + budgets.timeoutMs,
      maxOutputBytes: budgets.maxOutputBytes,
      maxWeightedTokens: budgets.maxWeightedTokens,
      maxCostMicrounits: 0,
    },
  };
  const result = await executeEngine(engine, request, standSignal(budgets.timeoutMs));
  const validation = validateIssueAnalysisResult({
    request,
    result,
    knownSecrets: forbiddenCredentials(),
  });
  if (!validation.ok) fail(`analysis validation failed: ${JSON.stringify(validation)}`);
  const rendered = renderIssueAnalysis(validation.value, {
    language,
    openedDocuments: repositoryContext.openedDocuments,
    revisionDigest: targetRevisionDigest,
  });
  if (snapshotOutput !== null) {
    commitSnapshotOutput(snapshotOutput, {
      analysis: validation.value,
      body: rendered.body,
      observations: result.evidenceObservations ?? [],
    });
  }
  say(
    JSON.stringify({
      stage: "analysis",
      repository: repositorySlug,
      issueNumber,
      baseSha: source.baseSha,
      targetRevisionDigest,
      configurationHash: environment.configurationDigest,
      promptDigest: request.prompt.digest,
      providerImage,
      computeImage,
      providerPromptDigest: result.providerPromptDigest,
      analysisCondition: result.analysisCondition ?? "complete",
      toolCalls: result.usage.toolCalls,
      weightedTokens: result.usage.weightedTokens,
      toolTraceDigest: result.toolTraceDigest,
      analysis: validation.value,
      body: rendered.body,
    }),
  );
}

function localIssueContextApi() {
  return {
    async request(method, path) {
      throw new Error(`stand issue context forbids GitHub request: ${method} ${path}`);
    },
    async requestText(path) {
      throw new Error(`stand issue context forbids GitHub text request: ${path}`);
    },
  };
}

function validateIssueInput(value) {
  const schemaVersion = record(value, "issue input").schema_version;
  if (schemaVersion !== analysisCaseVersion && schemaVersion !== specificationCaseVersion) {
    fail(
      `issue input.schema_version must be ${analysisCaseVersion} or ${specificationCaseVersion}`,
    );
  }
  const specificationCase = schemaVersion === specificationCaseVersion;
  const input = closedRecord(value, "issue input", [
    "schema_version",
    "installation_id",
    "repository",
    "expected_base_sha",
    "target_revision_digest",
    "context_retrieved_at",
    "production_run_id",
    "prior_subject_state",
    "duplicate_evidence",
    "expected_context_manifest_digest",
    "issue",
    ...(specificationCase ? ["specification_revision", "issue_analysis"] : []),
  ]);
  decimalText(input.installation_id, "installation_id");
  const repository = closedRecord(input.repository, "repository", [
    "id",
    "owner",
    "name",
    "default_branch",
  ]);
  decimalText(repository.id, "repository.id");
  requiredText(repository.owner, "repository.owner");
  requiredText(repository.name, "repository.name");
  requiredText(repository.default_branch, "repository.default_branch");
  if (!/^[a-f0-9]{40}$/u.test(requiredText(input.expected_base_sha, "expected_base_sha"))) {
    fail("expected_base_sha must be a lowercase 40-character Git SHA");
  }
  if (
    !/^sha256:[a-f0-9]{64}$/u.test(
      requiredText(input.target_revision_digest, "target_revision_digest"),
    )
  ) {
    fail("target_revision_digest must be a sha256 digest");
  }
  if (
    input.expected_context_manifest_digest !== null &&
    !/^sha256:[a-f0-9]{64}$/u.test(
      requiredText(input.expected_context_manifest_digest, "expected_context_manifest_digest"),
    )
  ) {
    fail("expected_context_manifest_digest must be a sha256 digest");
  }
  const retrievedAtMs = Date.parse(
    requiredText(input.context_retrieved_at, "context_retrieved_at"),
  );
  if (!Number.isFinite(retrievedAtMs)) fail("context_retrieved_at must be an ISO timestamp");
  requiredText(input.production_run_id, "production_run_id");
  if (input.prior_subject_state !== null) {
    jsonValue(record(input.prior_subject_state, "prior_subject_state"), "prior_subject_state");
  }
  parseDuplicateEvidence(input.duplicate_evidence, specificationCase);
  if (specificationCase) positiveInteger(input.specification_revision, "specification_revision");
  const issue = closedRecord(input.issue, "issue", [
    "number",
    "title",
    "body",
    "state",
    "labels",
    "assignees",
    "milestone",
    "relationships",
    "comments",
    "prior_grom_comments",
  ]);
  positiveInteger(issue.number, "issue.number");
  requiredText(issue.title, "issue.title");
  text(issue.body, "issue.body");
  if (issue.state !== "open") fail("issue.state must be open");
  boundedSortedTextArray(issue.labels, "issue.labels", 100);
  boundedSortedTextArray(issue.assignees, "issue.assignees", 100);
  parseMilestone(issue.milestone);
  parseRelationships(issue.relationships);
  const commentIds = new Set();
  array(issue.comments, "issue.comments").forEach((comment, index) => {
    const item = closedRecord(comment, `issue.comments[${String(index)}]`, [
      "id",
      "author",
      "body",
      "updated_at",
    ]);
    const id = decimalText(item.id, `issue.comments[${String(index)}].id`);
    uniqueValue(commentIds, id, "issue.comments", index);
    requiredText(item.author, `issue.comments[${String(index)}].author`);
    text(item.body, `issue.comments[${String(index)}].body`);
    nullableText(item.updated_at, `issue.comments[${String(index)}].updated_at`);
  });
  const priorGromCommentIds = new Set();
  array(issue.prior_grom_comments, "issue.prior_grom_comments").forEach((comment, index) => {
    const item = closedRecord(comment, `issue.prior_grom_comments[${String(index)}]`, [
      "id",
      "body",
      "updated_at",
    ]);
    const id = decimalText(item.id, `issue.prior_grom_comments[${String(index)}].id`);
    uniqueValue(priorGromCommentIds, id, "issue.prior_grom_comments", index);
    if (commentIds.has(id)) fail(`issue.prior_grom_comments[${String(index)}].id is duplicated`);
    text(item.body, `issue.prior_grom_comments[${String(index)}].body`);
    nullableText(item.updated_at, `issue.prior_grom_comments[${String(index)}].updated_at`);
  });
  if (specificationCase) record(input.issue_analysis, "issue_analysis");
  return input;
}

function closedRecord(value, name, requiredKeys) {
  const result = record(value, name);
  const allowed = new Set(requiredKeys);
  for (const key of Object.keys(result)) {
    if (!allowed.has(key)) fail(`${name}.${key} is not allowed`);
  }
  for (const key of requiredKeys) {
    if (!Object.hasOwn(result, key)) fail(`${name}.${key} is required`);
  }
  return result;
}

function parseMilestone(value) {
  if (value === null) return null;
  const milestone = closedRecord(value, "issue.milestone", ["number", "title"]);
  return {
    number: positiveInteger(milestone.number, "issue.milestone.number"),
    title: requiredText(milestone.title, "issue.milestone.title"),
  };
}

function parseRelationships(value) {
  const relationships = closedRecord(value, "issue.relationships", [
    "parent",
    "sub_issues",
    "blocked_by",
    "blocking",
    "availability",
  ]);
  const parseRelated = (candidate, name) => {
    if (candidate === null) return null;
    const issue = closedRecord(candidate, name, ["id", "repository", "number", "title", "state"]);
    const state = issue.state;
    if (state !== "open" && state !== "closed") fail(`${name}.state must be open or closed`);
    const repository = requiredText(issue.repository, `${name}.repository`);
    if (!/^[^/]+\/[^/]+$/u.test(repository)) fail(`${name}.repository must be owner/name`);
    return {
      id: decimalText(issue.id, `${name}.id`),
      repository,
      number: positiveInteger(issue.number, `${name}.number`),
      title: requiredText(issue.title, `${name}.title`),
      state,
    };
  };
  const parseList = (items, name) => {
    const parsed = array(items, name).map((item, index) => {
      if (item === null) fail(`${name}[${String(index)}] must be an object`);
      return parseRelated(item, `${name}[${String(index)}]`);
    });
    const sorted = [...parsed].sort(compareRelatedIssues);
    if (parsed.some((item, index) => item !== sorted[index])) {
      fail(`${name} must use production repository/number/id order`);
    }
    const identities = new Set();
    parsed.forEach((item, index) => {
      uniqueValue(identities, `${item.repository}\u0000${item.id}`, name, index);
    });
    return parsed;
  };
  const availability = closedRecord(
    relationships.availability,
    "issue.relationships.availability",
    ["sub_issues", "blocked_by", "blocking"],
  );
  for (const key of ["sub_issues", "blocked_by", "blocking"]) {
    if (typeof availability[key] !== "boolean") {
      fail(`issue.relationships.availability.${key} must be a boolean`);
    }
  }
  const subIssues = parseList(relationships.sub_issues, "issue.relationships.sub_issues");
  const blockedBy = parseList(relationships.blocked_by, "issue.relationships.blocked_by");
  const blocking = parseList(relationships.blocking, "issue.relationships.blocking");
  for (const [name, available, items] of [
    ["sub_issues", availability.sub_issues, subIssues],
    ["blocked_by", availability.blocked_by, blockedBy],
    ["blocking", availability.blocking, blocking],
  ]) {
    if (!available && items.length > 0) {
      fail(`issue.relationships.${name} must be empty when unavailable`);
    }
  }
  return {
    parent: parseRelated(relationships.parent, "issue.relationships.parent"),
    subIssues,
    blockedBy,
    blocking,
    availability: {
      subIssues: availability.sub_issues,
      blockedBy: availability.blocked_by,
      blocking: availability.blocking,
    },
  };
}

function parseDuplicateEvidence(value, specificationCase) {
  const evidence = closedRecord(value, "duplicate_evidence", ["retrieved_at", "items"]);
  const retrievedAtMs = Date.parse(
    requiredText(evidence.retrieved_at, "duplicate_evidence.retrieved_at"),
  );
  if (!Number.isFinite(retrievedAtMs)) {
    fail("duplicate_evidence.retrieved_at must be an ISO timestamp");
  }
  const rawItems = array(evidence.items, "duplicate_evidence.items");
  if (rawItems.length > 0) {
    fail(
      specificationCase
        ? "duplicate_evidence.items must be empty for a production Specification run"
        : "duplicate_evidence.items must be empty: stand does not replay duplicate candidates",
    );
  }
  return { retrievedAtMs, items: [] };
}

function record(value, name) {
  if (value === null || Array.isArray(value) || typeof value !== "object") {
    fail(`${name} must be an object`);
  }
  return value;
}

function jsonValue(value, name) {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  ) {
    return value;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      jsonValue(item, `${name}[${String(index)}]`);
    });
    return value;
  }
  const result = record(value, name);
  for (const [key, item] of Object.entries(result)) jsonValue(item, `${name}.${key}`);
  return value;
}

function array(value, name) {
  if (!Array.isArray(value)) fail(`${name} must be an array`);
  return value;
}

function requiredText(value, name) {
  if (typeof value !== "string" || value.length === 0) fail(`${name} must be a non-empty string`);
  return value;
}

function text(value, name) {
  if (typeof value !== "string") fail(`${name} must be a string`);
  return value;
}

function nullableText(value, name) {
  if (value === null) return null;
  return text(value, name);
}

function decimalText(value, name) {
  const result = requiredText(value, name);
  if (!/^[1-9][0-9]*$/u.test(result)) fail(`${name} must be a positive decimal string`);
  return result;
}

function textArray(value, name) {
  return array(value, name).map((item, index) => requiredText(item, `${name}[${String(index)}]`));
}

function boundedSortedTextArray(value, name, limit) {
  const items = textArray(value, name);
  if (items.length > limit) fail(`${name} must contain at most ${String(limit)} entries`);
  const seen = new Set();
  items.forEach((item, index) => {
    uniqueValue(seen, item, name, index);
  });
  const sorted = [...items].sort();
  if (items.some((item, index) => item !== sorted[index])) {
    fail(`${name} must use production lexical order`);
  }
  return items;
}

function uniqueValue(seen, value, name, index) {
  if (seen.has(value)) fail(`${name}[${String(index)}] duplicates an earlier entry`);
  seen.add(value);
}

function compareRelatedIssues(left, right) {
  if (left.repository !== right.repository) return left.repository < right.repository ? -1 : 1;
  if (left.number !== right.number) return left.number - right.number;
  if (left.id === right.id) return 0;
  return left.id < right.id ? -1 : 1;
}

function positiveInteger(value, name) {
  if (!Number.isSafeInteger(value) || value < 1) fail(`${name} must be a positive integer`);
  return value;
}

function standSignal(timeoutMs) {
  return AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs)]);
}

function reserveSnapshotOutput() {
  const path = option("snapshot-output");
  if (path === null) return null;
  try {
    reservedSnapshot = reserveStandSnapshot(path);
  } catch (error) {
    if (error instanceof StandSnapshotReservationIdentityError) {
      fail(`${error.message}; inspect and remove it before retrying`);
    }
    fail(`snapshot output cannot be reserved: ${path}`);
  }
  return path;
}

function commitSnapshotOutput(path, snapshot) {
  if (reservedSnapshot === null || reservedSnapshot.path !== path) {
    fail(`snapshot output reservation is unavailable: ${path}`);
  }
  try {
    commitStandSnapshot(reservedSnapshot, JSON.stringify(snapshot));
    reservedSnapshot = null;
  } catch (error) {
    say(JSON.stringify({ stage: "snapshot_recovery", snapshot }));
    if (error instanceof StandSnapshotReservationChangedError) {
      fail(`snapshot output reservation changed after inference: ${path}; result is in stdout`);
    }
    fail(`snapshot output write failed after inference: ${path}; result is in stdout`);
  }
}

function cleanupRuntimeArtifacts() {
  let cleanupError = null;
  if (reservedSnapshot !== null) {
    try {
      cleanupStandSnapshot(reservedSnapshot);
    } catch (error) {
      cleanupError = error;
    }
    reservedSnapshot = null;
  }
  if (isolatedCredentialDirectory !== null) {
    try {
      rmSync(isolatedCredentialDirectory, { recursive: true, force: true });
    } catch (error) {
      cleanupError ??= error;
    }
    isolatedCredentialDirectory = null;
  }
  if (cleanupError !== null) {
    throw new StandFailure("stand runtime artifact cleanup failed", { cause: cleanupError });
  }
}

function isolateCodexCredential() {
  const source = join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "auth.json");
  const directory = mkdtempSync(join(tmpdir(), "grom-stand-codex-"));
  try {
    chmodSync(directory, 0o700);
    const target = join(directory, "auth.json");
    copyFileSync(source, target);
    chmodSync(target, 0o600);
    return directory;
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}

function createStandEngine(environment, profile) {
  const providerImage =
    process.env[engineKind === "claude" ? "GROM_STAND_CLAUDE_IMAGE" : "GROM_STAND_CODEX_IMAGE"] ??
    "";
  const computeImage = process.env.GROM_STAND_COMPUTE_IMAGE ?? "";
  const pinnedImage = /^(?:[a-z0-9][a-z0-9./:_-]*@)?sha256:[a-f0-9]{64}$/u;
  if (!pinnedImage.test(providerImage)) {
    fail(
      `${profile} stage requires digest-pinned ${
        engineKind === "claude" ? "GROM_STAND_CLAUDE_IMAGE" : "GROM_STAND_CODEX_IMAGE"
      }`,
    );
  }
  if (!pinnedImage.test(computeImage)) {
    fail(`${profile} stage requires digest-pinned GROM_STAND_COMPUTE_IMAGE`);
  }
  if (engineKind === "claude" && claudeCredential === "api_key") {
    if (!(process.env.ANTHROPIC_API_KEY ?? "").trim()) {
      fail("Claude api_key stand requires ANTHROPIC_API_KEY");
    }
  } else if (engineKind === "claude" && claudeRuntime === "messages_api") {
    if (!claudeMessagesGatewayReady(process.env)) {
      fail(
        "Claude messages_api gateway stand requires ANTHROPIC_BASE_URL plus ANTHROPIC_AUTH_TOKEN " +
          "or an x-api-key or authorization header in ANTHROPIC_CUSTOM_HEADERS",
      );
    }
  } else if (
    engineKind === "claude" &&
    (!(process.env.ANTHROPIC_BASE_URL ?? "") ||
      (!(process.env.ANTHROPIC_AUTH_TOKEN ?? "") && !(process.env.CLAUDE_CODE_OAUTH_TOKEN ?? "")))
  ) {
    fail("Claude stand requires the existing gateway URL and token environment");
  }
  if (engineKind === "codex" && codexCredential === "api_key") {
    if (!(process.env.OPENAI_API_KEY ?? "").trim()) {
      fail("Codex api_key stand requires OPENAI_API_KEY");
    }
  } else if (engineKind === "codex" && isolatedCredentialDirectory === null) {
    isolatedCredentialDirectory = isolateCodexCredential();
  }
  const claudeProfile =
    profile === "review"
      ? {
          model: environment.config.engine.providers.claude.models.review,
          effort: environment.config.engine.providers.claude.effort.review,
        }
      : {
          model: environment.config.engine.providers.claude.models[profile],
          effort: environment.config.engine.providers.claude.effort[profile],
        };
  const codexProfile =
    profile === "review"
      ? {
          model: environment.config.engine.providers.codex.models.review,
          effort: environment.config.engine.providers.codex.effort.review,
        }
      : {
          model: environment.config.engine.providers.codex.models[profile],
          effort: environment.config.engine.providers.codex.effort[profile],
        };
  const engine =
    engineKind === "claude"
      ? new ClaudeSubscriptionEngine({
          image: providerImage,
          computeImage,
          credential: claudeCredential,
          runtime: claudeRuntime,
          ...(claudeCredential === "gateway" && process.env.GROM_STAND_CLAUDE_GATEWAY_CA
            ? { gatewayCaPath: process.env.GROM_STAND_CLAUDE_GATEWAY_CA }
            : {}),
          ...claudeProfile,
          forbiddenCredentialValues: controlPlaneForbiddenCredentials(),
          computeForbiddenCredentialValues: forbiddenCredentials(),
        })
      : new CodexSubscriptionEngine({
          image: providerImage,
          computeImage,
          ...codexProfile,
          credential: codexCredential,
          ...(codexCredential === "api_key" ? {} : { codexHomePath: isolatedCredentialDirectory }),
          forbiddenCredentialValues: controlPlaneForbiddenCredentials(),
          computeForbiddenCredentialValues: forbiddenCredentials(),
        });
  return { engine, providerImage, computeImage };
}

function evaluate(evalCase, review, analysis, initialSources) {
  const required =
    evalVariant === "fixed"
      ? (evalCase.fixed_required_observations ?? evalCase.required_observations)
      : evalCase.required_observations;
  const result = evaluateReviewRun({
    oracle: {
      id: `${evalCase.id}:${evalVariant}`,
      requiredObservations: required.map(({ source, provenance_class: provenanceClass }) => ({
        source,
        provenanceClass,
      })),
      requiredFindingTerms: evalVariant === "fixed" ? [] : evalCase.required_finding_terms,
      forbiddenFindingTerms: [
        ...(evalCase.forbidden_finding_terms ?? []),
        ...(evalVariant === "fixed" ? evalCase.required_finding_terms : []),
      ],
    },
    findings: review.findings ?? [],
    observations: (analysis.evidenceObservations ?? []).map(
      ({ source, contentDigest, provenanceClass, support }) => ({
        source,
        contentDigest,
        provenanceClass,
        support,
      }),
    ),
    initialSources: initialSources.map(({ path: source, content_digest: contentDigest }) => ({
      source,
      contentDigest,
    })),
    repositoryFiles: source.snapshotFiles.map(({ path }) => path),
    analysisCondition: analysis.analysisCondition,
  });
  say(
    JSON.stringify({
      stage: "eval",
      case: evalCase.id,
      variant: evalVariant,
      ...(evalVariant === "faulty" && evalCase.faulty_context_caveat !== undefined
        ? { faulty_context_caveat: evalCase.faulty_context_caveat }
        : {}),
      ...result,
    }),
  );
  if (!result.passed) process.exitCode = 4;
}

function localContextApi({
  title,
  body,
  pullRequestNumber,
  baseRef,
  headRef,
  pullRequestAuthor,
  linkedIssue,
  linkedIssueComments,
  mentionedIssues,
  repositoryPermissions,
}) {
  return {
    async request(method, path) {
      if (method !== "GET") throw new Error(`stand forbids GitHub mutation: ${method} ${path}`);
      if (path.endsWith(`/pulls/${String(pullRequestNumber)}`)) {
        return {
          number: pullRequestNumber,
          state: "open",
          draft: false,
          title,
          body,
          user: pullRequestAuthor,
          changed_files: source.diff.inventory.length,
          base: { sha: source.baseSha, ref: baseRef },
          head: { sha: source.headSha, ref: headRef },
        };
      }
      if (path === "/repositories/1") {
        return { id: 1, owner: { login: owner }, name };
      }
      const permission = new RegExp(
        `^/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/collaborators/([^/]+)/permission$`,
        "u",
      ).exec(path);
      if (permission?.[1] !== undefined) {
        const login = decodeURIComponent(permission[1]);
        const configured = repositoryPermissions.find((value) => value.actor_login === login);
        return {
          permission: configured?.permission ?? "read",
          user: { id: configured?.actor_id ?? 1, login },
        };
      }
      if (path.includes(`/pulls/${String(pullRequestNumber)}/files`)) {
        throw new Error("REST file inventory is forbidden");
      }
      if (
        linkedIssue !== null &&
        path.includes(`/issues/${String(linkedIssue.number)}/comments?`)
      ) {
        return linkedIssueComments;
      }
      if (path.includes(`/issues/${String(pullRequestNumber)}/comments?`)) return discussion;
      const mentioned = mentionedIssues.find(({ number }) => path.endsWith(`/issues/${number}`));
      if (mentioned !== undefined) return mentioned;
      return [];
    },
    async requestText(path) {
      throw new Error(`GitHub text diff is forbidden: ${path}`);
    },
    async requestGraphql(query) {
      return query.includes("reviewThreads")
        ? { data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } }
        : {
            data: {
              repository: {
                pullRequest: {
                  closingIssuesReferences: {
                    pageInfo: { hasNextPage: false },
                    nodes:
                      linkedIssue === null
                        ? []
                        : [
                            {
                              ...linkedIssue,
                              repository: { owner: { login: owner }, name },
                              author: pullRequestAuthor,
                            },
                          ],
                  },
                  commits: {
                    nodes: [{ commit: { oid: source.headSha, statusCheckRollup: null } }],
                  },
                },
              },
            },
          };
    },
  };
}

function withTrimmedVariants(values) {
  const unique = new Set();
  for (const value of values) {
    if (typeof value !== "string" || value.trim().length === 0) continue;
    unique.add(value);
    unique.add(value.trim());
  }
  return [...unique];
}

// Provider keys and tokens are deliberately handed to the provider control-plane container, so
// they must stay out of its forbidden list; the container layer rejects allowed forbidden values.
function controlPlaneForbiddenCredentials() {
  return withTrimmedVariants([process.env.GITHUB_TOKEN, process.env.GH_TOKEN]);
}

// Every secret the stand knows: forbidden in offline compute containers and tool arguments, and
// rejected wherever the stand checks checkouts or outputs for known secrets.
function forbiddenCredentials() {
  return withTrimmedVariants([
    ...controlPlaneForbiddenCredentials(),
    process.env.OPENAI_API_KEY,
    process.env.ANTHROPIC_API_KEY,
    process.env.ANTHROPIC_AUTH_TOKEN,
    process.env.CLAUDE_CODE_OAUTH_TOKEN,
    ...anthropicGatewayHeaderSecrets(process.env),
  ]);
}

function say(value) {
  process.stdout.write(`${value}\n`);
}

function fail(message) {
  throw new StandFailure(message);
}
