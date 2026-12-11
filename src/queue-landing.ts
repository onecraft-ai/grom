import type { KeyLike } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  execFileAsync,
  gitArguments,
  gitEnvironment,
  gitFailure,
  withTemporaryGitCredentials,
} from "./git-process.js";
import { GitHubInstallationTokenProvider } from "./github-app.js";
import {
  evaluateQueueCiGate,
  type QueueCiGateResult,
  type QueueCiObservation,
} from "./queue-ci-gate.js";
import type { QueueRefPublisher } from "./queue-ephemeral-ref.js";
import { isQueueGitOid } from "./queue-git-mirror.js";
import {
  object,
  observeApprovals,
  observeBranchPolicy,
  observeLinearHistory,
  observeQueueCommitChecks,
  observeWriteApprovalOnHead,
  parsePull,
  queueLandingChecks,
  read,
  sha,
  string,
} from "./queue-github-observations.js";
import type { QueueGitHubPoller } from "./queue-github-poller.js";
import type { QueueReadinessInput } from "./queue-policy.js";
import { type QueueBatchState, shadowQueueAttemptKind } from "./queue-state-machine.js";
import { queueWorkflowIsolatedPath } from "./queue-workflow-landing.js";
import {
  type QueueBatchComposition,
  type QueueOutboxRecord,
  type QueueOutboxResolution,
  type QueueRepository,
  queueLandingIntentId,
  queueOutboxKinds,
  queueOutboxStatuses,
} from "./storage/queue-repository.js";
import { GROM_VERSION } from "./version.js";

const githubApi = "https://api.github.com";
export const queueLandingReceiptGraceMs = 60_000;
const zeroOid = "0".repeat(40);
const ephemeralRefPrefix = "refs/heads/grom-queue/";

// Landing and ephemeral refs need nothing beyond writing refs of the one opted-in repository.
// Live re-verification reads go through the separate read-only Queue poller token.
const queueLandingTokenPermissions = { metadata: "read", contents: "write" } as const;

// GitHub refuses ref updates that bring in `.github/workflows/` changes without the `workflows`
// permission. Only an isolated workflow landing holds this token, for its one ref update.
const queueWorkflowLandingTokenPermissions = {
  metadata: "read",
  contents: "write",
  workflows: "write",
} as const;

function sameGrants(
  granted: Readonly<Record<string, string>>,
  expected: Readonly<Record<string, string>>,
): boolean {
  return (
    JSON.stringify(Object.entries(granted).sort()) ===
    JSON.stringify(Object.entries(expected).sort())
  );
}

export class QueueLandingTokenRejected extends Error {
  constructor() {
    super("GitHub did not grant the exact narrowed Queue landing token");
    this.name = "QueueLandingTokenRejected";
  }
}

interface QueueLandingTokenOptions {
  readonly appId: string;
  readonly installationId: string;
  readonly privateKey: KeyLike;
  readonly repositoryId: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly nowMs?: () => number;
}

export class QueueLandingTokenProvider {
  readonly #provider: GitHubInstallationTokenProvider;

  constructor(options: QueueLandingTokenOptions) {
    this.#provider = new GitHubInstallationTokenProvider({
      repositoryIds: [options.repositoryId],
      permissions: queueLandingTokenPermissions,
      appId: options.appId,
      installationId: options.installationId,
      privateKey: options.privateKey,
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      ...(options.nowMs === undefined ? {} : { nowMs: options.nowMs }),
    });
  }

  // GitHub may grant less than requested; anything other than the exact narrowed set fails closed.
  async token(): Promise<string> {
    const { token, permissions } = await this.#provider.getToken();
    if (!sameGrants(permissions, queueLandingTokenPermissions)) {
      throw new QueueLandingTokenRejected();
    }
    return token;
  }
}

export class QueueWorkflowLandingTokenRejected extends Error {
  constructor() {
    super("GitHub did not grant the exact Queue workflow landing token");
    this.name = "QueueWorkflowLandingTokenRejected";
  }
}

export class QueueWorkflowLandingTokenProvider {
  readonly #options: QueueLandingTokenOptions;

  constructor(options: QueueLandingTokenOptions) {
    this.#options = options;
  }

  // Minted for one landing and never cached, so the workflow grant outlives no ref update. GitHub
  // may grant less than requested; anything other than the exact set fails closed.
  async token(): Promise<string> {
    const options = this.#options;
    const { token, permissions } = await new GitHubInstallationTokenProvider({
      repositoryIds: [options.repositoryId],
      permissions: queueWorkflowLandingTokenPermissions,
      appId: options.appId,
      installationId: options.installationId,
      privateKey: options.privateKey,
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      ...(options.nowMs === undefined ? {} : { nowMs: options.nowMs }),
    }).getToken();
    if (!sameGrants(permissions, queueWorkflowLandingTokenPermissions)) {
      throw new QueueWorkflowLandingTokenRejected();
    }
    return token;
  }
}

export interface QueueRefUpdate {
  readonly ref: string;
  // Compare-and-swap: GitHub applies the update only while the ref still points here.
  readonly beforeOid: string;
  readonly afterOid: string;
  readonly force: boolean;
}

// `refused` means GitHub answered that nothing was applied. A thrown error leaves the outcome
// unknown, and the caller must reconcile against the live ref.
export type QueueRefUpdateResult = { readonly status: "updated" } | { readonly status: "refused" };

export interface QueueRefReader {
  // The object ID a fully qualified ref points at, or null when the ref does not exist.
  readRef(ref: string): Promise<string | null>;
}

export interface QueueRefTransport extends QueueRefReader {
  updateRef(update: QueueRefUpdate): Promise<QueueRefUpdateResult>;
}

// Live ref reads go through the read-only Queue poller, never the landing token, so evidence for
// reconciliation stays readable even after the write permission is revoked.
export function createGitHubQueueRefReader(
  api: Pick<QueueGitHubPoller, "get">,
  root: string,
): QueueRefReader {
  return {
    async readRef(ref) {
      assertRefName(ref);
      // Every queue ref is a branch. The branch endpoint honors conditional requests, while the
      // Git refs endpoint would stretch the poll interval through `X-Poll-Interval`.
      const branch = ref.slice("refs/heads/".length);
      const response = await api.get(`${root}/branches/${encodeURIComponent(branch)}`);
      if (response.status === 404) return null;
      if (response.status !== 200 && !(response.status === 304 && response.body !== null)) {
        throw new Error(`GitHub ref read failed with HTTP ${response.status}`);
      }
      const body = object(response.body);
      if (string(body.name) !== branch) throw new Error("GitHub returned a different ref");
      return sha(object(body.commit).sha);
    },
  };
}

const updateRefsMutation = `mutation GromQueueUpdateRefs($input: UpdateRefsInput!) {
  updateRefs(input: $input) { clientMutationId }
}`;

function isQueueTargetBranch(branch: string): boolean {
  return (
    /^[A-Za-z0-9._/-]+$/u.test(branch) &&
    !branch.startsWith("-") &&
    !branch.startsWith("/") &&
    !branch.endsWith("/") &&
    !branch.endsWith(".lock") &&
    !branch.includes("..") &&
    !branch.includes("//") &&
    !branch.startsWith("refs/") &&
    !`refs/heads/${branch}/`.startsWith(ephemeralRefPrefix)
  );
}

function assertRefName(ref: string): void {
  if (
    !ref.startsWith("refs/heads/") ||
    !ref.isWellFormed() ||
    /[\s~^:?*[\\]|\p{Cc}/u.test(ref) ||
    ref.includes("..") ||
    ref.endsWith("/") ||
    ref.split("/").some((segment) => segment.length === 0)
  ) {
    throw new Error("Invalid queue ref name");
  }
}

function assertEphemeralRef(ref: string): void {
  assertRefName(ref);
  if (!ref.startsWith(ephemeralRefPrefix)) {
    throw new Error("Queue ephemeral refs must stay inside the grom-queue namespace");
  }
}

function isOidOrZero(value: string): boolean {
  return value === zeroOid || isQueueGitOid(value);
}

function assertRefUpdate(update: QueueRefUpdate): void {
  assertRefName(update.ref);
  if (
    !isOidOrZero(update.beforeOid) ||
    !isOidOrZero(update.afterOid) ||
    update.beforeOid === update.afterOid
  ) {
    throw new Error("Invalid queue ref update");
  }
}

function assertRepositoryIdentity(owner: string, name: string): void {
  if (
    !/^[a-z\d][a-z\d-]*$/iu.test(owner) ||
    !/^[\w.-]+$/u.test(name) ||
    name === "." ||
    name === ".."
  ) {
    throw new Error("Invalid queue landing repository identity");
  }
}

// GraphQL `updateRefs` can only point refs at objects GitHub already has. It suits landings of
// commits that already reached GitHub; locally built commits need `createGitQueueRefPush`.
export class GitHubQueueRefTransport implements QueueRefTransport {
  readonly #tokens: Pick<QueueLandingTokenProvider, "token">;
  readonly #reader: QueueRefReader;
  readonly #fetch: typeof globalThis.fetch;
  readonly #repositoryNodeId: string;

  constructor(options: {
    readonly tokens: Pick<QueueLandingTokenProvider, "token">;
    // Read-only live ref reads; see `createGitHubQueueRefReader`.
    readonly reader: QueueRefReader;
    readonly owner: string;
    readonly name: string;
    // The GraphQL node ID of the same repository the landing token is scoped to.
    readonly repositoryNodeId: string;
    readonly fetch?: typeof globalThis.fetch;
  }) {
    assertRepositoryIdentity(options.owner, options.name);
    if (!/^[\w=-]+$/u.test(options.repositoryNodeId)) {
      throw new Error("Invalid queue landing repository identity");
    }
    this.#tokens = options.tokens;
    this.#reader = options.reader;
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#repositoryNodeId = options.repositoryNodeId;
  }

  async #request(path: string, init: { method: string; body?: string }): Promise<Response> {
    const token = await this.#tokens.token();
    return this.#fetch(new URL(path, githubApi), {
      method: init.method,
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "user-agent": `grom/${GROM_VERSION}`,
        "x-github-api-version": "2022-11-28",
        ...(init.body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(init.body === undefined ? {} : { body: init.body }),
    });
  }

  async updateRef(update: QueueRefUpdate): Promise<QueueRefUpdateResult> {
    assertRefUpdate(update);
    const response = await this.#request("/graphql", {
      method: "POST",
      body: JSON.stringify({
        query: updateRefsMutation,
        variables: {
          input: {
            repositoryId: this.#repositoryNodeId,
            refUpdates: [
              {
                name: update.ref,
                beforeOid: update.beforeOid,
                afterOid: update.afterOid,
                force: update.force,
              },
            ],
          },
        },
      }),
    });
    // A timeout or server error may follow a processed request.
    if (response.status === 408 || response.status >= 500) {
      throw new Error(`GitHub ref update outcome is unknown after HTTP ${response.status}`);
    }
    if (!response.ok) return { status: "refused" };
    let body: unknown;
    try {
      body = await response.json();
    } catch (error) {
      throw new Error("GitHub ref update outcome is unknown", { cause: error });
    }
    const value = body !== null && typeof body === "object" ? body : null;
    const errors: unknown = value === null ? undefined : Reflect.get(value, "errors");
    if (Array.isArray(errors) && errors.length > 0) {
      const transient = errors.some((entry) => {
        const message =
          entry !== null && typeof entry === "object" ? Reflect.get(entry, "message") : undefined;
        return (
          typeof message === "string" &&
          /timed out|timeout|something went wrong|internal|unavailable/iu.test(message)
        );
      });
      if (transient) throw new Error("GitHub ref update outcome is unknown");
      return { status: "refused" };
    }
    const data: unknown = value === null ? null : Reflect.get(value, "data");
    const result: unknown =
      data !== null && typeof data === "object" ? Reflect.get(data, "updateRefs") : null;
    if (result !== null && typeof result === "object") return { status: "updated" };
    throw new Error("GitHub ref update outcome is unknown");
  }

  readRef(ref: string): Promise<string | null> {
    return this.#reader.readRef(ref);
  }
}

// Pushes one ref update, uploading any objects GitHub does not have yet.
export type QueueRefPush = (update: QueueRefUpdate) => Promise<QueueRefUpdateResult>;

// Classifies `git push --porcelain` output for one ref. Null means the outcome is unknown.
export function queueRefPushOutcome(stdout: string, ref: string): QueueRefUpdateResult | null {
  for (const line of stdout.split("\n")) {
    const [flag, spec, summary = ""] = line.split("\t");
    if (spec === undefined || !spec.endsWith(`:${ref}`)) continue;
    // A remote that failed to report status may still have applied the update.
    if (flag === "!") {
      return /^\[(?:remote )?rejected\]/u.test(summary) ? { status: "refused" } : null;
    }
    return [" ", "+", "-", "*", "="].includes(flag ?? "") ? { status: "updated" } : null;
  }
  return null;
}

// A compare-and-swap `git push --force-with-lease` from the local mirror that built the commit.
// The landing token reaches git only through a temporary credential helper file, and the lease
// makes the receiving side apply the update only while the ref still points at `beforeOid`.
export function createGitQueueRefPush(options: {
  // The bare mirror that holds the locally built objects.
  readonly repositoryPath: string;
  readonly credentialDirectory: string;
  readonly owner: string;
  readonly name: string;
  readonly tokens: Pick<QueueLandingTokenProvider, "token">;
  // Defaults to the GitHub repository; tests substitute a local bare repository path.
  readonly remote?: string;
  readonly timeoutMs?: number;
}): QueueRefPush {
  assertRepositoryIdentity(options.owner, options.name);
  const remote = options.remote ?? `https://github.com/${options.owner}/${options.name}.git`;
  if (remote.startsWith("-") || remote.includes("\0")) throw new Error("Invalid queue remote");
  const run = async (args: readonly string[], home: string) =>
    execFileAsync("git", gitArguments(options.repositoryPath, args), {
      encoding: "utf8",
      maxBuffer: 1024 * 1024,
      timeout: options.timeoutMs ?? 120_000,
      env: {
        ...gitEnvironment(home),
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_ATTR_NOSYSTEM: "1",
        GIT_NO_REPLACE_OBJECTS: "1",
        GIT_ALLOW_PROTOCOL: "https:file",
      },
    });
  return async (update) => {
    assertRefUpdate(update);
    const { ref, beforeOid, afterOid } = update;
    await mkdir(options.credentialDirectory, { mode: 0o700, recursive: true });
    const scratch = await mkdtemp(join(options.credentialDirectory, "push-"));
    try {
      // A lease alone would allow a forced update, so a non-forced update must be a
      // fast-forward. Without local proof nothing is pushed, which is a refusal.
      if (!update.force && beforeOid !== zeroOid && afterOid !== zeroOid) {
        const ancestry = ["merge-base", "--is-ancestor", beforeOid, afterOid];
        const fastForward = await run(ancestry, scratch).then(
          () => true,
          () => false,
        );
        if (!fastForward) return { status: "refused" };
      }
      const token = await options.tokens.token();
      return await withTemporaryGitCredentials(
        { root: scratch, owner: options.owner, name: options.name, token },
        async (credentialArguments) => {
          const args = [
            ...credentialArguments,
            "push",
            "--porcelain",
            "--no-verify",
            "--recurse-submodules=no",
            `--force-with-lease=${ref}:${beforeOid === zeroOid ? "" : beforeOid}`,
            "--",
            remote,
            afterOid === zeroOid ? `:${ref}` : `${afterOid}:${ref}`,
          ];
          let stdout: unknown;
          let failure: unknown;
          try {
            ({ stdout } = await run(args, scratch));
          } catch (error) {
            failure = error;
            stdout = (error as { stdout?: unknown }).stdout;
          }
          const outcome = typeof stdout === "string" ? queueRefPushOutcome(stdout, ref) : null;
          if (outcome !== null && (failure === undefined || outcome.status === "refused")) {
            return outcome;
          }
          throw new Error("Queue ref push outcome is unknown", {
            cause: failure === undefined ? undefined : gitFailure(args, failure),
          });
        },
      );
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  };
}

// Ephemeral `refs/heads/grom-queue/*` refs for canary and active speculative CI. Creation never
// replaces an existing ref, and deletion only removes a ref that still points at the expected SHA.
// Candidates are built locally by `QueueGitMirror`, so creation pushes their objects when a push
// transport is given; GraphQL `updateRefs` alone cannot upload them.
export class QueueEphemeralRefPublisher implements QueueRefPublisher {
  constructor(
    private readonly transport: QueueRefTransport,
    private readonly options: { readonly push?: QueueRefPush } = {},
  ) {}

  async create(ref: string, candidateSha: string): Promise<void> {
    assertEphemeralRef(ref);
    if (!isQueueGitOid(candidateSha)) throw new Error("Invalid queue ephemeral ref candidate");
    const update: QueueRefUpdate = {
      ref,
      beforeOid: zeroOid,
      afterOid: candidateSha,
      force: false,
    };
    const { push } = this.options;
    const result = await (push === undefined ? this.transport.updateRef(update) : push(update));
    if (result.status === "updated") return;
    if ((await this.transport.readRef(ref)) === candidateSha) return;
    throw new Error("GitHub refused to create the queue ephemeral ref");
  }

  async delete(ref: string, expectedSha: string): Promise<void> {
    assertEphemeralRef(ref);
    if (!isQueueGitOid(expectedSha)) throw new Error("Invalid queue ephemeral ref expectation");
    const current = await this.transport.readRef(ref);
    if (current === null) return;
    if (current !== expectedSha) throw new Error("Queue ephemeral ref changed");
    // Deletion is not a fast-forward; `beforeOid` keeps it a compare-and-swap.
    const result = await this.transport.updateRef({
      ref,
      beforeOid: expectedSha,
      afterOid: zeroOid,
      force: true,
    });
    if (result.status === "updated") return;
    if ((await this.transport.readRef(ref)) === null) return;
    throw new Error("GitHub refused to delete the queue ephemeral ref");
  }
}

export interface QueueLandingTargetState {
  readonly tipSha: string | null;
  readonly unsupportedRule: string | null;
  // Null when the branch's history policy is unreadable.
  readonly linearHistoryRequired: boolean | null;
  readonly mergeMethods: { readonly merge: boolean; readonly rebase: boolean };
  readonly requiredChecks: QueueReadinessInput["requiredChecks"];
  readonly strictMergeability?: boolean;
}

export interface QueueLandingMemberState {
  readonly open: boolean;
  readonly draft: boolean;
  readonly headSha: string;
  readonly baseRef: string;
  readonly mergeable: boolean | null;
  readonly mergeableState: string | null;
  // The branch's review requirement, bound to the exact current head; null when unreadable.
  readonly approvalsSatisfied: boolean | null;
  // A human collaborator with write, maintain, or admin permission approved the exact current
  // head in their latest non-dismissed review, whatever the branch's required review count;
  // null when unreadable. A label-only opt-in therefore never lands on its own.
  readonly writeApprovalOnHead: boolean | null;
}

// Live GitHub reads used for re-verification immediately before a landing mutation.
export interface QueueLandingObserver {
  target(branch: string): Promise<QueueLandingTargetState>;
  member(prNumber: number): Promise<QueueLandingMemberState>;
  checks(oid: string): Promise<QueueCiObservation>;
  // Whether `ancestor` is reachable from `descendant`; null when GitHub cannot tell.
  contains(descendant: string, ancestor: string): Promise<boolean | null>;
  // Whether base..head is a verified linear chain; null when the evidence is incomplete.
  linearHistory(base: string, head: string): Promise<boolean | null>;
}

export function createGitHubQueueLandingObserver(
  api: QueueGitHubPoller,
  root: string,
): QueueLandingObserver {
  const policyOf = async (branch: string) => {
    const observed = await observeBranchPolicy(api, root, branch);
    return observed.complete ? observed.policy : null;
  };
  return {
    async target(branch) {
      const encoded = encodeURIComponent(branch);
      const tipSha = await read(api, `${root}/branches/${encoded}`, (body) =>
        sha(object(object(body).commit).sha),
      );
      const policy = await policyOf(branch);
      const repositoryMethods = await read(api, root, (body) => {
        const { allow_merge_commit: merge, allow_rebase_merge: rebase } = object(body);
        // GitHub may omit repository merge settings without administration access.
        if (
          (merge !== undefined && typeof merge !== "boolean") ||
          (rebase !== undefined && typeof rebase !== "boolean")
        ) {
          throw new Error("Invalid Queue GitHub merge methods");
        }
        return { merge: merge !== false, rebase: rebase !== false };
      });
      return {
        tipSha,
        unsupportedRule: policy?.unsupportedRule ?? null,
        // Classic protection hides its linear-history flag from the queue's read token.
        linearHistoryRequired:
          policy === null || policy.legacyProtection ? null : policy.linearHistoryRequired,
        mergeMethods: {
          merge: repositoryMethods.merge && policy?.mergeMethods.merge === true,
          rebase: repositoryMethods.rebase && policy?.mergeMethods.rebase === true,
        },
        requiredChecks: policy?.requiredChecks ?? null,
        strictMergeability:
          policy === null ||
          policy.legacyProtection ||
          policy.advancedReviews ||
          policy.strictRequiredChecks,
      };
    },
    async member(prNumber) {
      const pull = await read(api, `${root}/pulls/${prNumber}`, parsePull);
      const approvals = await observeApprovals(api, root, pull, await policyOf(pull.baseRef));
      return {
        open: pull.open,
        draft: pull.draft,
        headSha: pull.headSha,
        baseRef: pull.baseRef,
        mergeable: pull.mergeable,
        mergeableState: pull.mergeableState,
        approvalsSatisfied: approvals.complete ? approvals.satisfied : null,
        writeApprovalOnHead: pull.open ? await observeWriteApprovalOnHead(api, root, pull) : false,
      };
    },
    async checks(oid) {
      const observed = await observeQueueCommitChecks(api, root, oid);
      return {
        sha: oid,
        complete: observed.checksComplete,
        checks: queueLandingChecks(observed.gateChecks, observed.statusChecks),
      };
    },
    async contains(descendant, ancestor) {
      const status = await read(api, `${root}/compare/${ancestor}...${descendant}`, (body) =>
        string(object(body).status),
      );
      if (status === "ahead" || status === "identical") return true;
      if (status === "behind" || status === "diverged") return false;
      return null;
    },
    linearHistory: (base, head) => observeLinearHistory(api, root, base, head),
  };
}

export const queueLandingModes = { fastPath: "fast_path", speculative: "speculative" } as const;

export type QueueLandingMode = (typeof queueLandingModes)[keyof typeof queueLandingModes];

export interface QueueLandingMember {
  readonly prNumber: number;
  readonly headSha: string;
}

export interface QueueLandingRequest {
  readonly batchId: string;
  readonly targetBranch: string;
  // The target tip the candidate was built on and tested against.
  readonly baseSha: string;
  // The tested batch commit, or the single member's head on the fast path.
  readonly candidateSha: string;
  readonly mode: QueueLandingMode;
  readonly members: readonly QueueLandingMember[];
  // Set by the planner for a fast-path landing of a workflow change kept out of speculation.
  readonly path?: typeof queueWorkflowIsolatedPath;
}

export type QueueLandingOutcome =
  | {
      readonly status: "landed";
      readonly intentId: string;
      readonly landedSha: string;
      // Read back from the outbox payload, so a reconciled landing names its path too.
      readonly path?: typeof queueWorkflowIsolatedPath;
    }
  | { readonly status: "receipt_pending"; readonly intentId: string }
  // The target moved outside this landing. No member is blamed; members return to the queue.
  | {
      readonly status: "preempted_by_external_merge";
      readonly intentId: string | null;
      readonly observedSha: string | null;
    }
  | { readonly status: "rejected"; readonly intentId: string }
  | { readonly status: "not_applied"; readonly intentId: string }
  | {
      readonly status: "blocked";
      readonly reason:
        | "linear_history"
        | "merge_method"
        | "missing_approval"
        | "workflow_permission_required"
        | "merge_conflict"
        | "github_merge_blocked";
    }
  | {
      readonly status: "blocked";
      readonly reason: "unsupported_ruleset_rule";
      readonly ruleType: string;
    }
  | {
      readonly status: "superseded";
      readonly reason:
        | "member_head_changed"
        | "member_withdrawn"
        | "base_retargeted"
        | "not_opted_in";
    }
  | {
      readonly status: "not_ready";
      readonly reason:
        | "landing_authority_unavailable"
        | "changed_paths_unreadable"
        | "merge_policy_unreadable"
        | "approvals_unreadable"
        | "candidate_not_fast_forward"
        | "ancestry_unreadable"
        | "mergeability_pending"
        // The workflow landing token could not be minted with exactly its grants.
        | "workflow_permission_unavailable";
    }
  | {
      readonly status: "checks_unsatisfied";
      readonly gate: Exclude<QueueCiGateResult, { readonly status: "passed" }>;
    }
  | { readonly status: "reconciliation_required"; readonly intentIds: readonly string[] }
  // Another landing or reconciliation of the same target is running in this process.
  | { readonly status: "in_flight"; readonly targetRef: string }
  // A speculative candidate that is not the exact recorded batch commit is never landed.
  | { readonly status: "invalid_candidate"; readonly reason: "batch_unknown" | "batch_mismatch" };

export type QueueFastPathSelection =
  | { readonly eligible: true; readonly candidateSha: string }
  | {
      readonly eligible: false;
      readonly reason:
        | "batch_size"
        | "base_moved"
        | "member_head_changed"
        | "behind_base"
        | "ancestry_unreadable"
        | "merge_conflict"
        | "mergeability_pending"
        | Exclude<QueueCiGateResult, { status: "passed" }>["reason"];
    };

type QueueLandingLedger = Pick<
  QueueRepository,
  | "recordOutboxIntent"
  | "getOutboxIntent"
  | "listUnresolvedOutbox"
  | "markOutboxReceiptPending"
  | "resolveOutbox"
  | "getBatch"
>;

// Batch states in which a built speculative commit may still be landed.
const landableBatchStates: ReadonlySet<QueueBatchState> = new Set<QueueBatchState>([
  "built",
  "testing",
  "passed",
  "landing",
  "receipt_pending",
]);

// Verifies against the immutable ledger record that the candidate is exactly the commit built
// for this batch: the same repository, target, base, and ordered member heads.
function batchBinding(
  repositoryId: string,
  request: QueueLandingRequest,
  composition: QueueBatchComposition | undefined,
): QueueLandingOutcome | null {
  if (composition === undefined) return { status: "invalid_candidate", reason: "batch_unknown" };
  const { batch, members } = composition;
  const bound =
    batch.id === request.batchId &&
    batch.repositoryId === repositoryId &&
    batch.targetRef === request.targetBranch &&
    !batch.simulated &&
    batch.attemptKind !== shadowQueueAttemptKind &&
    landableBatchStates.has(batch.state) &&
    batch.baseSha === request.baseSha &&
    batch.batchSha === request.candidateSha &&
    members.length === request.members.length &&
    members.every(
      (member, index) =>
        member.prNumber === request.members[index]?.prNumber &&
        member.headSha === request.members[index]?.headSha,
    );
  return bound ? null : { status: "invalid_candidate", reason: "batch_mismatch" };
}

// Landings and reconciliations of one target branch never overlap within this process, across
// every lander instance.
const inFlightTargets = new Set<string>();

export interface QueueLanderOptions {
  readonly repositoryId: string;
  readonly ledger: QueueLandingLedger;
  readonly transport: QueueRefTransport;
  readonly observer: QueueLandingObserver;
  readonly verifyAuthority: (request: QueueLandingRequest) => Promise<
    | "verified"
    // Verified as an isolated workflow landing; see `queueLandingWriteAuthority`.
    | "verified_workflow_isolated"
    | "not_opted_in"
    | "landing_authority_unavailable"
    | "workflow_permission_required"
    | "changed_paths_unreadable"
  >;
  // Mints a fresh workflow landing token and returns a writer for exactly one ref update.
  readonly openWorkflowLanding?: () => Promise<Pick<QueueRefTransport, "updateRef">>;
  readonly now?: () => number;
}

function targetRefOf(branch: string): string {
  if (!isQueueTargetBranch(branch)) throw new Error("Invalid queue landing target branch");
  return `refs/heads/${branch}`;
}

function assertLandingRequest(request: QueueLandingRequest): string {
  const targetRef = targetRefOf(request.targetBranch);
  const prNumbers = new Set(request.members.map(({ prNumber }) => prNumber));
  if (
    request.batchId.length === 0 ||
    !isQueueGitOid(request.baseSha) ||
    !isQueueGitOid(request.candidateSha) ||
    request.baseSha === request.candidateSha ||
    request.members.length === 0 ||
    prNumbers.size !== request.members.length ||
    request.members.some(
      ({ prNumber, headSha }) =>
        !Number.isSafeInteger(prNumber) || prNumber < 1 || !isQueueGitOid(headSha),
    ) ||
    !Object.values<string>(queueLandingModes).includes(request.mode) ||
    (request.path !== undefined &&
      (request.path !== queueWorkflowIsolatedPath || request.mode !== queueLandingModes.fastPath))
  ) {
    throw new Error("Invalid queue landing request");
  }
  if (
    request.mode === queueLandingModes.fastPath &&
    (request.members.length !== 1 || request.members[0]?.headSha !== request.candidateSha)
  ) {
    throw new Error("The queue fast path lands exactly one member at its own head");
  }
  return targetRef;
}

// Active-mode landing. Every mutation follows the same order: live re-verification, a durable
// outbox intent, one compare-and-swap ref update, then an evidence-backed resolution.
export class QueueLander {
  readonly #repositoryId: string;
  readonly #ledger: QueueLandingLedger;
  readonly #transport: QueueRefTransport;
  readonly #observer: QueueLandingObserver;
  readonly #verifyAuthority: QueueLanderOptions["verifyAuthority"];
  readonly #openWorkflowLanding: QueueLanderOptions["openWorkflowLanding"];
  readonly #now: () => number;

  constructor(options: QueueLanderOptions) {
    this.#repositoryId = options.repositoryId;
    this.#ledger = options.ledger;
    this.#transport = options.transport;
    this.#observer = options.observer;
    this.#verifyAuthority = options.verifyAuthority;
    this.#openWorkflowLanding = options.openWorkflowLanding;
    this.#now = options.now ?? Date.now;
  }

  // A single eligible pull request already green on the current base lands at its own head,
  // without a redundant speculative CI run on a synthetic batch commit.
  async selectFastPath(input: {
    readonly targetBranch: string;
    readonly baseSha: string;
    readonly members: readonly QueueLandingMember[];
  }): Promise<QueueFastPathSelection> {
    const [member, ...rest] = input.members;
    if (member === undefined || rest.length > 0) return { eligible: false, reason: "batch_size" };
    targetRefOf(input.targetBranch);
    const target = await this.#observer.target(input.targetBranch);
    if (target.tipSha !== input.baseSha) return { eligible: false, reason: "base_moved" };
    const live = await this.#observer.member(member.prNumber);
    if (live.headSha !== member.headSha) {
      return { eligible: false, reason: "member_head_changed" };
    }
    if (live.mergeable !== true || live.mergeableState === "blocked") {
      return {
        eligible: false,
        reason:
          live.mergeable === false || live.mergeableState === "dirty"
            ? "merge_conflict"
            : "mergeability_pending",
      };
    }
    const current = await this.#contains(member.headSha, input.baseSha);
    if (current !== true) {
      return { eligible: false, reason: current === false ? "behind_base" : "ancestry_unreadable" };
    }
    const gate = await this.#gate(member.headSha, target.requiredChecks);
    if (gate.status !== "passed") return { eligible: false, reason: gate.reason };
    return { eligible: true, candidateSha: member.headSha };
  }

  async land(request: QueueLandingRequest): Promise<QueueLandingOutcome> {
    const targetRef = assertLandingRequest(request);
    const outcome = await this.#exclusive(targetRef, () => this.#land(request, targetRef));
    return outcome ?? { status: "in_flight", targetRef };
  }

  async #exclusive<T>(targetRef: string, run: () => Promise<T>): Promise<T | null> {
    const key = JSON.stringify([this.#repositoryId, targetRef]);
    if (inFlightTargets.has(key)) return null;
    inFlightTargets.add(key);
    try {
      return await run();
    } finally {
      inFlightTargets.delete(key);
    }
  }

  async #land(request: QueueLandingRequest, targetRef: string): Promise<QueueLandingOutcome> {
    const plan = {
      id: queueLandingIntentId(this.#repositoryId, request.batchId),
      repositoryId: this.#repositoryId,
      batchId: request.batchId,
      kind: queueOutboxKinds.landRef,
      targetRef,
      expectedOldSha: request.baseSha,
      newSha: request.candidateSha,
      payloadJson: JSON.stringify({
        mode: request.mode,
        ...(request.path === undefined ? {} : { path: request.path }),
        members: request.members.map(({ prNumber, headSha }) => ({ prNumber, headSha })),
      }),
    };
    // A retry of an already recorded landing reports that landing instead of re-verifying it:
    // after success the target has moved, which would otherwise read as an external merge.
    const existing = this.#ledger.getOutboxIntent(this.#repositoryId, plan.id);
    if (existing !== undefined) {
      if (
        existing.repositoryId !== plan.repositoryId ||
        existing.batchId !== plan.batchId ||
        existing.kind !== plan.kind ||
        existing.targetRef !== plan.targetRef ||
        existing.expectedOldSha !== plan.expectedOldSha ||
        existing.newSha !== plan.newSha ||
        existing.payloadJson !== plan.payloadJson
      ) {
        throw new Error(`queue outbox intent ${plan.id} was recorded with a different plan`);
      }
      return existing.resolvedAtMs === null ? this.#settle(existing) : outcomeOf(existing);
    }
    const unresolved = this.#ledger
      .listUnresolvedOutbox(this.#repositoryId)
      .filter((intent) => intent.targetRef === targetRef);
    if (unresolved.length > 0) {
      return { status: "reconciliation_required", intentIds: unresolved.map(({ id }) => id) };
    }
    const refusal = await this.#verify(request);
    if (refusal !== null) return refusal;
    const authority = await this.#verifyAuthority(request);
    if (authority === "not_opted_in") return { status: "superseded", reason: authority };
    const isolated = request.path === queueWorkflowIsolatedPath;
    // A workflow change that was not planned as an isolated landing never gets the workflow write.
    if (
      authority === "workflow_permission_required" ||
      (authority === "verified_workflow_isolated" && !isolated)
    ) {
      return { status: "blocked", reason: "workflow_permission_required" };
    }
    if (authority === "verified" && isolated) {
      return { status: "not_ready", reason: "landing_authority_unavailable" };
    }
    if (authority !== "verified" && authority !== "verified_workflow_isolated") {
      return { status: "not_ready", reason: authority };
    }
    let writer: Pick<QueueRefTransport, "updateRef"> = this.#transport;
    if (authority === "verified_workflow_isolated") {
      // The token is minted before the intent, so a refused or narrower grant records nothing.
      try {
        if (this.#openWorkflowLanding === undefined) throw new QueueWorkflowLandingTokenRejected();
        writer = await this.#openWorkflowLanding();
      } catch {
        return { status: "not_ready", reason: "workflow_permission_unavailable" };
      }
    }

    const recorded = this.#ledger.recordOutboxIntent({ ...plan, createdAtMs: this.#now() });
    const intent = recorded.record;
    if (recorded.status === "duplicate") {
      // This batch already has a recorded landing: report it instead of mutating twice.
      return intent.resolvedAtMs === null ? this.#settle(intent) : outcomeOf(intent);
    }

    let result: QueueRefUpdateResult;
    try {
      result = await writer.updateRef({
        ref: targetRef,
        beforeOid: request.baseSha,
        afterOid: request.candidateSha,
        force: false,
      });
    } catch {
      return this.#receiptPending(intent);
    }
    if (result.status === "updated") {
      return this.#resolve(intent, queueOutboxStatuses.landed, request.candidateSha);
    }
    return this.#settle(intent, "refused");
  }

  // Resolves intents left by a crash or a lost response. New batches may be assembled only when
  // `ready` is true, so no landing ever runs on top of an unknown target state.
  async reconcile(): Promise<{
    readonly ready: boolean;
    readonly outcomes: readonly QueueLandingOutcome[];
  }> {
    const outcomes: QueueLandingOutcome[] = [];
    for (const intent of this.#ledger.listUnresolvedOutbox(this.#repositoryId)) {
      // A landing still in flight owns its intent: settling it now could read the target before
      // the compare-and-swap reaches GitHub and wrongly record it as not applied.
      const settled = await this.#exclusive(intent.targetRef, async () => {
        const current = this.#ledger.getOutboxIntent(this.#repositoryId, intent.id);
        if (current === undefined || current.resolvedAtMs !== null) return null;
        return this.#settle(current);
      });
      if (settled === null) {
        const current = this.#ledger.getOutboxIntent(this.#repositoryId, intent.id);
        outcomes.push(
          current !== undefined && current.resolvedAtMs !== null
            ? outcomeOf(current)
            : { status: "in_flight", targetRef: intent.targetRef },
        );
      } else {
        outcomes.push(settled);
      }
    }
    const ready = outcomes.every(
      ({ status }) => status !== "receipt_pending" && status !== "in_flight",
    );
    return { ready, outcomes };
  }

  async #verify(request: QueueLandingRequest): Promise<QueueLandingOutcome | null> {
    if (request.mode === queueLandingModes.speculative) {
      const binding = batchBinding(
        this.#repositoryId,
        request,
        this.#ledger.getBatch(this.#repositoryId, request.batchId),
      );
      if (binding !== null) return binding;
    }
    const target = await this.#observer.target(request.targetBranch);
    if (target.unsupportedRule !== null) {
      return {
        status: "blocked",
        reason: "unsupported_ruleset_rule",
        ruleType: target.unsupportedRule,
      };
    }
    if (target.linearHistoryRequired === null) {
      return { status: "not_ready", reason: "merge_policy_unreadable" };
    }
    const speculative = request.mode === queueLandingModes.speculative;
    if (speculative && target.linearHistoryRequired) {
      return { status: "blocked", reason: "linear_history" };
    }
    // A speculative batch adds a merge commit. The fast path preserves every tested PR commit,
    // which is compatible with merge or rebase policy, but cannot satisfy a squash-only policy.
    if (!target.mergeMethods.merge && (speculative || !target.mergeMethods.rebase)) {
      return { status: "blocked", reason: "merge_method" };
    }
    if (target.tipSha !== request.baseSha) {
      return { status: "preempted_by_external_merge", intentId: null, observedSha: target.tipSha };
    }
    for (const member of request.members) {
      const live = await this.#observer.member(member.prNumber);
      if (!live.open || live.draft) return { status: "superseded", reason: "member_withdrawn" };
      if (live.baseRef !== request.targetBranch) {
        return { status: "superseded", reason: "base_retargeted" };
      }
      if (live.headSha !== member.headSha) {
        return { status: "superseded", reason: "member_head_changed" };
      }
      if (live.mergeable === false || live.mergeableState === "dirty") {
        return { status: "blocked", reason: "merge_conflict" };
      }
      if (live.mergeableState === "blocked") {
        return { status: "blocked", reason: "github_merge_blocked" };
      }
      if (
        target.strictMergeability &&
        (live.mergeable !== true || live.mergeableState !== "clean")
      ) {
        return { status: "not_ready", reason: "mergeability_pending" };
      }
      if (live.approvalsSatisfied === null) {
        return { status: "not_ready", reason: "approvals_unreadable" };
      }
      if (!live.approvalsSatisfied) {
        return { status: "blocked", reason: "missing_approval" };
      }
    }
    const fastForward = await this.#contains(request.candidateSha, request.baseSha);
    if (fastForward === null) return { status: "not_ready", reason: "ancestry_unreadable" };
    if (!fastForward) return { status: "not_ready", reason: "candidate_not_fast_forward" };
    if (!speculative) {
      const linear = await this.#observer.linearHistory(request.baseSha, request.candidateSha);
      if (linear === null) return { status: "not_ready", reason: "ancestry_unreadable" };
      if (!linear) return { status: "blocked", reason: "linear_history" };
    }
    const gate = await this.#gate(request.candidateSha, target.requiredChecks);
    return gate.status === "passed" ? null : { status: "checks_unsatisfied", gate };
  }

  async #gate(
    candidateSha: string,
    requiredChecks: QueueReadinessInput["requiredChecks"],
  ): Promise<QueueCiGateResult> {
    const nowMs = this.#now();
    // At landing time every required check must already be green: a missing one is terminal.
    return evaluateQueueCiGate({
      candidateSha,
      requiredChecks,
      observation: await this.#observer.checks(candidateSha),
      nowMs,
      missingDeadlineMs: nowMs,
    });
  }

  async #contains(descendant: string, ancestor: string): Promise<boolean | null> {
    try {
      return await this.#observer.contains(descendant, ancestor);
    } catch {
      return null;
    }
  }

  // Classifies an intent from the live target ref, never from GitHub error prose.
  async #settle(
    intent: QueueOutboxRecord,
    basis: "refused" | "unknown" = "unknown",
  ): Promise<QueueLandingOutcome> {
    let tip: string | null;
    try {
      tip = await this.#transport.readRef(intent.targetRef);
    } catch {
      return this.#receiptPending(intent);
    }
    if (tip === intent.newSha) return this.#resolve(intent, queueOutboxStatuses.landed, tip);
    if (tip === intent.expectedOldSha) {
      if (
        basis === "unknown" &&
        (intent.status === queueOutboxStatuses.pending ||
          this.#now() - intent.updatedAtMs < queueLandingReceiptGraceMs)
      ) {
        return this.#receiptPending(intent);
      }
      const status =
        basis === "refused" ? queueOutboxStatuses.rejected : queueOutboxStatuses.notApplied;
      return this.#resolve(intent, status, tip);
    }
    if (tip === null) return this.#receiptPending(intent);
    const contained = await this.#contains(tip, intent.newSha);
    if (contained === true) return this.#resolve(intent, queueOutboxStatuses.landed, tip);
    if (contained === false) {
      return this.#resolve(intent, queueOutboxStatuses.preemptedByExternalMerge, tip);
    }
    return this.#receiptPending(intent);
  }

  #receiptPending(intent: QueueOutboxRecord): QueueLandingOutcome {
    if (intent.status === queueOutboxStatuses.pending) {
      this.#ledger.markOutboxReceiptPending(this.#repositoryId, intent.id, this.#now());
    }
    return { status: "receipt_pending", intentId: intent.id };
  }

  #resolve(
    intent: QueueOutboxRecord,
    status: QueueOutboxResolution,
    observedSha: string,
  ): QueueLandingOutcome {
    const atMs = this.#now();
    if (!this.#ledger.resolveOutbox(this.#repositoryId, intent.id, status, atMs, observedSha)) {
      throw new Error(`queue outbox intent ${intent.id} is no longer unresolved`);
    }
    return outcomeOf({ ...intent, status, observedSha, updatedAtMs: atMs, resolvedAtMs: atMs });
  }
}

// The coordinator wrote the payload itself; anything unexpected simply names no path.
function landingPathOf(intent: QueueOutboxRecord): { path?: typeof queueWorkflowIsolatedPath } {
  let payload: unknown;
  try {
    payload = JSON.parse(intent.payloadJson);
  } catch {
    return {};
  }
  return payload !== null &&
    typeof payload === "object" &&
    Reflect.get(payload, "path") === queueWorkflowIsolatedPath
    ? { path: queueWorkflowIsolatedPath }
    : {};
}

/**
 * The `queue.landing` log fields of a landing outcome, whether it came straight from a landing
 * or from reconciliation; null for a value that is not an outcome.
 */
export function queueLandingLogFields(
  outcome: unknown,
  path?: typeof queueWorkflowIsolatedPath,
): { readonly status: string; readonly landingPath?: string; readonly exactHead?: string } | null {
  if (typeof outcome !== "object" || outcome === null) return null;
  const status: unknown = Reflect.get(outcome, "status");
  if (typeof status !== "string") return null;
  const landingPath =
    path ??
    (Reflect.get(outcome, "path") === queueWorkflowIsolatedPath
      ? queueWorkflowIsolatedPath
      : undefined);
  if (landingPath === undefined) return { status };
  const landedSha: unknown = Reflect.get(outcome, "landedSha");
  return {
    status,
    landingPath,
    ...(status === "landed" && typeof landedSha === "string" ? { exactHead: landedSha } : {}),
  };
}

function outcomeOf(intent: QueueOutboxRecord): QueueLandingOutcome {
  switch (intent.status) {
    case queueOutboxStatuses.landed:
      return {
        status: "landed",
        intentId: intent.id,
        landedSha: intent.newSha,
        ...landingPathOf(intent),
      };
    case queueOutboxStatuses.preemptedByExternalMerge:
      return {
        status: "preempted_by_external_merge",
        intentId: intent.id,
        observedSha: intent.observedSha,
      };
    case queueOutboxStatuses.rejected:
      return { status: "rejected", intentId: intent.id };
    case queueOutboxStatuses.notApplied:
      return { status: "not_applied", intentId: intent.id };
    case queueOutboxStatuses.pending:
    case queueOutboxStatuses.receiptPending:
      return { status: "receipt_pending", intentId: intent.id };
  }
}
