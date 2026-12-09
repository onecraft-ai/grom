import { isDeepStrictEqual } from "node:util";
import { type EngineEffort, digestJson, engineProvider } from "./engines/contract.js";
import type { PolicyCitationRejection } from "./policy-citation.js";

// The adapter class name is historical: credential_mode names the credential channel, and the
// signature must show exactly that, otherwise a pool reads as someone's personal subscription.
export function reviewAgentName(engine: {
  readonly adapter: string;
  readonly credential_mode: string;
}): string {
  const provider = engineProvider(engine.adapter);
  const channel =
    engine.credential_mode === "claude_gateway"
      ? "gateway"
      : engine.credential_mode.endsWith("api_key")
        ? "API key"
        : engine.credential_mode.endsWith("subscription") ||
            engine.credential_mode.endsWith("subscription_oauth")
          ? "subscription"
          : engine.credential_mode;
  return `${provider} (${channel})`;
}

import {
  findingScopeKey,
  type ReducedFindingLocation,
  reducedFindingLocation,
  reducedFindingPointKey,
} from "./finding-fingerprint.js";
import {
  findingTitleMarkdown,
  type OutputLanguage,
  type ReviewDelta,
  type ReviewDeltaFinding,
  type ReviewSections,
  renderReviewPresentation,
  renderWebSourcesSpoiler,
  reviewConclusionLabel,
  type VisualStyle,
} from "./presentation.js";
import {
  assignReviewFindingIds,
  evidenceIdentityKey,
  isReviewDecisionForValidatedReview,
  isValidResolvedReviewPolicy,
  type ResolvedReviewPolicy,
  type ReviewDecision,
  type ReviewDecisionReason,
  type ReviewVerdict,
} from "./review-policy.js";
import type { PriorSubjectFinding, PriorSubjectPoint } from "./storage/repository.js";
import {
  isTrustedStructurallyValidatedReview,
  type ReviewFindingV5,
  type ReviewPriorFindingStatusV5,
  type ReviewV5,
  type StructurallyValidatedReview,
} from "./review-validation.js";

export type ReviewPublicationEvent = "COMMENT" | "APPROVE" | "REQUEST_CHANGES";
export type ReviewPublicationMode = "shadow" | "enforce";
export type ReviewCheckConclusion = "success" | "neutral" | "failure" | "action_required";

type ReviewPublicationPolicy = ResolvedReviewPolicy;

interface ReviewInlineComment {
  readonly findingLocalId: string;
  readonly path: string;
  readonly side: "LEFT" | "RIGHT";
  readonly line: number;
  readonly body: string;
  readonly evidenceIds: readonly string[];
}

export interface ReviewPublicationPlan {
  readonly version: "review-publication-plan.v1";
  readonly identity: {
    readonly installationId: string;
    readonly repositoryId: string;
    readonly pullRequestNumber: number;
    readonly runId: string;
    readonly headSha: string;
    readonly policyHash: string;
    readonly configurationHash: string;
  };
  readonly verdict: ReviewVerdict;
  readonly reasonCodes: readonly ReviewDecisionReason[];
  readonly review: {
    readonly event: ReviewPublicationEvent;
    readonly body: string;
    readonly inlineComments: readonly ReviewInlineComment[];
  };
  readonly checkRun: {
    readonly name: "grom/review";
    readonly conclusion: ReviewCheckConclusion;
    readonly title: string;
    readonly summary: string;
  };
  readonly payloadDigest: string;
}

type ReviewSuppressionReason = PolicyCitationRejection;

const validSuppressionReasons: ReadonlySet<ReviewSuppressionReason> = new Set([
  "policy_citation_missing",
  "policy_citation_digest_unknown",
  "policy_citation_path_mismatch",
  "policy_citation_not_verbatim",
  "policy_citation_too_short",
] satisfies readonly ReviewSuppressionReason[]);

export interface ReviewSuppressedFinding {
  readonly candidate: ReviewFindingV5;
  readonly reason: ReviewSuppressionReason;
}

const trustedReviewPublicationPlans = new WeakSet<object>();

export function isTrustedReviewPublicationPlan(value: unknown): value is ReviewPublicationPlan {
  return value !== null && typeof value === "object" && trustedReviewPublicationPlans.has(value);
}

type ReviewPublicationPlanOutcome =
  | {
      readonly ok: true;
      readonly value: ReviewPublicationPlan;
      readonly closedPriorCommentIds: readonly string[];
      readonly delta?: ReviewDelta;
      readonly priorFindingStatuses?: readonly ReviewPriorFindingStatusV5[];
    }
  | {
      readonly ok: false;
      readonly issues: readonly {
        readonly code: "publication_input_invalid" | "publication_identity_mismatch";
      }[];
    };

interface PublicationInput {
  readonly validatedReview: StructurallyValidatedReview;
  readonly decision: ReviewDecision;
  readonly policy: ReviewPublicationPolicy;
  readonly suppressedFindings?: readonly ReviewSuppressedFinding[];
  readonly suppressionSource?: StructurallyValidatedReview;
  readonly toolTrace?: readonly import("./engines/contract.js").JsonValue[];
  readonly engineEffort?: EngineEffort;
  readonly publicationMode?: ReviewPublicationMode;
  readonly presentation: {
    readonly reconsideration?: {
      readonly sourceReviewUrl: string;
      readonly mode: "full" | "discussion";
      readonly priorFindings: readonly ReviewFindingV5[];
    };
    readonly language: OutputLanguage;
    readonly visualStyle: VisualStyle;
    readonly openedDocuments: readonly string[];
    readonly openedDocumentBaseUrl?: string;
    readonly changedFileBaseUrl?: string;
    readonly linkedIssue: string | null;
    readonly linkedIssueSource?: "linked" | "mentioned";
    readonly obligationIds?: readonly string[];
    readonly iteration?: number;
    readonly local?: boolean;
    readonly passes?: number;
    readonly template?: string;
    readonly sections?: ReviewSections;
    readonly priorSubject?: {
      readonly installationId: string;
      readonly repositoryId: string;
      readonly subjectNumber: number;
      readonly subjectUrl?: string;
      readonly findings: readonly DeltaPriorFinding[];
      readonly seenPoints: readonly PriorSubjectPoint[];
      readonly changedPathsSincePriorHead: ReadonlySet<string> | null;
    };
  };
}

type DeltaPriorFinding = Pick<
  PriorSubjectFinding,
  "category" | "fingerprint" | "location" | "title" | "remoteCommentId"
>;

type PriorSubjectPresentation = NonNullable<PublicationInput["presentation"]["priorSubject"]>;

function locationPath(location: ReducedFindingLocation): string | null {
  return location.type === "diff" || location.type === "file" ? location.path : null;
}

export type PriorFindingStatusDefect = "fixed_without_evidence" | "withdrawn_without_reason";

// Closing a prior finding is the section's strongest claim, so it must carry its basis: evidence
// for fixed, a withdrawal reason for withdrawn. A rejection names the class: otherwise the
// operator sees a terminal failure with no distinguishable cause.
export function priorFindingStatusDefect(
  entry: ReviewPriorFindingStatusV5,
): PriorFindingStatusDefect | undefined {
  if (entry.status === "fixed" && (entry.evidence ?? []).length === 0) {
    return "fixed_without_evidence";
  }
  return entry.status === "withdrawn" && (entry.reason ?? "").trim().length === 0
    ? "withdrawn_without_reason"
    : undefined;
}

function priorFindingStatusUnsupported(entry: ReviewPriorFindingStatusV5): boolean {
  return priorFindingStatusDefect(entry) !== undefined;
}

function buildReviewDelta(
  priorSubject: PriorSubjectPresentation,
  priorStatuses: readonly ReviewPriorFindingStatusV5[],
  currentFindings: readonly ReviewFindingV5[],
  publishedFindings: readonly ReviewFindingV5[],
  threadedFindings: readonly ReviewFindingV5[],
  local: boolean,
): {
  readonly delta: ReviewDelta;
  readonly closedPriorCommentIds: readonly string[];
  readonly priorFindingStatuses: readonly ReviewPriorFindingStatusV5[];
} {
  const declared = new Map(priorStatuses.map((entry) => [entry.fingerprint, entry]));
  const priorRow = (
    finding: DeltaPriorFinding,
    status: ReviewPriorFindingStatusV5["status"],
  ): ReviewDeltaFinding => {
    const entry = declared.get(finding.fingerprint);
    const reason = entry?.status === status ? entry.reason : undefined;
    return {
      title: finding.title,
      location: renderLocation(finding.location),
      ...(finding.remoteCommentId === null || priorSubject.subjectUrl === undefined
        ? {}
        : { commentUrl: `${priorSubject.subjectUrl}#discussion_r${finding.remoteCommentId}` }),
      ...(reason === undefined ? {} : { reason }),
    };
  };
  const scopeKey = findingScopeKey;
  const pointKey = (
    category: ReviewFindingV5["category"],
    location: ReducedFindingLocation | ReviewFindingV5["location"],
  ): string => reducedFindingPointKey(category, reducedFindingLocation(location));
  const publishedScopes = new Set(
    publishedFindings.map(({ category, location }) => scopeKey(category, location)),
  );
  const publishedPoints = new Set(
    publishedFindings.map(({ category, location }) => pointKey(category, location)),
  );
  const threadedScopes = new Set(
    threadedFindings.map(({ category, location }) => scopeKey(category, location)),
  );
  // A verbatim repeat of the reconsidered review gets no new thread and lives on in the existing one.
  const carriedPoints = new Set(
    currentFindings
      .filter((finding) => finding.location.type === "diff" && !threadedFindings.includes(finding))
      .map(({ category, location }) => pointKey(category, location)),
  );
  // Publishing a location in this same run outweighs a status the coordinator cannot verify:
  // withdrawal, silence, or unverified. A proven `fixed` loses its fate only on a proven
  // contradiction (the same normalized location), not on a mere file match (Constitution §12).
  const effectiveStatus = (finding: DeltaPriorFinding): ReviewPriorFindingStatusV5["status"] => {
    const declaredStatus = declared.get(finding.fingerprint)?.status ?? "not_examined";
    const republished =
      declaredStatus === "fixed"
        ? publishedPoints.has(pointKey(finding.category, finding.location))
        : publishedScopes.has(scopeKey(finding.category, finding.location));
    return republished ? "still_open" : declaredStatus;
  };
  const byStatus = (status: ReviewPriorFindingStatusV5["status"]) =>
    priorSubject.findings
      .filter((finding) => effectiveStatus(finding) === status)
      .map((finding) => priorRow(finding, status));
  const changedPaths = priorSubject.changedPathsSincePriorHead;
  // Area visibility uses the same granularity as fate: neither body prose nor line numbers are
  // reproducible across runs, and a rephrased repeat of a prior finding would otherwise be declared
  // new. A location printed by quarantine or a withdrawn policy citation counts as seen too: it has
  // no fate, but it does not become an admission of a miss.
  const priorScopes = new Set(
    [...priorSubject.findings, ...priorSubject.seenPoints].map(({ category, location }) =>
      scopeKey(category, location),
    ),
  );
  // A prior finding that stays open already occupies its area's line: repeating it on a second
  // line would list the same location twice. A closed prior finding occupies no line, and a fresh
  // defect in the same area must get one, otherwise the block is silent about what is printed below.
  const openScopes = new Set(
    priorSubject.findings
      .filter((finding) => effectiveStatus(finding) === "still_open")
      .map(({ category, location }) => scopeKey(category, location)),
  );
  const fresh = currentFindings.flatMap((finding) => {
    const scope = scopeKey(finding.category, finding.location);
    if (openScopes.has(scope)) return [];
    const path = locationPath(finding.location);
    const seen = priorScopes.has(scope);
    return [
      {
        seen,
        missed: !seen && changedPaths !== null && path !== null && !changedPaths.has(path),
        row: { title: finding.title, location: renderLocation(finding.location) },
      },
    ];
  });
  const newLabelAvailable = changedPaths !== null || !local;
  return {
    priorFindingStatuses: priorSubject.findings.map((finding) => {
      const entry = declared.get(finding.fingerprint);
      const status = effectiveStatus(finding);
      return entry?.status === status ? entry : { fingerprint: finding.fingerprint, status };
    }),
    delta: {
      fixed: byStatus("fixed"),
      withdrawn: byStatus("withdrawn"),
      notExamined: byStatus("not_examined"),
      open: [
        ...byStatus("still_open"),
        ...fresh.filter(({ seen }) => seen).map(({ row }) => row),
        ...(newLabelAvailable ? [] : fresh.filter(({ seen }) => !seen).map(({ row }) => row)),
      ],
      openNew: fresh
        .filter(({ seen, missed }) => !seen && !missed && newLabelAvailable)
        .map(({ row }) => row),
      previouslyMissed: fresh.filter(({ missed }) => missed).map(({ row }) => row),
    },
    // A live defect for which this review opens a new thread is discussed there from now on: the old
    // thread is closed as superseded, otherwise the defect accumulates one thread per run.
    closedPriorCommentIds: priorSubject.findings.flatMap((finding) => {
      if (finding.remoteCommentId === null) return [];
      const status = effectiveStatus(finding);
      return status === "fixed" ||
        (status === "still_open" &&
          threadedScopes.has(scopeKey(finding.category, finding.location)) &&
          !carriedPoints.has(pointKey(finding.category, finding.location)))
        ? [finding.remoteCommentId]
        : [];
    }),
  };
}

const suppressionReasonText: Record<PolicyCitationRejection, Record<OutputLanguage, string>> = {
  policy_citation_missing: {
    ru: "карантин: в находке нет цитаты инструкции",
    en: "quarantined: the finding carries no instruction citation",
  },
  policy_citation_digest_unknown: {
    ru: "карантин: digest цитаты не совпал ни с одной инструкцией exact base — возможно, процитирована другая ревизия файла",
    en: "quarantined: the citation's digest matches no exact-base instruction (possibly another revision of the file)",
  },
  policy_citation_path_mismatch: {
    ru: "карантин: путь цитаты не совпадает с путём известной инструкции",
    en: "quarantined: the citation's path does not match a known instruction path",
  },
  policy_citation_not_verbatim: {
    ru: "карантин: цитата не совпадает дословно с текстом инструкции",
    en: "quarantined: the citation does not match the instruction text verbatim",
  },
  policy_citation_too_short: {
    ru: "карантин: цитата короче минимально необходимой длины",
    en: "quarantined: the citation is shorter than the minimum required length",
  },
};

function suppressionReason(code: PolicyCitationRejection, language: OutputLanguage): string {
  return suppressionReasonText[code][language];
}

const severityRank: Record<ReviewFindingV5["severity"], number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
};

const actionabilityRank: Record<ReviewFindingV5["actionability"], number> = {
  required: 0,
  suggested: 1,
  informational: 2,
};

function actionabilityLabel(
  actionability: ReviewFindingV5["actionability"],
  language: OutputLanguage,
): string {
  const labels = {
    en: {
      informational: "Information",
      suggested: "Suggested change",
      required: "Required change",
    },
    ru: {
      informational: "Сведения",
      suggested: "Желательно исправить",
      required: "Нужно исправить",
    },
  } as const;
  return labels[language][actionability];
}

function deepFreeze<T>(value: T, seen: WeakSet<object> = new WeakSet()): T {
  if (value !== null && typeof value === "object") {
    if (seen.has(value)) return value;
    seen.add(value);
    for (const child of Object.values(value)) deepFreeze(child, seen);
    Object.freeze(value);
  }
  return value;
}

function fail(
  code: "publication_input_invalid" | "publication_identity_mismatch",
): ReviewPublicationPlanOutcome {
  return deepFreeze({ ok: false, issues: [{ code }] });
}

function escapeText(value: string): string {
  const singleLine = value.replace(/[\r\n\t]+/g, " ");
  const controlsReplaced = [...singleLine]
    .map((character) => {
      const code = character.codePointAt(0) ?? 0;
      return (code <= 0x1f && code !== 0x20) ||
        code === 0x7f ||
        (code >= 0x202a && code <= 0x202e) ||
        (code >= 0x2066 && code <= 0x2069)
        ? "�"
        : character;
    })
    .join("");
  return controlsReplaced
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("@", "@\u200b")
    .replace(/([\\`*_{}[\]()#+.!|>-])/g, "\\$1");
}

function safeProse(value: string): string {
  return [...value]
    .map((character) => {
      const code = character.codePointAt(0) ?? 0;
      return (code <= 0x1f && code !== 0x0a) ||
        code === 0x7f ||
        (code >= 0x202a && code <= 0x202e) ||
        (code >= 0x2066 && code <= 0x2069)
        ? "�"
        : character;
    })
    .join("")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("@", "@\u200b");
}

function locationKey(location: ReviewFindingV5["location"]): string {
  switch (location.type) {
    case "diff":
      return `diff:${location.path}:${location.side}:${String(location.line).padStart(10, "0")}`;
    case "file":
      return `file:${location.path}:${String(location.line).padStart(10, "0")}`;
    case "pull_request":
      return `pull_request:${location.field}`;
    case "repository":
      return `repository:${location.rule}`;
  }
}

function renderLocation(location: ReducedFindingLocation): string {
  switch (location.type) {
    case "diff":
      return `diff ${escapeText(location.path)}:${String(location.line)} (${location.side})`;
    case "file":
      return `file ${escapeText(location.path)}:${String(location.line)}`;
    case "pull_request":
      return `pull request ${location.field}`;
    case "repository":
      return `repository rule ${escapeText(location.rule)}`;
  }
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareFindings(left: ReviewFindingV5, right: ReviewFindingV5): number {
  return (
    actionabilityRank[left.actionability] - actionabilityRank[right.actionability] ||
    severityRank[left.severity] - severityRank[right.severity] ||
    compareStrings(left.category, right.category) ||
    compareStrings(locationKey(left.location), locationKey(right.location)) ||
    compareStrings(left.title, right.title) ||
    compareStrings(left.body, right.body)
  );
}

function embeddedEvidenceMatchesDecision(
  review: Pick<ReviewV5, "findings" | "checks">,
  decision: ReviewDecision,
): boolean {
  const embedded = new Set(
    [...review.findings, ...review.checks].flatMap((carrier) =>
      (carrier.evidence ?? []).map(evidenceIdentityKey),
    ),
  );
  return (
    decision.evidence.length === embedded.size &&
    decision.evidence.every(({ evidence }) => embedded.has(evidenceIdentityKey(evidence)))
  );
}

function compareCandidateAssessments(
  left: ReviewDecision["findings"][number],
  right: ReviewDecision["findings"][number],
): number {
  return compareFindings(left.candidate, right.candidate);
}

function renderInlineBody(
  finding: ReviewFindingV5,
  language: OutputLanguage,
  visualStyle: VisualStyle,
  unverified: boolean,
): string {
  const expressiveMarkers: Record<ReviewFindingV5["severity"], string> = {
    critical: "🔴",
    high: "🟠",
    medium: "🟡",
    low: "🔵",
  };
  const marker =
    visualStyle === "expressive"
      ? expressiveMarkers[finding.severity]
      : `[${finding.severity.toUpperCase()}]`;
  const unverifiedLabel =
    language === "ru"
      ? "Кандидат модели, независимо не проверен"
      : "Model candidate, not independently verified";
  return [
    `**${actionabilityLabel(finding.actionability, language)}**`,
    "",
    `**${marker} ${findingTitleMarkdown(finding.title)}**`,
    "",
    safeProse(finding.body),
    ...(finding.suggestion === undefined
      ? []
      : ["", `**Suggestion:** ${safeProse(finding.suggestion)}`]),
    ...(unverified ? ["", `_${unverifiedLabel}_`] : []),
  ].join("\n");
}

function renderBroFinding(finding: ReviewFindingV5, language: OutputLanguage): string {
  const location =
    finding.location.type === "diff"
      ? `diff ${finding.location.path}:${String(finding.location.line)} (${finding.location.side})`
      : finding.location.type === "file"
        ? `file ${finding.location.path}:${String(finding.location.line)}`
        : finding.location.type === "pull_request"
          ? `pull request ${finding.location.field}`
          : `repository rule ${finding.location.rule}`;
  const suggestion = finding.suggestion === undefined ? "" : ` Suggestion: ${finding.suggestion}`;
  return `${actionabilityLabel(finding.actionability, language)}: ${finding.severity.toUpperCase()} / ${finding.category}: ${finding.title}; ${location}. ${finding.body}${suggestion}`;
}

function renderBroCandidate(finding: ReviewFindingV5, language: OutputLanguage): string {
  const location =
    finding.location.type === "diff"
      ? `diff ${finding.location.path}:${String(finding.location.line)} (${finding.location.side})`
      : finding.location.type === "file"
        ? `file ${finding.location.path}:${String(finding.location.line)}`
        : finding.location.type === "pull_request"
          ? `pull request ${finding.location.field}`
          : `repository rule ${finding.location.rule}`;
  const suggestion = finding.suggestion === undefined ? "" : ` Suggestion: ${finding.suggestion}`;
  const prefix =
    language === "ru"
      ? "Кандидат модели, независимо не проверен"
      : "Model candidate, not independently verified";
  return `${prefix}. ${actionabilityLabel(finding.actionability, language)}: ${finding.severity.toUpperCase()} / ${finding.category}: ${finding.title}; ${location}. ${finding.body}${suggestion}`;
}

function publicationMapping(
  verdict: ReviewVerdict,
  publicationMode: ReviewPublicationMode = "shadow",
): {
  event: ReviewPublicationEvent;
  conclusion: ReviewCheckConclusion;
} {
  const enforce = publicationMode === "enforce";
  switch (verdict) {
    case "CLEAN":
    case "NO_BLOCKERS":
      return { event: enforce ? "APPROVE" : "COMMENT", conclusion: "success" };
    case "CHANGES_SUGGESTED":
      return { event: enforce ? "APPROVE" : "COMMENT", conclusion: "neutral" };
    case "CHANGES_REQUIRED":
      return { event: enforce ? "REQUEST_CHANGES" : "COMMENT", conclusion: "action_required" };
    case "INSUFFICIENT_EVIDENCE":
      return { event: enforce ? "REQUEST_CHANGES" : "COMMENT", conclusion: "failure" };
  }
}

function createReviewPublicationPlanInternal(
  input: PublicationInput,
): ReviewPublicationPlanOutcome {
  if (
    !isTrustedStructurallyValidatedReview(input.validatedReview) ||
    !isReviewDecisionForValidatedReview(input.decision, input.validatedReview)
  ) {
    return fail("publication_input_invalid");
  }
  let policy: ReviewPublicationPolicy;
  try {
    policy = structuredClone(input.policy);
  } catch {
    return fail("publication_input_invalid");
  }
  if (!isValidResolvedReviewPolicy(policy)) {
    return fail("publication_input_invalid");
  }
  const { review } = input.validatedReview;
  const { decision } = input;
  const identity = decision.identity;
  if (
    !identity ||
    identity.installationId !== review.installation_id ||
    identity.repositoryId !== review.repository.id ||
    identity.pullRequestNumber !== review.pull_request.number ||
    identity.runId !== review.run_id ||
    identity.headSha !== review.head_sha ||
    identity.policyHash !== review.policy_hash ||
    identity.configurationHash !== review.configuration_hash ||
    policy.policyHash !== review.policy_hash ||
    policy.configurationHash !== review.configuration_hash ||
    decision.findings.length !== input.validatedReview.findings.length ||
    decision.findings.some(
      ({ candidate }, index) =>
        !isDeepStrictEqual(candidate, input.validatedReview.findings[index]?.candidate),
    ) ||
    !embeddedEvidenceMatchesDecision(review, decision) ||
    ((input.suppressedFindings?.length ?? 0) > 0 &&
      (!isTrustedStructurallyValidatedReview(input.suppressionSource) ||
        !isDeepStrictEqual(
          { ...input.suppressionSource.review, findings: [] },
          { ...review, findings: [] },
        ))) ||
    (input.suppressedFindings ?? []).some(
      ({ candidate, reason }) =>
        !validSuppressionReasons.has(reason) ||
        !input.suppressionSource?.review.findings.some((source) =>
          isDeepStrictEqual(source, candidate),
        ),
    )
  ) {
    return fail("publication_identity_mismatch");
  }

  const findingPublicIds = assignReviewFindingIds(decision);
  const verified = decision.findings
    .filter(({ status }) => status === "verified")
    .sort((left, right) => compareFindings(left.candidate, right.candidate));
  const candidates = decision.findings
    .filter(({ status }) => status === "unverified")
    .sort(compareCandidateAssessments);
  const presentationLanguage = input.presentation.language;
  const presentationVisualStyle = input.presentation.visualStyle;
  const newInline = (candidate: ReviewFindingV5) =>
    candidate.location.type === "diff" &&
    !(input.presentation.reconsideration?.priorFindings ?? []).some((prior) =>
      isDeepStrictEqual(prior, candidate),
    );
  const verifiedInline = verified.filter(({ candidate }) => newInline(candidate));
  const candidateInline = candidates.filter(({ candidate }) => newInline(candidate));
  const inlineComments = [
    ...verifiedInline.map(({ candidate, verifiedEvidenceIds }): ReviewInlineComment => {
      if (candidate.location.type !== "diff") throw new Error("unreachable location");
      const evidenceIds = [...verifiedEvidenceIds].sort();
      return {
        findingLocalId: findingPublicIds.get(candidate) ?? "",
        path: candidate.location.path,
        side: candidate.location.side,
        line: candidate.location.line,
        body: renderInlineBody(candidate, presentationLanguage, presentationVisualStyle, false),
        evidenceIds,
      };
    }),
    ...candidateInline.map(({ candidate }): ReviewInlineComment => {
      if (candidate.location.type !== "diff") throw new Error("unreachable location");
      return {
        findingLocalId: findingPublicIds.get(candidate) ?? "",
        path: candidate.location.path,
        side: candidate.location.side,
        line: candidate.location.line,
        body: renderInlineBody(candidate, presentationLanguage, presentationVisualStyle, true),
        evidenceIds: [],
      };
    }),
  ].sort(
    (left, right) =>
      compareStrings(left.path, right.path) ||
      (left.side === right.side ? 0 : left.side === "LEFT" ? -1 : 1) ||
      left.line - right.line ||
      compareStrings(left.findingLocalId, right.findingLocalId),
  );
  const statusCounts = { structurally_valid: 0, verified: 0, unverified: 0, rejected: 0 };
  for (const finding of decision.findings) statusCounts[finding.status] += 1;
  const verifiedNonDiff = verified.filter(({ candidate }) => candidate.location.type !== "diff");
  const candidateNonDiff = candidates.filter(({ candidate }) => candidate.location.type !== "diff");
  const actionableVerifiedNonDiff = verifiedNonDiff.filter(
    ({ candidate }) => candidate.actionability !== "informational",
  );
  const informationalVerifiedNonDiff = verifiedNonDiff.filter(
    ({ candidate }) => candidate.actionability === "informational",
  );
  const actionableCandidateNonDiff = candidateNonDiff.filter(
    ({ candidate }) => candidate.actionability !== "informational",
  );
  const informationalCandidateNonDiff = candidateNonDiff.filter(
    ({ candidate }) => candidate.actionability === "informational",
  );
  const mandatoryBroFindings = [
    ...actionableVerifiedNonDiff.map(({ candidate }) =>
      renderBroFinding(candidate, presentationLanguage),
    ),
    ...actionableCandidateNonDiff.map(({ candidate }) =>
      renderBroCandidate(candidate, presentationLanguage),
    ),
  ];
  const informationalBroFindings = [
    ...informationalVerifiedNonDiff.map(({ candidate }) =>
      renderBroFinding(candidate, presentationLanguage),
    ),
    ...informationalCandidateNonDiff.map(({ candidate }) =>
      renderBroCandidate(candidate, presentationLanguage),
    ),
  ];
  if (
    (mandatoryBroFindings.length > 0 || informationalBroFindings.length > 0) &&
    input.presentation.template !== undefined &&
    !/{{\s*observations\s*}}/.test(input.presentation.template)
  ) {
    return fail("publication_input_invalid");
  }
  if (
    candidates.length > 0 &&
    input.presentation.template !== undefined &&
    !/{{\s*candidate_counts\s*}}/.test(input.presentation.template)
  ) {
    return fail("publication_input_invalid");
  }
  if (
    review.human_review_needs.length > 0 &&
    input.presentation.template !== undefined &&
    !/{{\s*human_review_needs\s*}}/.test(input.presentation.template)
  ) {
    return fail("publication_input_invalid");
  }
  const publishedCandidates = [
    ...candidateInline,
    ...actionableCandidateNonDiff,
    ...informationalCandidateNonDiff,
  ];
  const priorSubject = input.presentation.priorSubject;
  const priorStatuses = review.prior_finding_statuses ?? [];
  const priorFingerprintsKnown = new Set(
    (priorSubject?.findings ?? []).map(({ fingerprint }) => fingerprint),
  );
  if (priorStatuses.some((entry) => !priorFingerprintsKnown.has(entry.fingerprint))) {
    return fail("publication_input_invalid");
  }
  if (priorStatuses.some(priorFindingStatusUnsupported)) {
    return fail("publication_input_invalid");
  }
  const priorOutcome =
    priorSubject === undefined
      ? undefined
      : buildReviewDelta(
          priorSubject,
          priorStatuses,
          // The set is taken before the newInline filter: a verbatim repeated finding does not open a
          // second inline thread but stays published by the first one, so nothing may close it.
          [...verified, ...candidates].map(({ candidate }) => candidate),
          // Quarantined and policy-citation-withdrawn findings are also printed in the body: a prior
          // finding whose defect the reader sees below must not be closed, whichever block prints it.
          [
            ...decision.findings.map(({ candidate }) => candidate),
            ...(input.suppressedFindings ?? []).map(({ candidate }) => candidate),
          ],
          [...verifiedInline, ...candidateInline].map(({ candidate }) => candidate),
          input.presentation.local === true,
        );
  const obligationIds = input.presentation.obligationIds ?? [];
  const mappedFileCount = review.overview.files.length;
  const reviewedNavigation =
    presentationLanguage === "ru"
      ? `exact head · навигационная карта ${String(mappedFileCount)}/${String(input.validatedReview.changedFileCount)} файлов`
      : `exact head · navigation map ${String(mappedFileCount)}/${String(input.validatedReview.changedFileCount)} files`;
  const suppressedComments = [
    ...(input.suppressedFindings ?? []).map(({ candidate, reason }) => ({
      title: candidate.title,
      body: candidate.body,
      ...(candidate.suggestion === undefined ? {} : { suggestion: candidate.suggestion }),
      location: renderLocation(candidate.location),
      reason: suppressionReason(reason, presentationLanguage),
    })),
    ...decision.findings.flatMap(({ candidate, status }) =>
      status === "rejected"
        ? [
            {
              title: candidate.title,
              body: candidate.body,
              ...(candidate.suggestion === undefined ? {} : { suggestion: candidate.suggestion }),
              location: renderLocation(candidate.location),
              reason:
                presentationLanguage === "ru"
                  ? "карантин: typed location или evidence не прошли проверку"
                  : "quarantined: typed location or evidence failed validation",
            },
          ]
        : [],
    ),
  ];
  const reviewBody = renderReviewPresentation({
    verdict: decision.verdict,
    overview: review.overview,
    summary: review.summary,
    ...(candidates.length === 0
      ? {}
      : {
          candidateCounts: {
            total: candidates.length,
            displayed: publishedCandidates.length,
            inline: candidateInline.length,
            nonInline: actionableCandidateNonDiff.length,
            informational: informationalCandidateNonDiff.length,
          },
        }),
    covered: reviewedNavigation,
    ...(input.presentation.local === undefined ? {} : { local: input.presentation.local }),
    ...(input.presentation.iteration === undefined
      ? {}
      : { iteration: input.presentation.iteration }),
    ...(input.presentation.passes === undefined ? {} : { passes: input.presentation.passes }),
    agent: {
      provider: reviewAgentName(review.engine),
      model: review.engine.model,
      effort: input.engineEffort ?? review.engine.effort ?? "-",
    },
    read: input.presentation.openedDocuments,
    ...(input.presentation.openedDocumentBaseUrl === undefined
      ? {}
      : { readBaseUrl: input.presentation.openedDocumentBaseUrl }),
    ...(input.presentation.changedFileBaseUrl === undefined
      ? {}
      : { fileBaseUrl: input.presentation.changedFileBaseUrl }),
    spec: input.presentation.linkedIssue,
    ...(input.presentation.linkedIssueSource === undefined
      ? {}
      : { specSource: input.presentation.linkedIssueSource }),
    ...(obligationIds.length === 0
      ? {}
      : {
          obligationCounts: {
            total: obligationIds.length,
            satisfied: review.checks.filter(
              ({ obligation_id, status }) =>
                obligation_id !== undefined &&
                obligationIds.includes(obligation_id) &&
                status === "passed",
            ).length,
          },
        }),
    humanReviewNeeds: review.human_review_needs,
    primaryObservations: mandatoryBroFindings,
    observations: informationalBroFindings,
    suppressedComments,
    language: input.presentation.language,
    visualStyle: input.presentation.visualStyle,
    sections: input.presentation.sections ?? {
      status: true,
      context: true,
      delta: true,
    },
    ...(priorOutcome === undefined ? {} : { delta: priorOutcome.delta }),
    degraded: decision.verdict === "INSUFFICIENT_EVIDENCE",
    marker: `<!-- grom:review:v1 ${review.run_id} -->`,
    ...(input.presentation.template === undefined ? {} : { template: input.presentation.template }),
  });
  const webSources = renderWebSourcesSpoiler({
    toolTrace: input.toolTrace ?? [],
    language: presentationLanguage,
    evidenceRefs: [
      ...new Set(
        [...review.findings, ...review.checks].flatMap((carrier) =>
          (carrier.evidence ?? []).map(({ source }) => source),
        ),
      ),
    ],
  });
  const reconsideration = input.presentation.reconsideration;
  const reconsiderationNotice =
    reconsideration === undefined
      ? ""
      : presentationLanguage === "ru"
        ? `Обновлено после обсуждения. [Предыдущее ревью](${reconsideration.sourceReviewUrl}). ${reconsideration.mode === "discussion" ? "Повторно проверены новые аргументы; покрытие кода опирается на предыдущее полное ревью." : "Выполнен полный проход: для предыдущего ревью нет пригодной структурированной основы пересмотра."}\n\n`
        : `Updated after discussion. [Previous review](${reconsideration.sourceReviewUrl}). ${reconsideration.mode === "discussion" ? "New arguments were reconsidered using the previous full review as the code coverage basis." : "A full pass was performed because the previous review has no reusable structured basis."}\n\n`;
  const body =
    reconsiderationNotice +
    (webSources === undefined ? reviewBody : `${reviewBody}\n\n${webSources}`);
  const checkSummary = [
    `Verdict: ${decision.verdict}`,
    `Reasons: ${decision.reasonCodes.join(", ")}`,
    `Verified findings: ${String(statusCounts.verified)}`,
    `Candidates: ${String(candidates.length)} total, ${String(publishedCandidates.length)} published, ${String(candidateInline.length)} inline`,
    `Coverage: ${review.coverage.status}`,
  ].join("\n");
  const mapping = publicationMapping(decision.verdict, input.publicationMode ?? "shadow");
  const conclusionLabel = reviewConclusionLabel(decision.verdict, presentationLanguage);
  const payload = {
    version: "review-publication-plan.v1" as const,
    identity: {
      installationId: review.installation_id,
      repositoryId: review.repository.id,
      pullRequestNumber: review.pull_request.number,
      runId: review.run_id,
      headSha: review.head_sha,
      policyHash: review.policy_hash,
      configurationHash: review.configuration_hash,
    },
    verdict: decision.verdict,
    reasonCodes: decision.reasonCodes,
    review: { event: mapping.event, body, inlineComments },
    checkRun: {
      name: "grom/review" as const,
      conclusion: mapping.conclusion,
      title: `GROM: ${conclusionLabel}`,
      summary: checkSummary,
    },
  };
  const value: ReviewPublicationPlan = deepFreeze({
    ...payload,
    payloadDigest: digestJson(payload),
  });
  trustedReviewPublicationPlans.add(value);
  return {
    ok: true,
    value,
    closedPriorCommentIds: priorOutcome?.closedPriorCommentIds ?? [],
    ...(priorOutcome === undefined
      ? {}
      : { delta: priorOutcome.delta, priorFindingStatuses: priorOutcome.priorFindingStatuses }),
  };
}

export function createReviewPublicationPlan(input: PublicationInput): ReviewPublicationPlanOutcome {
  try {
    const captured: PublicationInput = {
      validatedReview: input.validatedReview,
      decision: input.decision,
      policy: input.policy,
      ...(input.suppressedFindings === undefined
        ? {}
        : { suppressedFindings: input.suppressedFindings }),
      ...(input.suppressionSource === undefined
        ? {}
        : { suppressionSource: input.suppressionSource }),
      ...(input.toolTrace === undefined ? {} : { toolTrace: input.toolTrace }),
      ...(input.engineEffort === undefined ? {} : { engineEffort: input.engineEffort }),
      ...(input.publicationMode === undefined ? {} : { publicationMode: input.publicationMode }),
      presentation: input.presentation,
    };
    return createReviewPublicationPlanInternal(captured);
  } catch {
    return fail("publication_input_invalid");
  }
}
