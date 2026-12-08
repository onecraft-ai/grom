import type { KeyLike } from "node:crypto";
import { GitHubInstallationTokenProvider } from "./github-app.js";
import { type GitHubRestApi, InstallationGitHubRestApi } from "./github-publication.js";

const defaultActionsCancelTimeoutMs = 10_000;
const runsPerPage = 100;
const maxRunsPages = 10;
const cancellableRunStatuses: ReadonlySet<string> = new Set([
  "queued",
  "in_progress",
  "waiting",
  "requested",
  "pending",
]);

export interface QueueActionsCancelApiOptions {
  readonly appId: string;
  readonly installationId: string;
  readonly privateKey: KeyLike;
  readonly repositoryId: string;
  readonly signal?: AbortSignal;
  readonly fetch?: typeof globalThis.fetch;
  readonly timeoutMs?: number;
}

/**
 * Creates a GitHub REST API client that lazily mints a repository-scoped `actions: write`
 * installation token on first request and bounds every HTTP call with `AbortSignal.timeout`.
 */
export function createQueueActionsCancelApi(
  options: QueueActionsCancelApiOptions,
): InstallationGitHubRestApi {
  const baseFetch = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? defaultActionsCancelTimeoutMs;
  const boundedFetch: typeof globalThis.fetch = (input, init) => {
    const signals = [AbortSignal.timeout(timeoutMs)];
    if (options.signal !== undefined) signals.push(options.signal);
    if (init?.signal != null) signals.push(init.signal);
    return baseFetch(input, { ...init, signal: AbortSignal.any(signals) });
  };
  return new InstallationGitHubRestApi(
    new GitHubInstallationTokenProvider({
      appId: options.appId,
      installationId: options.installationId,
      privateKey: options.privateKey,
      repositoryIds: [options.repositoryId],
      permissions: { actions: "write" },
      fetch: boundedFetch,
    }),
    boundedFetch,
  );
}

export interface CancelSupersededActionRunsInput {
  readonly enabled: boolean;
  readonly api: Pick<GitHubRestApi, "request">;
  readonly repositoryId: string;
  readonly owner: string;
  readonly name: string;
  readonly ephemeralBranchName: string;
  readonly batchSha: string;
  readonly signal?: AbortSignal;
  readonly onFailure?: (
    error: unknown,
    context: { readonly phase: "list" | "cancel"; readonly runId?: number },
  ) => void;
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function matchesRepository(
  rawRepository: unknown,
  repositoryId: string,
  owner: string,
  name: string,
): boolean {
  if (rawRepository === undefined || rawRepository === null) return true;
  const repo = asObject(rawRepository);
  if (repo === undefined) return false;
  if (repo.id !== undefined && String(repo.id) !== String(repositoryId)) return false;
  if (
    repo.full_name !== undefined &&
    (typeof repo.full_name !== "string" ||
      repo.full_name.toLowerCase() !== `${owner}/${name}`.toLowerCase())
  ) {
    return false;
  }
  if (
    repo.name !== undefined &&
    (typeof repo.name !== "string" || repo.name.toLowerCase() !== name.toLowerCase())
  ) {
    return false;
  }
  const repoOwner = asObject(repo.owner);
  if (
    repoOwner?.login !== undefined &&
    (typeof repoOwner.login !== "string" || repoOwner.login.toLowerCase() !== owner.toLowerCase())
  ) {
    return false;
  }
  return true;
}

function isMatchingCancellableRun(
  rawRun: unknown,
  input: Pick<
    CancelSupersededActionRunsInput,
    "repositoryId" | "owner" | "name" | "ephemeralBranchName" | "batchSha"
  >,
): number | undefined {
  const run = asObject(rawRun);
  if (run === undefined) return undefined;
  if (typeof run.id !== "number" || !Number.isSafeInteger(run.id) || run.id <= 0) {
    return undefined;
  }
  if (typeof run.status !== "string" || !cancellableRunStatuses.has(run.status)) {
    return undefined;
  }
  if (run.head_branch !== input.ephemeralBranchName) return undefined;
  if (run.head_sha !== input.batchSha) return undefined;
  if (run.event !== "push") return undefined;
  if (!matchesRepository(run.repository, input.repositoryId, input.owner, input.name)) {
    return undefined;
  }
  return run.id;
}

/**
 * Best-effort cancels in-progress and queued GitHub Actions workflow runs for a superseded or
 * cancelled speculative batch ref. Never throws so queue cleanup is not blocked by API errors.
 */
export async function cancelSupersededActionRuns(
  input: CancelSupersededActionRunsInput,
): Promise<readonly number[]> {
  if (!input.enabled || input.signal?.aborted) return [];
  const root = `/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.name)}`;
  const matchingRunIds: number[] = [];
  try {
    for (let page = 1; page <= maxRunsPages; page += 1) {
      if (input.signal?.aborted) return [];
      const path = `${root}/actions/runs?head_sha=${encodeURIComponent(input.batchSha)}&per_page=${runsPerPage}&page=${page}`;
      const body = asObject(await input.api.request("GET", path));
      const runs = body?.workflow_runs;
      if (!Array.isArray(runs)) {
        throw new Error("GitHub Actions runs response missing workflow_runs array");
      }
      for (const rawRun of runs) {
        const runId = isMatchingCancellableRun(rawRun, input);
        if (runId !== undefined) matchingRunIds.push(runId);
      }
      const totalCount = typeof body?.total_count === "number" ? body.total_count : undefined;
      if (
        runs.length < runsPerPage ||
        (totalCount !== undefined && page * runsPerPage >= totalCount)
      ) {
        break;
      }
    }
  } catch (error) {
    if (!input.signal?.aborted) input.onFailure?.(error, { phase: "list" });
    return [];
  }

  const cancelledIds: number[] = [];
  for (const runId of matchingRunIds) {
    if (input.signal?.aborted) break;
    try {
      await input.api.request("POST", `${root}/actions/runs/${runId}/cancel`);
      cancelledIds.push(runId);
    } catch (error) {
      if (!input.signal?.aborted) input.onFailure?.(error, { phase: "cancel", runId });
    }
  }
  return cancelledIds;
}
