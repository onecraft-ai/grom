import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";
import { applyMigrations, loadMigrationStream, migrationStreamDirectory } from "./migrations.js";

export type QueueDiagnosisCategory =
  | "test_failure"
  | "build_error"
  | "lint_or_format"
  | "infra_or_flaky"
  | "dependency_or_env"
  | "unknown";

export type QueueDiagnosisConfidence = "high" | "medium" | "low";

export interface QueueDiagnosisEvidenceItem {
  readonly file?: string;
  readonly line?: number;
  readonly snippet: string;
}

export interface QueueDiagnosisStructuredOutput {
  readonly category: QueueDiagnosisCategory;
  readonly summary: string;
  readonly evidence: readonly QueueDiagnosisEvidenceItem[];
  readonly suggestedAction: string;
  readonly confidence: QueueDiagnosisConfidence;
}

export interface QueueDiagnosisRecord {
  readonly id: string;
  readonly repositoryId: string;
  readonly prNumber: number;
  readonly headSha: string;
  readonly batchId: string;
  readonly cacheKey: string;
  readonly failingRunIds: readonly number[];
  readonly status: "pending" | "completed" | "failed" | "budget_exhausted";
  readonly diagnosis?: QueueDiagnosisStructuredOutput;
  readonly errorCode?: string;
  readonly model?: string;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly durationMs?: number;
  readonly createdAtMs: number;
  readonly completedAtMs?: number;
}

export interface QueueAdvisorReportSummary {
  readonly total: number;
  readonly completed: number;
  readonly failed: number;
  readonly budget_exhausted: number;
  readonly pending: number;
  readonly input_tokens: number;
  readonly output_tokens: number;
}

export function diagnosisCacheKey(
  repositoryId: string,
  prNumber: number,
  headSha: string,
  batchId: string,
  failingRunIds: readonly number[],
): string {
  const sortedIds = [...new Set(failingRunIds)].sort((a, b) => a - b);
  return createHash("sha256")
    .update(JSON.stringify({ repositoryId, prNumber, headSha, batchId, failingRunIds: sortedIds }))
    .digest("hex");
}

interface DiagnosisRow {
  readonly id: string;
  readonly repositoryId: string;
  readonly prNumber: number;
  readonly headSha: string;
  readonly batchId: string;
  readonly cacheKey: string;
  readonly failingRunIdsJson: string;
  readonly status: "pending" | "completed" | "failed" | "budget_exhausted";
  readonly category: QueueDiagnosisCategory | null;
  readonly summary: string | null;
  readonly evidenceJson: string | null;
  readonly suggestedAction: string | null;
  readonly confidence: QueueDiagnosisConfidence | null;
  readonly errorCode: string | null;
  readonly model: string | null;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly durationMs: number | null;
  readonly createdAtMs: number;
  readonly completedAtMs: number | null;
}

const diagnosisColumns = `id, repository_id AS repositoryId, pr_number AS prNumber,
  head_sha AS headSha, batch_id AS batchId, cache_key AS cacheKey, failing_run_ids_json AS failingRunIdsJson,
  status, category, summary, evidence_json AS evidenceJson,
  suggested_action AS suggestedAction, confidence, error_code AS errorCode, model,
  input_tokens AS inputTokens, output_tokens AS outputTokens, duration_ms AS durationMs,
  created_at_ms AS createdAtMs, completed_at_ms AS completedAtMs`;

function rowToRecord(row: DiagnosisRow): QueueDiagnosisRecord {
  const failingRunIds = JSON.parse(row.failingRunIdsJson) as readonly number[];
  const diagnosis: QueueDiagnosisStructuredOutput | undefined =
    row.status === "completed" &&
    row.category !== null &&
    row.summary !== null &&
    row.evidenceJson !== null &&
    row.suggestedAction !== null &&
    row.confidence !== null
      ? {
          category: row.category,
          summary: row.summary,
          evidence: JSON.parse(row.evidenceJson) as readonly QueueDiagnosisEvidenceItem[],
          suggestedAction: row.suggestedAction,
          confidence: row.confidence,
        }
      : undefined;
  return {
    id: row.id,
    repositoryId: row.repositoryId,
    prNumber: row.prNumber,
    headSha: row.headSha,
    batchId: row.batchId,
    cacheKey: row.cacheKey,
    failingRunIds,
    status: row.status,
    ...(diagnosis === undefined ? {} : { diagnosis }),
    ...(row.errorCode === null ? {} : { errorCode: row.errorCode }),
    ...(row.model === null ? {} : { model: row.model }),
    ...(row.inputTokens === null ? {} : { inputTokens: row.inputTokens }),
    ...(row.outputTokens === null ? {} : { outputTokens: row.outputTokens }),
    ...(row.durationMs === null ? {} : { durationMs: row.durationMs }),
    createdAtMs: row.createdAtMs,
    ...(row.completedAtMs === null ? {} : { completedAtMs: row.completedAtMs }),
  };
}

export class SqliteQueueAdvisorStorage {
  readonly #database: Database.Database;

  constructor(databasePath: string, options: { readonly readonly?: boolean } = {}) {
    if (!options.readonly) {
      mkdirSync(dirname(databasePath), { recursive: true });
    }
    this.#database = new Database(
      databasePath,
      options.readonly ? { readonly: true, fileMustExist: true } : undefined,
    );
    if (!options.readonly) {
      this.#database.pragma("journal_mode = WAL");
      this.#database.pragma("busy_timeout = 5000");
      const migrations = loadMigrationStream(migrationStreamDirectory("advisor"));
      applyMigrations(this.#database, migrations);
      this.#database
        .prepare(
          `UPDATE queue_diagnoses
          SET status = 'failed', error_code = 'interrupted', completed_at_ms = ?
          WHERE status = 'pending'`,
        )
        .run(Date.now());
    }
  }

  getByCacheKey(cacheKey: string): QueueDiagnosisRecord | undefined {
    const row = this.#database
      .prepare(`SELECT ${diagnosisColumns} FROM queue_diagnoses WHERE cache_key = ?`)
      .get(cacheKey) as DiagnosisRow | undefined;
    return row === undefined ? undefined : rowToRecord(row);
  }

  getLatestCompletedForBatch(
    repositoryId: string,
    prNumber: number,
    headSha: string,
    batchId: string,
  ): QueueDiagnosisRecord | undefined {
    const row = this.#database
      .prepare(
        `SELECT ${diagnosisColumns} FROM queue_diagnoses
        WHERE repository_id = ? AND pr_number = ? AND head_sha = ? AND batch_id = ? AND status = 'completed'
        ORDER BY created_at_ms DESC LIMIT 1`,
      )
      .get(repositoryId, prNumber, headSha, batchId) as DiagnosisRow | undefined;
    return row === undefined ? undefined : rowToRecord(row);
  }

  hasTerminalForBatch(
    repositoryId: string,
    prNumber: number,
    headSha: string,
    batchId: string,
  ): boolean {
    const row = this.#database
      .prepare(
        `SELECT 1 FROM queue_diagnoses
        WHERE repository_id = ? AND pr_number = ? AND head_sha = ? AND batch_id = ?
        LIMIT 1`,
      )
      .get(repositoryId, prNumber, headSha, batchId);
    return row !== undefined;
  }

  countSince(sinceMs: number): number {
    const row = this.#database
      .prepare(
        `SELECT COUNT(*) AS count FROM queue_diagnoses
        WHERE created_at_ms >= ? AND status IN ('pending', 'completed', 'failed', 'budget_exhausted')`,
      )
      .get(sinceMs) as { readonly count: number };
    return row.count;
  }

  tryStart(input: {
    readonly repositoryId: string;
    readonly prNumber: number;
    readonly headSha: string;
    readonly batchId: string;
    readonly failingRunIds: readonly number[];
    readonly model: string;
    readonly nowMs: number;
  }): { readonly started: boolean; readonly id: string; readonly cacheKey: string } {
    const cacheKey = diagnosisCacheKey(
      input.repositoryId,
      input.prNumber,
      input.headSha,
      input.batchId,
      input.failingRunIds,
    );
    const id = `diag-${randomUUID()}`;
    const sortedIds = [...new Set(input.failingRunIds)].sort((a, b) => a - b);
    const result = this.#database
      .prepare(
        `INSERT OR IGNORE INTO queue_diagnoses (
          id, repository_id, pr_number, head_sha, batch_id, cache_key, failing_run_ids_json,
          status, model, created_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      )
      .run(
        id,
        input.repositoryId,
        input.prNumber,
        input.headSha,
        input.batchId,
        cacheKey,
        JSON.stringify(sortedIds),
        input.model,
        input.nowMs,
      );
    return { started: result.changes === 1, id, cacheKey };
  }

  recordCompleted(input: {
    readonly id: string;
    readonly diagnosis: QueueDiagnosisStructuredOutput;
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly durationMs: number;
    readonly completedAtMs: number;
  }): void {
    this.#database
      .prepare(
        `UPDATE queue_diagnoses
        SET status = 'completed', category = ?, summary = ?, evidence_json = ?,
            suggested_action = ?, confidence = ?, input_tokens = ?, output_tokens = ?,
            duration_ms = ?, completed_at_ms = ?
        WHERE id = ?`,
      )
      .run(
        input.diagnosis.category,
        input.diagnosis.summary,
        JSON.stringify(input.diagnosis.evidence),
        input.diagnosis.suggestedAction,
        input.diagnosis.confidence,
        input.inputTokens,
        input.outputTokens,
        input.durationMs,
        input.completedAtMs,
        input.id,
      );
  }

  recordFailed(input: {
    readonly id: string;
    readonly status: "failed" | "budget_exhausted";
    readonly errorCode: string;
    readonly durationMs: number;
    readonly completedAtMs: number;
  }): void {
    this.#database
      .prepare(
        `UPDATE queue_diagnoses
        SET status = ?, error_code = ?, duration_ms = ?, completed_at_ms = ?
        WHERE id = ?`,
      )
      .run(input.status, input.errorCode, input.durationMs, input.completedAtMs, input.id);
  }

  summarizeSince(sinceMs: number, repositoryId?: string): QueueAdvisorReportSummary {
    const whereRepo = repositoryId === undefined ? "" : " AND repository_id = ?";
    const params = repositoryId === undefined ? [sinceMs] : [sinceMs, repositoryId];
    const row = this.#database
      .prepare(
        `SELECT
          COUNT(*) AS total,
          COALESCE(SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END), 0) AS completed,
          COALESCE(SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END), 0) AS failed,
          COALESCE(SUM(CASE WHEN status = 'budget_exhausted' THEN 1 ELSE 0 END), 0) AS budgetExhausted,
          COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0) AS pending,
          COALESCE(SUM(COALESCE(input_tokens, 0)), 0) AS inputTokens,
          COALESCE(SUM(COALESCE(output_tokens, 0)), 0) AS outputTokens
        FROM queue_diagnoses
        WHERE created_at_ms >= ?${whereRepo}`,
      )
      .get(...params) as {
      readonly total: number;
      readonly completed: number;
      readonly failed: number;
      readonly budgetExhausted: number;
      readonly pending: number;
      readonly inputTokens: number;
      readonly outputTokens: number;
    };
    return {
      total: row.total,
      completed: row.completed,
      failed: row.failed,
      budget_exhausted: row.budgetExhausted,
      pending: row.pending,
      input_tokens: row.inputTokens,
      output_tokens: row.outputTokens,
    };
  }

  close(): void {
    this.#database.close();
  }
}
