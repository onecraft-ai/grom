import { parsePullRequestStack } from "./pull-request-stack.js";
import type { QueueCiObservation } from "./queue-ci-gate.js";
import { QueueGitHubFatal, type QueueGitHubPoller } from "./queue-github-poller.js";
import type { QueueReadinessInput } from "./queue-policy.js";
import { isQueueInfraFailureReason } from "./queue-state-machine.js";
import type { QueueCiObservationRecord } from "./storage/queue-repository.js";

export function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) invalid();
  return value as Record<string, unknown>;
}

function invalid(): never {
  throw new Error("Invalid Queue GitHub observation");
}

function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : invalid();
}

export function string(value: unknown): string {
  return typeof value === "string" && value.length > 0 ? value : invalid();
}

export function id(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : invalid();
}

export function sha(value: unknown): string {
  const oid = string(value);
  return /^[a-f0-9]{40}$/u.test(oid) ? oid : invalid();
}

function timestamp(value: unknown): number | null {
  if (value === null) return null;
  const time = Date.parse(string(value));
  return Number.isFinite(time) && time >= 0 ? time : invalid();
}

function latestTime(times: readonly (number | null)[]): number | null {
  return times.reduce<number | null>(
    (latest, time) => (time === null ? latest : Math.max(latest ?? time, time)),
    null,
  );
}

export async function read<T>(
  api: QueueGitHubPoller,
  path: string,
  parse: (body: unknown) => T,
): Promise<T> {
  const response = await api.get(path, parse);
  if (response.status !== 200 && !(response.status === 304 && response.body !== null)) {
    throw new Error(`Queue GitHub read failed with HTTP ${response.status}`);
  }
  return parse(response.body);
}

/**
 * GitHub's native stack membership of a pull request. `number` identifies the stack within the
 * repository and `baseRef` is its trunk; GitHub's `stack.base.sha` may be null and is never used.
 * Positions are 1-based from bottom to top.
 */
export interface QueuePullStack {
  readonly number: number;
  readonly position: number;
  readonly size: number;
  readonly baseRef: string;
}

// Parsing belongs to the shared `parsePullRequestStack`; a malformed stack is an invalid
// observation like any other malformed pull request field.
function parseStack(pull: Record<string, unknown>): QueuePullStack | null {
  let stack: ReturnType<typeof parsePullRequestStack>;
  try {
    stack = parsePullRequestStack(pull);
  } catch {
    invalid();
  }
  if (stack === null) return null;
  const { number, position, size, base } = stack;
  return { number, position, size, baseRef: base.ref };
}

/**
 * The branch a pull request lands on: the trunk of its native stack, or its own base otherwise.
 * Every queue gate that compares a pull request with the target branch uses this one value.
 */
export function queueBaseRef(pull: {
  readonly baseRef: string;
  readonly stack: QueuePullStack | null;
}): string {
  return pull.stack?.baseRef ?? pull.baseRef;
}

export function parsePull(body: unknown) {
  const pull = object(body);
  const open = pull.state === "open";
  if ((!open && pull.state !== "closed") || typeof pull.draft !== "boolean") invalid();
  const mergedAtMs = timestamp(pull.merged_at);
  const mergeCommitSha = pull.merge_commit_sha === null ? null : sha(pull.merge_commit_sha);
  if (mergedAtMs !== null && (open || mergeCommitSha === null)) invalid();
  const mergeableState = typeof pull.mergeable_state === "string" ? pull.mergeable_state : null;
  if (pull.mergeable !== null && typeof pull.mergeable !== "boolean") invalid();
  return {
    prNumber: id(pull.number),
    headSha: sha(object(pull.head).sha),
    baseRef: string(object(pull.base).ref),
    baseSha: sha(object(pull.base).sha),
    baseRepositoryId: id(object(object(pull.base).repo).id),
    stack: parseStack(pull),
    draft: pull.draft,
    open,
    mergeableState,
    mergeable: pull.mergeable,
    mergedAtMs,
    mergeCommitSha,
  };
}

export type ObservedPull = ReturnType<typeof parsePull>;

export function pullNumbers(body: unknown) {
  return array(body).map((entry) => {
    const pull = object(entry);
    return { number: id(pull.number), updatedAtMs: timestamp(pull.updated_at) ?? invalid() };
  });
}

/**
 * Open pull requests with the branch each lands on, when the listing carries it. Discovery only:
 * the pull request read decides membership, so an entry without base facts is read in full.
 */
export function openPullListing(body: unknown) {
  return array(body).map((entry) => {
    const pull = object(entry);
    const base = pull.base === undefined ? null : object(pull.base);
    return {
      number: id(pull.number),
      updatedAtMs: timestamp(pull.updated_at) ?? invalid(),
      queueBaseRef:
        base === null ? null : queueBaseRef({ baseRef: string(base.ref), stack: parseStack(pull) }),
    };
  });
}

interface BranchPolicy {
  readonly requiredChecks: QueueReadinessInput["requiredChecks"];
  readonly reviewCount: number;
  readonly advancedReviews: boolean;
  readonly legacyProtection: boolean;
  readonly strictRequiredChecks: boolean;
  readonly linearHistoryRequired: boolean;
  readonly mergeMethods: {
    readonly merge: boolean;
    readonly rebase: boolean;
    readonly squash: boolean;
  };
  readonly unsupportedRule: string | null;
}

export async function observeBranchPolicy(
  api: QueueGitHubPoller,
  root: string,
  target: string,
): Promise<{ policy: BranchPolicy | null; complete: boolean }> {
  const branch = encodeURIComponent(target);
  const rules = await api.pages(`${root}/rules/branches/${branch}`, (body) =>
    array(body).map((rule) => {
      const row = object(rule);
      return { type: string(row.type), parameters: row.parameters };
    }),
  );
  if (!rules.complete) return { policy: null, complete: false };
  const legacy = await read(api, `${root}/branches/${branch}`, (body) => {
    const protection = object(object(body).protection);
    if (typeof protection.enabled !== "boolean") invalid();
    const status = protection.required_status_checks;
    if (status === undefined || status === null) {
      return { enabled: protection.enabled, strict: false, checks: protection.enabled ? null : [] };
    }
    const requirements = object(status);
    if (requirements.strict !== undefined && typeof requirements.strict !== "boolean") invalid();
    const contexts = array(requirements.contexts).map(string);
    const checks = array(requirements.checks ?? []).map((value) => {
      const check = object(value);
      return {
        name: string(check.context),
        appId: check.app_id === null || check.app_id === -1 ? null : id(check.app_id),
      };
    });
    for (const name of contexts)
      if (!checks.some((check) => check.name === name)) {
        checks.push({ name, appId: null });
      }
    return {
      enabled: protection.enabled,
      strict: protection.enabled && requirements.strict === true,
      checks,
    };
  });
  const requiredChecks = [...(legacy.checks ?? [])];
  let reviewCount = 0;
  let advancedReviews = false;
  let strictRequiredChecks = legacy.strict;
  let merge = true;
  let rebase = true;
  let squash = true;
  let unsupportedRule: string | null = null;
  for (const { type, parameters } of rules.items) {
    if (type === "required_status_checks") {
      const rule = object(parameters);
      if (
        rule.strict_required_status_checks_policy !== undefined &&
        typeof rule.strict_required_status_checks_policy !== "boolean"
      ) {
        invalid();
      }
      strictRequiredChecks ||= rule.strict_required_status_checks_policy === true;
      for (const value of array(rule.required_status_checks)) {
        const check = object(value);
        requiredChecks.push({
          name: string(check.context),
          appId:
            check.integration_id === undefined || check.integration_id === null
              ? null
              : id(check.integration_id),
        });
      }
    } else if (type === "pull_request") {
      const rule = object(parameters);
      if (rule.allowed_merge_methods !== undefined) {
        const methods = array(rule.allowed_merge_methods);
        if (
          methods.some((method) => method !== "merge" && method !== "squash" && method !== "rebase")
        ) {
          invalid();
        }
        merge &&= methods.includes("merge");
        rebase &&= methods.includes("rebase");
        squash &&= methods.includes("squash");
      }
      const count = rule.required_approving_review_count;
      reviewCount = Math.max(reviewCount, count === 0 ? 0 : id(count));
      advancedReviews ||=
        rule.require_code_owner_review === true ||
        rule.require_last_push_approval === true ||
        rule.required_review_thread_resolution === true ||
        (Array.isArray(rule.required_reviewers) && rule.required_reviewers.length > 0);
    } else if (
      !["creation", "deletion", "non_fast_forward", "required_linear_history"].includes(type)
    ) {
      // Only rules proved by the landing checks or by the shape of the CAS are supported.
      unsupportedRule ??= type;
    }
  }
  return {
    policy: {
      // Status contexts with no pinned integration do not establish check provenance.
      requiredChecks:
        legacy.checks === null || requiredChecks.some(({ appId }) => appId === null)
          ? null
          : requiredChecks.flatMap(({ name, appId }) => (appId === null ? [] : [{ name, appId }])),
      reviewCount,
      advancedReviews,
      legacyProtection: legacy.enabled,
      strictRequiredChecks,
      linearHistoryRequired: rules.items.some(({ type }) => type === "required_linear_history"),
      mergeMethods: { merge, rebase, squash },
      unsupportedRule,
    },
    complete: true,
  };
}

// Prove that the complete exact-SHA range is one chain of single-parent commits.
export async function observeLinearHistory(
  api: QueueGitHubPoller,
  root: string,
  base: string,
  head: string,
): Promise<boolean | null> {
  const comparison = await api.pages(
    `${root}/compare/${base}...${head}`,
    (body) => {
      const row = object(body);
      if (row.status !== "ahead" || row.behind_by !== 0 || row.ahead_by !== row.total_commits) {
        invalid();
      }
      return array(row.commits).map((value) => {
        const commit = object(value);
        return {
          oid: sha(commit.sha),
          parents: array(commit.parents).map((parent) => sha(object(parent).sha)),
        };
      });
    },
    { totalCount: (body) => id(object(body).total_commits) },
  );
  if (!comparison.complete) return null;
  const commits = new Map(comparison.items.map(({ oid, parents }) => [oid, parents]));
  if (commits.size !== comparison.items.length || commits.has(base) || !commits.has(head)) {
    return null;
  }
  if (comparison.items.some(({ parents }) => parents.length > 1)) return false;
  let oid = head;
  for (let remaining = commits.size; remaining > 0; remaining--) {
    const parent = commits.get(oid)?.[0];
    if (parent === undefined) return null;
    oid = parent;
  }
  return oid === base ? true : null;
}

export async function observeApprovals(
  api: QueueGitHubPoller,
  root: string,
  pull: ObservedPull,
  policy: BranchPolicy | null,
) {
  if (!pull.open || policy === null) return { satisfied: null, complete: true };
  const requiresGitHubDecision = policy.legacyProtection || policy.advancedReviews;
  if (policy.reviewCount === 0) {
    return {
      satisfied: requiresGitHubDecision && pull.mergeableState !== "clean" ? null : true,
      complete: true,
    };
  }
  const reviews = await latestReviews(api, root, pull.prNumber);
  if (reviews === null) return { satisfied: null, complete: false };
  if (requiresGitHubDecision && pull.mergeableState !== "clean") {
    return { satisfied: null, complete: true };
  }
  let approved = 0;
  let changesRequested = false;
  for (const review of reviews) {
    if (
      review.state === "DISMISSED" ||
      (review.state === "APPROVED" && review.sha !== pull.headSha)
    ) {
      continue;
    }
    const permission = await reviewerPermission(api, root, review);
    if (permission !== "write" && permission !== "admin") continue;
    if (review.state === "APPROVED") approved++;
    else changesRequested = true;
  }
  return { satisfied: approved >= policy.reviewCount && !changesRequested, complete: true };
}

// Each reviewer's latest decisive review, or null when the review list is incomplete.
async function latestReviews(api: QueueGitHubPoller, root: string, prNumber: number) {
  const reviews = await api.pages(`${root}/pulls/${prNumber}/reviews`, (body) =>
    array(body).flatMap((value) => {
      const review = object(value);
      const state = review.state;
      if (state !== "APPROVED" && state !== "CHANGES_REQUESTED" && state !== "DISMISSED") return [];
      if (review.user === null) return [];
      const user = object(review.user);
      return [
        {
          reviewer: id(user.id),
          login: string(user.login),
          human: user.type === "User",
          reviewId: id(review.id),
          state,
          sha: sha(review.commit_id),
        },
      ];
    }),
  );
  if (!reviews.complete) return null;
  const latest = new Map(
    reviews.items
      .sort((a, b) => a.reviewId - b.reviewId)
      .map((review) => [review.reviewer, review]),
  );
  return [...latest.values()];
}

function reviewerPermission(
  api: QueueGitHubPoller,
  root: string,
  review: { readonly login: string; readonly reviewer: number },
): Promise<string> {
  const path = `${root}/collaborators/${encodeURIComponent(review.login)}/permission`;
  return read(api, path, (body) => {
    const grant = object(body);
    if (id(object(grant.user).id) !== review.reviewer) invalid();
    return string(grant.permission);
  });
}

/**
 * Whether a human collaborator who can push to the repository approved the exact head, as the
 * latest non-dismissed review of that reviewer. Independent of the branch's required review
 * count, so a label-only opt-in can never land without a write holder's approval. Null when the
 * reviews or a reviewer's permission cannot be read.
 */
export async function observeWriteApprovalOnHead(
  api: QueueGitHubPoller,
  root: string,
  pull: Pick<ObservedPull, "prNumber" | "headSha">,
): Promise<boolean | null> {
  const reviews = await latestReviews(api, root, pull.prNumber);
  if (reviews === null) return null;
  let unreadable = false;
  for (const review of reviews) {
    if (review.state !== "APPROVED" || review.sha !== pull.headSha || !review.human) continue;
    let permission: string;
    try {
      permission = await reviewerPermission(api, root, review);
    } catch (error) {
      if (error instanceof QueueGitHubFatal) throw error;
      unreadable = true;
      continue;
    }
    // The permission endpoint reports `maintain` as `write`; both spellings are accepted.
    if (permission === "write" || permission === "maintain" || permission === "admin") {
      return true;
    }
  }
  return unreadable ? null : false;
}

type CiFact = Omit<QueueCiObservationRecord, "id" | "repositoryId" | "observedAtMs">;

type CheckRunFact = CiFact & { readonly checkSuiteId: number | null };

function totalCount(body: unknown): number | undefined {
  const count = object(body).total_count;
  if (count === undefined) return undefined;
  return count === 0 ? 0 : id(count);
}

function parseCheckRuns(body: unknown, oid: string): CheckRunFact[] {
  return array(object(body).check_runs).map((entry) => {
    const run = object(entry);
    if (sha(run.head_sha) !== oid) invalid();
    return {
      sha: oid,
      checkRunId: id(run.id),
      checkSuiteId: run.check_suite == null ? null : id(object(run.check_suite).id),
      workflowRunId: null,
      runAttempt: null,
      name: string(run.name),
      appId: run.app === null ? null : id(object(run.app).id),
      eventName: null,
      status: string(run.status),
      conclusion: run.conclusion === null ? null : string(run.conclusion),
      headSha: null,
      mergeSha: null,
      startedAtMs: timestamp(run.started_at),
      completedAtMs: timestamp(run.completed_at),
    };
  });
}

function parseStatuses(body: unknown, oid: string): CiFact[] {
  return array(body).map((entry) => {
    const status = object(entry);
    const state = string(status.state);
    return {
      sha: oid,
      checkRunId: null,
      workflowRunId: null,
      runAttempt: null,
      name: string(status.context),
      appId: null,
      eventName: null,
      status: state === "pending" ? "pending" : "completed",
      conclusion: state,
      headSha: null,
      mergeSha: null,
      startedAtMs: null,
      completedAtMs: null,
    };
  });
}

function parseRun(body: unknown, oid: string) {
  const run = object(body);
  if (sha(run.head_sha) !== oid) invalid();
  return {
    workflowRunId: id(run.id),
    runAttempt: id(run.run_attempt),
    name: string(run.name),
    eventName: string(run.event),
    status: string(run.status),
    conclusion: run.conclusion === null ? null : string(run.conclusion),
    startedAtMs: timestamp(run.run_started_at ?? null),
  };
}

export async function observeQueueCommitChecks(api: QueueGitHubPoller, root: string, oid: string) {
  const checks = await api.pages(
    `${root}/commits/${oid}/check-runs?filter=all`,
    (body) => parseCheckRuns(body, oid),
    { number: (fact) => fact.checkRunId ?? undefined, totalCount },
  );
  const statuses = await api.pages(`${root}/commits/${oid}/statuses`, (body) =>
    parseStatuses(body, oid),
  );
  // Reruns replace a result within a suite. Distinct suites are independent CI evidence.
  const latest = new Map<string, CheckRunFact>();
  for (const fact of checks.items.sort((a, b) => (b.checkRunId ?? 0) - (a.checkRunId ?? 0))) {
    const identity = JSON.stringify([
      fact.name,
      fact.appId,
      fact.checkSuiteId,
      fact.checkSuiteId === null ? fact.checkRunId : null,
    ]);
    if (!latest.has(identity)) latest.set(identity, fact);
  }
  const pairs = [...latest.values()].flatMap((fact) =>
    fact.appId === null
      ? []
      : [
          {
            fact,
            check: {
              name: fact.name,
              appId: fact.appId,
              conclusion:
                fact.status !== "completed"
                  ? "pending"
                  : fact.conclusion === "success" ||
                      fact.conclusion === "neutral" ||
                      fact.conclusion === "skipped"
                    ? fact.conclusion
                    : "failure",
            } satisfies QueueReadinessInput["checks"][number],
          },
        ],
  );
  const readinessChecks = pairs.map(({ check }) => check);
  const gateChecks: QueueCiObservation["checks"] = pairs.map(({ check, fact }) => {
    const { conclusion, completedAtMs } = fact;
    const base =
      check.conclusion === "failure" && isQueueInfraFailureReason(conclusion)
        ? { ...check, conclusion }
        : check;
    return completedAtMs === null ? base : { ...base, completedAtMs };
  });
  // GitHub lists statuses newest first, so the first entry per context is its current state.
  const statusChecks = new Map<string, "success" | "pending" | "failure">();
  for (const fact of statuses.items) {
    if (statusChecks.has(fact.name)) continue;
    const state = fact.conclusion;
    statusChecks.set(
      fact.name,
      state === "success" ? "success" : state === "pending" ? "pending" : "failure",
    );
  }
  return {
    facts: [...checks.items.map(({ checkSuiteId: _suite, ...fact }) => fact), ...statuses.items],
    latestCheckRunFacts: pairs.map(({ fact }) => fact),
    readinessChecks,
    gateChecks,
    statusChecks: [...statusChecks].map(([name, conclusion]) => ({ name, conclusion })),
    checksComplete: checks.complete && statuses.complete,
  };
}

export async function observeCi(api: QueueGitHubPoller, root: string, oid: string) {
  const commit = await observeQueueCommitChecks(api, root, oid);
  const runs = await api.pages(`${root}/actions/runs?head_sha=${oid}`, (body) =>
    array(object(body).workflow_runs).map((entry) => parseRun(entry, oid)),
  );
  const facts = [...commit.facts];
  let complete = runs.complete;
  for (const latest of runs.items) {
    const path = `${root}/actions/runs/${latest.workflowRunId}/attempts`;
    for (let attempt = 1; attempt <= latest.runAttempt; attempt++) {
      const readAttempt = (body: unknown) => {
        const parsed = parseRun(body, oid);
        if (parsed.workflowRunId !== latest.workflowRunId || parsed.runAttempt !== attempt)
          invalid();
        return parsed;
      };
      // A missing attempt is a coverage gap, not an inferred CI result.
      let run = latest;
      if (attempt !== latest.runAttempt) {
        try {
          run = await read(api, `${path}/${attempt}`, readAttempt);
        } catch (error) {
          if (error instanceof QueueGitHubFatal) throw error;
          complete = false;
          continue;
        }
      }
      const jobs = await api.pages(`${path}/${attempt}/jobs`, (body) =>
        array(object(body).jobs).map((value) => timestamp(object(value).completed_at)),
      );
      complete &&= jobs.complete;
      facts.push({
        ...run,
        sha: oid,
        checkRunId: null,
        appId: null,
        headSha: null,
        mergeSha: null,
        completedAtMs:
          run.status === "completed" && jobs.complete && jobs.items.every((time) => time !== null)
            ? latestTime(jobs.items)
            : null,
      });
    }
  }
  return { ...commit, facts, complete: complete && commit.checksComplete };
}

// GitHub satisfies a required check by name from either a check run or a commit status, so a
// green check run must never mask a commit status of the same name that is not green yet.
export function queueLandingChecks(
  checkRuns: QueueCiObservation["checks"],
  statuses: readonly {
    readonly name: string;
    readonly conclusion: "success" | "pending" | "failure";
  }[],
): QueueCiObservation["checks"] {
  const statusOf = new Map(statuses.map(({ name, conclusion }) => [name, conclusion]));
  return checkRuns.map((check) => {
    const status = statusOf.get(check.name);
    if (status === undefined || status === "success") return check;
    const passing = ["success", "neutral", "skipped"].includes(check.conclusion);
    return passing ? { ...check, conclusion: status } : check;
  });
}
