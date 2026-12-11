import { randomUUID } from "node:crypto";
import { digestJson } from "./engines/contract.js";
import { GitHubRestError, type GitHubRestApi } from "./github-publication.js";
import { observeGitHubPullRequest } from "./github-publication.js";
import { matchesObservedIssueRevision, observeGitHubIssue } from "./github-triage-context.js";
import type { RequestTerminalOutcome } from "./request-terminal-status.js";
import type {
  CoordinatorRepository,
  InterruptedRunRecovery,
  PublicationAuthorityObservation,
  RunStatusCommentRecord,
  RunStatusIdentity,
} from "./storage/repository.js";

type SubjectType = "pull_request" | "issue";
export type RunTerminalOutcome = RequestTerminalOutcome;
export type RunStatusCommentPlan = Parameters<CoordinatorRepository["planRunStatusComment"]>[0];
type RunStatusLeaseTarget = Pick<
  Parameters<CoordinatorRepository["extendRunStatusCommentLease"]>[0],
  "installationId" | "repositoryId" | "subjectType" | "subjectNumber" | "identity" | "runId"
>;
// The caller schedules the status in the same transaction that terminalizes the delivery.
export type RunStatusCommentPlanner = (status: RunStatusCommentPlan) => RunStatusCommentRecord;

interface SubjectCoordinates {
  readonly installationId: string;
  readonly repositoryId: string;
  readonly subjectType: SubjectType;
  readonly subjectNumber: number;
}

const runStatusLeaseRenewalMs = 30_000;

async function withLeaseRenewal<T>(
  renewLease: () => void,
  operation: () => Promise<T>,
): Promise<T> {
  let renewalError: unknown;
  const timer = setInterval(() => {
    if (renewalError !== undefined) return;
    try {
      renewLease();
    } catch (error) {
      renewalError = error;
    }
  }, runStatusLeaseRenewalMs);
  timer.unref();
  try {
    const result = await operation();
    if (renewalError !== undefined) throw renewalError;
    return result;
  } finally {
    clearInterval(timer);
  }
}

async function postCommentWithLease(
  api: GitHubRestApi,
  renewLease: () => void,
  path: string,
  body: unknown,
): Promise<unknown> {
  return await withLeaseRenewal(renewLease, () => api.request("POST", path, body));
}

const reviewRetryNotice =
  "Re-evaluating a published review requires new human arguments or a new revision. Repeating the command without them returns the existing result, even after a failed reconsideration.";

export function codedError(code: string, message: string): Error & { readonly code: string } {
  if (!/^[a-z0-9_]{1,64}$/.test(code)) throw new Error("coordinator failure code is invalid");
  return Object.assign(new Error(message), { code });
}

export function runFailureReasonCode(error: unknown): string {
  // All coordinator network calls go to GitHub, and this is the only way fetch reports a network failure.
  if (error instanceof TypeError && error.message === "fetch failed") return "github_unreachable";
  if (error !== null && typeof error === "object" && "code" in error) {
    const code = (error as { readonly code?: unknown }).code;
    if (typeof code === "string" && /^[a-z0-9_]{1,64}$/.test(code)) return code;
  }
  if (error instanceof Error && /^[a-z0-9_]{1,64}$/.test(error.message)) return error.message;
  return "internal_error";
}

export interface RejectedWorkspaceEntry {
  readonly kind: "broken_symlink" | "unsafe_symlink" | "unsupported_entry";
  readonly path: string;
}

const rejectedEntryKinds: Readonly<Record<RejectedWorkspaceEntry["kind"], string>> = {
  broken_symlink: "broken symlink",
  unsafe_symlink: "symlink outside repository",
  unsupported_entry: "unsupported entry type",
};

function isRejectedEntryKind(value: string): value is RejectedWorkspaceEntry["kind"] {
  return Object.hasOwn(rejectedEntryKinds, value);
}

export function runFailureRejectedEntry(error: unknown): RejectedWorkspaceEntry | undefined {
  if (error === null || typeof error !== "object") return undefined;
  const record = error as { readonly code?: unknown; readonly rejectedWorkspaceEntry?: unknown };
  if (record.code !== "workspace_content_rejected") return undefined;
  const entry = record.rejectedWorkspaceEntry;
  if (entry === null || typeof entry !== "object") return undefined;
  const { kind, path } = entry as { readonly kind?: unknown; readonly path?: unknown };
  if (typeof kind !== "string" || !isRejectedEntryKind(kind)) return undefined;
  if (typeof path !== "string" || path.length === 0) return undefined;
  return { kind, path };
}

// The path comes from PR content: a JSON string keeps it on one line, and `<` prevents forging a marker.
function untrustedCodeSpan(value: string): string {
  const text = JSON.stringify(value).replaceAll("<", "\\u003c");
  const longest = Math.max(0, ...(text.match(/`+/gu) ?? []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  return `${fence} ${text} ${fence}`;
}

export async function reportAcceptedWorkflowFailure(input: {
  readonly error: unknown;
  readonly publish: () => Promise<void>;
  readonly notifyFailure: () => void;
  readonly notifyPublicationFailure: () => void;
  readonly onError: (error: unknown) => void;
}): Promise<void> {
  const reportingErrors: unknown[] = [];
  try {
    await input.publish();
  } catch (error) {
    reportingErrors.push(error);
    try {
      input.notifyPublicationFailure();
    } catch {}
  }
  try {
    input.notifyFailure();
  } catch (error) {
    reportingErrors.push(error);
  }
  try {
    input.onError(input.error);
  } catch {
    return;
  }
  for (const error of reportingErrors) {
    try {
      input.onError(error);
    } catch {
      return;
    }
  }
}

export function webhookRepositoryCoordinates(payload: Readonly<Record<string, unknown>>): {
  readonly owner: string;
  readonly name: string;
} | null {
  const repository = payload.repository;
  if (repository === null || Array.isArray(repository) || typeof repository !== "object")
    return null;
  const value = repository as Record<string, unknown>;
  const owner = value.owner;
  if (owner === null || Array.isArray(owner) || typeof owner !== "object") return null;
  const login = (owner as Record<string, unknown>).login;
  return typeof login === "string" &&
    login.length > 0 &&
    typeof value.name === "string" &&
    value.name.length > 0
    ? { owner: login, name: value.name }
    : null;
}

function object(value: unknown): Record<string, unknown> {
  if (value === null || Array.isArray(value) || typeof value !== "object") {
    throw new Error("invalid GitHub run status response");
  }
  return value as Record<string, unknown>;
}

function decimal(value: unknown): string {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  if (typeof value === "string" && /^[1-9][0-9]*$/.test(value)) return value;
  throw new Error("invalid GitHub run status comment id");
}

function markerLine(input: SubjectCoordinates, identity: RunStatusIdentity): string {
  const encode = (value: Record<string, unknown>): string =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  const scope = {
    installationId: input.installationId,
    repositoryId: input.repositoryId,
    subjectType: input.subjectType,
    subjectNumber: input.subjectNumber,
  };
  return identity.kind === "subject"
    ? `<!-- grom:run-status:v1 ${encode({ version: "grom-run-status-marker.v1", ...scope })} -->`
    : `<!-- grom:run-status:v2 ${encode({
        version: "grom-run-status-marker.v2",
        ...scope,
        deliveryId: identity.deliveryId,
      })} -->`;
}

async function listOwnedStatusComments(input: {
  readonly api: GitHubRestApi;
  readonly root: string;
  readonly subjectNumber: number;
  readonly appSlug: string;
  readonly marker: string;
  readonly renewLease: () => void;
}): Promise<{ readonly owned: readonly Record<string, unknown>[]; readonly lastId: unknown }> {
  const owned: Record<string, unknown>[] = [];
  let lastId: unknown;
  for (let page = 1; ; page += 1) {
    if (page > 1) input.renewLease();
    const response = await input.api.request(
      "GET",
      `${input.root}/issues/${String(input.subjectNumber)}/comments?per_page=100&page=${String(page)}`,
    );
    if (!Array.isArray(response)) throw new Error("run_status_scan_incomplete");
    for (const value of response) {
      const comment = object(value);
      lastId = comment.id;
      const user = comment.user;
      const login =
        user !== null && typeof user === "object" && !Array.isArray(user)
          ? (user as Record<string, unknown>).login
          : undefined;
      if (
        login === `${input.appSlug}[bot]` &&
        typeof comment.body === "string" &&
        comment.body.includes(input.marker)
      ) {
        owned.push(comment);
      }
    }
    if (response.length < 100) return { owned, lastId };
  }
}

// Reviews and inline replies are not in the issue comment list, but a status above them is not visible either.
async function reviewedAfter(input: {
  readonly api: GitHubRestApi;
  readonly root: string;
  readonly subjectNumber: number;
  readonly commentId: unknown;
  readonly renewLease: () => void;
}): Promise<boolean> {
  let seen = false;
  for (let page = 1; ; page += 1) {
    if (page > 1) input.renewLease();
    const response = await input.api.request(
      "GET",
      `${input.root}/issues/${String(input.subjectNumber)}/timeline?per_page=100&page=${String(page)}`,
    );
    if (!Array.isArray(response)) throw new Error("run_status_scan_incomplete");
    for (const value of response) {
      const event = object(value);
      if (event.event === "commented" && event.id === input.commentId) seen = true;
      else if (seen && (event.event === "reviewed" || event.event === "line-commented"))
        return true;
    }
    if (response.length < 100) return false;
  }
}

// Editing a comment sends no notification: a status that has scrolled up the timeline is recreated at the bottom.
async function putStatusComment(input: {
  readonly api: GitHubRestApi;
  readonly root: string;
  readonly subjectNumber: number;
  readonly existing: Record<string, unknown> | undefined;
  readonly lastId: unknown;
  readonly body: string;
  readonly renewLease: () => void;
}): Promise<string> {
  if (input.existing !== undefined) {
    const id = decimal(input.existing.id);
    if (input.existing.body === input.body) return id;
    const patch = async () => {
      await input.api.request("PATCH", `${input.root}/issues/comments/${id}`, { body: input.body });
      return id;
    };
    if (
      input.existing.id === input.lastId &&
      !(await reviewedAfter({ ...input, commentId: input.existing.id }).catch((error: unknown) => {
        if (error instanceof Error && error.message === "run_status_lease_expired") throw error;
        return false;
      }))
    ) {
      return await patch();
    }
    try {
      await input.api.request("DELETE", `${input.root}/issues/comments/${id}`);
    } catch (error) {
      if (!(error instanceof GitHubRestError)) throw error;
      // A failed DELETE must not cost the status: a visible status without a notification beats none.
      if (error.status !== 404) return await patch();
    }
  }
  const created = await postCommentWithLease(
    input.api,
    input.renewLease,
    `${input.root}/issues/${String(input.subjectNumber)}/comments`,
    { body: input.body },
  );
  return decimal(object(created).id);
}

function isCheckRunList(value: unknown): value is { readonly check_runs: readonly unknown[] } {
  return (
    value !== null &&
    typeof value === "object" &&
    Array.isArray((value as { readonly check_runs?: unknown }).check_runs)
  );
}

function safeReason(value: string): string {
  return /^[a-z0-9_]{1,64}$/.test(value) ? value : "workflow_failed";
}

function statusPublicationRetryAtMs(input: {
  readonly errorCode: string;
  readonly mutationAttempts: number;
  readonly nowMs: number;
}): number | null {
  const retryable =
    input.errorCode === "run_status_outcome_unknown" ||
    input.errorCode === "run_status_publication_failed" ||
    /^github_http_(?:401|403|404|408|409|425|429|5[0-9]{2})$/u.test(input.errorCode);
  if (!retryable || input.mutationAttempts >= 8) return null;
  const exponent = Math.min(Math.max(input.mutationAttempts - 1, 0), 7);
  return input.nowMs + Math.min(30_000 * 2 ** exponent, 3_600_000);
}

// A reason code means nothing to a human where they are expected to act.
const reasonExplanations: Readonly<Record<string, string>> = {
  issue_closed: "The issue is closed — reopen it and repeat the command.",
  github_unreachable:
    "GitHub did not respond to GROM's network request: this is a network failure, not a content issue.",
  review_disabled:
    "Reviews are disabled in this repository via `review.enabled` in `.grom/grom.yaml` or instance configuration.",
  shutdown:
    "The run was interrupted by a GROM restart: this is unrelated to the PR or issue content.",
  stack_policy_base_unresolved:
    "This PR is a layer of a GitHub stack, and GROM could not resolve the merge base of the stack trunk and the PR head, which supplies its review policy. GROM does not fall back to the unmerged policy of the layer below.",
  specification_not_repeated:
    "Analysis for this revision is published, but specification did not complete; GROM does not repeat specification on the same revision. Edit the issue description and GROM will analyze the new revision.",
  stale_discussion:
    "The PR discussion changed while the review was running, and results are not published without incorporating the new comment: this is not a GROM failure.",
  triage_disabled:
    "Issue triage is disabled in this repository via `triage.enabled` in `.grom/grom.yaml` or instance configuration.",
  workspace_content_rejected:
    "The PR revision contains an entry GROM cannot safely inspect: this is a PR content issue, not a GROM failure, and retrying the same revision will fail identically.",
};

const issueReasonExplanations: Readonly<Record<string, string>> = {
  shutdown:
    "The run was interrupted by a GROM restart: this is unrelated to the issue content. If analysis is already published without a specification, repeating the command will not re-run it: edit the issue description.",
  workspace_content_rejected:
    "The repository base branch contains an entry GROM cannot safely inspect: this is a repository content issue, not a GROM failure.",
};

const nextActions: Readonly<Record<string, Readonly<Record<SubjectType, string>>>> = {
  workspace_content_rejected: {
    pull_request:
      "fix the PR content and push a new revision; if review does not start automatically, repeat `/grom review`.",
    issue: "fix the base branch content and repeat `/grom triage`.",
  },
};

function renderFailure(input: {
  readonly subjectType: SubjectType;
  readonly runId: string;
  readonly reasonCode: string;
  readonly usageStatus: string;
  readonly weightedTokens: number | null;
  readonly usageIncomplete?: boolean;
  readonly rejectedEntry?: RejectedWorkspaceEntry;
  readonly marker: string;
}): string {
  const usage =
    input.weightedTokens === null
      ? input.usageStatus
      : `${input.usageIncomplete === true ? "at least " : ""}${String(input.weightedTokens)} weighted tokens`;
  const command = input.subjectType === "pull_request" ? "/grom review" : "/grom triage";
  const explanation =
    (input.subjectType === "issue" ? issueReasonExplanations[input.reasonCode] : undefined) ??
    reasonExplanations[input.reasonCode];
  const retry =
    nextActions[input.reasonCode]?.[input.subjectType] ??
    (explanation === undefined
      ? `check GROM status and repeat \`${command}\` after resolving the cause.`
      : `repeat \`${command}\`.`);
  const nextAction = `Next action: ${retry}${input.subjectType === "pull_request" ? ` ${reviewRetryNotice}` : ""} No automatic model retry was performed.`;
  const explanationLine = explanation === undefined ? "" : `\n- **Details:** ${explanation}`;
  const entryLine =
    input.rejectedEntry === undefined
      ? ""
      : `\n- **Entry:** ${untrustedCodeSpan(input.rejectedEntry.path)} (${rejectedEntryKinds[input.rejectedEntry.kind]})`;
  return `## ⚠️ GROM could not complete the task

- **Reason:** \`${safeReason(input.reasonCode)}\`
- **Run:** \`${input.runId}\`
- **Usage:** ${usage}${explanationLine}${entryLine}

${nextAction}

${input.marker}`;
}

function renderTerminal(input: {
  readonly outcome: Exclude<RunTerminalOutcome, "failed">;
  readonly runId: string;
  readonly reasonCode: string;
  readonly artifactUrl?: string;
  readonly successorRunId?: string;
  readonly marker: string;
}): string {
  const heading = {
    completed: "## ✅ GROM completed the task",
    reused: "## ✅ GROM already completed this task",
    rejected: "## ⛔ GROM rejected the command",
    cancelled: "## ⚠️ GROM cancelled the task",
    superseded: "## ↪️ GROM handed the task to a new run",
  }[input.outcome];
  const artifact = input.artifactUrl === undefined ? "" : `\n- **Result:** ${input.artifactUrl}`;
  const successor =
    input.successorRunId === undefined ? "" : `\n- **Next run:** \`${input.successorRunId}\``;
  const inference =
    input.outcome === "reused"
      ? "No new inference was started: the result for this revision is already published."
      : "No extra model retry was started for this status.";
  const explanation = reasonExplanations[input.reasonCode];
  const explanationLine = explanation === undefined ? "" : `\n- **Details:** ${explanation}`;
  return `${heading}

- **Reason:** \`${safeReason(input.reasonCode)}\`
- **Run:** \`${input.runId}\`${artifact}${successor}${explanationLine}

${inference}

${input.marker}`;
}

export class GitHubRunStatusCommentPublisher {
  readonly #api: GitHubRestApi;
  readonly #repository: CoordinatorRepository;
  readonly #appSlug: string;
  readonly #now: () => number;
  readonly #failureCheckConclusion: "neutral" | "failure" | "action_required";

  constructor(options: {
    readonly api: GitHubRestApi;
    readonly repository: CoordinatorRepository;
    readonly appSlug: string;
    readonly now?: () => number;
    readonly failureCheckConclusion?: "neutral" | "failure" | "action_required";
  }) {
    this.#api = options.api;
    this.#repository = options.repository;
    this.#appSlug = options.appSlug;
    this.#now = options.now ?? Date.now;
    this.#failureCheckConclusion = options.failureCheckConclusion ?? "neutral";
  }

  async recoverInterrupted(limit = 100): Promise<number> {
    let recovered = 0;
    for (let processed = 0; processed < limit; processed += 1) {
      const leaseOwner = `run-status-recovery:${String(process.pid)}`;
      const claimedAtMs = this.#now();
      let leaseExpiresAtMs = claimedAtMs + 60_000;
      const claim = this.#repository.claimRunStatusCommentRecovery({
        leaseOwner,
        leaseExpiresAtMs,
        atMs: claimedAtMs,
      });
      if (claim === null) return recovered;
      const leaseToken = claim.leaseToken;
      if (leaseToken === null) throw new Error("run status recovery lease is missing");
      const renewLease = () => {
        leaseExpiresAtMs = this.#renewLease(claim, leaseOwner, leaseToken);
      };
      try {
        const repository = await this.#assertRepositoryIdentity(claim);
        const owner = String(object(repository.owner).login);
        const name = String(repository.name);
        const root = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
        const { owned, lastId } = await listOwnedStatusComments({
          api: this.#api,
          root,
          subjectNumber: claim.subjectNumber,
          appSlug: this.#appSlug,
          marker: markerLine(claim, claim.identity),
          renewLease,
        });
        if (owned.length > 1) throw new Error("duplicate_run_status_comment");
        if (claim.body === null) throw new Error("run_status_legacy_body_missing");
        if (claim.identity.kind === "subject") {
          await this.#assertFreshAuthority(
            {
              runId: claim.runId,
              repositoryId: claim.repositoryId,
              repositoryOwner: owner,
              repositoryName: name,
              subjectType: claim.subjectType,
              subjectNumber: claim.subjectNumber,
            },
            root,
          );
        }
        const existing = owned[0];
        renewLease();
        const commentId =
          claim.identity.kind === "command" && existing !== undefined
            ? decimal(existing.id)
            : await putStatusComment({
                api: this.#api,
                root,
                subjectNumber: claim.subjectNumber,
                existing,
                lastId,
                body: claim.body,
                renewLease,
              });
        if (claim.outcome === "failed" && claim.subjectType === "pull_request") {
          await this.#publishFailureCheck(
            { runId: claim.runId, subjectNumber: claim.subjectNumber },
            root,
            claim.failureReason,
            renewLease,
          );
        }
        if (this.#now() >= leaseExpiresAtMs) return recovered;
        this.#repository.completeRunStatusComment({
          installationId: claim.installationId,
          repositoryId: claim.repositoryId,
          subjectType: claim.subjectType,
          subjectNumber: claim.subjectNumber,
          identity: claim.identity,
          runId: claim.runId,
          bodyDigest: claim.bodyDigest,
          githubCommentId: commentId,
          leaseOwner,
          leaseToken,
          atMs: this.#now(),
        });
        recovered += 1;
      } catch (error) {
        const errorCode =
          error instanceof GitHubRestError
            ? `github_http_${String(error.status)}`
            : error instanceof TypeError
              ? "run_status_outcome_unknown"
              : error instanceof Error && /^[a-z0-9_]{1,64}$/.test(error.message)
                ? error.message
                : "run_status_recovery_failed";
        const failedAtMs = this.#now();
        if (errorCode === "run_status_lease_expired" || failedAtMs >= leaseExpiresAtMs) {
          return recovered;
        }
        this.#repository.failRunStatusComment({
          installationId: claim.installationId,
          repositoryId: claim.repositoryId,
          subjectType: claim.subjectType,
          subjectNumber: claim.subjectNumber,
          identity: claim.identity,
          runId: claim.runId,
          bodyDigest: claim.bodyDigest,
          errorCode,
          retryAtMs: statusPublicationRetryAtMs({
            errorCode,
            mutationAttempts: claim.mutationAttempts,
            nowMs: failedAtMs,
          }),
          leaseOwner,
          leaseToken,
          atMs: failedAtMs,
        });
      }
    }
    return recovered;
  }

  planTerminalStatus(run: InterruptedRunRecovery, atMs: number): RunStatusCommentPlan {
    const identity: RunStatusIdentity =
      run.commandDeliveryId === null
        ? { kind: "subject" }
        : { kind: "command", deliveryId: run.commandDeliveryId };
    const usage = this.#repository.getRunInvocationUsage(run.runId);
    const reasonCode = safeReason(run.reasonCode);
    const marker = markerLine(run, identity);
    const body =
      run.outcome === "failed"
        ? renderFailure({
            subjectType: run.subjectType,
            runId: run.runId,
            reasonCode,
            usageStatus: usage.status,
            weightedTokens: usage.weightedTokens,
            usageIncomplete: usage.incomplete,
            marker,
          })
        : renderTerminal({ outcome: run.outcome, runId: run.runId, reasonCode, marker });
    return {
      installationId: run.installationId,
      repositoryId: run.repositoryId,
      subjectType: run.subjectType,
      subjectNumber: run.subjectNumber,
      identity,
      runId: run.runId,
      failureReason: reasonCode,
      outcome: run.outcome,
      body,
      usageStatus: usage.status,
      bodyDigest: digestJson(body),
      leaseOwner: `run-status-shutdown:${String(process.pid)}`,
      leaseToken: randomUUID(),
      leaseExpiresAtMs: atMs + 1,
      atMs,
    };
  }

  async publishFailure(input: {
    readonly installationId: string;
    readonly repositoryId: string;
    readonly repositoryOwner: string;
    readonly repositoryName: string;
    readonly subjectType: SubjectType;
    readonly subjectNumber: number;
    readonly identity: RunStatusIdentity;
    readonly runId: string;
    readonly reasonCode: string;
    readonly rejectedEntry?: RejectedWorkspaceEntry;
    readonly expectedAuthority?: PublicationAuthorityObservation;
    readonly plan?: RunStatusCommentPlanner;
  }): Promise<string | null> {
    const usage = this.#repository.getRunInvocationUsage(input.runId);
    return await this.#publish(
      input,
      input.identity,
      "failed",
      usage.status,
      usage.weightedTokens,
      usage.incomplete,
    );
  }

  async publishTerminal(input: {
    readonly installationId: string;
    readonly repositoryId: string;
    readonly repositoryOwner: string;
    readonly repositoryName: string;
    readonly subjectType: SubjectType;
    readonly subjectNumber: number;
    readonly deliveryId: string;
    readonly runId: string;
    readonly outcome: Exclude<RunTerminalOutcome, "failed">;
    readonly reasonCode: string;
    readonly artifactUrl?: string;
    readonly successorRunId?: string;
    readonly expectedAuthority?: PublicationAuthorityObservation;
    readonly plan?: RunStatusCommentPlanner;
  }): Promise<string | null> {
    return await this.#publish(
      input,
      { kind: "command", deliveryId: input.deliveryId },
      input.outcome,
      "not_started",
      null,
    );
  }

  async #publish(
    input: {
      readonly installationId: string;
      readonly repositoryId: string;
      readonly repositoryOwner: string;
      readonly repositoryName: string;
      readonly subjectType: SubjectType;
      readonly subjectNumber: number;
      readonly runId: string;
      readonly reasonCode?: string;
      readonly rejectedEntry?: RejectedWorkspaceEntry;
      readonly artifactUrl?: string;
      readonly successorRunId?: string;
      readonly expectedAuthority?: PublicationAuthorityObservation;
      readonly plan?: RunStatusCommentPlanner;
    },
    identity: RunStatusIdentity,
    outcome: RunTerminalOutcome,
    usageStatus: "not_started" | "measured" | "unavailable" | "unavailable_after_cancel",
    weightedTokens: number | null,
    usageIncomplete = false,
  ): Promise<string | null> {
    const marker = markerLine(input, identity);
    const body =
      outcome === "failed"
        ? renderFailure({
            subjectType: input.subjectType,
            runId: input.runId,
            reasonCode: input.reasonCode ?? "workflow_failed",
            usageStatus,
            weightedTokens,
            usageIncomplete,
            ...(input.rejectedEntry === undefined ? {} : { rejectedEntry: input.rejectedEntry }),
            marker,
          })
        : renderTerminal({
            outcome,
            runId: input.runId,
            reasonCode: input.reasonCode ?? "completed",
            ...(input.artifactUrl === undefined ? {} : { artifactUrl: input.artifactUrl }),
            ...(input.successorRunId === undefined ? {} : { successorRunId: input.successorRunId }),
            marker,
          });
    const bodyDigest = digestJson(body);
    const coordinates = {
      installationId: input.installationId,
      repositoryId: input.repositoryId,
      subjectType: input.subjectType,
      subjectNumber: input.subjectNumber,
      identity,
    } as const;
    const prior =
      identity.kind === "command" ? this.#repository.getRunStatusComment(coordinates) : null;
    const leaseOwner = `run-status:${String(process.pid)}`;
    const leaseToken = randomUUID();
    const plannedAtMs = this.#now();
    let plan: ReturnType<CoordinatorRepository["planRunStatusComment"]> | undefined;
    let mutationStarted = false;
    const renewLease = () => {
      this.#renewLease({ ...coordinates, runId: input.runId }, leaseOwner, leaseToken);
    };
    try {
      const statusPlan = {
        ...coordinates,
        runId: input.runId,
        failureReason: safeReason(input.reasonCode ?? "workflow_failed"),
        outcome,
        body,
        usageStatus,
        bodyDigest,
        leaseOwner,
        leaseToken,
        leaseExpiresAtMs: plannedAtMs + 60_000,
        atMs: plannedAtMs,
      } as const;
      plan =
        input.plan === undefined
          ? this.#repository.planRunStatusComment(statusPlan)
          : input.plan(statusPlan);
      if (plan.state === "active" && plan.githubCommentId !== null) return plan.githubCommentId;
      const currentRepository =
        identity.kind === "command" ? await this.#assertRepositoryIdentity(input) : null;
      const owner =
        currentRepository === null
          ? input.repositoryOwner
          : String(object(currentRepository.owner).login);
      const name =
        currentRepository === null ? input.repositoryName : String(currentRepository.name);
      const root = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
      let existing: Record<string, unknown> | undefined;
      let lastId: unknown;
      if (identity.kind === "subject" || prior !== null) {
        const listed = await listOwnedStatusComments({
          api: this.#api,
          root,
          subjectNumber: input.subjectNumber,
          appSlug: this.#appSlug,
          marker,
          renewLease,
        });
        if (listed.owned.length > 1) throw new Error("duplicate_run_status_comment");
        existing = listed.owned[0];
        lastId = listed.lastId;
      }
      if (identity.kind === "subject") {
        await this.#assertFreshAuthority(input, root, input.expectedAuthority);
      }
      renewLease();
      let commentId: string;
      if (identity.kind === "command" && existing !== undefined) {
        commentId = decimal(existing.id);
      } else {
        mutationStarted = true;
        commentId = await putStatusComment({
          api: this.#api,
          root,
          subjectNumber: input.subjectNumber,
          existing,
          lastId,
          body,
          renewLease,
        });
      }
      if (outcome === "failed" && input.subjectType === "pull_request") {
        await this.#publishFailureCheck(
          input,
          root,
          safeReason(input.reasonCode ?? "workflow_failed"),
          renewLease,
        );
      }
      this.#repository.completeRunStatusComment({
        ...coordinates,
        runId: input.runId,
        bodyDigest,
        githubCommentId: commentId,
        leaseOwner,
        leaseToken,
        atMs: this.#now(),
      });
      return commentId;
    } catch (error) {
      if (plan === undefined) return null;
      // A lost lease leaves the row planned: the lease holder or recovery will deliver it.
      if (error instanceof Error && error.message === "run_status_lease_expired") return null;
      const code =
        mutationStarted &&
        ((error instanceof GitHubRestError && error.retryable) || error instanceof TypeError)
          ? "run_status_outcome_unknown"
          : error instanceof GitHubRestError
            ? `github_http_${String(error.status)}`
            : error instanceof Error && /^[a-z0-9_]{1,64}$/.test(error.message)
              ? error.message
              : "run_status_publication_failed";
      const failedAtMs = this.#now();
      this.#repository.failRunStatusComment({
        ...coordinates,
        runId: input.runId,
        bodyDigest,
        errorCode: code,
        retryAtMs: statusPublicationRetryAtMs({
          errorCode: code,
          mutationAttempts: plan.mutationAttempts,
          nowMs: failedAtMs,
        }),
        leaseOwner,
        leaseToken,
        atMs: failedAtMs,
      });
      return null;
    }
  }

  async #publishFailureCheck(
    input: { readonly runId: string; readonly subjectNumber: number },
    root: string,
    reasonCode: string,
    renewLease: () => void,
  ): Promise<void> {
    const headSha = this.#repository.getRunTargetAuthority(input.runId)?.headSha ?? null;
    if (headSha === null) return;
    const externalId = `grom-run-status:${input.runId}`;
    const body = {
      name: "grom/review",
      external_id: externalId,
      status: "completed",
      conclusion: this.#failureCheckConclusion,
      output: {
        title: "GROM could not complete the review",
        summary: `Reason: \`${reasonCode}\`. This run produced no new verdict. After resolving the cause, use \`/grom review\`. ${reviewRetryNotice}`,
      },
    } as const;
    const firstPagePath = `${root}/commits/${encodeURIComponent(headSha)}/check-runs?check_name=grom%2Freview&filter=all&per_page=100`;
    let owned: unknown;
    for (let page = 1; owned === undefined; page += 1) {
      if (page > 1) renewLease();
      const existing = await this.#api.request(
        "GET",
        page === 1 ? firstPagePath : `${firstPagePath}&page=${String(page)}`,
      );
      if (!isCheckRunList(existing)) throw new Error("run_status_scan_incomplete");
      owned = existing.check_runs.find((candidate) => {
        const check = object(candidate);
        const app = check.app;
        return (
          app !== null &&
          !Array.isArray(app) &&
          typeof app === "object" &&
          (app as Record<string, unknown>).slug === this.#appSlug &&
          check.external_id === externalId
        );
      });
      if (existing.check_runs.length < 100) break;
    }
    renewLease();
    await (owned === undefined
      ? this.#api.request("POST", `${root}/check-runs`, { ...body, head_sha: headSha })
      : this.#api.request("PATCH", `${root}/check-runs/${decimal(object(owned).id)}`, body));
  }

  #renewLease(target: RunStatusLeaseTarget, leaseOwner: string, leaseToken: string): number {
    const atMs = this.#now();
    const leaseExpiresAtMs = atMs + 60_000;
    const extended = this.#repository.extendRunStatusCommentLease({
      installationId: target.installationId,
      repositoryId: target.repositoryId,
      subjectType: target.subjectType,
      subjectNumber: target.subjectNumber,
      identity: target.identity,
      runId: target.runId,
      leaseOwner,
      leaseToken,
      leaseExpiresAtMs,
      atMs,
    });
    if (!extended) throw new Error("run_status_lease_expired");
    return leaseExpiresAtMs;
  }

  async #assertRepositoryIdentity(input: {
    readonly repositoryId: string;
  }): Promise<Record<string, unknown>> {
    const repository = object(
      await this.#api.request("GET", `/repositories/${encodeURIComponent(input.repositoryId)}`),
    );
    const owner = object(repository.owner).login;
    if (
      decimal(repository.id) !== input.repositoryId ||
      typeof owner !== "string" ||
      owner.length === 0 ||
      typeof repository.name !== "string" ||
      repository.name.length === 0
    ) {
      throw new Error("run_status_authority_changed");
    }
    return repository;
  }

  async #assertFreshAuthority(
    input: {
      readonly runId: string;
      readonly repositoryId: string;
      readonly repositoryOwner: string;
      readonly repositoryName: string;
      readonly subjectType: SubjectType;
      readonly subjectNumber: number;
    },
    root: string,
    capturedAuthority?: PublicationAuthorityObservation,
  ): Promise<void> {
    const expected = this.#repository.getRunTargetAuthority(input.runId);
    const authority = expected ?? capturedAuthority;
    if (authority !== null && authority !== undefined) {
      if (
        authority.repositoryId !== input.repositoryId ||
        (expected !== null && expected.subjectType !== input.subjectType) ||
        authority.subjectNumber !== input.subjectNumber
      ) {
        throw new Error("run_status_authority_changed");
      }
      const observedIssue =
        input.subjectType === "issue"
          ? await observeGitHubIssue(this.#api, {
              installationId: authority.installationId,
              repositoryId: authority.repositoryId,
              subjectNumber: authority.subjectNumber,
              policyHash: authority.policyHash,
              configurationHash: authority.configurationHash,
              appSlug: this.#appSlug,
            })
          : null;
      const observation =
        observedIssue?.observation ??
        (
          await observeGitHubPullRequest(this.#api, {
            installationId: authority.installationId,
            repositoryId: authority.repositoryId,
            subjectNumber: authority.subjectNumber,
            policyHash: authority.policyHash,
            configurationHash: authority.configurationHash,
          })
        ).observation;
      if (
        !observation.targetEligible ||
        observation.baseSha !== authority.baseSha ||
        observation.headSha !== authority.headSha ||
        observation.mergeBaseSha !== authority.mergeBaseSha ||
        (observedIssue !== null
          ? !matchesObservedIssueRevision(observedIssue, authority.targetRevisionDigest)
          : observation.targetRevisionDigest !== authority.targetRevisionDigest)
      ) {
        throw new Error("run_status_revision_changed");
      }
      return;
    }
    const repository = await this.#assertRepositoryIdentity(input);
    if (
      object(repository.owner).login !== input.repositoryOwner ||
      repository.name !== input.repositoryName ||
      repository.archived === true ||
      repository.disabled === true
    ) {
      throw new Error("run_status_authority_changed");
    }
    const target = object(
      await this.#api.request(
        "GET",
        `${root}/${input.subjectType === "pull_request" ? "pulls" : "issues"}/${String(input.subjectNumber)}`,
      ),
    );
    if (
      target.number !== input.subjectNumber ||
      target.state !== "open" ||
      (input.subjectType === "pull_request" && target.draft === true)
    ) {
      throw new Error("run_status_target_ineligible");
    }
  }
}
