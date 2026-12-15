import type { KeyLike } from "node:crypto";
import { GitHubInstallationTokenProvider } from "./github-app.js";
import { GROM_VERSION } from "./version.js";

const apiOrigin = "https://api.github.com";
const defaultJobLogTimeoutMs = 5_000;
const defaultMaxLogBytes = 16 * 1024 * 1024;
const esc = String.fromCharCode(0x1b);
const bel = String.fromCharCode(0x07);
const ansiSequencePattern = new RegExp(
  `${esc}(?:\\[[0-?]*[ -/]*[@-~]|\\][^${bel}${esc}]*(?:${bel}|${esc}\\\\)|[@-Z\\\\-_])`,
  "gu",
);
// GitHub Actions Runner logs:
// `##[error]The runner has received a shutdown signal. This can happen when the runner service is stopped, or a manually started runner is canceled.`
const runnerShutdownPattern =
  /^(?:\d{4}-\d{2}-\d{2}T[\d:.]+Z\s+)?##\[error\]The runner has received a shutdown signal(?:\.|\s|$)/u;
const errorLinePattern = /^(?:\d{4}-\d{2}-\d{2}T[\d:.]+Z\s+)?##\[error\]/u;
// The runner's own line for a step that exited non-zero, e.g. an aggregator job's `test` of its
// dependencies' results. Annotations such as `::error::` render as other `##[error]` lines.
const genericStepFailurePattern =
  /^(?:\d{4}-\d{2}-\d{2}T[\d:.]+Z\s+)?##\[error\]Process completed with exit code \d+\.$/u;

const allowedLogHostPatterns: readonly RegExp[] = [
  /^pipelines[a-z0-9-]*\.actions\.githubusercontent\.com$/iu,
  /^productionresultssa\d+\.blob\.core\.windows\.net$/iu,
  /^objects\.githubusercontent\.com$/iu,
  /^github-production-run-log-[a-z0-9-]*\.s3\.amazonaws\.com$/iu,
];

export type QueueJobLogStage = "token" | "api" | "log_download";

export type QueueJobLogFetchResult =
  | { readonly status: "ok"; readonly text: string }
  | {
      readonly status:
        | "not_found"
        | "forbidden"
        | "timeout"
        | "too_large"
        | "disallowed_redirect_host"
        | "http_error"
        | "network_error";
      readonly httpStatus?: number;
      readonly stage?: QueueJobLogStage;
      readonly errorCode?: string;
    };

function safeErrorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const cause = Reflect.get(error, "cause");
  const candidate =
    (typeof cause === "object" && cause !== null ? Reflect.get(cause, "code") : undefined) ??
    Reflect.get(error, "code");
  return typeof candidate === "string" && /^[A-Z0-9_]{1,64}$/u.test(candidate)
    ? candidate
    : undefined;
}

export interface QueueJobLogFetcherOptions {
  readonly appId: string;
  readonly installationId: string;
  readonly privateKey: KeyLike;
  readonly repositoryId: string;
  readonly owner: string;
  readonly name: string;
  readonly signal?: AbortSignal;
  readonly fetch?: typeof globalThis.fetch;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
}

export function isAllowedGitHubLogHost(hostname: string): boolean {
  return allowedLogHostPatterns.some((pattern) => pattern.test(hostname));
}

export function stripAnsiAndNormalizeLines(text: string): string[] {
  return text
    .replace(ansiSequencePattern, "")
    .replaceAll("\r\n", "\n")
    .replaceAll("\r", "\n")
    .split("\n");
}

export function detectRunnerShutdownInLog(logText: string): boolean {
  for (const rawLine of stripAnsiAndNormalizeLines(logText)) {
    const line = rawLine.trim();
    if (line.length > 0 && runnerShutdownPattern.test(line)) return true;
  }
  return false;
}

/** True when the log has error lines and every one is the generic non-zero step exit. */
export function hasOnlyGenericStepFailureErrors(logText: string): boolean {
  let failed = false;
  for (const rawLine of stripAnsiAndNormalizeLines(logText)) {
    const line = rawLine.trim();
    if (!errorLinePattern.test(line)) continue;
    if (!genericStepFailurePattern.test(line)) return false;
    failed = true;
  }
  return failed;
}

async function readBoundedText(
  response: Response,
  maxBytes: number,
): Promise<{ readonly status: "ok"; readonly text: string } | { readonly status: "too_large" }> {
  const declared = response.headers.get("content-length");
  if (declared !== null && /^\d+$/u.test(declared) && Number(declared) > maxBytes) {
    await response.body?.cancel();
    return { status: "too_large" };
  }
  if (response.body === null) {
    return { status: "ok", text: "" };
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel();
        return { status: "too_large" };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { status: "ok", text: new TextDecoder("utf-8", { fatal: false }).decode(merged) };
}

function validateRedirectUrl(location: string | null): URL | null {
  if (location === null || location.length === 0) return null;
  let url: URL;
  try {
    url = new URL(location);
  } catch {
    return null;
  }
  if (
    url.protocol !== "https:" ||
    url.port.length > 0 ||
    url.username.length > 0 ||
    url.password.length > 0 ||
    !isAllowedGitHubLogHost(url.hostname)
  ) {
    return null;
  }
  return url;
}

function combineSignals(
  timeoutMs: number,
  signals: readonly (AbortSignal | undefined)[],
): {
  readonly timeout: AbortSignal;
  readonly combined: AbortSignal;
} {
  const timeout = AbortSignal.timeout(timeoutMs);
  const active = signals.filter((s): s is AbortSignal => s !== undefined);
  return {
    timeout,
    combined: active.length === 0 ? timeout : AbortSignal.any([timeout, ...active]),
  };
}

/**
 * Fetches a single GitHub Actions job log using a repository-scoped `actions: read` token.
 * Follows at most one HTTPS redirect (302/307) to an allowlisted log storage host without
 * forwarding `Authorization` or cookies, and bounds both total duration and payload size.
 */
export async function fetchQueueJobLog(input: {
  readonly owner: string;
  readonly name: string;
  readonly jobId: number;
  readonly getToken: () => Promise<string>;
  readonly fetch?: typeof globalThis.fetch;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
}): Promise<QueueJobLogFetchResult> {
  const timeoutMs = input.timeoutMs ?? defaultJobLogTimeoutMs;
  const maxBytes = input.maxBytes ?? defaultMaxLogBytes;
  const baseFetch = input.fetch ?? globalThis.fetch;
  const { timeout, combined } = combineSignals(timeoutMs, [input.signal]);
  const apiUrl = `${apiOrigin}/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.name)}/actions/jobs/${input.jobId}/logs`;

  let token: string;
  try {
    token = await input.getToken();
  } catch (error) {
    if (input.signal?.aborted) throw input.signal.reason;
    const errorCode = safeErrorCode(error);
    return {
      status: timeout.aborted ? "timeout" : "network_error",
      stage: "token",
      ...(errorCode === undefined ? {} : { errorCode }),
    };
  }

  let first: Response;
  try {
    first = await baseFetch(apiUrl, {
      method: "GET",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "User-Agent": `grom/${GROM_VERSION}`,
        "X-GitHub-Api-Version": "2022-11-28",
      },
      redirect: "manual",
      signal: combined,
    });
  } catch (error) {
    if (input.signal?.aborted) throw input.signal.reason;
    const errorCode = safeErrorCode(error);
    return {
      status: timeout.aborted ? "timeout" : "network_error",
      stage: "api",
      ...(errorCode === undefined ? {} : { errorCode }),
    };
  }

  if (first.status === 404 || first.status === 410) {
    await first.body?.cancel();
    return { status: "not_found", httpStatus: first.status, stage: "api" };
  }
  if (first.status === 401 || first.status === 403) {
    await first.body?.cancel();
    return { status: "forbidden", httpStatus: first.status, stage: "api" };
  }
  if (first.status === 200) {
    try {
      return await readBoundedText(first, maxBytes);
    } catch (error) {
      if (input.signal?.aborted) throw input.signal.reason;
      const errorCode = safeErrorCode(error);
      return {
        status: timeout.aborted ? "timeout" : "network_error",
        stage: "api",
        ...(errorCode === undefined ? {} : { errorCode }),
      };
    }
  }
  if (first.status === 302 || first.status === 307) {
    const target = validateRedirectUrl(first.headers.get("location"));
    await first.body?.cancel();
    if (target === null) {
      return {
        status: "disallowed_redirect_host",
        httpStatus: first.status,
        stage: "log_download",
      };
    }
    let second: Response;
    try {
      // Never forward GitHub installation credentials or cookies to the blob storage host.
      second = await baseFetch(target.toString(), {
        method: "GET",
        redirect: "error",
        credentials: "omit",
        signal: combined,
      });
    } catch (error) {
      if (input.signal?.aborted) throw input.signal.reason;
      const errorCode = safeErrorCode(error);
      return {
        status: timeout.aborted ? "timeout" : "network_error",
        stage: "log_download",
        ...(errorCode === undefined ? {} : { errorCode }),
      };
    }
    if (!second.ok) {
      await second.body?.cancel();
      return second.status === 404 || second.status === 410
        ? { status: "not_found", httpStatus: second.status, stage: "log_download" }
        : { status: "http_error", httpStatus: second.status, stage: "log_download" };
    }
    try {
      return await readBoundedText(second, maxBytes);
    } catch (error) {
      if (input.signal?.aborted) throw input.signal.reason;
      const errorCode = safeErrorCode(error);
      return {
        status: timeout.aborted ? "timeout" : "network_error",
        stage: "log_download",
        ...(errorCode === undefined ? {} : { errorCode }),
      };
    }
  }

  await first.body?.cancel();
  return { status: "http_error", httpStatus: first.status, stage: "api" };
}

export type QueueJobLogFetcher = (
  jobId: number,
  timeoutMs?: number,
) => Promise<QueueJobLogFetchResult>;

export type QueueSuiteRetryCheckResult =
  | { readonly active: true; readonly runAttempt: number }
  | { readonly active: false; readonly incomplete?: true };

export type QueueSuiteRetryChecker = (
  headSha: string,
  checkSuiteId: number,
) => Promise<QueueSuiteRetryCheckResult>;

function nextPaginationUrl(linkHeader: string | null): string | null {
  if (linkHeader === null) return null;
  for (const part of linkHeader.split(",")) {
    const match = /<([^>]+)>\s*;\s*rel="next"/u.exec(part);
    if (match?.[1] !== undefined) return match[1];
  }
  return null;
}

export function createQueueSuiteRetryChecker(
  options: QueueJobLogFetcherOptions,
): QueueSuiteRetryChecker {
  const baseFetch = options.fetch ?? globalThis.fetch;
  let activeDeadlineSignal: AbortSignal | undefined;
  const provider = new GitHubInstallationTokenProvider({
    appId: options.appId,
    installationId: options.installationId,
    privateKey: options.privateKey,
    repositoryIds: [options.repositoryId],
    permissions: { actions: "read" },
    fetch: (input, init) => {
      const { combined } = combineSignals(options.timeoutMs ?? defaultJobLogTimeoutMs, [
        options.signal,
        activeDeadlineSignal,
        init?.signal ?? undefined,
      ]);
      return baseFetch(input, { ...init, signal: combined, redirect: "error" });
    },
  });

  return async (headSha: string, checkSuiteId: number): Promise<QueueSuiteRetryCheckResult> => {
    const budgetMs = options.timeoutMs ?? defaultJobLogTimeoutMs;
    const deadlineSignal = AbortSignal.timeout(budgetMs);
    activeDeadlineSignal = deadlineSignal;
    const { combined } = combineSignals(budgetMs, [options.signal, deadlineSignal]);
    try {
      const token = (await provider.getToken()).token;
      let url: string | null =
        `${apiOrigin}/repos/${encodeURIComponent(options.owner)}/${encodeURIComponent(options.name)}/actions/runs?head_sha=${encodeURIComponent(headSha)}&per_page=100`;
      for (let page = 0; page < 5 && url !== null; page += 1) {
        const response = await baseFetch(url, {
          method: "GET",
          headers: {
            Accept: "application/vnd.github+json",
            Authorization: `Bearer ${token}`,
            "User-Agent": `grom/${GROM_VERSION}`,
            "X-GitHub-Api-Version": "2022-11-28",
          },
          redirect: "error",
          signal: combined,
        });
        if (!response.ok) {
          await response.body?.cancel();
          return { active: false, incomplete: true };
        }
        const link = response.headers.get("link");
        const body: unknown = await response.json();
        const runs =
          typeof body === "object" && body !== null ? Reflect.get(body, "workflow_runs") : null;
        if (!Array.isArray(runs)) return { active: false, incomplete: true };
        for (const entry of runs) {
          if (typeof entry !== "object" || entry === null) continue;
          const suiteId = Reflect.get(entry, "check_suite_id");
          const status = Reflect.get(entry, "status");
          const runAttempt = Reflect.get(entry, "run_attempt");
          if (
            suiteId === checkSuiteId &&
            typeof status === "string" &&
            status.length > 0 &&
            status !== "completed" &&
            typeof runAttempt === "number" &&
            runAttempt > 1
          ) {
            return { active: true, runAttempt };
          }
        }
        url = nextPaginationUrl(link);
      }
      return url === null ? { active: false } : { active: false, incomplete: true };
    } catch {
      if (options.signal?.aborted) throw options.signal.reason;
      return { active: false, incomplete: true };
    } finally {
      if (activeDeadlineSignal === deadlineSignal) activeDeadlineSignal = undefined;
    }
  };
}

export function createQueueJobLogFetcher(options: QueueJobLogFetcherOptions): QueueJobLogFetcher {
  const baseFetch = options.fetch ?? globalThis.fetch;
  let activeDeadlineSignal: AbortSignal | undefined;
  const provider = new GitHubInstallationTokenProvider({
    appId: options.appId,
    installationId: options.installationId,
    privateKey: options.privateKey,
    repositoryIds: [options.repositoryId],
    permissions: { actions: "read" },
    fetch: (input, init) => {
      const { combined } = combineSignals(options.timeoutMs ?? defaultJobLogTimeoutMs, [
        options.signal,
        activeDeadlineSignal,
        init?.signal ?? undefined,
      ]);
      return baseFetch(input, { ...init, signal: combined, redirect: "error" });
    },
  });

  return async (jobId: number, timeoutMs?: number) => {
    const budgetMs = timeoutMs ?? options.timeoutMs ?? defaultJobLogTimeoutMs;
    const deadlineSignal = AbortSignal.timeout(budgetMs);
    activeDeadlineSignal = deadlineSignal;
    try {
      const result = await fetchQueueJobLog({
        owner: options.owner,
        name: options.name,
        jobId,
        getToken: async () => (await provider.getToken()).token,
        fetch: baseFetch,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        timeoutMs: budgetMs,
        ...(options.maxBytes === undefined ? {} : { maxBytes: options.maxBytes }),
      });
      if (result.status === "network_error" && deadlineSignal.aborted && !options.signal?.aborted) {
        return { status: "timeout" };
      }
      return result;
    } catch (error) {
      if (deadlineSignal.aborted && !options.signal?.aborted) {
        return { status: "timeout" };
      }
      throw error;
    } finally {
      if (activeDeadlineSignal === deadlineSignal) activeDeadlineSignal = undefined;
    }
  };
}
