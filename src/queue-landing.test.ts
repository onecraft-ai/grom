import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { execFileAsync, gitEnvironment } from "./git-process.js";
import { evaluateQueueCiGate, type QueueCiObservation } from "./queue-ci-gate.js";
import { queueEphemeralRef } from "./queue-ephemeral-ref.js";
import {
  observeBranchPolicy,
  openPullListing,
  parsePull,
  queueBaseRef,
  queueLandingChecks,
} from "./queue-github-observations.js";
import { QueueGitHubPoller, type QueueGitHubResponse } from "./queue-github-poller.js";
import {
  createGitHubQueueLandingObserver,
  createGitHubQueueRefReader,
  createGitQueueRefPush,
  GitHubQueueRefTransport,
  QueueEphemeralRefPublisher,
  QueueLander,
  type QueueLanderOptions,
  type QueueLandingMember,
  type QueueLandingMemberState,
  type QueueLandingObserver,
  type QueueLandingRequest,
  type QueueLandingTargetState,
  QueueLandingTokenProvider,
  QueueLandingTokenRejected,
  type QueueRefTransport,
  type QueueRefUpdate,
  type QueueRefUpdateResult,
  type QueueStackMergeResult,
  type QueueStackMergeSubmission,
  type QueueStackMergeTransport,
  QueueWorkflowLandingTokenProvider,
  QueueWorkflowLandingTokenRejected,
  queueLandingLogFields,
  queueLandingReceiptGraceMs,
  queueRefPushOutcome,
  queueStackMergeMethod,
  queueStackMergeReceiptGraceMs,
  queueStackMergeWaitMs,
} from "./queue-landing.js";
import type { QueueEventBody } from "./queue-state-machine.js";
import {
  queueLandingWriteAuthority,
  queueWorkflowIsolatedPath,
  touchesQueueWorkflows,
} from "./queue-workflow-landing.js";
import { queueOutboxStatuses } from "./storage/queue-repository.js";
import {
  openQueueRepository,
  type SqliteQueueRepository,
} from "./storage/queue-sqlite-repository.js";

const repositoryId = "20002";
const main = "refs/heads/main";
const zero = "0".repeat(40);
const base = "a".repeat(40);
const head = "b".repeat(40);
const batch = "c".repeat(40);
const external = "d".repeat(40);
const otherHead = "e".repeat(40);
const build = { name: "build", appId: 7 };

type StatusCheck = Parameters<typeof queueLandingChecks>[1][number];

// One in-memory GitHub repository: refs with compare-and-swap semantics, commit ancestry, pull
// requests, check runs, and commit statuses.
class FakeGitHub implements QueueRefTransport, QueueLandingObserver {
  readonly refs = new Map<string, string>([[main, base]]);
  readonly ancestry = new Set<string>();
  readonly pulls = new Map<number, QueueLandingMemberState>();
  readonly checkRuns = new Map<string, QueueCiObservation["checks"]>();
  readonly statuses = new Map<string, readonly StatusCheck[]>();
  readonly updates: QueueRefUpdate[] = [];
  linearHistoryRequired: boolean | null = false;
  mergeMethods = { merge: true, rebase: true };
  unsupportedRule: string | null = null;
  requiredChecks: QueueLandingTargetState["requiredChecks"] = [build];
  strictMergeability = false;
  // Runs inside the ref update before the compare-and-swap, as a concurrent push would.
  beforeUpdate: (() => void | Promise<void>) | undefined;
  updateFailure: "before_apply" | "after_apply" | "refuse" | undefined;
  readFailure = false;

  pull(prNumber: number, headSha: string, overrides: Partial<QueueLandingMemberState> = {}) {
    this.pulls.set(prNumber, {
      open: true,
      draft: false,
      headSha,
      baseRef: "main",
      mergeable: true,
      mergeableState: "clean",
      approvalsSatisfied: true,
      writeApprovalOnHead: true,
      ...overrides,
    });
  }

  green(oid: string): void {
    this.checkRuns.set(oid, [{ ...build, conclusion: "success" }]);
  }

  descends(descendant: string, ancestor: string): void {
    this.ancestry.add(`${descendant}>${ancestor}`);
  }

  async updateRef(update: QueueRefUpdate): Promise<QueueRefUpdateResult> {
    this.updates.push(update);
    await this.beforeUpdate?.();
    const failure = this.updateFailure;
    this.updateFailure = undefined;
    if (failure === "before_apply") throw new Error("connection reset");
    if (failure === "refuse") return { status: "refused" };
    if ((this.refs.get(update.ref) ?? zero) !== update.beforeOid) return { status: "refused" };
    if (update.afterOid === zero) this.refs.delete(update.ref);
    else this.refs.set(update.ref, update.afterOid);
    if (failure === "after_apply") throw new Error("response lost");
    return { status: "updated" };
  }

  async readRef(ref: string): Promise<string | null> {
    if (this.readFailure) throw new Error("GitHub unavailable");
    return this.refs.get(ref) ?? null;
  }

  async target() {
    return {
      tipSha: this.refs.get(main) ?? null,
      unsupportedRule: this.unsupportedRule,
      linearHistoryRequired: this.linearHistoryRequired,
      mergeMethods: this.mergeMethods,
      requiredChecks: this.requiredChecks,
      strictMergeability: this.strictMergeability,
    };
  }

  async member(prNumber: number): Promise<QueueLandingMemberState> {
    const pull = this.pulls.get(prNumber);
    if (pull === undefined) throw new Error("unknown pull request");
    return pull;
  }

  async checks(oid: string): Promise<QueueCiObservation> {
    const runs = this.checkRuns.get(oid) ?? [];
    const checks = queueLandingChecks(runs, this.statuses.get(oid) ?? []);
    return { sha: oid, complete: true, checks };
  }

  async contains(descendant: string, ancestor: string): Promise<boolean | null> {
    return descendant === ancestor || this.ancestry.has(`${descendant}>${ancestor}`);
  }

  async linearHistory(baseSha: string, headSha: string): Promise<boolean | null> {
    return this.contains(headSha, baseSha);
  }

  readonly parents = new Map<string, readonly string[]>();

  async commitParents(oid: string): Promise<readonly string[]> {
    const parents = this.parents.get(oid);
    if (parents === undefined) throw new Error("unknown commit");
    return parents;
  }
}

const batchMembers: readonly QueueLandingMember[] = [
  { prNumber: 7, headSha: head },
  { prNumber: 8, headSha: otherHead },
];

function speculative(
  batchId: string,
  overrides: Partial<QueueLandingRequest> = {},
): QueueLandingRequest {
  return {
    batchId,
    targetBranch: "main",
    baseSha: base,
    candidateSha: batch,
    mode: "speculative",
    members: batchMembers,
    ...overrides,
  };
}

// A batch of PRs 7 and 8 built on `base`, tested green, with both members approved.
function readyBatch(github: FakeGitHub): void {
  github.pull(7, head);
  github.pull(8, otherHead);
  github.descends(batch, base);
  github.green(batch);
}

let eventSequence = 0;

// Records the immutable ledger batch a speculative landing must be bound to: its members are
// observed, assembled on `baseSha`, and built into `batchSha`.
function recordBatch(
  ledger: SqliteQueueRepository,
  batchId: string,
  options: {
    readonly baseSha?: string;
    readonly batchSha?: string;
    readonly members?: readonly QueueLandingMember[];
    readonly simulated?: boolean;
  } = {},
): void {
  const { baseSha = base, batchSha = batch, members = batchMembers, simulated = false } = options;
  const append = (body: QueueEventBody) => {
    eventSequence += 1;
    const result = ledger.appendEvent({
      ...body,
      eventId: `landing-test-${String(eventSequence)}`,
      repositoryId,
      observedAtMs: eventSequence,
      simulated,
    });
    assert.equal(result.status, "appended");
  };
  for (const { prNumber, headSha } of members) {
    append({
      kind: "pr_observed",
      payload: {
        prNumber,
        headSha,
        baseRef: "main",
        draft: false,
        readiness: "eligible",
        readinessReason: null,
        laneKey: "global",
        priority: 0,
      },
    });
  }
  const items = [...ledger.loadSnapshot(repositoryId).items.values()];
  const memberItemIds = members.map(({ prNumber, headSha }) => {
    const matches = items
      .filter((item) => item.prNumber === prNumber && item.headSha === headSha)
      .sort((left, right) => right.generation - left.generation);
    const [latest] = matches;
    assert.ok(latest);
    return latest.id;
  });
  append({
    kind: "batch_assembly_started",
    payload: {
      batchId,
      targetRef: "main",
      scenarioId: "b3",
      attemptKind: "speculative",
      laneKey: "global",
      parentBatchId: null,
      baseSha,
      memberItemIds,
      depth: 0,
      authorDateMs: eventSequence,
    },
  });
  append({
    kind: "batch_built",
    payload: { batchId, treeSha: "1".repeat(40), batchSha, ortDurationMs: 1 },
  });
}

async function withLedger(
  run: (open: () => Promise<SqliteQueueRepository>) => Promise<void>,
): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), "grom-queue-landing-"));
  const opened: SqliteQueueRepository[] = [];
  try {
    await run(async () => {
      const repository = await openQueueRepository(join(directory, "grom-queue.sqlite"));
      opened.push(repository);
      return repository;
    });
  } finally {
    for (const repository of opened) await repository.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

function lander(ledger: SqliteQueueRepository, github: FakeGitHub, now = () => 5_000) {
  return new QueueLander({
    repositoryId,
    ledger,
    transport: github,
    observer: github,
    now,
    verifyAuthority: async () => "verified",
  });
}

test("a single green up-to-date pull request lands at its head without speculative CI", async () => {
  await withLedger(async (open) => {
    const ledger = await open();
    const github = new FakeGitHub();
    github.pull(7, head);
    github.descends(head, base);
    github.green(head);
    const queue = lander(ledger, github);
    const members = [{ prNumber: 7, headSha: head }];
    const selection = await queue.selectFastPath({ targetBranch: "main", baseSha: base, members });
    assert.deepEqual(selection, { eligible: true, candidateSha: head });

    github.beforeUpdate = () => {
      // The intent is durable before GitHub is mutated.
      const [intent] = ledger.listUnresolvedOutbox(repositoryId);
      assert.equal(intent?.status, queueOutboxStatuses.pending);
      assert.equal(intent?.newSha, head);
    };
    const outcome = await queue.land({
      batchId: "b1-7",
      targetBranch: "main",
      baseSha: base,
      candidateSha: head,
      mode: "fast_path",
      members,
    });
    assert.deepEqual(outcome, {
      status: "landed",
      intentId: `land:${repositoryId}:b1-7`,
      landedSha: head,
    });
    // One true compare-and-swap fast-forward, and no ephemeral CI ref was ever published.
    assert.deepEqual(github.updates, [
      { ref: main, beforeOid: base, afterOid: head, force: false },
    ]);
    assert.deepEqual([...github.refs], [[main, head]]);
    assert.deepEqual(ledger.listUnresolvedOutbox(repositoryId), []);
    assert.equal(
      ledger.getOutboxIntent(repositoryId, `land:${repositoryId}:b1-7`)?.status,
      queueOutboxStatuses.landed,
    );
  });
});

test("the live fast path verifies linear history and merge methods independently", async (t) => {
  const root = "/repos/octo/repo";
  const compare = `/compare/${base}...${head}`;
  const shas = Array.from({ length: 100 }, (_, index) =>
    (index + 1).toString(16).padStart(40, "0"),
  );
  const chain = [...shas, head].map((oid, index) => ({
    sha: oid,
    parents: [{ sha: shas[index - 1] ?? base }],
  }));
  const rules = (...methods: string[]) => [
    { type: "required_linear_history" },
    {
      type: "pull_request",
      parameters: { allowed_merge_methods: methods, required_approving_review_count: 1 },
    },
    {
      type: "required_status_checks",
      parameters: {
        required_status_checks: [{ context: build.name, integration_id: build.appId }],
      },
    },
  ];
  type Case = {
    name: string;
    responses?: Record<string, unknown>;
    headSha?: string;
    mergeCommit?: boolean;
    omitNextPage?: boolean;
    expected: Record<string, unknown>;
  };
  const cases: Case[] = [
    { name: "rebase policy with merge commits disabled", expected: { status: "landed" } },
    {
      name: "a merge commit before the head",
      mergeCommit: true,
      expected: { status: "blocked", reason: "linear_history" },
    },
    {
      name: "a truncated comparison",
      omitNextPage: true,
      expected: { status: "not_ready", reason: "ancestry_unreadable" },
    },
    {
      name: "squash-only rules",
      responses: { "/rules/branches/main": rules("squash") },
      expected: { status: "blocked", reason: "merge_method" },
    },
    {
      name: "disallowed repository merge methods",
      responses: { "": { allow_merge_commit: false, allow_rebase_merge: false } },
      expected: { status: "blocked", reason: "merge_method" },
    },
    {
      name: "an unsupported rule",
      responses: { "/rules/branches/main": [...rules("rebase"), { type: "required_signatures" }] },
      expected: {
        status: "blocked",
        reason: "unsupported_ruleset_rule",
        ruleType: "required_signatures",
      },
    },
    {
      name: "unreadable rules even with merge commits disabled",
      responses: { "/rules/branches/main": null },
      expected: { status: "not_ready", reason: "merge_policy_unreadable" },
    },
    {
      name: "classic protection with unknown history policy",
      responses: { "/branches/main": { commit: { sha: base }, protection: { enabled: true } } },
      expected: { status: "not_ready", reason: "merge_policy_unreadable" },
    },
    {
      name: "base drift",
      responses: {
        "/branches/main": { commit: { sha: external }, protection: { enabled: false } },
      },
      expected: { status: "preempted_by_external_merge", intentId: null, observedSha: external },
    },
    {
      name: "head drift",
      headSha: otherHead,
      expected: { status: "superseded", reason: "member_head_changed" },
    },
    {
      name: "missing approval",
      responses: { "/pulls/7/reviews": [] },
      expected: { status: "blocked", reason: "missing_approval" },
    },
    {
      name: "head behind the verified base",
      responses: { [compare]: { status: "behind" } },
      expected: { status: "not_ready", reason: "candidate_not_fast_forward" },
    },
    {
      name: "required check missing on the head",
      responses: { [`/commits/${head}/check-runs`]: { check_runs: [] } },
      expected: {
        status: "checks_unsatisfied",
        gate: { status: "checks_missing", reason: "check_never_reported" },
      },
    },
  ];
  await withLedger(async (open) => {
    const ledger = await open();
    for (const [index, scenario] of cases.entries()) {
      await t.test(scenario.name, async () => {
        const github = new FakeGitHub();
        const commits = chain.map((commit, i) =>
          i === 99 && scenario.mergeCommit
            ? { ...commit, parents: [...commit.parents, { sha: external }] }
            : commit,
        );
        const pull = {
          number: 7,
          state: "open",
          draft: false,
          mergeable: true,
          mergeable_state: "clean",
          head: { sha: scenario.headSha ?? head },
          base: { ref: "main", sha: base, repo: { id: Number(repositoryId) } },
          merged_at: null,
          merge_commit_sha: null,
        };
        const replies: Record<string, unknown> = {
          "": { allow_merge_commit: false, allow_rebase_merge: true },
          "/branches/main": { commit: { sha: base }, protection: { enabled: false } },
          "/rules/branches/main": rules("rebase", "squash"),
          "/pulls/7": pull,
          "/pulls/7/reviews": [
            {
              id: 1,
              state: "APPROVED",
              commit_id: head,
              user: { id: 9, login: "reviewer", type: "User" },
            },
          ],
          "/collaborators/reviewer/permission": { permission: "write", user: { id: 9 } },
          [`/commits/${head}/check-runs`]: {
            check_runs: [
              {
                id: 1,
                head_sha: head,
                name: build.name,
                app: { id: build.appId },
                status: "completed",
                conclusion: "success",
                started_at: null,
                completed_at: null,
              },
            ],
          },
          [`/commits/${head}/statuses`]: [],
          ...scenario.responses,
        };
        const comparisonPages: string[] = [];
        const mint = tokenFetch({ metadata: "read", contents: "read" }, []);
        const api = new QueueGitHubPoller({
          appId: "3",
          installationId: "17",
          privateKey,
          fetch: async (target, init) => {
            const url = new URL(String(target));
            if (url.pathname.endsWith("/access_tokens")) return mint(target, init);
            assert.equal(init?.method, "GET");
            const path = url.pathname.slice(root.length);
            if (path === compare && !(path in replies)) {
              const page = url.searchParams.get("page") ?? "1";
              if (!url.searchParams.has("per_page")) return Response.json({ status: "ahead" });
              comparisonPages.push(page);
              const headers = new Headers();
              if (page === "1" && !scenario.omitNextPage) {
                headers.set("link", `<${url.href}&page=2>; rel="next"`);
              }
              return Response.json(
                {
                  status: "ahead",
                  ahead_by: commits.length,
                  behind_by: 0,
                  total_commits: commits.length,
                  commits: page === "1" ? commits.slice(0, 100) : commits.slice(100),
                },
                { headers },
              );
            }
            assert.ok(path in replies, `Unexpected GitHub endpoint ${path}`);
            return Response.json(replies[path], { status: replies[path] === null ? 403 : 200 });
          },
        });
        const queue = new QueueLander({
          repositoryId,
          ledger,
          transport: github,
          observer: createGitHubQueueLandingObserver(api, root),
          verifyAuthority: async () => "verified",
        });
        const request: QueueLandingRequest = {
          batchId: `linear-${index}`,
          targetBranch: "main",
          baseSha: base,
          candidateSha: head,
          mode: "fast_path",
          members: [{ prNumber: 7, headSha: head }],
        };
        const result = await queue.land(request);
        const intentId = `land:${repositoryId}:${request.batchId}`;
        if (scenario.expected.status === "landed") {
          assert.deepEqual(comparisonPages, ["1", "2"]);
          assert.deepEqual(result, { status: "landed", intentId, landedSha: head });
          assert.deepEqual(github.updates, [
            { ref: main, beforeOid: base, afterOid: head, force: false },
          ]);
          assert.equal(await github.readRef(main), head);
          assert.equal(ledger.getOutboxIntent(repositoryId, intentId)?.observedSha, head);
        } else {
          assert.deepEqual(result, scenario.expected);
          assert.deepEqual(github.updates, []);
          assert.equal(ledger.getOutboxIntent(repositoryId, intentId), undefined);
        }
      });
    }
  });
});

test("a branch requiring no reviews lands when approvalsSatisfied is true, and blocks when false", async () => {
  await withLedger(async (open) => {
    const ledger = await open();
    const github = new FakeGitHub();
    github.pull(7, head, { approvalsSatisfied: false, writeApprovalOnHead: false });
    github.descends(head, base);
    github.green(head);
    const queue = lander(ledger, github);
    const request: QueueLandingRequest = {
      batchId: "b1-7",
      targetBranch: "main",
      baseSha: base,
      candidateSha: head,
      mode: "fast_path",
      members: [{ prNumber: 7, headSha: head }],
    };
    assert.deepEqual(await queue.land(request), { status: "blocked", reason: "missing_approval" });
    assert.deepEqual(github.updates, []);
    assert.equal(ledger.getOutboxIntent(repositoryId, `land:${repositoryId}:b1-7`), undefined);

    // When the target branch ruleset requires zero reviews (`approvalsSatisfied: true`), landing proceeds.
    github.pull(7, head, { approvalsSatisfied: true, writeApprovalOnHead: false });
    assert.equal((await queue.land(request)).status, "landed");
  });
});

test("the live observer requires a human write holder's approval of the exact head", async () => {
  const now = Date.parse("2026-03-01T10:00:00Z");
  const root = "/repos/octo/repo";
  type Review = { id: number; state: string; login: string; type: string; sha: string };
  let reviews: Review[] = [];
  const permissions = new Map<string, string>();
  const userIds = ["writer", "helper", "labeler", "owner", "unknown"];
  const userId = (login: string) => 1_000 + userIds.indexOf(login);
  const { privateKey: readKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const api = new QueueGitHubPoller({
    appId: "3",
    installationId: "17",
    privateKey: readKey,
    now: () => now,
    fetch: async (target) => {
      const url = new URL(String(target));
      if (url.pathname.endsWith("/access_tokens")) {
        return Response.json(
          {
            token: "read-token",
            permissions: { metadata: "read", contents: "read", pull_requests: "read" },
            expires_at: new Date(now + 3_600_000).toISOString(),
          },
          { status: 201 },
        );
      }
      const path = url.pathname.slice(root.length);
      // A branch that requires no reviews at all.
      if (path === "/rules/branches/main") return Response.json([]);
      if (path === "/branches/main") {
        return Response.json({
          commit: { sha: base },
          protection: { enabled: false, required_status_checks: { contexts: [], checks: [] } },
        });
      }
      if (path === "/pulls/7") {
        return Response.json({
          number: 7,
          state: "open",
          draft: false,
          mergeable: true,
          mergeable_state: "clean",
          labels: [{ name: "queue" }],
          head: { sha: head },
          base: { ref: "main", sha: base, repo: { id: Number(repositoryId) } },
          merged_at: null,
          merge_commit_sha: null,
        });
      }
      if (path === "/pulls/7/reviews") {
        return Response.json(
          reviews.map((review) => ({
            id: review.id,
            state: review.state,
            user: { id: userId(review.login), login: review.login, type: review.type },
            commit_id: review.sha,
          })),
        );
      }
      const login = path.match(/^\/collaborators\/([^/]+)\/permission$/u)?.[1];
      if (login !== undefined) {
        const permission = permissions.get(login);
        if (permission === undefined) return Response.json({}, { status: 502 });
        return Response.json({ permission, user: { id: userId(login), login } });
      }
      return Response.json({}, { status: 404 });
    },
  });
  const observer = createGitHubQueueLandingObserver(api, root);
  const approval = async () => {
    const state = await observer.member(7);
    return [state.approvalsSatisfied, state.writeApprovalOnHead];
  };
  const approved = (login: string, type = "User", sha = head, id = 1): Review => ({
    id,
    state: "APPROVED",
    login,
    type,
    sha,
  });

  // The branch requirement alone is satisfied with no review at all; landing is not.
  assert.deepEqual(await approval(), [true, false]);
  permissions.set("writer", "write");
  reviews = [approved("writer")];
  assert.deepEqual(await approval(), [true, true]);
  // An approval of an older head, or one the reviewer later dismissed, does not count.
  reviews = [approved("writer", "User", base)];
  assert.deepEqual(await approval(), [true, false]);
  reviews = [approved("writer"), { ...approved("writer"), id: 2, state: "DISMISSED" }];
  assert.deepEqual(await approval(), [true, false]);
  // Neither a bot nor a collaborator who can only label or read the repository counts.
  permissions.set("helper", "admin");
  reviews = [approved("helper", "Bot")];
  assert.deepEqual(await approval(), [true, false]);
  for (const permission of ["triage", "read", "none"]) {
    permissions.set("labeler", permission);
    reviews = [approved("labeler")];
    assert.deepEqual(await approval(), [true, false]);
  }
  for (const permission of ["maintain", "admin"]) {
    permissions.set("owner", permission);
    reviews = [approved("owner")];
    assert.deepEqual(await approval(), [true, true]);
  }
  // An unreadable permission is unknown unless another write holder already approved.
  reviews = [approved("unknown")];
  assert.deepEqual(await approval(), [true, null]);
  reviews = [approved("unknown"), approved("writer", "User", head, 2)];
  assert.deepEqual(await approval(), [true, true]);
});

test("the fast path is refused unless exactly one current head is green on the current base", async () => {
  await withLedger(async (open) => {
    const github = new FakeGitHub();
    const queue = lander(await open(), github);
    const select = (members: readonly { prNumber: number; headSha: string }[], baseSha = base) =>
      queue.selectFastPath({ targetBranch: "main", baseSha, members });
    const single = [{ prNumber: 7, headSha: head }];
    github.pull(7, head);
    github.pull(8, otherHead);
    assert.deepEqual(await select([...single, { prNumber: 8, headSha: otherHead }]), {
      eligible: false,
      reason: "batch_size",
    });
    assert.deepEqual(await select([]), { eligible: false, reason: "batch_size" });
    assert.deepEqual(await select(single, external), { eligible: false, reason: "base_moved" });
    assert.deepEqual(await select(single), { eligible: false, reason: "behind_base" });
    github.descends(head, base);
    github.requiredChecks = [];
    assert.deepEqual(await select(single), { eligible: false, reason: "no_required_checks" });
    github.requiredChecks = null;
    assert.deepEqual(await select(single), {
      eligible: false,
      reason: "required_checks_unreadable",
    });
    github.requiredChecks = [build];
    assert.deepEqual(await select(single), { eligible: false, reason: "check_never_reported" });
    github.checkRuns.set(head, [{ ...build, conclusion: "pending" }]);
    assert.deepEqual(await select(single), { eligible: false, reason: "required_check_pending" });
    github.checkRuns.set(head, [{ ...build, appId: 8, conclusion: "success" }]);
    assert.deepEqual(await select(single), { eligible: false, reason: "check_never_reported" });
    // A green check run never masks a commit status of the same name that is not green.
    github.green(head);
    for (const conclusion of ["pending", "failure"] as const) {
      github.statuses.set(head, [{ name: "build", conclusion }]);
      assert.deepEqual(await select(single), {
        eligible: false,
        reason: `required_check_${conclusion === "pending" ? "pending" : "failed"}`,
      });
    }
    github.statuses.set(head, [{ name: "build", conclusion: "success" }]);
    assert.deepEqual(await select(single), { eligible: true, candidateSha: head });
    github.pull(7, otherHead);
    assert.deepEqual(await select(single), { eligible: false, reason: "member_head_changed" });
    await assert.rejects(
      queue.land({ ...speculative("x"), mode: "fast_path", candidateSha: head }),
      /exactly one member/u,
    );
    assert.deepEqual(github.updates, []);
  });
});

test("commit statuses sharing a required check name must also be green", () => {
  const passing = [{ ...build, conclusion: "success" as const }];
  const gate = (statuses: readonly StatusCheck[]) =>
    evaluateQueueCiGate({
      candidateSha: head,
      requiredChecks: [build],
      observation: { sha: head, complete: true, checks: queueLandingChecks(passing, statuses) },
      nowMs: 1,
      missingDeadlineMs: 1,
    });
  assert.deepEqual(gate([]), { status: "passed" });
  assert.deepEqual(gate([{ name: "build", conclusion: "success" }]), { status: "passed" });
  assert.deepEqual(gate([{ name: "lint", conclusion: "failure" }]), { status: "passed" });
  assert.deepEqual(gate([{ name: "build", conclusion: "pending" }]), {
    status: "pending",
    reason: "required_check_pending",
  });
  assert.deepEqual(gate([{ name: "build", conclusion: "failure" }]), {
    status: "failed",
    reason: "required_check_failed",
  });
  // A failing check run stays failing whatever the status says.
  assert.deepEqual(
    queueLandingChecks(
      [{ ...build, conclusion: "failure" }],
      [{ name: "build", conclusion: "pending" }],
    ),
    [{ ...build, conclusion: "failure" }],
  );
});

test("a tested batch lands through compare-and-swap on the exact base", async () => {
  await withLedger(async (open) => {
    const ledger = await open();
    const github = new FakeGitHub();
    readyBatch(github);
    recordBatch(ledger, "b3-1");
    const outcome = await lander(ledger, github).land(speculative("b3-1"));
    assert.deepEqual(outcome, {
      status: "landed",
      intentId: `land:${repositoryId}:b3-1`,
      landedSha: batch,
    });
    assert.deepEqual(github.updates, [
      { ref: main, beforeOid: base, afterOid: batch, force: false },
    ]);
    const intent = ledger.getOutboxIntent(repositoryId, `land:${repositoryId}:b3-1`);
    assert.deepEqual(JSON.parse(intent?.payloadJson ?? "null"), {
      mode: "speculative",
      members: [
        { prNumber: 7, headSha: head },
        { prNumber: 8, headSha: otherHead },
      ],
    });
    assert.equal(intent?.observedSha, batch);
  });
});

test("a speculative candidate must be the exact recorded batch commit", async () => {
  await withLedger(async (open) => {
    const ledger = await open();
    const github = new FakeGitHub();
    readyBatch(github);
    const forged = "f".repeat(40);
    github.descends(forged, base);
    github.green(forged);
    recordBatch(ledger, "b3-1");
    recordBatch(ledger, "shadow", { simulated: true });
    const queue = lander(ledger, github);
    const unknown = { status: "invalid_candidate", reason: "batch_unknown" };
    const mismatch = { status: "invalid_candidate", reason: "batch_mismatch" };
    assert.deepEqual(await queue.land(speculative("absent")), unknown);
    for (const request of [
      // A green, fast-forward commit that is not the one assembled for the batch.
      speculative("b3-1", { candidateSha: forged }),
      speculative("b3-1", { baseSha: external }),
      speculative("b3-1", { members: [...batchMembers].reverse() }),
      speculative("b3-1", { members: batchMembers.slice(0, 1) }),
      speculative("b3-1", {
        members: [
          { prNumber: 7, headSha: head },
          { prNumber: 8, headSha: forged },
        ],
      }),
      // Simulated shadow batches are never landable.
      speculative("shadow"),
    ]) {
      assert.deepEqual(await queue.land(request), mismatch);
    }
    assert.deepEqual(github.updates, []);
    assert.equal(ledger.getOutboxIntent(repositoryId, `land:${repositoryId}:b3-1`), undefined);
    assert.equal((await queue.land(speculative("b3-1"))).status, "landed");
  });
});

test("live re-verification fails closed before any intent or mutation", async () => {
  await withLedger(async (open) => {
    const ledger = await open();
    const github = new FakeGitHub();
    recordBatch(ledger, "b3-1");
    const cases: [() => void, unknown][] = [
      [
        () => {
          github.linearHistoryRequired = true;
        },
        { status: "blocked", reason: "linear_history" },
      ],
      [
        () => {
          github.linearHistoryRequired = null;
        },
        { status: "not_ready", reason: "merge_policy_unreadable" },
      ],
      [
        () => {
          github.mergeMethods = { merge: false, rebase: true };
        },
        { status: "blocked", reason: "merge_method" },
      ],
      [
        () => github.refs.set(main, external),
        { status: "preempted_by_external_merge", intentId: null, observedSha: external },
      ],
      [() => github.pull(8, head), { status: "superseded", reason: "member_head_changed" }],
      ...["required_signatures", "future_rule"].map((ruleType): [() => void, unknown] => [
        () => {
          github.unsupportedRule = ruleType;
        },
        { status: "blocked", reason: "unsupported_ruleset_rule", ruleType },
      ]),
      [
        () => github.pull(8, otherHead, { open: false }),
        { status: "superseded", reason: "member_withdrawn" },
      ],
      [
        () => github.pull(8, otherHead, { draft: true }),
        { status: "superseded", reason: "member_withdrawn" },
      ],
      [
        () => github.pull(8, otherHead, { baseRef: "release" }),
        { status: "superseded", reason: "base_retargeted" },
      ],
      [
        () => github.pull(8, otherHead, { approvalsSatisfied: false }),
        { status: "blocked", reason: "missing_approval" },
      ],
      [
        () => github.pull(8, otherHead, { approvalsSatisfied: null }),
        { status: "not_ready", reason: "approvals_unreadable" },
      ],
      [
        () => github.ancestry.clear(),
        { status: "not_ready", reason: "candidate_not_fast_forward" },
      ],
      [
        () => github.checkRuns.set(batch, [{ ...build, conclusion: "failure" }]),
        {
          status: "checks_unsatisfied",
          gate: { status: "failed", reason: "required_check_failed" },
        },
      ],
      [
        () => github.checkRuns.set(batch, [{ ...build, conclusion: "pending" }]),
        {
          status: "checks_unsatisfied",
          gate: { status: "pending", reason: "required_check_pending" },
        },
      ],
      [
        () => github.checkRuns.delete(batch),
        {
          status: "checks_unsatisfied",
          gate: { status: "checks_missing", reason: "check_never_reported" },
        },
      ],
      [
        () => github.statuses.set(batch, [{ name: "build", conclusion: "failure" }]),
        {
          status: "checks_unsatisfied",
          gate: { status: "failed", reason: "required_check_failed" },
        },
      ],
    ];
    for (const [arrange, expected] of cases) {
      github.refs.set(main, base);
      github.linearHistoryRequired = false;
      github.mergeMethods = { merge: true, rebase: true };
      github.unsupportedRule = null;
      github.statuses.clear();
      readyBatch(github);
      arrange();
      assert.deepEqual(await lander(ledger, github).land(speculative("b3-1")), expected);
    }
    assert.deepEqual(github.updates, []);
    assert.equal(ledger.getOutboxIntent(repositoryId, `land:${repositoryId}:b3-1`), undefined);
  });
});

test("an external merge during the compare-and-swap preempts without blaming members", async () => {
  await withLedger(async (open) => {
    const ledger = await open();
    const github = new FakeGitHub();
    readyBatch(github);
    recordBatch(ledger, "b3-1");
    github.beforeUpdate = () => {
      github.refs.set(main, external);
      github.descends(external, base);
    };
    const outcome = await lander(ledger, github).land(speculative("b3-1"));
    assert.deepEqual(outcome, {
      status: "preempted_by_external_merge",
      intentId: `land:${repositoryId}:b3-1`,
      observedSha: external,
    });
    assert.equal(github.refs.get(main), external);
    const intent = ledger.getOutboxIntent(repositoryId, `land:${repositoryId}:b3-1`);
    assert.equal(intent?.status, queueOutboxStatuses.preemptedByExternalMerge);
    assert.equal(intent?.observedSha, external);
    // The target is free for the next batch, rebuilt on the new base.
    github.beforeUpdate = undefined;
    github.descends(batch, external);
    recordBatch(ledger, "b3-2", { baseSha: external });
    const next = await lander(ledger, github).land(speculative("b3-2", { baseSha: external }));
    assert.equal(next.status, "landed");
  });
});

test("a refusal that leaves the target unchanged is recorded as rejected", async () => {
  await withLedger(async (open) => {
    const ledger = await open();
    const github = new FakeGitHub();
    readyBatch(github);
    recordBatch(ledger, "b3-1");
    github.updateFailure = "refuse";
    assert.deepEqual(await lander(ledger, github).land(speculative("b3-1")), {
      status: "rejected",
      intentId: `land:${repositoryId}:b3-1`,
    });
    assert.equal(github.refs.get(main), base);
    assert.deepEqual(ledger.listUnresolvedOutbox(repositoryId), []);
  });
});

test("a sequential retry of a resolved landing reports its saved outcome", async () => {
  await withLedger(async (open) => {
    const ledger = await open();
    const github = new FakeGitHub();
    readyBatch(github);
    recordBatch(ledger, "b3-1");
    const queue = lander(ledger, github);
    const landed = { status: "landed", intentId: `land:${repositoryId}:b3-1`, landedSha: batch };
    assert.deepEqual(await queue.land(speculative("b3-1")), landed);
    // The target now points at the batch: live re-verification would read an external merge.
    assert.deepEqual(await queue.land(speculative("b3-1")), landed);
    assert.deepEqual(await lander(ledger, github).land(speculative("b3-1")), landed);
    assert.equal(github.updates.length, 1);
    // The same identity with a different plan is never reported as the recorded landing.
    await assert.rejects(
      queue.land(speculative("b3-1", { candidateSha: "f".repeat(40) })),
      /different plan/u,
    );
    assert.equal(github.updates.length, 1);
  });
});

test("concurrent landing and reconciliation of one target never settle an in-flight intent", async () => {
  await withLedger(async (open) => {
    const ledger = await open();
    const github = new FakeGitHub();
    readyBatch(github);
    recordBatch(ledger, "b3-1");
    const queue = lander(ledger, github);
    const concurrent: unknown[] = [];
    github.beforeUpdate = async () => {
      github.beforeUpdate = undefined;
      // The intent is recorded and the compare-and-swap has not reached GitHub yet.
      concurrent.push(
        await queue.reconcile(),
        await lander(ledger, github).reconcile(),
        await queue.land(speculative("b3-1")),
        await lander(ledger, github).land(speculative("b3-2")),
      );
    };
    assert.deepEqual(await queue.land(speculative("b3-1")), {
      status: "landed",
      intentId: `land:${repositoryId}:b3-1`,
      landedSha: batch,
    });
    const inFlight = { status: "in_flight", targetRef: main };
    assert.deepEqual(concurrent, [
      { ready: false, outcomes: [inFlight] },
      { ready: false, outcomes: [inFlight] },
      inFlight,
      inFlight,
    ]);
    assert.equal(
      ledger.getOutboxIntent(repositoryId, `land:${repositoryId}:b3-1`)?.status,
      queueOutboxStatuses.landed,
    );
    assert.equal(github.updates.length, 1);
    assert.deepEqual(await queue.reconcile(), { ready: true, outcomes: [] });
  });
});

test("a lost response stays receipt_pending and is reconciled after a restart", async () => {
  await withLedger(async (open) => {
    let ledger = await open();
    const github = new FakeGitHub();
    readyBatch(github);
    recordBatch(ledger, "b3-1");
    github.updateFailure = "before_apply";
    assert.deepEqual(await lander(ledger, github).land(speculative("b3-1")), {
      status: "receipt_pending",
      intentId: `land:${repositoryId}:b3-1`,
    });
    assert.equal(
      ledger.getOutboxIntent(repositoryId, `land:${repositoryId}:b3-1`)?.status,
      queueOutboxStatuses.receiptPending,
    );
    await ledger.close();

    ledger = await open();
    const restarted = lander(ledger, github);
    // No new landing runs on top of an unknown target state.
    const next = speculative("b3-2", { baseSha: batch, candidateSha: "f".repeat(40) });
    assert.deepEqual(await restarted.land(next), {
      status: "reconciliation_required",
      intentIds: [`land:${repositoryId}:b3-1`],
    });
    github.readFailure = true;
    assert.deepEqual(await restarted.reconcile(), {
      ready: false,
      outcomes: [{ status: "receipt_pending", intentId: `land:${repositoryId}:b3-1` }],
    });
    github.readFailure = false;
    assert.deepEqual(await restarted.reconcile(), {
      ready: false,
      outcomes: [{ status: "receipt_pending", intentId: `land:${repositoryId}:b3-1` }],
    });
    // The accepted update becomes visible after the response timed out.
    github.refs.set(main, batch);
    assert.deepEqual(await restarted.reconcile(), {
      ready: true,
      outcomes: [{ status: "landed", intentId: `land:${repositoryId}:b3-1`, landedSha: batch }],
    });
    assert.deepEqual(await restarted.reconcile(), { ready: true, outcomes: [] });
    assert.equal(github.updates.length, 1);
  });
});

test("reconciliation classifies unapplied, overtaken, and preempted intents from the live ref", async () => {
  await withLedger(async (open) => {
    const ledger = await open();
    const github = new FakeGitHub();
    readyBatch(github);
    let now = 5_000;
    const queue = lander(ledger, github, () => now);
    const intent = (batchId: string) => `land:${repositoryId}:${batchId}`;

    // A crash before the update reached GitHub: the target never moved.
    recordBatch(ledger, "one");
    github.updateFailure = "before_apply";
    assert.equal((await queue.land(speculative("one"))).status, "receipt_pending");
    now += queueLandingReceiptGraceMs - 1;
    assert.deepEqual((await queue.reconcile()).outcomes, [
      { status: "receipt_pending", intentId: intent("one") },
    ]);
    now++;
    assert.deepEqual((await queue.reconcile()).outcomes, [
      { status: "not_applied", intentId: intent("one") },
    ]);

    // The update applied and another push landed on top of it before reconciliation.
    recordBatch(ledger, "two");
    github.updateFailure = "after_apply";
    assert.equal((await queue.land(speculative("two"))).status, "receipt_pending");
    github.refs.set(main, external);
    github.descends(external, batch);
    assert.deepEqual((await queue.reconcile()).outcomes, [
      { status: "landed", intentId: intent("two"), landedSha: batch },
    ]);

    // The update never applied and an external merge moved the target meanwhile.
    const rebuilt = "f".repeat(40);
    github.descends(rebuilt, external);
    github.green(rebuilt);
    recordBatch(ledger, "three", { baseSha: external, batchSha: rebuilt });
    github.updateFailure = "before_apply";
    const three = speculative("three", { baseSha: external, candidateSha: rebuilt });
    assert.equal((await queue.land(three)).status, "receipt_pending");
    const merged = "9".repeat(40);
    github.refs.set(main, merged);
    assert.deepEqual((await queue.reconcile()).outcomes, [
      { status: "preempted_by_external_merge", intentId: intent("three"), observedSha: merged },
    ]);
    assert.deepEqual(ledger.listUnresolvedOutbox(repositoryId), []);
  });
});

test("ephemeral refs stay inside the queue namespace and are created and deleted by CAS", async () => {
  const github = new FakeGitHub();
  const publisher = new QueueEphemeralRefPublisher(github);
  const ref = queueEphemeralRef("services/a", "7");
  await publisher.create(ref, batch);
  assert.equal(github.refs.get(ref), batch);
  assert.deepEqual(github.updates.at(-1), {
    ref,
    beforeOid: zero,
    afterOid: batch,
    force: false,
  });
  await publisher.delete(ref, batch);
  assert.equal(github.refs.has(ref), false);
  assert.deepEqual(github.updates.at(-1), { ref, beforeOid: batch, afterOid: zero, force: true });

  await assert.rejects(publisher.create(main, batch), /namespace/u);
  await assert.rejects(publisher.delete(main, base), /namespace/u);
  await assert.rejects(publisher.create("refs/heads/grom-queue/../main", batch), /Invalid/u);
  await assert.rejects(publisher.create("refs/heads/grom-queue/x", "main"), /Invalid/u);
  // Creation never replaces an existing ref.
  github.refs.set("refs/heads/grom-queue/x", head);
  await assert.rejects(publisher.create("refs/heads/grom-queue/x", batch), /refused/u);
  assert.equal(github.refs.get("refs/heads/grom-queue/x"), head);
  await assert.rejects(publisher.delete("refs/heads/grom-queue/x", batch), /changed/u);
  await publisher.delete("refs/heads/grom-queue/absent", batch);
  assert.equal(github.refs.get(main), base);
});

test("ephemeral ref creation pushes locally built candidates through the push transport", async () => {
  const github = new FakeGitHub();
  const pushed: QueueRefUpdate[] = [];
  const publisher = new QueueEphemeralRefPublisher(github, {
    push: async (update) => {
      pushed.push(update);
      return github.updateRef(update);
    },
  });
  const ref = "refs/heads/grom-queue/batch-1";
  await publisher.create(ref, batch);
  assert.deepEqual(pushed, [{ ref, beforeOid: zero, afterOid: batch, force: false }]);
  // Deletion needs no objects, so it stays a GraphQL compare-and-swap.
  await publisher.delete(ref, batch);
  assert.equal(pushed.length, 1);
  assert.equal(github.refs.has(ref), false);
});

test("push porcelain output is classified per ref, and unknown outcomes stay unknown", () => {
  const ref = "refs/heads/grom-queue/b1";
  const line = (flag: string, summary: string) =>
    `To remote\n${flag}\t${batch}:${ref}\t${summary}\nDone\n`;
  assert.deepEqual(queueRefPushOutcome(line("*", "[new branch]"), ref), { status: "updated" });
  assert.deepEqual(queueRefPushOutcome(line(" ", `${base}..${batch}`), ref), {
    status: "updated",
  });
  assert.deepEqual(queueRefPushOutcome(`-\t:${ref}\t[deleted]\n`, ref), { status: "updated" });
  assert.deepEqual(queueRefPushOutcome(line("!", "[rejected] (stale info)"), ref), {
    status: "refused",
  });
  assert.deepEqual(queueRefPushOutcome(line("!", "[remote rejected] (hook declined)"), ref), {
    status: "refused",
  });
  assert.equal(queueRefPushOutcome(line("!", "[remote failure] (timeout)"), ref), null);
  assert.equal(queueRefPushOutcome(line("*", "[new branch]"), `${ref}-other`), null);
  assert.equal(queueRefPushOutcome("fatal: unable to access remote\n", ref), null);
});

test("the git push transport uploads local objects under a compare-and-swap lease", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "grom-queue-push-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const local = join(root, "local.git");
  const remote = join(root, "remote.git");
  const env = {
    ...gitEnvironment(root),
    GIT_AUTHOR_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  };
  const gitIn = async (directory: string, ...args: string[]) =>
    (
      await execFileAsync("git", [`--git-dir=${directory}`, ...args], { env, encoding: "utf8" })
    ).stdout.trim();
  for (const directory of [local, remote]) {
    await execFileAsync("git", ["init", "--quiet", "--bare", directory], { env });
  }
  // Commits that exist only in the local mirror, as `QueueGitMirror` builds them.
  const tree = await gitIn(local, "hash-object", "-w", "-t", "tree", "/dev/null");
  const first = await gitIn(local, "commit-tree", tree, "-m", "first");
  const second = await gitIn(local, "commit-tree", tree, "-p", first, "-m", "second");
  const unrelated = await gitIn(local, "commit-tree", tree, "-m", "unrelated");
  const remoteRefs = async () =>
    Object.fromEntries(
      (await gitIn(remote, "for-each-ref", "--format=%(refname) %(objectname)"))
        .split("\n")
        .filter((entry) => entry.length > 0)
        .map((entry) => entry.split(" ")),
    );
  const tokens: string[] = [];
  const push = createGitQueueRefPush({
    repositoryPath: local,
    credentialDirectory: root,
    owner: "octo",
    name: "repo",
    tokens: {
      token: async () => {
        tokens.push("minted");
        return "landing-token";
      },
    },
    remote,
  });
  const ephemeral = "refs/heads/grom-queue/b1";

  // Creation uploads the local objects and expects the ref to be absent.
  assert.deepEqual(await push({ ref: ephemeral, beforeOid: zero, afterOid: first, force: false }), {
    status: "updated",
  });
  assert.deepEqual(
    await push({ ref: ephemeral, beforeOid: zero, afterOid: second, force: false }),
    { status: "refused" },
  );
  assert.deepEqual(await remoteRefs(), { [ephemeral]: first });

  assert.deepEqual(await push({ ref: main, beforeOid: zero, afterOid: first, force: false }), {
    status: "updated",
  });
  assert.deepEqual(await push({ ref: main, beforeOid: first, afterOid: second, force: false }), {
    status: "updated",
  });
  // A non-forced update must be a fast-forward even though the lease would allow it.
  const pushesBefore = tokens.length;
  assert.deepEqual(
    await push({ ref: main, beforeOid: second, afterOid: unrelated, force: false }),
    { status: "refused" },
  );
  assert.equal(tokens.length, pushesBefore);
  // A stale expectation never applies, even when forced.
  assert.deepEqual(await push({ ref: main, beforeOid: first, afterOid: unrelated, force: true }), {
    status: "refused",
  });
  assert.equal((await remoteRefs())[main], second);

  assert.deepEqual(await push({ ref: ephemeral, beforeOid: first, afterOid: zero, force: true }), {
    status: "updated",
  });
  assert.deepEqual(await remoteRefs(), { [main]: second });

  const unreachable = createGitQueueRefPush({
    repositoryPath: local,
    credentialDirectory: root,
    owner: "octo",
    name: "repo",
    tokens: { token: async () => "landing-token" },
    remote: join(root, "missing.git"),
  });
  await assert.rejects(
    unreachable({ ref: ephemeral, beforeOid: zero, afterOid: first, force: false }),
    /outcome is unknown/u,
  );
});

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });

function tokenFetch(granted: Record<string, string>, bodies: unknown[]): typeof fetch {
  return async (target, init = {}) => {
    const url = new URL(String(target));
    assert.equal(url.href, "https://api.github.com/app/installations/17/access_tokens");
    assert.equal(init.method, "POST");
    bodies.push(JSON.parse(String(init.body)));
    return Response.json(
      {
        token: "landing-token",
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        permissions: granted,
      },
      { status: 201 },
    );
  };
}

test("the landing token is repository-scoped and must carry exactly the narrowed grants", async () => {
  const bodies: unknown[] = [];
  const provider = (granted: Record<string, string>) =>
    new QueueLandingTokenProvider({
      appId: "3",
      installationId: "17",
      privateKey,
      repositoryId,
      fetch: tokenFetch(granted, bodies),
    });
  assert.equal(await provider({ contents: "write", metadata: "read" }).token(), "landing-token");
  assert.deepEqual(bodies, [
    { repository_ids: [20002], permissions: { metadata: "read", contents: "write" } },
  ]);
  for (const granted of [
    { metadata: "read", contents: "read" },
    { metadata: "read" },
    { metadata: "read", contents: "write", pull_requests: "write" },
    { metadata: "read", contents: "write", administration: "read" },
  ]) {
    await assert.rejects(provider(granted).token(), QueueLandingTokenRejected);
  }
});

test("the workflow landing token is minted fresh per landing and must carry exactly its grants", async () => {
  const bodies: unknown[] = [];
  const exact = { metadata: "read", contents: "write", workflows: "write" };
  const provider = (granted: Record<string, string>) =>
    new QueueWorkflowLandingTokenProvider({
      appId: "3",
      installationId: "17",
      privateKey,
      repositoryId,
      fetch: tokenFetch(granted, bodies),
    });
  const tokens = provider(exact);
  assert.equal(await tokens.token(), "landing-token");
  assert.equal(await tokens.token(), "landing-token");
  // Never cached: every landing requests its own repository-scoped token with the exact set.
  const requested = { repository_ids: [20002], permissions: exact };
  assert.deepEqual(bodies, [requested, requested]);
  for (const granted of [
    { metadata: "read", contents: "write" },
    { metadata: "read", contents: "write", workflows: "read" },
    { metadata: "read", contents: "read", workflows: "write" },
    { metadata: "read", workflows: "write" },
    { metadata: "read", contents: "write", workflows: "write", pull_requests: "write" },
  ]) {
    await assert.rejects(provider(granted).token(), QueueWorkflowLandingTokenRejected);
  }
});

test("only an isolated single-member fast-path landing of a workflow change gets the workflow write", () => {
  const fastPath = {
    mode: "fast_path",
    members: [{ prNumber: 7, headSha: head }],
    candidateSha: head,
  } as const;
  const isolatedRequest = { ...fastPath, path: queueWorkflowIsolatedPath };
  const decide = (
    workflowChanges: "block" | "isolated",
    touchesWorkflows: boolean,
    request: Parameters<typeof queueLandingWriteAuthority>[0]["request"],
  ) => queueLandingWriteAuthority({ workflowChanges, touchesWorkflows, request });
  assert.equal(decide("isolated", true, isolatedRequest), "workflow");
  assert.equal(decide("block", true, isolatedRequest), "refused");
  assert.equal(decide("isolated", true, fastPath), "refused");
  assert.equal(decide("block", true, fastPath), "refused");
  assert.equal(
    decide("isolated", true, {
      ...isolatedRequest,
      mode: "speculative",
      candidateSha: batch,
      members: batchMembers,
    }),
    "refused",
  );
  assert.equal(
    decide("isolated", true, {
      ...isolatedRequest,
      members: [
        { prNumber: 7, headSha: head },
        { prNumber: 8, headSha: otherHead },
      ],
    }),
    "refused",
  );
  assert.equal(decide("isolated", true, { ...isolatedRequest, candidateSha: batch }), "refused");
  assert.equal(decide("isolated", false, fastPath), "standard");
  assert.equal(decide("block", false, fastPath), "standard");
  assert.equal(decide("isolated", false, isolatedRequest), "refused");
  // A native stack's prefix may carry a workflow change only on the planned isolated path, at its
  // top head, under `isolated`.
  const stackRequest = {
    mode: "stack",
    members: [
      { prNumber: 7, headSha: head },
      { prNumber: 8, headSha: otherHead },
    ],
    candidateSha: otherHead,
  } as const;
  const isolatedStack = { ...stackRequest, path: queueWorkflowIsolatedPath };
  assert.equal(decide("isolated", true, isolatedStack), "workflow");
  assert.equal(decide("block", true, isolatedStack), "refused");
  assert.equal(decide("isolated", true, stackRequest), "refused");
  assert.equal(decide("isolated", true, { ...isolatedStack, candidateSha: head }), "refused");
  assert.equal(decide("isolated", false, stackRequest), "standard");
  assert.equal(decide("isolated", false, isolatedStack), "refused");
  assert.equal(touchesQueueWorkflows([".github/workflows/ci.yml"]), true);
  assert.equal(touchesQueueWorkflows(["src/a.ts", ".github/workflows"]), true);
  assert.equal(touchesQueueWorkflows([".github/actions/setup/action.yml"]), false);
  assert.equal(touchesQueueWorkflows([".github/workflows-old/ci.yml", "src/a.ts"]), false);
});

test("an isolated workflow landing writes once through a freshly opened workflow transport", async () => {
  await withLedger(async (open) => {
    const ledger = await open();
    const github = new FakeGitHub();
    github.pull(7, head);
    github.descends(head, base);
    github.green(head);
    const workflowUpdates: QueueRefUpdate[] = [];
    let opened = 0;
    let authority: Awaited<ReturnType<QueueLanderOptions["verifyAuthority"]>> =
      "verified_workflow_isolated";
    let openWorkflowLanding: QueueLanderOptions["openWorkflowLanding"] = async () => {
      opened += 1;
      // The workflow token is minted before the durable intent, so a refusal records nothing.
      assert.deepEqual(ledger.listUnresolvedOutbox(repositoryId), []);
      return {
        updateRef: (update) => {
          workflowUpdates.push(update);
          return github.updateRef(update);
        },
      };
    };
    const queue = () =>
      new QueueLander({
        repositoryId,
        ledger,
        transport: github,
        observer: github,
        now: () => 5_000,
        verifyAuthority: async () => authority,
        ...(openWorkflowLanding === undefined ? {} : { openWorkflowLanding }),
      });
    const members = [{ prNumber: 7, headSha: head }];
    const request = (batchId: string, overrides: Partial<QueueLandingRequest> = {}) => ({
      batchId,
      targetBranch: "main",
      baseSha: base,
      candidateSha: head,
      mode: "fast_path" as const,
      members,
      path: queueWorkflowIsolatedPath,
      ...overrides,
    });

    // A moved head, a red required check, or a head behind the base never opens the write.
    github.pull(7, otherHead);
    assert.deepEqual(await queue().land(request("moved")), {
      status: "superseded",
      reason: "member_head_changed",
    });
    github.pull(7, head);
    github.checkRuns.set(head, [{ ...build, conclusion: "failure" }]);
    assert.deepEqual(await queue().land(request("red")), {
      status: "checks_unsatisfied",
      gate: { status: "failed", reason: "required_check_failed" },
    });
    github.green(head);
    github.ancestry.clear();
    assert.deepEqual(await queue().land(request("behind")), {
      status: "not_ready",
      reason: "candidate_not_fast_forward",
    });
    assert.deepEqual(
      await queue().selectFastPath({ targetBranch: "main", baseSha: base, members }),
      { eligible: false, reason: "behind_base" },
    );
    github.descends(head, base);

    // The landing must be planned as isolated, and the authority must confirm a workflow change.
    authority = "verified";
    assert.deepEqual(await queue().land(request("unconfirmed")), {
      status: "not_ready",
      reason: "landing_authority_unavailable",
    });
    authority = "verified_workflow_isolated";
    const { path: _isolated, ...unplanned } = request("unplanned");
    assert.deepEqual(await queue().land(unplanned), {
      status: "blocked",
      reason: "workflow_permission_required",
    });
    await assert.rejects(
      queue().land(request("speculative", { mode: "speculative", candidateSha: batch })),
      /Invalid queue landing request/u,
    );

    // A token GitHub would not grant exactly, or no workflow transport at all, fails closed.
    const unavailable = openWorkflowLanding;
    openWorkflowLanding = async () => {
      throw new QueueWorkflowLandingTokenRejected();
    };
    assert.deepEqual(await queue().land(request("rejected")), {
      status: "not_ready",
      reason: "workflow_permission_unavailable",
    });
    openWorkflowLanding = undefined;
    assert.deepEqual(await queue().land(request("missing")), {
      status: "not_ready",
      reason: "workflow_permission_unavailable",
    });
    assert.deepEqual(github.updates, []);
    assert.deepEqual(ledger.listUnresolvedOutbox(repositoryId), []);
    assert.equal(opened, 0);

    openWorkflowLanding = unavailable;
    github.beforeUpdate = () => {
      const [intent] = ledger.listUnresolvedOutbox(repositoryId);
      assert.equal(intent?.status, queueOutboxStatuses.pending);
      assert.equal(
        intent?.payloadJson,
        JSON.stringify({
          mode: "fast_path",
          path: "workflow_isolated",
          members: [{ prNumber: 7, headSha: head }],
        }),
      );
    };
    assert.deepEqual(await queue().land(request("isolated")), {
      status: "landed",
      intentId: `land:${repositoryId}:isolated`,
      landedSha: head,
      path: "workflow_isolated",
    });
    assert.equal(opened, 1);
    const landed = [{ ref: main, beforeOid: base, afterOid: head, force: false }];
    assert.deepEqual(workflowUpdates, landed);
    assert.deepEqual(github.updates, landed);
    // A retry reports the recorded landing without minting another workflow token.
    assert.equal((await queue().land(request("isolated"))).status, "landed");
    assert.equal(opened, 1);
  });
});

test("the fast path tells a head behind the base from unreadable ancestry", async () => {
  await withLedger(async (open) => {
    const ledger = await open();
    const github = new FakeGitHub();
    github.pull(7, head);
    github.green(head);
    const members = [{ prNumber: 7, headSha: head }];
    const select = () =>
      lander(ledger, github).selectFastPath({ targetBranch: "main", baseSha: base, members });
    assert.deepEqual(await select(), { eligible: false, reason: "behind_base" });
    github.contains = async () => {
      throw new Error("GitHub compare is unavailable");
    };
    assert.deepEqual(await select(), { eligible: false, reason: "ancestry_unreadable" });
  });
});

test("a lost isolated workflow landing reconciles with its path and landed head", async () => {
  await withLedger(async (open) => {
    const ledger = await open();
    const github = new FakeGitHub();
    github.pull(7, head);
    github.descends(head, base);
    github.green(head);
    github.updateFailure = "after_apply";
    const queue = new QueueLander({
      repositoryId,
      ledger,
      transport: github,
      observer: github,
      now: () => 5_000,
      verifyAuthority: async () => "verified_workflow_isolated",
      openWorkflowLanding: async () => github,
    });
    const intentId = `land:${repositoryId}:lost`;
    const pending = await queue.land({
      batchId: "lost",
      targetBranch: "main",
      baseSha: base,
      candidateSha: head,
      mode: "fast_path",
      members: [{ prNumber: 7, headSha: head }],
      path: queueWorkflowIsolatedPath,
    });
    assert.deepEqual(pending, { status: "receipt_pending", intentId });
    assert.deepEqual(queueLandingLogFields(pending, queueWorkflowIsolatedPath), {
      status: "receipt_pending",
      landingPath: "workflow_isolated",
    });
    const { outcomes } = await queue.reconcile();
    assert.deepEqual(outcomes, [
      { status: "landed", intentId, landedSha: head, path: "workflow_isolated" },
    ]);
    // The reconciled log line names the path and the landed head without the caller's help.
    assert.deepEqual(queueLandingLogFields(outcomes[0]), {
      status: "landed",
      landingPath: "workflow_isolated",
      exactHead: head,
    });
    assert.deepEqual(
      queueLandingLogFields({ status: "landed", intentId: "other", landedSha: batch }),
      { status: "landed" },
    );
    assert.equal(queueLandingLogFields("landed"), null);
    assert.equal(queueLandingLogFields({ status: 1 }), null);
  });
});

test("the GitHub transport uses GraphQL updateRefs with beforeOid and classifies receipts", async () => {
  const requests: { method: string; url: string; body: unknown; auth: string | null }[] = [];
  let reply = (): Response => Response.json({ data: { updateRefs: { clientMutationId: null } } });
  const reads: string[] = [];
  let minted = 0;
  const transport = new GitHubQueueRefTransport({
    tokens: {
      token: async () => {
        minted += 1;
        return "landing-token";
      },
    },
    reader: {
      readRef: async (ref) => {
        reads.push(ref);
        return batch;
      },
    },
    owner: "octo",
    name: "repo",
    repositoryNodeId: "R_kgDOAbc",
    fetch: async (target, init = {}) => {
      assert.equal(init.redirect, "error");
      requests.push({
        method: String(init.method),
        url: String(target),
        body: init.body === undefined ? null : JSON.parse(String(init.body)),
        auth: new Headers(init.headers).get("authorization"),
      });
      return reply();
    },
  });
  const update = { ref: main, beforeOid: base, afterOid: batch, force: false };
  assert.deepEqual(await transport.updateRef(update), { status: "updated" });
  assert.equal(requests[0]?.url, "https://api.github.com/graphql");
  assert.equal(requests[0]?.method, "POST");
  assert.equal(requests[0]?.auth, "Bearer landing-token");
  const body = requests[0]?.body as { query: string; variables: unknown };
  assert.match(body.query, /updateRefs\(input: \$input\)/u);
  assert.deepEqual(body.variables, {
    input: {
      repositoryId: "R_kgDOAbc",
      refUpdates: [{ name: main, beforeOid: base, afterOid: batch, force: false }],
    },
  });

  reply = () => Response.json({ data: { updateRefs: null }, errors: [{ message: "stale" }] });
  assert.deepEqual(await transport.updateRef(update), { status: "refused" });
  reply = () => Response.json({ message: "Validation Failed" }, { status: 422 });
  assert.deepEqual(await transport.updateRef(update), { status: "refused" });
  reply = () => new Response(null, { status: 408 });
  await assert.rejects(transport.updateRef(update), /HTTP 408/u);
  reply = () => new Response("bad gateway", { status: 502 });
  await assert.rejects(transport.updateRef(update), /unknown/u);
  reply = () => Response.json({ data: {} });
  await assert.rejects(transport.updateRef(update), /unknown/u);
  await assert.rejects(transport.updateRef({ ...update, afterOid: base }), /Invalid/u);
  await assert.rejects(transport.updateRef({ ...update, ref: "main" }), /Invalid/u);
  // The transport never falls back to a non-CAS REST ref update.
  assert.deepEqual([...new Set(requests.map(({ method }) => method))], ["POST"]);

  // Live ref reads go through the read-only reader and never mint the landing token.
  const mintedBeforeRead = minted;
  assert.equal(await transport.readRef(main), batch);
  assert.deepEqual(reads, [main]);
  assert.equal(minted, mintedBeforeRead);
});

test("live ref reads use the read-only branch endpoint", async () => {
  const paths: string[] = [];
  let reply: QueueGitHubResponse = { status: 200, headers: new Headers(), body: null };
  const reader = createGitHubQueueRefReader(
    {
      get: async (path) => {
        paths.push(path);
        return reply;
      },
    },
    "/repos/octo/repo",
  );
  reply = { status: 200, headers: new Headers(), body: { name: "main", commit: { sha: batch } } };
  assert.equal(await reader.readRef(main), batch);
  assert.equal(paths.at(-1), "/repos/octo/repo/branches/main");
  // A conditional read that GitHub confirms unchanged still carries the cached branch.
  reply = { status: 304, headers: new Headers(), body: { name: "main", commit: { sha: base } } };
  assert.equal(await reader.readRef(main), base);
  reply = { status: 404, headers: new Headers(), body: { message: "Branch not found" } };
  assert.equal(await reader.readRef("refs/heads/grom-queue/%2F/batch-9"), null);
  assert.equal(paths.at(-1), "/repos/octo/repo/branches/grom-queue%2F%252F%2Fbatch-9");
  reply = { status: 200, headers: new Headers(), body: { name: "other", commit: { sha: batch } } };
  await assert.rejects(reader.readRef(main), /different ref/u);
  reply = { status: 502, headers: new Headers(), body: null };
  await assert.rejects(reader.readRef(main), /HTTP 502/u);
  await assert.rejects(reader.readRef("main"), /Invalid/u);
});

test("parsePull and observeBranchPolicy enforce mergeable and strictRequiredChecks contracts", async () => {
  const basePull = {
    number: 7,
    state: "open",
    draft: false,
    mergeable_state: "unknown",
    head: { sha: head, repo: { id: 20002 } },
    base: { ref: "main", sha: base, repo: { id: 20002 } },
    merged_at: null,
    merge_commit_sha: null,
  };
  assert.equal(parsePull({ ...basePull, mergeable: null }).mergeable, null);
  assert.equal(parsePull({ ...basePull, mergeable: true }).mergeable, true);
  assert.equal(parsePull({ ...basePull, mergeable: false }).mergeable, false);
  assert.throws(() => parsePull(basePull), /Invalid Queue GitHub observation/u);
  assert.throws(
    () => parsePull({ ...basePull, mergeable: "true" }),
    /Invalid Queue GitHub observation/u,
  );

  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const policyOf = async (rules: unknown[], protection: Record<string, unknown>) => {
    const api = new QueueGitHubPoller({
      appId: "3",
      installationId: "17",
      privateKey,
      fetch: async (url) => {
        const pathname = new URL(String(url)).pathname;
        if (pathname.endsWith("/access_tokens")) {
          return Response.json(
            {
              token: "fixture-token",
              permissions: { metadata: "read", contents: "read", pull_requests: "read" },
              expires_at: new Date(3_601_000).toISOString(),
            },
            { status: 201 },
          );
        }
        const path = pathname.replace("/repos/octo/repo", "");
        if (path === "/rules/branches/main") return Response.json(rules);
        if (path === "/branches/main") return Response.json({ commit: { sha: base }, protection });
        return Response.json({}, { status: 404 });
      },
      now: () => 1_000,
    });
    return observeBranchPolicy(api, "/repos/octo/repo", "main");
  };

  const simple = await policyOf(
    [
      {
        type: "required_status_checks",
        parameters: {
          strict_required_status_checks_policy: false,
          required_status_checks: [{ context: "build", integration_id: 7 }],
        },
      },
    ],
    { enabled: false, required_status_checks: { contexts: [], checks: [] } },
  );
  assert.equal(simple.policy?.strictRequiredChecks, false);

  const strictRuleset = await policyOf(
    [
      {
        type: "required_status_checks",
        parameters: {
          strict_required_status_checks_policy: true,
          required_status_checks: [{ context: "build", integration_id: 7 }],
        },
      },
    ],
    { enabled: false, required_status_checks: { contexts: [], checks: [] } },
  );
  assert.equal(strictRuleset.policy?.strictRequiredChecks, true);

  const strictLegacy = await policyOf([], {
    enabled: true,
    required_status_checks: {
      strict: true,
      contexts: [],
      checks: [{ context: "build", app_id: 7 }],
    },
  });
  assert.equal(strictLegacy.policy?.strictRequiredChecks, true);
  assert.equal(strictLegacy.policy?.legacyProtection, true);
});

test("QueueLander vetoes merge_conflict, github_merge_blocked, and strict mergeability before CAS, and fast-path skips mergeable null", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "queue-landing-mergeability-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledger = await openQueueRepository(join(dir, "queue.sqlite"));
  t.after(() => ledger.close());

  const github = new FakeGitHub();
  readyBatch(github);
  github.descends(head, base);
  github.green(head);
  const lander = new QueueLander({
    repositoryId,
    ledger,
    transport: github,
    observer: github,
    verifyAuthority: async () => "verified",
    now: () => 1_000,
  });

  // Fast-path skips mergeable: null and mergeable: false / dirty.
  github.pull(7, head, { mergeable: null, mergeableState: null });
  assert.deepEqual(
    await lander.selectFastPath({
      targetBranch: "main",
      baseSha: base,
      members: [{ prNumber: 7, headSha: head }],
    }),
    { eligible: false, reason: "mergeability_pending" },
  );
  github.pull(7, head, { mergeable: false, mergeableState: "dirty" });
  assert.deepEqual(
    await lander.selectFastPath({
      targetBranch: "main",
      baseSha: base,
      members: [{ prNumber: 7, headSha: head }],
    }),
    { eligible: false, reason: "merge_conflict" },
  );

  // Speculative landing vetoes dirty / mergeable: false / blocked with 0 ref updates and 0 outbox intents.
  github.pull(8, otherHead, { mergeable: true, mergeableState: "clean" });
  recordBatch(ledger, "batch-dirty");
  github.pull(7, head, { mergeable: null, mergeableState: "dirty" });
  assert.deepEqual(await lander.land(speculative("batch-dirty")), {
    status: "blocked",
    reason: "merge_conflict",
  });
  assert.equal(github.updates.length, 0);
  assert.equal(ledger.getOutboxIntent(repositoryId, `land:${repositoryId}:batch-dirty`), undefined);

  recordBatch(ledger, "batch-blocked");
  github.pull(7, head, { mergeable: true, mergeableState: "blocked" });
  assert.deepEqual(await lander.land(speculative("batch-blocked")), {
    status: "blocked",
    reason: "github_merge_blocked",
  });
  assert.equal(github.updates.length, 0);
  assert.equal(
    ledger.getOutboxIntent(repositoryId, `land:${repositoryId}:batch-blocked`),
    undefined,
  );

  // Strict mergeability withholds mergeable: null as not_ready: mergeability_pending.
  github.strictMergeability = true;
  recordBatch(ledger, "batch-strict-null");
  github.pull(7, head, { mergeable: null, mergeableState: null });
  assert.deepEqual(await lander.land(speculative("batch-strict-null")), {
    status: "not_ready",
    reason: "mergeability_pending",
  });
  assert.equal(github.updates.length, 0);

  // Non-strict ruleset allows speculative mergeable: null (non-dirty, non-blocked) to land.
  github.strictMergeability = false;
  assert.equal((await lander.land(speculative("batch-strict-null"))).status, "landed");
  assert.equal(github.updates.length, 1);
});

// A native stack `main <- 11 <- 12 <- 13` on `base`: every layer green, approved against the
// trunk, and each head containing the one below it.
const layer1 = "1".repeat(40);
const layer2 = "2".repeat(40);
const layer3 = "3".repeat(40);
const stackMerge = "4".repeat(40);
const stackLayers = [
  { prNumber: 11, headSha: layer1 },
  { prNumber: 12, headSha: layer2 },
  { prNumber: 13, headSha: layer3 },
] as const;
const stackOf = (position: number) => ({
  number: 4,
  position,
  size: 3,
  baseRef: "main",
});

function stackedGitHub(): FakeGitHub {
  const github = new FakeGitHub();
  for (const [index, { prNumber, headSha }] of stackLayers.entries()) {
    github.pull(prNumber, headSha, {
      baseRef: index === 0 ? "main" : `layer-${index}`,
      stack: stackOf(index + 1),
    });
    github.green(headSha);
  }
  for (const [descendant, ancestors] of [
    [layer1, [base]],
    [layer2, [layer1, base]],
    [layer3, [layer2, layer1, base]],
  ] as const) {
    for (const ancestor of ancestors) github.descends(descendant, ancestor);
  }
  return github;
}

function stackRequest(
  batchId = "stack-1",
  overrides: Partial<QueueLandingRequest> = {},
): QueueLandingRequest {
  return {
    batchId,
    targetBranch: "main",
    baseSha: base,
    candidateSha: layer3,
    mode: "stack",
    stack: { number: 4 },
    members: stackLayers,
    ...overrides,
  };
}

// What GitHub shows once it executed the stack merge on `onto`: one merge commit whose parents
// are the target tip at execution and the top head, with every layer merged.
function applyStackMerge(github: FakeGitHub, onto = base): void {
  github.refs.set(main, stackMerge);
  github.parents.set(stackMerge, [onto, layer3]);
  for (const ancestor of [onto, base, layer3, layer2, layer1]) {
    github.descends(stackMerge, ancestor);
  }
  for (const { prNumber } of stackLayers) {
    const pull = github.pulls.get(prNumber);
    if (pull !== undefined) {
      github.pulls.set(prNumber, {
        ...pull,
        open: false,
        merged: true,
        mergeCommitSha: stackMerge,
      });
    }
  }
}

class FakeStackMerge implements QueueStackMergeTransport {
  readonly submissions: { prNumber: number; headSha: string; mergeMethod: string }[] = [];
  readonly reads: string[] = [];
  onSubmit: () => QueueStackMergeSubmission = () => ({
    status: "pending",
    receiptRef: "merge-uuid-1",
  });
  readonly results: (QueueStackMergeResult | null | (() => QueueStackMergeResult | null))[] = [];

  async submitStackMerge(input: {
    readonly prNumber: number;
    readonly headSha: string;
    readonly mergeMethod: "merge" | "rebase" | "squash";
  }): Promise<QueueStackMergeSubmission> {
    this.submissions.push({ ...input });
    return this.onSubmit();
  }

  async readStackMerge(prNumber: number, receiptRef: string) {
    this.reads.push(`${String(prNumber)}:${receiptRef}`);
    const next =
      this.results.length === 0 ? { status: "pending" as const, receiptRef } : this.results.shift();
    if (next === undefined) throw new Error("unreachable");
    return typeof next === "function" ? next() : next;
  }
}

function stackLander(
  ledger: SqliteQueueRepository,
  github: FakeGitHub,
  merges: FakeStackMerge | undefined,
  clock: { now: number },
  verifyAuthority: QueueLanderOptions["verifyAuthority"] = async () => "verified",
) {
  return new QueueLander({
    repositoryId,
    ledger,
    transport: github,
    observer: github,
    ...(merges === undefined ? {} : { stackTransport: merges }),
    now: () => clock.now,
    sleep: async (ms) => {
      clock.now += ms;
    },
    verifyAuthority,
  });
}

const stackIntentId = (batchId = "stack-1") => `land:${repositoryId}:${batchId}`;

test("a native stack lands atomically through GitHub's stack merge after live verification", async () => {
  await withLedger(async (open) => {
    const ledger = await open();
    const github = stackedGitHub();
    const merges = new FakeStackMerge();
    const clock = { now: 5_000 };
    merges.onSubmit = () => {
      // The durable intent exists before GitHub is touched.
      const recorded = ledger.getOutboxIntent(repositoryId, stackIntentId());
      assert.equal(recorded?.status, queueOutboxStatuses.pending);
      assert.equal(recorded?.kind, "merge_stack");
      assert.equal(recorded?.expectedOldSha, base);
      assert.equal(recorded?.newSha, layer3);
      return { status: "pending", receiptRef: "merge-uuid-1" };
    };
    merges.results.push({ status: "pending", receiptRef: "merge-uuid-1" }, () => {
      applyStackMerge(github);
      return { status: "merged", sha: stackMerge };
    });
    const outcome = await stackLander(ledger, github, merges, clock).land(stackRequest());
    assert.deepEqual(outcome, {
      status: "landed",
      intentId: stackIntentId(),
      landedSha: stackMerge,
      landedOnMovedBase: false,
      guardedHead: layer3,
    });
    // Exactly one submission for the top, guarded by its exact head; no compare-and-swap.
    assert.deepEqual(merges.submissions, [{ prNumber: 13, headSha: layer3, mergeMethod: "merge" }]);
    assert.deepEqual(merges.reads, ["13:merge-uuid-1", "13:merge-uuid-1"]);
    assert.deepEqual(github.updates, []);
    const intent = ledger.getOutboxIntent(repositoryId, stackIntentId());
    assert.equal(intent?.status, queueOutboxStatuses.landed);
    assert.equal(intent?.receiptRef, "merge-uuid-1");
    assert.equal(intent?.observedSha, stackMerge);
    assert.equal(intent?.landedBaseSha, base);
    assert.deepEqual(JSON.parse(intent?.payloadJson ?? "{}"), {
      mode: "stack",
      stackNumber: 4,
      members: stackLayers,
      mergeMethod: "merge",
    });
    // A retry of the same landing reports it instead of submitting again.
    const retry = await stackLander(ledger, github, merges, clock).land(stackRequest());
    assert.equal(retry.status, "landed");
    assert.equal(merges.submissions.length, 1);
  });
});

test("a stack merge on a target that moved during GitHub's execution is recorded as such", async () => {
  await withLedger(async (open) => {
    const ledger = await open();
    const github = stackedGitHub();
    const merges = new FakeStackMerge();
    merges.onSubmit = () => {
      applyStackMerge(github, external);
      return { status: "merged", sha: stackMerge };
    };
    const outcome = await stackLander(ledger, github, merges, { now: 5_000 }).land(stackRequest());
    assert.deepEqual(outcome, {
      status: "landed",
      intentId: stackIntentId(),
      landedSha: stackMerge,
      landedOnMovedBase: true,
      guardedHead: layer3,
    });
    assert.equal(ledger.getOutboxIntent(repositoryId, stackIntentId())?.landedBaseSha, external);
  });
});

test("stack verification refuses before any intent or submission", async () => {
  await withLedger(async (open) => {
    const ledger = await open();
    const clock = { now: 5_000 };
    const refusals: [string, (github: FakeGitHub) => void, unknown][] = [
      [
        "moved-head",
        (github) => github.pull(12, otherHead, { baseRef: "layer-1", stack: stackOf(2) }),
        { status: "superseded", reason: "member_head_changed" },
      ],
      [
        "moved-target",
        (github) => github.refs.set(main, external),
        { status: "preempted_by_external_merge", intentId: null, observedSha: external },
      ],
      [
        "unapproved-middle",
        (github) =>
          github.pull(12, layer2, {
            baseRef: "layer-1",
            stack: stackOf(2),
            approvalsSatisfied: false,
          }),
        { status: "blocked", reason: "missing_approval" },
      ],
      [
        "left-stack",
        (github) => github.pull(12, layer2, { baseRef: "layer-1", stack: null }),
        { status: "superseded", reason: "stack_changed" },
      ],
      [
        "bottom-elsewhere",
        (github) => github.pull(11, layer1, { baseRef: "feature", stack: stackOf(1) }),
        { status: "superseded", reason: "stack_changed" },
      ],
      [
        "not-linear",
        (github) => github.ancestry.delete(`${layer3}>${layer2}`),
        { status: "not_ready", reason: "stack_not_linear" },
      ],
      [
        "behind-target",
        (github) => github.ancestry.delete(`${layer3}>${base}`),
        { status: "not_ready", reason: "candidate_not_fast_forward" },
      ],
      [
        "no-method",
        (github) => {
          github.linearHistoryRequired = true;
          github.mergeMethods = { merge: true, rebase: false };
        },
        { status: "blocked", reason: "merge_method" },
      ],
    ];
    for (const [name, change, expected] of refusals) {
      const github = stackedGitHub();
      change(github);
      const merges = new FakeStackMerge();
      const batchId = `refuse-${name}`;
      assert.deepEqual(
        await stackLander(ledger, github, merges, clock).land(stackRequest(batchId)),
        expected,
        name,
      );
      assert.deepEqual(merges.submissions, [], name);
      assert.equal(ledger.getOutboxIntent(repositoryId, stackIntentId(batchId)), undefined, name);
    }

    // A failing required check on any member blocks the whole stack.
    const github = stackedGitHub();
    github.checkRuns.set(layer2, [{ ...build, conclusion: "failure" }]);
    const failing = await stackLander(ledger, github, new FakeStackMerge(), clock).land(
      stackRequest("refuse-checks"),
    );
    assert.equal(failing.status, "checks_unsatisfied");

    // The landing authority refuses a workflow change anywhere in the prefix.
    const workflow = await stackLander(
      ledger,
      stackedGitHub(),
      new FakeStackMerge(),
      clock,
      async () => "workflow_permission_required",
    ).land(stackRequest("refuse-workflow"));
    assert.deepEqual(workflow, { status: "blocked", reason: "workflow_permission_required" });

    // Without GitHub's stack merge transport, no stack is landed.
    const unavailable = await stackLander(ledger, stackedGitHub(), undefined, clock).land(
      stackRequest("no-transport"),
    );
    assert.deepEqual(unavailable, { status: "not_ready", reason: "landing_authority_unavailable" });
    assert.deepEqual(ledger.listUnresolvedOutbox(repositoryId), []);
  });
});

test("the stack merge method follows linear history and the allowed methods", async () => {
  const method = (
    linearHistoryRequired: boolean | null,
    mergeMethods: { merge: boolean; rebase: boolean; squash?: boolean },
  ) => queueStackMergeMethod({ linearHistoryRequired, mergeMethods });
  assert.equal(method(false, { merge: true, rebase: true, squash: true }), "merge");
  assert.equal(method(false, { merge: false, rebase: true, squash: true }), "rebase");
  assert.equal(method(false, { merge: false, rebase: false, squash: true }), "squash");
  assert.equal(method(true, { merge: true, rebase: true, squash: true }), "rebase");
  assert.equal(method(true, { merge: true, rebase: false, squash: true }), "squash");
  // A squash setting that was not read is not an allowed method.
  assert.equal(method(true, { merge: true, rebase: false }), null);
  assert.equal(method(null, { merge: true, rebase: true }), null);

  await withLedger(async (open) => {
    const ledger = await open();
    const github = stackedGitHub();
    github.linearHistoryRequired = true;
    const merges = new FakeStackMerge();
    merges.onSubmit = () => ({ status: "failed", message: "" });
    await stackLander(ledger, github, merges, { now: 5_000 }).land(stackRequest());
    assert.equal(merges.submissions[0]?.mergeMethod, "rebase");
  });
});

test("a failed or refused stack merge is rejected and the stack may be tried again", async () => {
  await withLedger(async (open) => {
    const ledger = await open();
    const github = stackedGitHub();
    const merges = new FakeStackMerge();
    const clock = { now: 5_000 };
    merges.results.push({ status: "failed", message: "Pull request head branch was modified" });
    assert.deepEqual(await stackLander(ledger, github, merges, clock).land(stackRequest()), {
      status: "rejected",
      intentId: stackIntentId(),
      message: "Pull request head branch was modified",
    });
    assert.equal(
      ledger.getOutboxIntent(repositoryId, stackIntentId())?.status,
      queueOutboxStatuses.rejected,
    );

    // GitHub refuses the request outright: nothing was applied, and no intent stays open.
    merges.onSubmit = () => ({ status: "refused", message: null });
    assert.deepEqual(
      await stackLander(ledger, github, merges, clock).land(stackRequest("stack-2")),
      { status: "rejected", intentId: stackIntentId("stack-2") },
    );
    assert.deepEqual(ledger.listUnresolvedOutbox(repositoryId), []);
    assert.equal(merges.submissions.length, 2);
  });
});

test("a stack merge still pending after the bounded wait is reconciled through its receipt", async () => {
  await withLedger(async (open) => {
    const ledger = await open();
    const github = stackedGitHub();
    const merges = new FakeStackMerge();
    const clock = { now: 5_000 };
    const queue = stackLander(ledger, github, merges, clock);
    assert.deepEqual(await queue.land(stackRequest()), {
      status: "receipt_pending",
      intentId: stackIntentId(),
    });
    // The target stayed exclusive for the whole bounded wait.
    assert.ok(clock.now - 5_000 >= queueStackMergeWaitMs);
    const pending = ledger.getOutboxIntent(repositoryId, stackIntentId());
    assert.equal(pending?.status, queueOutboxStatuses.receiptPending);
    assert.equal(pending?.receiptRef, "merge-uuid-1");
    // New landings wait for the unresolved intent.
    assert.deepEqual(await queue.land(stackRequest("stack-2")), {
      status: "reconciliation_required",
      intentIds: [stackIntentId()],
    });

    // A later cycle reads GitHub's stored result for the receipt.
    merges.results.push(() => {
      applyStackMerge(github);
      return { status: "merged", sha: stackMerge };
    });
    const reconciled = await queue.reconcile();
    assert.equal(reconciled.ready, true);
    assert.deepEqual(reconciled.outcomes, [
      {
        status: "landed",
        intentId: stackIntentId(),
        landedSha: stackMerge,
        landedOnMovedBase: false,
        guardedHead: layer3,
      },
    ]);
    assert.equal(merges.submissions.length, 1);
  });
});

test("an expired or missing stack merge receipt is reconciled from the live pull request", async () => {
  await withLedger(async (open) => {
    const ledger = await open();
    const clock = { now: 5_000 };

    // The receipt expired, but the top pull request merged: the stack landed.
    let github = stackedGitHub();
    let merges = new FakeStackMerge();
    await stackLander(ledger, github, merges, clock).land(stackRequest("expired-merged"));
    applyStackMerge(github);
    merges.results.push(null);
    assert.deepEqual((await stackLander(ledger, github, merges, clock).reconcile()).outcomes, [
      {
        status: "landed",
        intentId: stackIntentId("expired-merged"),
        landedSha: stackMerge,
        landedOnMovedBase: false,
        guardedHead: layer3,
      },
    ]);

    // `enqueued` is final for GitHub's own merge queue, so the live top pull request decides.
    github = stackedGitHub();
    merges = new FakeStackMerge();
    await stackLander(ledger, github, merges, clock).land(stackRequest("enqueued"));
    applyStackMerge(github);
    merges.results.push({ status: "enqueued" });
    assert.equal(
      (await stackLander(ledger, github, merges, clock).reconcile()).outcomes[0]?.status,
      "landed",
    );

    // The response was lost before any receipt: the top stays open, so after the grace the
    // merge counts as not applied.
    github = stackedGitHub();
    merges = new FakeStackMerge();
    merges.onSubmit = () => {
      throw new Error("connection reset");
    };
    const queue = stackLander(ledger, github, merges, clock);
    assert.equal((await queue.land(stackRequest("lost"))).status, "receipt_pending");
    assert.equal(ledger.getOutboxIntent(repositoryId, stackIntentId("lost"))?.receiptRef, null);
    assert.equal((await queue.reconcile()).ready, false);
    clock.now += queueStackMergeReceiptGraceMs;
    assert.deepEqual((await queue.reconcile()).outcomes, [
      { status: "not_applied", intentId: stackIntentId("lost") },
    ]);
    assert.equal(merges.reads.length, 0);
  });
});

test("live evidence contradicting a reported stack merge resolves it and releases the target", async () => {
  await withLedger(async (open) => {
    const ledger = await open();
    const clock = { now: 5_000 };
    const reportMerged = (github: FakeGitHub, after: (github: FakeGitHub) => void) => {
      const merges = new FakeStackMerge();
      merges.onSubmit = () => {
        applyStackMerge(github);
        after(github);
        return { status: "merged", sha: stackMerge };
      };
      return merges;
    };
    const closedUnmerged = (github: FakeGitHub) =>
      github.pull(12, layer2, {
        baseRef: "layer-1",
        stack: stackOf(2),
        open: false,
        merged: false,
      });
    const cases: [string, (github: FakeGitHub) => void, unknown][] = [
      [
        "member-closed-unmerged",
        closedUnmerged,
        {
          status: "contradicted",
          intentId: stackIntentId("member-closed-unmerged"),
          observedSha: stackMerge,
        },
      ],
      [
        "landed-without-top",
        (github) => github.ancestry.delete(`${stackMerge}>${layer3}`),
        {
          status: "contradicted",
          intentId: stackIntentId("landed-without-top"),
          observedSha: stackMerge,
        },
      ],
      [
        "target-rewritten",
        (github) => github.refs.set(main, external),
        {
          status: "preempted_by_external_merge",
          intentId: stackIntentId("target-rewritten"),
          observedSha: external,
        },
      ],
    ];
    for (const [name, contradict, expected] of cases) {
      const github = stackedGitHub();
      const queue = stackLander(ledger, github, reportMerged(github, contradict), clock);
      const outcome = await queue.land(stackRequest(name));
      assert.deepEqual(outcome, expected, name);
      const intent = ledger.getOutboxIntent(repositoryId, stackIntentId(name));
      assert.notEqual(intent?.resolvedAtMs, null, name);
      // Nothing stays unresolved, so the next landing of the target may proceed.
      assert.deepEqual(await queue.reconcile(), { ready: true, outcomes: [] }, name);
    }

    // An open member GitHub has not marked merged yet is waited for, then is a contradiction.
    const github = stackedGitHub();
    const queue = stackLander(
      ledger,
      github,
      reportMerged(github, (stack) =>
        stack.pull(12, layer2, { baseRef: "layer-1", stack: stackOf(2) }),
      ),
      clock,
    );
    assert.equal((await queue.land(stackRequest("member-still-open"))).status, "receipt_pending");
    assert.equal((await queue.reconcile()).ready, false);
    clock.now += queueStackMergeReceiptGraceMs;
    const reconciled = await queue.reconcile();
    assert.equal(reconciled.ready, true);
    assert.equal(
      (reconciled.outcomes[0] as { status?: unknown } | undefined)?.status,
      "contradicted",
    );
    assert.equal(
      ledger.getOutboxIntent(repositoryId, stackIntentId("member-still-open"))?.status,
      queueOutboxStatuses.contradicted,
    );

    // Unreadable evidence keeps the receipt pending until it can be read.
    const unreadable = stackedGitHub();
    const pendingQueue = stackLander(
      ledger,
      unreadable,
      reportMerged(unreadable, (stack) => {
        stack.readFailure = true;
      }),
      clock,
    );
    assert.equal((await pendingQueue.land(stackRequest("unreadable"))).status, "receipt_pending");
    assert.equal((await pendingQueue.reconcile()).ready, false);
    unreadable.readFailure = false;
    const landed = await pendingQueue.reconcile();
    assert.equal(landed.ready, true);
    assert.equal((landed.outcomes[0] as { status?: unknown } | undefined)?.status, "landed");
  });
});

test("an unreadable stack merge receipt falls back to the live top pull request", async () => {
  await withLedger(async (open) => {
    const ledger = await open();
    const clock = { now: 5_000 };
    // Leaves an intent with a stored receipt that GitHub still reported pending.
    const pendingIntent = async (batchId: string) => {
      const github = stackedGitHub();
      const merges = new FakeStackMerge();
      const queue = stackLander(ledger, github, merges, clock);
      assert.equal((await queue.land(stackRequest(batchId))).status, "receipt_pending");
      assert.equal(
        ledger.getOutboxIntent(repositoryId, stackIntentId(batchId))?.receiptRef,
        "merge-uuid-1",
      );
      return { github, merges, queue };
    };

    // The receipt read fails in every way a write-path read can, yet the top shows merged.
    for (const [name, failure] of [
      ["token-mint", () => new QueueLandingTokenRejected()],
      ["forbidden", () => new Error("GitHub stack merge read failed with HTTP 403")],
      ["unknown-status", () => new Error("Invalid GitHub merge result")],
    ] as const) {
      const { github, merges, queue } = await pendingIntent(name);
      applyStackMerge(github);
      merges.results.push(() => {
        throw failure();
      });
      const reconciled = await queue.reconcile();
      assert.equal(reconciled.ready, true, name);
      assert.equal(
        (reconciled.outcomes[0] as { status?: unknown } | undefined)?.status,
        "landed",
        name,
      );
    }

    // GitHub dropped the result (404 or 410) and the top was closed unmerged: not applied.
    {
      const { github, merges, queue } = await pendingIntent("closed-unmerged");
      github.pull(13, layer3, { baseRef: "layer-2", stack: stackOf(3), open: false });
      merges.results.push(null);
      assert.deepEqual((await queue.reconcile()).outcomes, [
        { status: "not_applied", intentId: stackIntentId("closed-unmerged") },
      ]);
    }

    // GitHub still reports the request pending while the top is open: it may yet merge.
    {
      const { github, merges, queue } = await pendingIntent("still-pending");
      clock.now += queueStackMergeReceiptGraceMs;
      merges.results.push({ status: "pending", receiptRef: "merge-uuid-1" });
      assert.equal((await queue.reconcile()).ready, false);
      // A pending report on GitHub does not hide a top that already merged.
      applyStackMerge(github);
      merges.results.push({ status: "pending", receiptRef: "merge-uuid-1" });
      const reconciled = await queue.reconcile();
      assert.equal(reconciled.ready, true);
      assert.equal((reconciled.outcomes[0] as { status?: unknown } | undefined)?.status, "landed");
    }

    // Only unreadable poller evidence keeps the receipt pending.
    {
      const { github, merges, queue } = await pendingIntent("poller-unreadable");
      applyStackMerge(github);
      const top = github.pulls.get(13);
      github.pulls.delete(13);
      merges.results.push(() => {
        throw new Error("GitHub stack merge read failed with HTTP 401");
      });
      assert.equal((await queue.reconcile()).ready, false);
      if (top !== undefined) github.pulls.set(13, top);
      merges.results.push(() => {
        throw new Error("GitHub stack merge read failed with HTTP 401");
      });
      const reconciled = await queue.reconcile();
      assert.equal(reconciled.ready, true);
      assert.equal((reconciled.outcomes[0] as { status?: unknown } | undefined)?.status, "landed");
    }
  });
});

test("an isolated workflow stack merges through a freshly minted workflow token", async () => {
  await withLedger(async (open) => {
    const ledger = await open();
    const clock = { now: 5_000 };
    const exact = { metadata: "read", contents: "write", workflows: "write" };
    const github = stackedGitHub();
    const tokenRequests: unknown[] = [];
    let granted: Record<string, string> = exact;
    const requests: { method: string; url: string; body: unknown; auth: string | null }[] = [];
    const openWorkflowStackLanding = async () => {
      const token = await new QueueWorkflowLandingTokenProvider({
        appId: "3",
        installationId: "17",
        privateKey,
        repositoryId,
        fetch: tokenFetch(granted, tokenRequests),
      }).token();
      return new GitHubQueueRefTransport({
        tokens: { token: async () => `workflow:${token}` },
        reader: github,
        owner: "octo",
        name: "repo",
        repositoryNodeId: "R_kgDOAbc",
        fetch: async (target, init = {}) => {
          requests.push({
            method: String(init.method),
            url: String(target),
            body: init.body === undefined ? null : JSON.parse(String(init.body)),
            auth: new Headers(init.headers).get("authorization"),
          });
          applyStackMerge(github);
          return Response.json({ status: "merged", details: { message: "", sha: stackMerge } });
        },
      });
    };
    // The regular stack transport must never carry a workflow change.
    const standard = new FakeStackMerge();
    const isolatedLander = (verifyAuthority: QueueLanderOptions["verifyAuthority"]) =>
      new QueueLander({
        repositoryId,
        ledger,
        transport: github,
        observer: github,
        stackTransport: standard,
        openWorkflowStackLanding,
        now: () => clock.now,
        sleep: async (ms) => {
          clock.now += ms;
        },
        verifyAuthority,
      });
    const isolatedRequest = (batchId: string) =>
      stackRequest(batchId, { path: queueWorkflowIsolatedPath });

    // A narrower grant ends the attempt before any intent or submission.
    granted = { metadata: "read", contents: "write" };
    assert.deepEqual(
      await isolatedLander(async () => "verified_workflow_isolated").land(
        isolatedRequest("narrow-grant"),
      ),
      { status: "not_ready", reason: "workflow_permission_unavailable" },
    );
    assert.equal(ledger.getOutboxIntent(repositoryId, stackIntentId("narrow-grant")), undefined);
    assert.deepEqual(requests, []);

    // A workflow change not planned as isolated never gets the workflow write; under `block` the
    // authority refuses it outright.
    assert.deepEqual(
      await isolatedLander(async () => "verified_workflow_isolated").land(
        stackRequest("unplanned"),
      ),
      { status: "blocked", reason: "workflow_permission_required" },
    );
    assert.deepEqual(
      await isolatedLander(async () => "workflow_permission_required").land(
        isolatedRequest("blocked"),
      ),
      { status: "blocked", reason: "workflow_permission_required" },
    );

    granted = exact;
    tokenRequests.length = 0;
    const outcome = await isolatedLander(async () => "verified_workflow_isolated").land(
      isolatedRequest("isolated"),
    );
    assert.deepEqual(outcome, {
      status: "landed",
      intentId: stackIntentId("isolated"),
      landedSha: stackMerge,
      landedOnMovedBase: false,
      guardedHead: layer3,
      path: queueWorkflowIsolatedPath,
    });
    // One token with exactly the workflow grants, used for the one guarded stack merge.
    assert.deepEqual(tokenRequests, [{ repository_ids: [20002], permissions: exact }]);
    assert.deepEqual(requests, [
      {
        method: "PUT",
        url: "https://api.github.com/repos/octo/repo/pulls/13/merge-async",
        body: { sha: layer3, merge_action: "direct_merge", merge_method: "merge" },
        auth: "Bearer workflow:landing-token",
      },
    ]);
    assert.deepEqual(standard.submissions, []);
    const intent = ledger.getOutboxIntent(repositoryId, stackIntentId("isolated"));
    assert.equal(JSON.parse(intent?.payloadJson ?? "{}").path, queueWorkflowIsolatedPath);
    // The log names the guarded top head as the exact head and GitHub's commit beside it.
    assert.deepEqual(queueLandingLogFields(outcome), {
      status: "landed",
      landingPath: queueWorkflowIsolatedPath,
      exactHead: layer3,
      landedSha: stackMerge,
    });
    // A single pull request keeps its exact head as the landed head.
    assert.deepEqual(
      queueLandingLogFields(
        { status: "landed", intentId: "x", landedSha: head },
        queueWorkflowIsolatedPath,
      ),
      { status: "landed", landingPath: queueWorkflowIsolatedPath, exactHead: head },
    );
  });
});

test("GitHub's stack merge transport sends the exact guarded request and classifies answers", async () => {
  const requests: { method: string; url: string; body: unknown }[] = [];
  const pendingFor =
    (expectedHead: string, method: string, status: number, uuid = "u-2") =>
    () =>
      Response.json(
        {
          status: "pending",
          details: {
            message: "",
            uuid,
            merge_method: method,
            merge_action: "direct_merge",
            expected_head_sha: expectedHead,
          },
        },
        { status },
      );
  let reply = pendingFor(layer3, "merge", 202, "6f1c2c1e-0000-4000-8000-000000000001");
  const transport = new GitHubQueueRefTransport({
    tokens: { token: async () => "landing-token" },
    reader: { readRef: async () => base },
    owner: "octo",
    name: "repo",
    repositoryNodeId: "R_kgDOAbc",
    fetch: async (target, init = {}) => {
      assert.equal(new Headers(init.headers).get("authorization"), "Bearer landing-token");
      requests.push({
        method: String(init.method),
        url: String(target),
        body: init.body === undefined ? null : JSON.parse(String(init.body)),
      });
      return reply();
    },
  });
  const submit = () =>
    transport.submitStackMerge({ prNumber: 13, headSha: layer3, mergeMethod: "merge" });
  assert.deepEqual(await submit(), {
    status: "pending",
    receiptRef: "6f1c2c1e-0000-4000-8000-000000000001",
  });
  assert.deepEqual(requests[0], {
    method: "PUT",
    url: "https://api.github.com/repos/octo/repo/pulls/13/merge-async",
    body: { sha: layer3, merge_action: "direct_merge", merge_method: "merge" },
  });

  // A request already pending for this exact head and method is adopted; another one is not.
  reply = pendingFor(layer3, "merge", 409);
  assert.deepEqual(await submit(), { status: "pending", receiptRef: "u-2" });
  reply = pendingFor(otherHead, "merge", 409);
  assert.deepEqual(await submit(), { status: "refused", message: null });
  reply = pendingFor(layer3, "squash", 409);
  assert.deepEqual(await submit(), { status: "refused", message: null });
  reply = () => Response.json({ status: "merged", details: { message: "", sha: stackMerge } });
  assert.deepEqual(await submit(), { status: "merged", sha: stackMerge });
  reply = () => Response.json({ message: "Pull Request is still a draft" }, { status: 400 });
  assert.deepEqual(await submit(), { status: "refused", message: "Pull Request is still a draft" });
  reply = () => new Response("bad gateway", { status: 502 });
  await assert.rejects(submit(), /unknown/u);
  reply = () => new Response("not json", { status: 202 });
  await assert.rejects(submit(), /unknown/u);

  reply = () =>
    Response.json({ status: "failed", details: { message: "Could not create merge commit" } });
  assert.deepEqual(await transport.readStackMerge(13, "u-2"), {
    status: "failed",
    message: "Could not create merge commit",
  });
  assert.equal(requests.at(-1)?.method, "GET");
  assert.equal(
    requests.at(-1)?.url,
    "https://api.github.com/repos/octo/repo/pulls/13/merge-async/u-2",
  );
  reply = () => Response.json({ message: "Not Found" }, { status: 404 });
  assert.equal(await transport.readStackMerge(13, "u-2"), null);
  reply = () => Response.json({ message: "Gone" }, { status: 410 });
  assert.equal(await transport.readStackMerge(13, "u-2"), null);
  reply = () => Response.json({ message: "Forbidden" }, { status: 403 });
  await assert.rejects(transport.readStackMerge(13, "u-2"), /HTTP 403/u);
  reply = () => Response.json({ status: "queued_somewhere", details: { message: "" } });
  await assert.rejects(transport.readStackMerge(13, "u-2"), /Invalid GitHub merge result/u);
  reply = () => new Response("", { status: 500 });
  await assert.rejects(transport.readStackMerge(13, "u-2"), /HTTP 500/u);
  await assert.rejects(transport.readStackMerge(13, "../escape"), /Invalid/u);
});

test("parsePull reads native stack membership from REST and webhook payloads", () => {
  const pull = {
    number: 13,
    state: "open",
    draft: false,
    mergeable: true,
    mergeable_state: "clean",
    head: { sha: layer3, ref: "layer-3" },
    base: { ref: "layer-2", sha: layer2, repo: { id: Number(repositoryId) } },
    merged_at: null,
    merge_commit_sha: null,
  };
  // GitHub's stack base SHA can be null and is never used.
  const stack = { id: 900, number: 4, position: 3, size: 3, base: { ref: "main", sha: null } };
  const rest = parsePull({ ...pull, stack });
  assert.deepEqual(rest.stack, stackOf(3));
  assert.equal(rest.baseRef, "layer-2");
  assert.equal(queueBaseRef(rest), "main");
  // The `pull_request` webhook carries the same object.
  const webhook = { action: "synchronize", pull_request: { ...pull, stack } };
  assert.deepEqual(parsePull(webhook.pull_request).stack, rest.stack);
  // Outside a stack the pull request lands on its own base.
  const plain = parsePull({ ...pull, base: { ...pull.base, ref: "main" } });
  assert.equal(plain.stack, null);
  assert.equal(queueBaseRef(plain), "main");
  assert.equal(parsePull({ ...pull, stack: null }).stack, null);
  for (const broken of [
    { ...stack, number: 0 },
    { ...stack, position: 4 },
    { ...stack, base: { sha: null } },
    { ...stack, base: { ref: "main", sha: "not-a-sha" } },
    { ...stack, number: undefined },
  ]) {
    assert.throws(() => parsePull({ ...pull, stack: broken }), /Invalid Queue GitHub observation/u);
  }
  // The open-PR listing keeps the branch each entry lands on, for discovery.
  const updated = "2026-03-01T10:00:00Z";
  assert.deepEqual(
    openPullListing([
      { number: 13, updated_at: updated, base: { ref: "layer-2" }, stack },
      { number: 20, updated_at: updated, base: { ref: "release" } },
      { number: 21, updated_at: updated },
    ]).map((entry) => [entry.number, entry.queueBaseRef]),
    [
      [13, "main"],
      [20, "release"],
      [21, null],
    ],
  );
});

test("the live observer checks a stacked member's approvals against the trunk policy", async () => {
  const now = Date.parse("2026-03-01T10:00:00Z");
  const root = "/repos/octo/repo";
  const paths: string[] = [];
  const { privateKey: readKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const api = new QueueGitHubPoller({
    appId: "3",
    installationId: "18",
    privateKey: readKey,
    now: () => now,
    fetch: async (target) => {
      const url = new URL(String(target));
      if (url.pathname.endsWith("/access_tokens")) {
        return Response.json(
          {
            token: "read-token",
            permissions: { metadata: "read", contents: "read", pull_requests: "read" },
            expires_at: new Date(now + 3_600_000).toISOString(),
          },
          { status: 201 },
        );
      }
      const path = url.pathname.slice(root.length);
      paths.push(path);
      // The trunk requires one approving review; the parent branch requires none.
      if (path === "/rules/branches/main") {
        return Response.json([
          { type: "pull_request", parameters: { required_approving_review_count: 1 } },
        ]);
      }
      if (path === "/rules/branches/layer-2") return Response.json([]);
      if (path === "/branches/main" || path === "/branches/layer-2") {
        return Response.json({ commit: { sha: base }, protection: { enabled: false } });
      }
      if (path === "/pulls/13") {
        return Response.json({
          number: 13,
          state: "open",
          draft: false,
          mergeable: true,
          mergeable_state: "clean",
          head: { sha: layer3 },
          base: { ref: "layer-2", sha: layer2, repo: { id: Number(repositoryId) } },
          stack: { id: 900, number: 4, position: 3, size: 3, base: { ref: "main", sha: null } },
          merged_at: null,
          merge_commit_sha: null,
        });
      }
      if (path === "/pulls/13/reviews") return Response.json([]);
      if (path === `/commits/${stackMerge}`) {
        return Response.json({ sha: stackMerge, parents: [{ sha: base }, { sha: layer3 }] });
      }
      return Response.json({}, { status: 404 });
    },
  });
  const observer = createGitHubQueueLandingObserver(api, root);
  const member = await observer.member(13);
  assert.equal(member.approvalsSatisfied, false);
  assert.deepEqual(member.stack, stackOf(3));
  assert.equal(member.merged, false);
  assert.ok(paths.includes("/rules/branches/main"));
  assert.equal(paths.includes("/rules/branches/layer-2"), false);
  assert.deepEqual(await observer.commitParents(stackMerge), [base, layer3]);
});
