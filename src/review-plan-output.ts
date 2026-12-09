import { createHash } from "node:crypto";
import Ajv2020Module from "ajv/dist/2020.js";
import {
  type EngineAdapterResult,
  EngineExecutionError,
  type JsonValue,
  planReviewContractVersion,
  type PlanReviewEngineRequest,
} from "./engines/contract.js";
import { canonicalPlanReviewSchema, planReviewTurnOutputSchema } from "./engines/review-schemas.js";
import type { InstructionManifest, InstructionSnapshot } from "./instruction-manifest.js";
import { visibleText } from "./repository-tool-broker.js";
import { secretFreeReviewOutput } from "./review-validation.js";

interface RepositoryCitation {
  readonly kind: "repository";
  readonly path: string;
  readonly evidence_id: string;
  readonly content_digest: string;
  readonly start_line: number;
  readonly end_line: number;
  readonly quote: string;
}

type PlanCitation = RepositoryCitation | { readonly kind: "plan" | "task"; readonly quote: string };

interface PlanReviewAssessment {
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
    readonly verified_claims: readonly {
      readonly claim: string;
      readonly evidence: readonly RepositoryCitation[];
    }[];
    readonly unverified_claims: readonly string[];
  };
}

interface PlanReviewSuccess extends PlanReviewAssessment {
  readonly schema_version: typeof planReviewContractVersion;
  readonly status: "success";
  readonly base_sha: string;
  readonly usage: { readonly weighted_tokens: number; readonly tool_calls: number };
  readonly diagnostics: { readonly duration_ms: number };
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
const isAssessment = ajv.compile<PlanReviewAssessment>(planReviewTurnOutputSchema as object);

function invalid(reason: string): never {
  throw new EngineExecutionError(`plan review validation failed: ${reason}`, "invalid_output");
}

function record(value: JsonValue | undefined): Readonly<Record<string, JsonValue>> | undefined {
  return value !== undefined && value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Readonly<Record<string, JsonValue>>)
    : undefined;
}

export async function validatePlanReviewResult(input: {
  readonly request: PlanReviewEngineRequest;
  readonly result: EngineAdapterResult;
  readonly snapshot: InstructionSnapshot;
  readonly instructionManifest: InstructionManifest;
  readonly plan: string;
  readonly task: string | undefined;
  readonly knownSecrets: readonly string[];
  readonly durationMs: number;
}): Promise<PlanReviewSuccess> {
  const { request, result, snapshot, instructionManifest, plan, task } = input;
  const output = result.rawOutput;
  if (!isAssessment(output)) invalid("typed assessment does not match the schema");
  if (!secretFreeReviewOutput(output, input.knownSecrets))
    invalid("assessment contains a known credential value");

  const observations = new Map(
    (result.evidenceObservations ?? []).map((item) => [item.evidenceId, item]),
  );
  const reads = new Map<
    string,
    { readonly path: string; readonly startLine: number; readonly endLine: number }
  >();
  for (const value of result.toolTrace ?? []) {
    const trace = record(value);
    const id = record(trace?.observation)?.evidenceId;
    const args = record(trace?.arguments);
    if (
      trace?.tool !== "repo_read" ||
      trace.success !== true ||
      typeof id !== "string" ||
      typeof args?.path !== "string"
    ) {
      continue;
    }
    const startLine =
      typeof args.startLine === "number" && Number.isSafeInteger(args.startLine)
        ? args.startLine
        : 1;
    const endLine =
      typeof args.endLine === "number" && Number.isSafeInteger(args.endLine)
        ? args.endLine
        : Number.MAX_SAFE_INTEGER;
    reads.set(id, { path: args.path, startLine, endLine });
  }
  const files = new Map<string, { readonly lines: readonly string[]; readonly digest: string }>();
  async function verify(citation: PlanCitation): Promise<void> {
    if (citation.quote.trim() === "") invalid("empty evidence quote");
    if (citation.kind !== "repository") {
      if (!(citation.kind === "plan" ? plan : task)?.includes(citation.quote)) {
        invalid("operator input quote was not supplied");
      }
      return;
    }
    const observation = observations.get(citation.evidence_id);
    const readRange = reads.get(citation.evidence_id);
    if (
      observation?.runId !== request.runId ||
      observation.headSha !== request.baseSha ||
      observation.provenanceClass !== "repository_observation" ||
      observation.support !== "supports" ||
      observation.source !== citation.path ||
      observation.contentDigest !== citation.content_digest ||
      readRange === undefined ||
      readRange.path !== citation.path ||
      citation.start_line < readRange.startLine ||
      citation.end_line > readRange.endLine ||
      citation.start_line > citation.end_line
    )
      invalid("repository citation is not bound to a successful exact-base read");
    let file = files.get(citation.path);
    if (file === undefined) {
      const { content } = await snapshot.read(citation.path);
      file = {
        lines: content.split("\n"),
        digest: `sha256:${createHash("sha256").update(content).digest("hex")}`,
      };
      files.set(citation.path, file);
    }
    if (citation.start_line < 1 || citation.end_line > file.lines.length) {
      invalid("repository citation exceeds exact-base file bounds");
    }
    if (
      file.digest !== citation.content_digest ||
      !visibleText(
        file.lines
          .slice(citation.start_line - 1, citation.end_line)
          .map((line, index) => `${String(citation.start_line + index)}:${line}`)
          .join("\n"),
        input.knownSecrets,
      )
        .replace(/^[0-9]+:/gmu, "")
        .includes(citation.quote)
    )
      invalid("repository quote is absent from the observed lines");
  }

  for (const { evidence } of output.coverage.verified_claims) {
    for (const citation of evidence) await verify(citation);
  }
  const policyPaths = new Set(instructionManifest.entries.map(({ path }) => path));
  if (snapshot.tree.some(({ path, type }) => path === ".grom/grom.yaml" && type === "blob")) {
    policyPaths.add(".grom/grom.yaml");
  }
  for (const finding of output.findings) {
    for (const citation of finding.evidence) await verify(citation);
    const citedPaths = finding.evidence.flatMap((citation) =>
      citation.kind === "repository" ? [citation.path] : [],
    );
    const target = finding.target_section_or_path;
    if (
      target.trim() === "" ||
      !(citedPaths.includes(target) || plan.includes(target) || task?.includes(target))
    ) {
      invalid("finding target is absent from its repository citations and operator input");
    }
    if (finding.category === "policy" && !citedPaths.some((path) => policyPaths.has(path))) {
      invalid("policy finding lacks an authoritative instruction citation");
    }
  }

  const materialGap =
    output.coverage.unverified_claims.length > 0 ||
    instructionManifest.omissions.length > 0 ||
    instructionManifest.structural_conflicts.length > 0;
  const needsRevision =
    output.findings.some(({ severity }) => severity !== "info") ||
    output.missing_prerequisites.length > 0 ||
    output.open_questions.length > 0;
  if (
    (output.verdict !== "insufficient_evidence" && materialGap) ||
    (output.verdict === "approve" && needsRevision) ||
    (output.verdict === "revise" && !needsRevision)
  )
    invalid("verdict disagrees with findings, prerequisites, or evidence coverage");
  const report: PlanReviewSuccess = {
    ...output,
    schema_version: planReviewContractVersion,
    status: "success",
    base_sha: request.baseSha,
    usage: { weighted_tokens: result.usage.weightedTokens, tool_calls: result.usage.toolCalls },
    diagnostics: { duration_ms: input.durationMs },
  };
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
    const label =
      citation.kind === "repository"
        ? `${citation.path}:${String(citation.start_line)}–${String(citation.end_line)}`
        : citation.kind === "plan"
          ? ru
            ? "План"
            : "Plan"
          : ru
            ? "Задача"
            : "Task";
    return `\n  - ${escaped(label)}\n\n${escaped(citation.quote)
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
  lines.push(
    `${ru ? "Вызовы инструментов" : "Tool calls"} ${String(report.usage.tool_calls)} · ${ru ? "Взвешенные токены" : "Weighted tokens"} ${String(report.usage.weighted_tokens)} · ${String(report.diagnostics.duration_ms)} ms`,
    "",
  );
  return lines.join("\n");
}
