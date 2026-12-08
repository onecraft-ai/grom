import { EngineExecutionError } from "./engines/contract.js";
import type { QueueJobLogFetchResult } from "./queue-job-logs.js";
import {
  diagnosisCacheKey,
  type QueueDiagnosisStructuredOutput,
  type SqliteQueueAdvisorStorage,
} from "./storage/queue-advisor-storage.js";

export interface QueueDiagnosisJobLog {
  readonly runId: number;
  readonly jobName: string;
  readonly text: string;
}

export interface QueueDiagnosisRequest {
  readonly repository: string;
  readonly prNumber: number;
  readonly headSha: string;
  readonly targetRef: string;
  readonly logs: readonly QueueDiagnosisJobLog[];
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}

export interface QueueDiagnosisResult {
  readonly diagnosis: QueueDiagnosisStructuredOutput;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly durationMs: number;
}

export interface QueueAdvisorFailingJob {
  readonly id: number;
  readonly name: string;
}

export interface QueueAdvisorScheduleInput {
  readonly repository: string;
  readonly repositoryId: string;
  readonly prNumber: number;
  readonly headSha: string;
  readonly batchId: string;
  readonly candidateShas?: readonly string[];
  readonly targetRef: string;
  readonly model: string;
  readonly timeoutMs: number;
  readonly maxConcurrent: number;
  readonly maxPerDay: number;
}

export interface QueueAdvisorOptions {
  readonly storage: SqliteQueueAdvisorStorage;
  readonly listFailingJobs: (headSha: string) => Promise<readonly QueueAdvisorFailingJob[]>;
  readonly fetchJobLog: (jobId: number, timeoutMs?: number) => Promise<QueueJobLogFetchResult>;
  readonly diagnose: (request: QueueDiagnosisRequest) => Promise<QueueDiagnosisResult>;
  readonly onDiagnosisReady?: () => void;
  readonly now?: () => number;
  readonly ownsStorage?: boolean;
  readonly sharedInFlight?: { count: number };
}

const dayMs = 24 * 60 * 60 * 1000;
const maxJobsPerDiagnosis = 5;
const logFetchTimeoutMs = 10_000;
const maxNegativeCacheEntries = 512;

export class QueueAdvisor {
  readonly #storage: SqliteQueueAdvisorStorage;
  readonly #listFailingJobs: (headSha: string) => Promise<readonly QueueAdvisorFailingJob[]>;
  readonly #fetchJobLog: (jobId: number, timeoutMs?: number) => Promise<QueueJobLogFetchResult>;
  readonly #diagnose: (request: QueueDiagnosisRequest) => Promise<QueueDiagnosisResult>;
  readonly #onDiagnosisReady?: () => void;
  readonly #now: () => number;
  readonly #ownsStorage: boolean;
  readonly #sharedInFlight: { count: number };
  readonly #activeTasks = new Set<Promise<void>>();
  readonly #inFlightKeys = new Set<string>();
  readonly #negativeBatchCache = new Set<string>();
  readonly #closeController = new AbortController();
  #closed = false;

  constructor(options: QueueAdvisorOptions) {
    this.#storage = options.storage;
    this.#listFailingJobs = options.listFailingJobs;
    this.#fetchJobLog = options.fetchJobLog;
    this.#diagnose = options.diagnose;
    if (options.onDiagnosisReady !== undefined) {
      this.#onDiagnosisReady = options.onDiagnosisReady;
    }
    this.#now = options.now ?? Date.now;
    this.#ownsStorage = options.ownsStorage ?? true;
    this.#sharedInFlight = options.sharedInFlight ?? { count: 0 };
  }

  getDiagnosis(
    repositoryId: string,
    prNumber: number,
    headSha: string,
    batchId: string = headSha,
  ): QueueDiagnosisStructuredOutput | undefined {
    if (this.#closed) return undefined;
    return this.#storage.getLatestCompletedForBatch(repositoryId, prNumber, headSha, batchId)
      ?.diagnosis;
  }

  #rememberNegative(batchKey: string): void {
    if (this.#negativeBatchCache.size >= maxNegativeCacheEntries) {
      this.#negativeBatchCache.clear();
    }
    this.#negativeBatchCache.add(batchKey);
  }

  scheduleDiagnosis(input: QueueAdvisorScheduleInput): void {
    if (this.#closed) return;
    if (this.#sharedInFlight.count >= input.maxConcurrent) return;
    const batchKey = `${input.repositoryId}:${String(input.prNumber)}:${input.headSha}:${input.batchId}`;
    if (this.#inFlightKeys.has(batchKey) || this.#negativeBatchCache.has(batchKey)) return;
    if (
      this.#storage.hasTerminalForBatch(
        input.repositoryId,
        input.prNumber,
        input.headSha,
        input.batchId,
      )
    ) {
      return;
    }
    const nowMs = this.#now();
    if (this.#storage.countSince(nowMs - dayMs) >= input.maxPerDay) return;

    this.#inFlightKeys.add(batchKey);
    this.#sharedInFlight.count += 1;
    const task = this.#runDiagnosis(input, batchKey, nowMs)
      .catch(() => undefined)
      .finally(() => {
        this.#sharedInFlight.count = Math.max(0, this.#sharedInFlight.count - 1);
        this.#inFlightKeys.delete(batchKey);
        this.#activeTasks.delete(task);
      });
    this.#activeTasks.add(task);
  }

  async #runDiagnosis(
    input: QueueAdvisorScheduleInput,
    batchKey: string,
    startedAtMs: number,
  ): Promise<void> {
    if (this.#closed || this.#closeController.signal.aborted) return;
    const candidateShas =
      input.candidateShas !== undefined && input.candidateShas.length > 0
        ? input.candidateShas
        : [input.headSha];
    let failingJobs: readonly QueueAdvisorFailingJob[] = [];
    try {
      for (const sha of candidateShas) {
        const found = await this.#listFailingJobs(sha);
        if (found.length > 0) {
          failingJobs = found.slice(0, maxJobsPerDiagnosis);
          break;
        }
      }
      if (failingJobs.length === 0 && !candidateShas.includes(input.headSha)) {
        failingJobs = (await this.#listFailingJobs(input.headSha)).slice(0, maxJobsPerDiagnosis);
      }
    } catch {
      return;
    }
    if (failingJobs.length === 0) {
      this.#rememberNegative(batchKey);
      return;
    }
    if (this.#closed || this.#closeController.signal.aborted) return;

    const failingRunIds = failingJobs.map((job) => job.id);
    const cacheKey = diagnosisCacheKey(
      input.repositoryId,
      input.prNumber,
      input.headSha,
      input.batchId,
      failingRunIds,
    );
    if (this.#storage.getByCacheKey(cacheKey) !== undefined) {
      this.#rememberNegative(batchKey);
      return;
    }
    if (this.#storage.countSince(this.#now() - dayMs) >= input.maxPerDay) return;

    const logs: { readonly runId: number; readonly jobName: string; readonly text: string }[] = [];
    try {
      for (const job of failingJobs) {
        if (this.#closed || this.#closeController.signal.aborted) return;
        const fetched = await this.#fetchJobLog(
          job.id,
          Math.min(logFetchTimeoutMs, input.timeoutMs),
        );
        if (fetched.status === "ok" && fetched.text.trim().length > 0) {
          logs.push({ runId: job.id, jobName: job.name, text: fetched.text });
        }
      }
    } catch {
      // Pre-inference abort/network error leaves no durable row so shutdown never burns daily quota.
      return;
    }
    if (this.#closed || this.#closeController.signal.aborted) return;

    const started = this.#storage.tryStart({
      repositoryId: input.repositoryId,
      prNumber: input.prNumber,
      headSha: input.headSha,
      batchId: input.batchId,
      failingRunIds,
      model: input.model,
      nowMs: startedAtMs,
    });
    if (!started.started) return;

    if (logs.length === 0) {
      this.#storage.recordFailed({
        id: started.id,
        status: "failed",
        errorCode: "logs_unavailable",
        durationMs: Math.max(0, this.#now() - startedAtMs),
        completedAtMs: this.#now(),
      });
      this.#rememberNegative(batchKey);
      return;
    }

    try {
      const result = await this.#diagnose({
        repository: input.repository,
        prNumber: input.prNumber,
        headSha: input.headSha,
        targetRef: input.targetRef,
        logs,
        timeoutMs: input.timeoutMs,
        signal: this.#closeController.signal,
      });
      if (this.#closed || this.#closeController.signal.aborted) {
        this.#storage.recordFailed({
          id: started.id,
          status: "failed",
          errorCode: "interrupted",
          durationMs: Math.max(0, this.#now() - startedAtMs),
          completedAtMs: this.#now(),
        });
        return;
      }
      this.#storage.recordCompleted({
        id: started.id,
        diagnosis: result.diagnosis,
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
        durationMs: result.durationMs,
        completedAtMs: this.#now(),
      });
      this.#onDiagnosisReady?.();
    } catch (error) {
      const errorCode =
        this.#closed || this.#closeController.signal.aborted
          ? "interrupted"
          : error instanceof EngineExecutionError
            ? error.code
            : "diagnosis_failed";
      const status =
        errorCode === "budget_exhausted" || errorCode === "rate_limited"
          ? "budget_exhausted"
          : "failed";
      this.#storage.recordFailed({
        id: started.id,
        status,
        errorCode,
        durationMs: Math.max(0, this.#now() - startedAtMs),
        completedAtMs: this.#now(),
      });
    }
  }

  async waitForIdle(): Promise<void> {
    await Promise.allSettled([...this.#activeTasks]);
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#closeController.abort();
    await this.waitForIdle();
    if (this.#ownsStorage) this.#storage.close();
  }
}
