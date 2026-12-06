import type { KeyLike } from "node:crypto";
import { GitHubInstallationTokenProvider } from "./github-app.js";
import type { QueueRefPublisher } from "./queue-canary.js";
import {
  evaluateQueueCiGate,
  type QueueCiGateResult,
  type QueueCiObservation,
} from "./queue-ci-gate.js";
import { isQueueGitOid } from "./queue-git-mirror.js";
import {
  object,
  observeApprovals,
  observeBranchPolicy,
  observeCi,
  parsePull,
  read,
  sha,
  string,
} from "./queue-github-observations.js";
import type { QueueGitHubPoller } from "./queue-github-poller.js";
import type { QueueReadinessInput } from "./queue-policy.js";
import {
  type QueueOutboxRecord,
  type QueueOutboxResolution,
  queueOutboxKinds,
  queueOutboxStatuses,
  type QueueRepository,
} from "./storage/queue-repository.js";
import { GROM_VERSION } from "./version.js";

const githubApi = "https://api.github.com";
const zeroOid = "0".repeat(40);
const ephemeralRefPrefix = "refs/heads/grom-queue/";

// Landing and ephemeral refs need nothing beyond writing refs of the one opted-in repository.
// Live re-verification reads go through the separate read-only Queue poller token.
const queueLandingTokenPermissions = { metadata: "read", contents: "write" } as const;

export class QueueLandingTokenRejected extends Error {
  constructor() {
    super("GitHub did not grant the exact narrowed Queue landing token");
    this.name = "QueueLandingTokenRejected";
  }
}

export class QueueLandingTokenProvider {
  readonly #provider: GitHubInstallationTokenProvider;

  constructor(options: {
    readonly appId: string;
    readonly installationId: string;
    readonly privateKey: KeyLike;
    readonly repositoryId: string;
    readonly fetch?: typeof globalThis.fetch;
    readonly nowMs?: () => number;
  }) {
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
    const granted = JSON.stringify(Object.entries(permissions).sort());
    const expected = JSON.stringify(Object.entries(queueLandingTokenPermissions).sort());
    if (granted !== expected) throw new QueueLandingTokenRejected();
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

export interface QueueRefTransport {
  updateRef(update: QueueRefUpdate): Promise<QueueRefUpdateResult>;
  // The object ID a fully qualified ref points at, or null when the ref does not exist.
  readRef(ref: string): Promise<string | null>;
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

export class GitHubQueueRefTransport implements QueueRefTransport {
  readonly #tokens: Pick<QueueLandingTokenProvider, "token">;
  readonly #fetch: typeof globalThis.fetch;
  readonly #repositoryPath: string;
  readonly #repositoryNodeId: string;

  constructor(options: {
    readonly tokens: Pick<QueueLandingTokenProvider, "token">;
    readonly owner: string;
    readonly name: string;
    // The GraphQL node ID of the same repository the landing token is scoped to.
    readonly repositoryNodeId: string;
    readonly fetch?: typeof globalThis.fetch;
  }) {
    if (
      !/^[a-z\d][a-z\d-]*$/iu.test(options.owner) ||
      !/^[\w.-]+$/u.test(options.name) ||
      options.name === "." ||
      options.name === ".." ||
      !/^[\w=-]+$/u.test(options.repositoryNodeId)
    ) {
      throw new Error("Invalid queue landing repository identity");
    }
    this.#tokens = options.tokens;
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#repositoryPath = `/repos/${options.owner}/${options.name}`;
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
    assertRefName(update.ref);
    if (
      !isOidOrZero(update.beforeOid) ||
      !isOidOrZero(update.afterOid) ||
      update.beforeOid === update.afterOid
    ) {
      throw new Error("Invalid queue ref update");
    }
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
    // A server error may follow a processed request, so only client errors prove a refusal.
    if (response.status >= 500) {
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
    // `updateRefs` is atomic: a reported error means no ref of the request moved.
    if (Array.isArray(errors) && errors.length > 0) return { status: "refused" };
    const data: unknown = value === null ? null : Reflect.get(value, "data");
    const result: unknown =
      data !== null && typeof data === "object" ? Reflect.get(data, "updateRefs") : null;
    if (result !== null && typeof result === "object") return { status: "updated" };
    throw new Error("GitHub ref update outcome is unknown");
  }

  async readRef(ref: string): Promise<string | null> {
    assertRefName(ref);
    const path = ref.slice("refs/".length).split("/").map(encodeURIComponent).join("/");
    const response = await this.#request(`${this.#repositoryPath}/git/ref/${path}`, {
      method: "GET",
    });
    if (response.status === 404) return null;
    if (response.status !== 200) {
      throw new Error(`GitHub ref read failed with HTTP ${response.status}`);
    }
    const body = object(await response.json());
    if (string(body.ref) !== ref) throw new Error("GitHub returned a different ref");
    return sha(object(body.object).sha);
  }
}

// Ephemeral `refs/heads/grom-queue/*` refs for canary and active speculative CI. Creation never
// replaces an existing ref, and deletion only removes a ref that still points at the expected SHA.
export class QueueEphemeralRefPublisher implements QueueRefPublisher {
  constructor(private readonly transport: QueueRefTransport) {}

  async create(ref: string, candidateSha: string): Promise<void> {
    assertEphemeralRef(ref);
    if (!isQueueGitOid(candidateSha)) throw new Error("Invalid queue ephemeral ref candidate");
    const result = await this.transport.updateRef({
      ref,
      beforeOid: zeroOid,
      afterOid: candidateSha,
      force: false,
    });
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
  // True when history must stay linear or merge commits are disallowed; null when unreadable.
  readonly linearHistoryRequired: boolean | null;
  readonly requiredChecks: QueueReadinessInput["requiredChecks"];
}

export interface QueueLandingMemberState {
  readonly open: boolean;
  readonly draft: boolean;
  readonly headSha: string;
  readonly baseRef: string;
  // Approvals bound to the exact current head; null when they cannot be read.
  readonly approvalsSatisfied: boolean | null;
}

// Live GitHub reads used for re-verification immediately before a landing mutation.
export interface QueueLandingObserver {
  target(branch: string): Promise<QueueLandingTargetState>;
  member(prNumber: number): Promise<QueueLandingMemberState>;
  checks(oid: string): Promise<QueueCiObservation>;
  // Whether `ancestor` is reachable from `descendant`; null when GitHub cannot tell.
  contains(descendant: string, ancestor: string): Promise<boolean | null>;
}

export function linearHistoryRequirement(input: {
  // Active ruleset rule types; null when the rules could not be read completely.
  readonly ruleTypes: readonly string[] | null;
  // Whether classic branch protection is enabled; null when the branch policy is unreadable.
  readonly legacyProtection: boolean | null;
  readonly allowMergeCommit: boolean | null;
}): boolean | null {
  const { ruleTypes, legacyProtection, allowMergeCommit } = input;
  if (ruleTypes?.includes("required_linear_history") || allowMergeCommit === false) return true;
  // Classic protection hides its linear-history flag from non-admin tokens.
  if (ruleTypes === null || legacyProtection !== false || allowMergeCommit === null) return null;
  return false;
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
      const rules = await api.pages(`${root}/rules/branches/${encoded}`, (body) => {
        if (!Array.isArray(body)) throw new Error("Invalid Queue GitHub observation");
        return body.map((rule) => string(object(rule).type));
      });
      const allowMergeCommit = await read(api, root, (body) => {
        const value = object(body).allow_merge_commit;
        return typeof value === "boolean" ? value : null;
      });
      return {
        tipSha,
        linearHistoryRequired: linearHistoryRequirement({
          ruleTypes: rules.complete ? rules.items : null,
          legacyProtection: policy === null ? null : policy.legacyProtection,
          allowMergeCommit,
        }),
        requiredChecks: policy?.requiredChecks ?? null,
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
        approvalsSatisfied: approvals.complete ? approvals.satisfied : null,
      };
    },
    async checks(oid) {
      const observed = await observeCi(api, root, oid);
      return { sha: oid, complete: observed.checksComplete, checks: observed.readinessChecks };
    },
    async contains(descendant, ancestor) {
      const status = await read(api, `${root}/compare/${ancestor}...${descendant}`, (body) =>
        string(object(body).status),
      );
      if (status === "ahead" || status === "identical") return true;
      if (status === "behind" || status === "diverged") return false;
      return null;
    },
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
}

export type QueueLandingOutcome =
  | { readonly status: "landed"; readonly intentId: string; readonly landedSha: string }
  | { readonly status: "receipt_pending"; readonly intentId: string }
  // The target moved outside this landing. No member is blamed; members return to the queue.
  | {
      readonly status: "preempted_by_external_merge";
      readonly intentId: string | null;
      readonly observedSha: string | null;
    }
  | { readonly status: "rejected"; readonly intentId: string }
  | { readonly status: "not_applied"; readonly intentId: string }
  | { readonly status: "blocked"; readonly reason: "linear_history" | "missing_approval" }
  | {
      readonly status: "superseded";
      readonly reason: "member_head_changed" | "member_withdrawn" | "base_retargeted";
    }
  | {
      readonly status: "not_ready";
      readonly reason:
        | "merge_policy_unreadable"
        | "approvals_unreadable"
        | "candidate_not_fast_forward"
        | "ancestry_unreadable";
    }
  | {
      readonly status: "checks_unsatisfied";
      readonly gate: Exclude<QueueCiGateResult, { readonly status: "passed" }>;
    }
  | { readonly status: "reconciliation_required"; readonly intentIds: readonly string[] };

export type QueueFastPathSelection =
  | { readonly eligible: true; readonly candidateSha: string }
  | {
      readonly eligible: false;
      readonly reason:
        | "batch_size"
        | "base_moved"
        | "member_head_changed"
        | "behind_base"
        | "checks_not_green";
    };

type QueueLandingLedger = Pick<
  QueueRepository,
  "recordOutboxIntent" | "listUnresolvedOutbox" | "markOutboxReceiptPending" | "resolveOutbox"
>;

export interface QueueLanderOptions {
  readonly repositoryId: string;
  readonly ledger: QueueLandingLedger;
  readonly transport: QueueRefTransport;
  readonly observer: QueueLandingObserver;
  readonly now?: () => number;
}

export function queueLandingIntentId(repositoryId: string, batchId: string): string {
  return `land:${repositoryId}:${batchId}`;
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
    !Object.values<string>(queueLandingModes).includes(request.mode)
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
  readonly #now: () => number;

  constructor(options: QueueLanderOptions) {
    this.#repositoryId = options.repositoryId;
    this.#ledger = options.ledger;
    this.#transport = options.transport;
    this.#observer = options.observer;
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
    if ((await this.#contains(member.headSha, input.baseSha)) !== true) {
      return { eligible: false, reason: "behind_base" };
    }
    const gate = await this.#gate(member.headSha, target.requiredChecks);
    if (gate.status !== "passed") return { eligible: false, reason: "checks_not_green" };
    return { eligible: true, candidateSha: member.headSha };
  }

  async land(request: QueueLandingRequest): Promise<QueueLandingOutcome> {
    const targetRef = assertLandingRequest(request);
    const unresolved = this.#ledger
      .listUnresolvedOutbox(this.#repositoryId)
      .filter((intent) => intent.targetRef === targetRef);
    if (unresolved.length > 0) {
      return { status: "reconciliation_required", intentIds: unresolved.map(({ id }) => id) };
    }
    const refusal = await this.#verify(request);
    if (refusal !== null) return refusal;

    const recorded = this.#ledger.recordOutboxIntent({
      id: queueLandingIntentId(this.#repositoryId, request.batchId),
      repositoryId: this.#repositoryId,
      batchId: request.batchId,
      kind: queueOutboxKinds.landRef,
      targetRef,
      expectedOldSha: request.baseSha,
      newSha: request.candidateSha,
      payloadJson: JSON.stringify({
        mode: request.mode,
        members: request.members.map(({ prNumber, headSha }) => ({ prNumber, headSha })),
      }),
      createdAtMs: this.#now(),
    });
    const intent = recorded.record;
    if (recorded.status === "duplicate") {
      // This batch already has a recorded landing: report it instead of mutating twice.
      return intent.resolvedAtMs === null ? this.#settle(intent) : outcomeOf(intent);
    }

    let result: QueueRefUpdateResult;
    try {
      result = await this.#transport.updateRef({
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
      outcomes.push(await this.#settle(intent));
    }
    return { ready: outcomes.every(({ status }) => status !== "receipt_pending"), outcomes };
  }

  async #verify(request: QueueLandingRequest): Promise<QueueLandingOutcome | null> {
    const target = await this.#observer.target(request.targetBranch);
    // Batch commits are merges, and the fast path replays the branch's own commits; neither is
    // allowed where history must stay linear or merge commits are disabled.
    if (target.linearHistoryRequired === null) {
      return { status: "not_ready", reason: "merge_policy_unreadable" };
    }
    if (target.linearHistoryRequired) return { status: "blocked", reason: "linear_history" };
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
      if (live.approvalsSatisfied === null) {
        return { status: "not_ready", reason: "approvals_unreadable" };
      }
      if (!live.approvalsSatisfied) return { status: "blocked", reason: "missing_approval" };
    }
    const fastForward = await this.#contains(request.candidateSha, request.baseSha);
    if (fastForward === null) return { status: "not_ready", reason: "ancestry_unreadable" };
    if (!fastForward) return { status: "not_ready", reason: "candidate_not_fast_forward" };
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
    this.#ledger.markOutboxReceiptPending(intent.id, this.#now());
    return { status: "receipt_pending", intentId: intent.id };
  }

  #resolve(
    intent: QueueOutboxRecord,
    status: QueueOutboxResolution,
    observedSha: string,
  ): QueueLandingOutcome {
    const atMs = this.#now();
    if (!this.#ledger.resolveOutbox(intent.id, status, atMs, observedSha)) {
      throw new Error(`queue outbox intent ${intent.id} is no longer unresolved`);
    }
    return outcomeOf({ ...intent, status, observedSha, updatedAtMs: atMs, resolvedAtMs: atMs });
  }
}

function outcomeOf(intent: QueueOutboxRecord): QueueLandingOutcome {
  switch (intent.status) {
    case queueOutboxStatuses.landed:
      return { status: "landed", intentId: intent.id, landedSha: intent.newSha };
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
