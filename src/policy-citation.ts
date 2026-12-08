import type { ReviewEvidenceV5, ReviewFindingV5 } from "./review-validation.js";

export type PolicyCitationRejection =
  | "policy_citation_missing"
  | "policy_citation_digest_unknown"
  | "policy_citation_path_mismatch"
  | "policy_citation_not_verbatim"
  | "policy_citation_too_short";

export interface PolicyCitationEvidenceRecord {
  readonly source: string;
  readonly contentDigest: string;
  readonly claim: string;
  readonly digestKnown: boolean;
  readonly pathMatched: boolean;
}

interface PolicyCitationAssessment {
  readonly finding: ReviewFindingV5;
  readonly admissible: boolean;
  readonly code: PolicyCitationRejection | null;
}

interface InstructionCitationEntry {
  readonly path: string;
  readonly contentDigest: string;
  readonly content: string;
}

type InstructionCitationIndex = ReadonlyMap<
  string,
  { readonly paths: ReadonlySet<string>; readonly content: string }
>;

const minimumQuoteLength = 24;

export function normalizeInstructionText(value: string): string {
  return value
    .normalize("NFKC")
    .replace(/\r\n?/gu, "\n")
    .toLocaleLowerCase("en-US")
    .replace(/\s+/gu, " ")
    .trim();
}

export function buildInstructionCitationIndex(
  entries: readonly InstructionCitationEntry[],
): InstructionCitationIndex {
  const index = new Map<string, { paths: Set<string>; content: string }>();
  for (const entry of entries) {
    const existing = index.get(entry.contentDigest);
    if (existing === undefined) {
      index.set(entry.contentDigest, {
        paths: new Set([entry.path]),
        content: normalizeInstructionText(entry.content),
      });
      continue;
    }
    existing.paths.add(entry.path);
  }
  return index;
}

function knownInstructionPaths(index: InstructionCitationIndex): ReadonlySet<string> {
  const paths = new Set<string>();
  for (const entry of index.values()) {
    for (const path of entry.paths) paths.add(path);
  }
  return paths;
}

function bareSource(source: string): string {
  return source.replace(/@[0-9a-f]{40}$/u, "");
}

// Only code classification tolerates `:line` and `#anchor` in source: admission below compares
// bareSource with the instruction path literally, and that behavior is unchanged.
function locatorStrippedForClassification(source: string): string {
  return source.replace(/#.*$/su, "").replace(/:\d+(?:-\d+)?$/u, "");
}

type EvidenceOutcome =
  | { readonly kind: "success" }
  | { readonly kind: "candidate"; readonly code: PolicyCitationRejection }
  | { readonly kind: "excluded" };

// A lower rank is closer to a successful citation: not_verbatim/too_short require a known digest and
// a matching path, path_mismatch only a known digest, digest_unknown a source that looks like an
// instruction path. Evidence that does not even reach digest_unknown does not take part in code selection.
const rejectionRank: Record<PolicyCitationRejection, number> = {
  policy_citation_not_verbatim: 0,
  policy_citation_too_short: 1,
  policy_citation_path_mismatch: 2,
  policy_citation_digest_unknown: 3,
  policy_citation_missing: 4,
};

function classifyEvidence(
  item: ReviewEvidenceV5,
  index: InstructionCitationIndex,
  knownPaths: ReadonlySet<string>,
): EvidenceOutcome {
  const source = bareSource(item.source);
  const instruction = index.get(item.content_digest);
  if (instruction === undefined) {
    return knownPaths.has(locatorStrippedForClassification(source))
      ? { kind: "candidate", code: "policy_citation_digest_unknown" }
      : { kind: "excluded" };
  }
  if (!instruction.paths.has(source)) {
    return { kind: "candidate", code: "policy_citation_path_mismatch" };
  }
  const quote = normalizeInstructionText(item.claim);
  if (quote.length >= minimumQuoteLength && instruction.content.includes(quote)) {
    return { kind: "success" };
  }
  const unframed = withoutFramingQuotes(quote);
  if (unframed.length < minimumQuoteLength) {
    return { kind: "candidate", code: "policy_citation_too_short" };
  }
  if (!instruction.content.includes(unframed)) {
    return { kind: "candidate", code: "policy_citation_not_verbatim" };
  }
  return { kind: "success" };
}

const framingQuotePairs = [
  ["«", "»"],
  ["“", "”"],
  ["„", "“"],
  ['"', '"'],
  ["'", "'"],
] as const;

// The model wraps verbatim quotes in quotation marks that are absent from the instruction text; only
// one enclosing pair is stripped, and only when the whole quote did not match.
function withoutFramingQuotes(quote: string): string {
  for (const [open, close] of framingQuotePairs) {
    if (quote.length > 1 && quote.startsWith(open) && quote.endsWith(close)) {
      return quote.slice(open.length, -close.length).trim();
    }
  }
  return quote;
}

function citationCode(
  finding: ReviewFindingV5,
  index: InstructionCitationIndex,
  knownPaths: ReadonlySet<string>,
): PolicyCitationRejection | null {
  let best: PolicyCitationRejection | null = null;
  for (const item of finding.evidence ?? []) {
    const outcome = classifyEvidence(item, index, knownPaths);
    if (outcome.kind === "success") return null;
    if (outcome.kind === "excluded") continue;
    if (best === null || rejectionRank[outcome.code] < rejectionRank[best]) {
      best = outcome.code;
    }
  }
  return best ?? "policy_citation_missing";
}

export function assessPolicyCitations(input: {
  readonly findings: readonly ReviewFindingV5[];
  readonly index: InstructionCitationIndex;
}): readonly PolicyCitationAssessment[] {
  const knownPaths = knownInstructionPaths(input.index);
  return input.findings.map((finding) => {
    if (finding.category !== "policy") {
      return { finding, admissible: true, code: null };
    }
    const code = citationCode(finding, input.index, knownPaths);
    return { finding, admissible: code === null, code };
  });
}

// Diagnostics for a withdrawn finding: the same index that decided the code is broken down per
// evidence item, so the quarantine can be read in the support bundle instead of guessed from the code.
export function policyCitationEvidence(
  finding: ReviewFindingV5,
  index: InstructionCitationIndex,
): readonly PolicyCitationEvidenceRecord[] {
  return (finding.evidence ?? []).map((item) => {
    const instruction = index.get(item.content_digest);
    return {
      source: item.source,
      contentDigest: item.content_digest,
      claim: item.claim,
      digestKnown: instruction !== undefined,
      pathMatched: instruction?.paths.has(bareSource(item.source)) ?? false,
    };
  });
}
