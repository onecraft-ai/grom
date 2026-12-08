import { readFileSync } from "node:fs";
import Ajv2020Module, { type ValidateFunction } from "ajv/dist/2020.js";
import type { AnalysisContainerResources } from "../analysis-container.js";
import type {
  QueueDiagnosisJobLog,
  QueueDiagnosisRequest,
  QueueDiagnosisResult,
} from "../queue-advisor.js";
import type { QueueDiagnosisStructuredOutput } from "../storage/queue-advisor-storage.js";
import type { AgenticTurnDriver } from "./agentic-review-runner.js";
import {
  type ClaudeCredentialMode,
  type ClaudeRuntimeMode,
  ClaudeTurnDriver,
} from "./claude-agent-turn.js";
import type { CodexDynamicToolResult, CodexDynamicToolSpec } from "./codex-app-server-client.js";
import { EngineExecutionError, type JsonValue } from "./contract.js";

export type { QueueDiagnosisJobLog, QueueDiagnosisRequest, QueueDiagnosisResult };

export interface QueueDiagnosisEngineOptions {
  readonly providerImage: string;
  readonly claudeHomePath?: string;
  readonly credential?: ClaudeCredentialMode;
  readonly runtime?: ClaudeRuntimeMode;
  readonly gatewayCaPath?: string;
  readonly model: string;
  readonly forbiddenCredentialValues: readonly string[];
  readonly outputKnownSecrets?: readonly string[];
  readonly sandboxResources?: AnalysisContainerResources;
  readonly turnDriver?: AgenticTurnDriver;
  readonly now?: () => number;
}

const schemaUrl = new URL("../../schemas/queue-diagnosis.v1.schema.json", import.meta.url);
let cachedSchema: JsonValue | undefined;
let cachedValidator: ValidateFunction | undefined;

export function queueDiagnosisOutputSchema(): JsonValue {
  if (cachedSchema === undefined) {
    cachedSchema = JSON.parse(readFileSync(schemaUrl, "utf8")) as JsonValue;
  }
  return cachedSchema;
}

function diagnosisValidator(): ValidateFunction {
  if (cachedValidator === undefined) {
    const schema = queueDiagnosisOutputSchema() as Record<string, unknown>;
    cachedValidator = new Ajv2020Module.default({ allErrors: true, strict: true }).compile(schema);
  }
  return cachedValidator;
}

export function validateQueueDiagnosisOutput(
  value: unknown,
):
  | { readonly valid: true; readonly data: QueueDiagnosisStructuredOutput }
  | { readonly valid: false } {
  const validate = diagnosisValidator();
  if (!validate(value)) return { valid: false };
  return { valid: true, data: value as QueueDiagnosisStructuredOutput };
}

const logSearchToolName = "log_search";
const logReadToolName = "log_read";

export const queueDiagnosisToolSpecs: readonly CodexDynamicToolSpec[] = Object.freeze([
  {
    name: logSearchToolName,
    description:
      "Search across the fetched CI job logs for a case-insensitive substring and return matching line numbers and lines.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["query"],
      properties: {
        query: { type: "string", minLength: 1 },
        jobName: { type: "string", minLength: 1 },
        maxMatches: { type: "integer", minimum: 1, maximum: 50 },
      },
    },
  },
  {
    name: logReadToolName,
    description: "Read a bounded slice of lines (1-based) from one of the fetched CI job logs.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["startLine", "lineCount"],
      properties: {
        jobName: { type: "string", minLength: 1 },
        startLine: { type: "integer", minimum: 1 },
        lineCount: { type: "integer", minimum: 1, maximum: 200 },
      },
    },
  },
]);

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function formatBoundedLine(line: string, limit = 400): string {
  return line.length <= limit ? line : `${line.slice(0, limit)} [truncated]`;
}

function executeLogTool(
  logs: readonly QueueDiagnosisJobLog[],
  tool: string,
  rawArgs: JsonValue,
): CodexDynamicToolResult {
  if (!isObjectRecord(rawArgs)) {
    return { content: "Tool arguments must be a JSON object.", success: false };
  }
  const jobNameFilter = typeof rawArgs.jobName === "string" ? rawArgs.jobName : undefined;
  const scopedLogs =
    jobNameFilter === undefined ? logs : logs.filter((log) => log.jobName === jobNameFilter);
  if (scopedLogs.length === 0) {
    return {
      content: `No job logs matched jobName=${String(jobNameFilter)}.`,
      success: false,
    };
  }

  if (tool === logSearchToolName) {
    const query = typeof rawArgs.query === "string" ? rawArgs.query : "";
    if (query.length === 0) {
      return { content: "query must be a non-empty string.", success: false };
    }
    const maxMatches =
      typeof rawArgs.maxMatches === "number" && Number.isSafeInteger(rawArgs.maxMatches)
        ? Math.min(50, Math.max(1, rawArgs.maxMatches))
        : 25;
    const needle = query.toLowerCase();
    const matches: string[] = [];
    for (const log of scopedLogs) {
      const lines = log.text.split("\n");
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i] ?? "";
        if (line.toLowerCase().includes(needle)) {
          matches.push(`[${log.jobName}:${String(i + 1)}] ${formatBoundedLine(line)}`);
          if (matches.length >= maxMatches) break;
        }
      }
      if (matches.length >= maxMatches) break;
    }
    return {
      content: matches.length === 0 ? `No matches found for "${query}".` : matches.join("\n"),
      success: true,
    };
  }

  if (tool === logReadToolName) {
    const target = scopedLogs[0];
    if (target === undefined) {
      return { content: "No job log available.", success: false };
    }
    const startLine =
      typeof rawArgs.startLine === "number" && Number.isSafeInteger(rawArgs.startLine)
        ? Math.max(1, rawArgs.startLine)
        : 1;
    const lineCount =
      typeof rawArgs.lineCount === "number" && Number.isSafeInteger(rawArgs.lineCount)
        ? Math.min(200, Math.max(1, rawArgs.lineCount))
        : 100;
    const lines = target.text.split("\n");
    const slice = lines.slice(startLine - 1, startLine - 1 + lineCount);
    if (slice.length === 0) {
      return {
        content: `Line ${String(startLine)} is beyond end of ${target.jobName} (${String(lines.length)} lines).`,
        success: true,
      };
    }
    const numbered = slice.map(
      (line, idx) => `${String(startLine + idx)}: ${formatBoundedLine(line)}`,
    );
    return {
      content: `Job: ${target.jobName} (lines ${String(startLine)}-${String(startLine + slice.length - 1)} of ${String(lines.length)})\n${numbered.join("\n")}`,
      success: true,
    };
  }

  return { content: `Unsupported tool: ${tool}`, success: false };
}

const diagnosisSystemPrompt = [
  "You are diagnosing a confirmed CI failure on a pull request in a merge queue.",
  "You have read-only access ONLY to the fetched CI job logs via log_search and log_read.",
  "Never invent file paths, line numbers, or log snippets that you did not observe in log_search/log_read output.",
  "Keep summary and suggestedAction concise, factual, and directly grounded in the observed failure.",
  "Return the final diagnosis strictly through the structured output schema.",
].join("\n");

function buildDiagnosisPrompt(request: QueueDiagnosisRequest): string {
  const jobSummary = request.logs
    .map(
      (log) =>
        `- ${log.jobName} (run ${String(log.runId)}, ${String(log.text.split("\n").length)} lines)`,
    )
    .join("\n");
  return [
    `Repository: ${request.repository}`,
    `Pull request: #${String(request.prNumber)} (${request.headSha.slice(0, 12)}) -> ${request.targetRef}`,
    "Status: singleton_failure_confirmed (failed on two independently assembled merge candidates).",
    "",
    "Available CI job logs:",
    jobSummary,
    "",
    "Use log_search and log_read to find the root cause of the failure, then produce the structured diagnosis.",
  ].join("\n");
}

const commonTokenPattern =
  /\b(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{20,}|sk-ant-[A-Za-z0-9_-]{16,}|sk-(?:proj-)?[A-Za-z0-9_-]{20,})\b/gu;
const bearerPattern = /\b(Bearer\s+)[A-Za-z0-9._~+/-]{12,}=*/giu;

function redactText(text: string, secrets: readonly string[]): string {
  let out = text.replace(commonTokenPattern, "[REDACTED]").replace(bearerPattern, "$1[REDACTED]");
  for (const secret of secrets) {
    if (secret.length > 0 && out.includes(secret)) {
      out = out.replaceAll(secret, "[REDACTED]");
    }
  }
  return out;
}

function redactDiagnosis(
  diagnosis: QueueDiagnosisStructuredOutput,
  secrets: readonly string[],
): QueueDiagnosisStructuredOutput {
  return {
    category: diagnosis.category,
    summary: redactText(diagnosis.summary, secrets),
    evidence: diagnosis.evidence.map((item) => ({
      ...(item.file === undefined ? {} : { file: redactText(item.file, secrets) }),
      ...(item.line === undefined ? {} : { line: item.line }),
      snippet: redactText(item.snippet, secrets),
    })),
    suggestedAction: redactText(diagnosis.suggestedAction, secrets),
    confidence: diagnosis.confidence,
  };
}

export class QueueDiagnosisEngine {
  readonly #driver: AgenticTurnDriver;
  readonly #now: () => number;
  readonly #secrets: readonly string[];

  constructor(options: QueueDiagnosisEngineOptions) {
    this.#now = options.now ?? Date.now;
    this.#secrets = [...options.forbiddenCredentialValues, ...(options.outputKnownSecrets ?? [])];
    this.#driver =
      options.turnDriver ??
      new ClaudeTurnDriver({
        providerImage: options.providerImage,
        ...(options.claudeHomePath === undefined ? {} : { claudeHomePath: options.claudeHomePath }),
        ...(options.credential === undefined ? {} : { credential: options.credential }),
        ...(options.runtime === undefined ? {} : { runtime: options.runtime }),
        ...(options.gatewayCaPath === undefined ? {} : { gatewayCaPath: options.gatewayCaPath }),
        model: options.model,
        effort: "medium",
        forbiddenCredentialValues: options.forbiddenCredentialValues,
        ...(options.sandboxResources === undefined
          ? {}
          : { sandboxResources: options.sandboxResources }),
        now: this.#now,
      });
  }

  async diagnose(request: QueueDiagnosisRequest): Promise<QueueDiagnosisResult> {
    if (request.logs.length === 0) {
      throw new EngineExecutionError(
        "No CI job logs provided for diagnosis",
        "invalid_output",
        null,
        "logs_empty",
      );
    }
    const sanitizedLogs = request.logs.map((log) => ({
      ...log,
      text: redactText(log.text, this.#secrets),
    }));
    const startedAtMs = this.#now();
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), request.timeoutMs);
    const onParentAbort = () => controller.abort();
    request.signal?.addEventListener("abort", onParentAbort, { once: true });

    try {
      const turn = await this.#driver.runTurn({
        prompt: buildDiagnosisPrompt({ ...request, logs: sanitizedLogs }),
        baseInstructions: diagnosisSystemPrompt,
        outputSchema: queueDiagnosisOutputSchema(),
        tools: queueDiagnosisToolSpecs,
        budgets: {
          deadlineAtMs: startedAtMs + request.timeoutMs,
          maxOutputBytes: 64 * 1024,
          maxWeightedTokens: "unlimited",
          maxCostMicrounits: 0,
        },
        signal: controller.signal,
        disableHostedWeb: true,
        canCompleteReview: () => true,
        executeTool: async ({ tool, arguments: args }) => executeLogTool(sanitizedLogs, tool, args),
        observeHostedWeb: async ({ tool }) => ({
          content: `Hosted web tool ${tool} is disabled during queue failure diagnosis.`,
          success: false,
        }),
      });
      const validated = validateQueueDiagnosisOutput(turn.rawOutput);
      if (!validated.valid) {
        throw new EngineExecutionError(
          "Queue diagnosis output failed schema validation",
          "invalid_output",
          null,
          "schema_validation_failed",
        );
      }
      return {
        diagnosis: redactDiagnosis(validated.data, this.#secrets),
        inputTokens: turn.usage.inputTokens,
        outputTokens: turn.usage.outputTokens,
        durationMs: Math.max(0, this.#now() - startedAtMs),
      };
    } finally {
      clearTimeout(timeoutId);
      request.signal?.removeEventListener("abort", onParentAbort);
    }
  }
}
