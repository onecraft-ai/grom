import { createHash } from "node:crypto";
import Ajv2020Module from "ajv/dist/2020.js";
import {
  type DeliveredRepositoryRange,
  type EngineAdapterResult,
  type EngineEffort,
  EngineExecutionError,
  planReviewContractVersion,
  type PlanReviewEngineRequest,
} from "./engines/contract.js";
import { canonicalPlanReviewSchema, planReviewTurnOutputSchema } from "./engines/review-schemas.js";
import type { InstructionManifest, InstructionSnapshot } from "./instruction-manifest.js";
import { visibleText } from "./repository-tool-broker.js";
import { secretFreeReviewOutput } from "./review-validation.js";

interface ModelRepositoryCitation {
  readonly kind: "repository";
  readonly path: string;
  readonly start_line: number;
  readonly end_line: number;
}

interface ModelOperatorCitation {
  readonly kind: "plan" | "task";
  readonly start_line: number;
  readonly end_line: number;
}

type ModelPlanCitation = ModelRepositoryCitation | ModelOperatorCitation;

interface PlanReviewTurnOutput {
  readonly verdict: "approve" | "revise" | "insufficient_evidence";
  readonly findings: readonly {
    readonly severity: "info" | "low" | "medium" | "high" | "critical";
    readonly category: string;
    readonly target_section_or_path: string;
    readonly evidence: readonly ModelPlanCitation[];
    readonly recommendation: string;
  }[];
  readonly missing_prerequisites: readonly string[];
  readonly open_questions: readonly string[];
  readonly scope_assessment: string;
  readonly unverified_claims: readonly string[];
}

interface RepositoryCitation {
  readonly kind: "repository";
  readonly path: string;
  readonly evidence_id?: string;
  readonly content_digest?: string;
  readonly start_line: number;
  readonly end_line: number;
  readonly quote: string;
  readonly verified?: boolean;
  readonly unverified_reason?: string;
}

interface OperatorCitation {
  readonly kind: "plan" | "task";
  readonly start_line?: number;
  readonly end_line?: number;
  readonly quote: string;
  readonly verified?: boolean;
  readonly unverified_reason?: string;
}

type PlanCitation = RepositoryCitation | OperatorCitation;

interface PlanReviewSuccess {
  readonly schema_version: typeof planReviewContractVersion;
  readonly status: "success";
  readonly base_sha: string;
  readonly verdict: "approve" | "revise" | "insufficient_evidence";
  readonly findings: readonly {
    readonly severity: "info" | "low" | "medium" | "high" | "critical";
    readonly category: string;
    readonly target_section_or_path: string;
    readonly evidence: readonly PlanCitation[];
    readonly recommendation: string;
  }[];
  readonly missing_prerequisites: readonly string[];
  readonly open_questions: readonly string[];
  readonly scope_assessment: string;
  readonly coverage: {
    readonly complete?: boolean;
    readonly verified_claims: readonly {
      readonly claim: string;
      readonly evidence: readonly RepositoryCitation[];
    }[];
    readonly unverified_claims: readonly string[];
  };
  readonly usage: { readonly weighted_tokens: number; readonly tool_calls: number };
  readonly diagnostics: {
    readonly duration_ms: number;
    readonly engine?: string;
    readonly model?: string;
    readonly effort?: EngineEffort;
  };
}

export interface PlanReviewFailure {
  readonly schema_version: typeof planReviewContractVersion;
  readonly status: "failure";
  readonly base_sha: string | null;
  readonly diagnostics: {
    readonly duration_ms: number;
    readonly code: string;
    readonly message: string;
  };
}

type PlanReviewReport = PlanReviewSuccess | PlanReviewFailure;

const ajv = new Ajv2020Module.default({ allErrors: true, strict: true });
export const isPlanReviewReport = ajv.compile<PlanReviewReport>(
  canonicalPlanReviewSchema as object,
);
const isAssessment = ajv.compile<PlanReviewTurnOutput>(planReviewTurnOutputSchema as object);

function invalid(reason: string): never {
  throw new EngineExecutionError(`plan review validation failed: ${reason}`, "invalid_output");
}

function indexDeliveredLines(
  deliveredRanges: readonly DeliveredRepositoryRange[],
): ReadonlyMap<
  string,
  ReadonlyMap<
    number,
    { readonly text: string; readonly evidenceId: string; readonly contentDigest: string }
  >
> {
  const byPath = new Map<
    string,
    Map<
      number,
      { readonly text: string; readonly evidenceId: string; readonly contentDigest: string }
    >
  >();
  for (const range of deliveredRanges) {
    let lineMap = byPath.get(range.path);
    if (lineMap === undefined) {
      lineMap = new Map();
      byPath.set(range.path, lineMap);
    }
    for (let offset = 0; offset < range.lines.length; offset += 1) {
      const lineNo = range.startLine + offset;
      if (lineNo > range.endLine) break;
      if (!lineMap.has(lineNo)) {
        lineMap.set(lineNo, {
          text: range.lines[offset] ?? "",
          evidenceId: range.evidenceId,
          contentDigest: range.contentDigest,
        });
      }
    }
  }
  return byPath;
}

function resolveRepositoryCitation(
  citation: ModelRepositoryCitation,
  deliveredByPath: ReadonlyMap<
    string,
    ReadonlyMap<
      number,
      { readonly text: string; readonly evidenceId: string; readonly contentDigest: string }
    >
  >,
): RepositoryCitation {
  if (citation.start_line < 1 || citation.end_line < citation.start_line) {
    return {
      kind: "repository",
      path: citation.path,
      start_line: citation.start_line,
      end_line: citation.end_line,
      quote: "(unverified citation)",
      verified: false,
      unverified_reason: "invalid_range",
    };
  }
  const lineMap = deliveredByPath.get(citation.path);
  if (lineMap === undefined) {
    return {
      kind: "repository",
      path: citation.path,
      start_line: citation.start_line,
      end_line: citation.end_line,
      quote: "(unverified citation)",
      verified: false,
      unverified_reason: "path_not_read",
    };
  }
  const lines: string[] = [];
  let firstMeta: { readonly evidenceId: string; readonly contentDigest: string } | undefined;
  for (let lineNo = citation.start_line; lineNo <= citation.end_line; lineNo += 1) {
    const entry = lineMap.get(lineNo);
    if (entry === undefined) {
      return {
        kind: "repository",
        path: citation.path,
        start_line: citation.start_line,
        end_line: citation.end_line,
        quote: "(unverified citation)",
        verified: false,
        unverified_reason: "range_not_observed",
      };
    }
    if (firstMeta === undefined) {
      firstMeta = { evidenceId: entry.evidenceId, contentDigest: entry.contentDigest };
    }
    lines.push(entry.text);
  }
  const extracted = lines.join("\n");
  return {
    kind: "repository",
    path: citation.path,
    ...(firstMeta === undefined
      ? {}
      : { evidence_id: firstMeta.evidenceId, content_digest: firstMeta.contentDigest }),
    start_line: citation.start_line,
    end_line: citation.end_line,
    quote: extracted.length > 0 ? extracted : "(blank line)",
    verified: true,
  };
}

function resolveOperatorCitation(
  citation: ModelOperatorCitation,
  planLines: readonly string[],
  taskLines: readonly string[] | undefined,
  knownSecrets: readonly string[],
): OperatorCitation {
  const lines = citation.kind === "plan" ? planLines : taskLines;
  if (
    lines === undefined ||
    citation.start_line < 1 ||
    citation.end_line < citation.start_line ||
    citation.end_line > lines.length
  ) {
    return {
      kind: citation.kind,
      start_line: citation.start_line,
      end_line: citation.end_line,
      quote: "(unverified citation)",
      verified: false,
      unverified_reason:
        lines === undefined ? "operator_input_missing" : "operator_range_out_of_bounds",
    };
  }
  const extracted = visibleText(
    lines.slice(citation.start_line - 1, citation.end_line).join("\n"),
    knownSecrets,
  );
  return {
    kind: citation.kind,
    start_line: citation.start_line,
    end_line: citation.end_line,
    quote: extracted.length > 0 ? extracted : "(blank line)",
    verified: true,
  };
}

export async function validatePlanReviewResult(input: {
  readonly request: PlanReviewEngineRequest;
  readonly result: EngineAdapterResult;
  readonly snapshot: InstructionSnapshot;
  readonly instructionManifest: InstructionManifest;
  readonly sourceOmissions?: readonly { readonly path: string; readonly reason: string }[];
  readonly plan: string;
  readonly task: string | undefined;
  readonly knownSecrets: readonly string[];
  readonly durationMs: number;
  readonly engine?: string;
  readonly model?: string;
  readonly effort?: EngineEffort;
}): Promise<PlanReviewSuccess> {
  const { request, result, snapshot, instructionManifest, plan, task } = input;
  const output = result.rawOutput;
  if (!isAssessment(output)) invalid("typed assessment does not match the schema");
  if (!secretFreeReviewOutput(output, input.knownSecrets)) {
    invalid("assessment contains a known credential value");
  }

  const deliveredByPath = indexDeliveredLines(result.deliveredRanges ?? []);
  const planLines = plan.split("\n");
  const taskLines = task === undefined ? undefined : task.split("\n");
  const policyDigests = new Map<string, string>(
    instructionManifest.entries.map(({ path, content_digest }) => [path, content_digest]),
  );
  if (snapshot.tree.some(({ path, type }) => path === ".grom/grom.yaml" && type === "blob")) {
    const configBlob = await snapshot.read(".grom/grom.yaml");
    policyDigests.set(
      ".grom/grom.yaml",
      `sha256:${createHash("sha256").update(configBlob.content).digest("hex")}`,
    );
  }

  let hasUnverifiedCitation = false;
  let hasConfirmedRevisionNeed = output.missing_prerequisites.length > 0;
  const resolvedFindings = output.findings.map((finding) => {
    const resolvedEvidence: PlanCitation[] = finding.evidence.map((citation) =>
      citation.kind === "repository"
        ? resolveRepositoryCitation(citation, deliveredByPath)
        : resolveOperatorCitation(citation, planLines, taskLines, input.knownSecrets),
    );
    const verifiedPolicyCitation = resolvedEvidence.some(
      (citation) =>
        citation.kind === "repository" &&
        citation.verified === true &&
        citation.content_digest !== undefined &&
        policyDigests.get(citation.path) === citation.content_digest,
    );
    const findingHasUnverified =
      resolvedEvidence.some((citation) => citation.verified !== true) ||
      (finding.category === "policy" && !verifiedPolicyCitation);
    if (findingHasUnverified) hasUnverifiedCitation = true;
    const confirmed =
      !findingHasUnverified &&
      (finding.category === "policy"
        ? verifiedPolicyCitation
        : resolvedEvidence.some((citation) => citation.verified === true));
    if (confirmed && finding.severity !== "info") {
      hasConfirmedRevisionNeed = true;
    }
    return {
      ...finding,
      evidence: resolvedEvidence,
    };
  });

  const hasStructuralConflict = instructionManifest.structural_conflicts.length > 0;
  const hasCoverageGap =
    hasStructuralConflict ||
    output.unverified_claims.length > 0 ||
    instructionManifest.omissions.length > 0 ||
    (input.sourceOmissions?.length ?? 0) > 0 ||
    result.analysisCondition === "budget_exhausted" ||
    hasUnverifiedCitation ||
    (snapshot.tree.length > 0 && deliveredByPath.size === 0);

  let verdict: PlanReviewSuccess["verdict"] = output.verdict;
  if (hasStructuralConflict) {
    verdict = "insufficient_evidence";
  } else if (verdict === "approve") {
    if (hasConfirmedRevisionNeed) {
      verdict = "revise";
    } else if (hasCoverageGap) {
      verdict = "insufficient_evidence";
    }
  } else if (verdict === "revise" && !hasConfirmedRevisionNeed) {
    verdict = "insufficient_evidence";
  }

  const report: PlanReviewSuccess = {
    schema_version: planReviewContractVersion,
    status: "success",
    base_sha: request.baseSha,
    verdict,
    findings: resolvedFindings,
    missing_prerequisites: output.missing_prerequisites,
    open_questions: output.open_questions,
    scope_assessment: output.scope_assessment,
    coverage: {
      complete: !hasCoverageGap,
      verified_claims: [],
      unverified_claims: output.unverified_claims,
    },
    usage: { weighted_tokens: result.usage.weightedTokens, tool_calls: result.usage.toolCalls },
    diagnostics: {
      duration_ms: input.durationMs,
      ...(input.engine === undefined ? {} : { engine: input.engine }),
      ...(input.model === undefined ? {} : { model: input.model }),
      ...(input.effort === undefined ? {} : { effort: input.effort }),
    },
  };
  if (!secretFreeReviewOutput(report, input.knownSecrets)) {
    invalid("assessment contains a known credential value");
  }
  if (!isPlanReviewReport(report)) invalid("invalid report envelope");
  return report;
}

function stripTerminalControlChars(text: string): string {
  let result = "";
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    const isControl =
      (code <= 0x1f && code !== 0x09 && code !== 0x0a) || (code >= 0x7f && code <= 0x9f);
    if (!isControl) {
      result += text[index];
    }
  }
  return result;
}

function escaped(text: string): string {
  return stripTerminalControlChars(text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("@", "@\u200b");
}

export function renderPlanReview(report: PlanReviewReport, language: "en" | "ru"): string {
  const ru = language === "ru";
  const heading = ru ? "# Ревью плана GROM" : "# GROM plan review";
  const base = `**${ru ? "Базовая ревизия" : "Base"}** ${report.base_sha ?? "—"}`;
  if (report.status === "failure") {
    const { code, message } = report.diagnostics;
    return [
      heading,
      "",
      base,
      "",
      `**${ru ? "Ошибка" : "Failure"}** ${escaped(code)}`,
      "",
      escaped(message),
      "",
    ].join("\n");
  }
  const lines = [
    heading,
    "",
    `**${ru ? "Вердикт" : "Verdict"}** \`${report.verdict}\``,
    base,
    "",
    `## ${ru ? "Оценка объёма работ" : "Scope assessment"}`,
    "",
    escaped(report.scope_assessment),
    "",
  ];
  const section = (title: string, items: readonly string[]) => {
    if (items.length > 0) lines.push(`## ${title}`, "", ...items.map((item) => `- ${item}`), "");
  };
  const cite = (citation: PlanCitation) => {
    const rangeSuffix =
      citation.start_line !== undefined && citation.end_line !== undefined
        ? `:${String(citation.start_line)}–${String(citation.end_line)}`
        : "";
    const label =
      citation.kind === "repository"
        ? `${citation.path}:${String(citation.start_line)}–${String(citation.end_line)}`
        : `${citation.kind === "plan" ? (ru ? "План" : "Plan") : ru ? "Задача" : "Task"}${rangeSuffix}`;
    const statusNote =
      citation.verified === false
        ? ` [unverified${citation.unverified_reason ? `: ${citation.unverified_reason}` : ""}]`
        : "";
    return `\n  - ${escaped(label)}${escaped(statusNote)}\n\n${escaped(citation.quote)
      .split("\n")
      .map((line) => `    > ${line}`)
      .join("\n")}`;
  };
  section(
    ru ? "Замечания" : "Findings",
    report.findings.map(
      (item) =>
        `**${item.severity} / ${item.category}** ${escaped(item.target_section_or_path)}\n\n  ${escaped(item.recommendation)}${item.evidence.map(cite).join("")}`,
    ),
  );
  section(
    ru ? "Недостающие предпосылки" : "Missing prerequisites",
    report.missing_prerequisites.map(escaped),
  );
  section(ru ? "Открытые вопросы" : "Open questions", report.open_questions.map(escaped));
  section(
    ru ? "Проверенные утверждения" : "Verified claims",
    report.coverage.verified_claims.map(
      ({ claim, evidence }) => `${escaped(claim)}${evidence.map(cite).join("")}`,
    ),
  );
  section(
    ru ? "Непроверенные утверждения" : "Unverified claims",
    report.coverage.unverified_claims.map(escaped),
  );
  const engineMeta = [
    report.diagnostics.engine,
    report.diagnostics.model,
    report.diagnostics.effort,
  ]
    .filter((value): value is string => value !== undefined)
    .join(" / ");
  lines.push(
    `${engineMeta ? `${escaped(engineMeta)} · ` : ""}${ru ? "Вызовы инструментов" : "Tool calls"} ${String(report.usage.tool_calls)} · ${ru ? "Взвешенные токены" : "Weighted tokens"} ${String(report.usage.weighted_tokens)} · ${String(report.diagnostics.duration_ms)} ms`,
    "",
  );
  return lines.join("\n");
}
