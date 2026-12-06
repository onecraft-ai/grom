import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseGromConfig, resolveGromConfig } from "./grom-config.js";
import { QueueCanary } from "./queue-canary.js";
import type { QueueCiObservation } from "./queue-ci-gate.js";
import { createQueueLander } from "./queue-command.js";
import {
  GitHubQueueRefTransport,
  linearHistoryRequirement,
  QueueEphemeralRefPublisher,
  QueueLander,
  type QueueLandingMemberState,
  type QueueLandingObserver,
  type QueueLandingRequest,
  QueueLandingTokenProvider,
  QueueLandingTokenRejected,
  type QueueRefTransport,
  type QueueRefUpdate,
  type QueueRefUpdateResult,
} from "./queue-landing.js";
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

// One in-memory GitHub repository: refs with compare-and-swap semantics, commit ancestry, pull
// requests, and check runs.
class FakeGitHub implements QueueRefTransport, QueueLandingObserver {
  readonly refs = new Map<string, string>([[main, base]]);
  readonly ancestry = new Set<string>();
  readonly pulls = new Map<number, QueueLandingMemberState>();
  readonly checkRuns = new Map<string, QueueCiObservation["checks"]>();
  readonly updates: QueueRefUpdate[] = [];
  linearHistoryRequired: boolean | null = false;
  // Runs inside the ref update before the compare-and-swap, as a concurrent push would.
  beforeUpdate: (() => void) | undefined;
  updateFailure: "before_apply" | "after_apply" | "refuse" | undefined;
  readFailure = false;

  pull(prNumber: number, headSha: string, overrides: Partial<QueueLandingMemberState> = {}) {
    this.pulls.set(prNumber, {
      open: true,
      draft: false,
      headSha,
      baseRef: "main",
      approvalsSatisfied: true,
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
    this.beforeUpdate?.();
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
      linearHistoryRequired: this.linearHistoryRequired,
      requiredChecks: [build],
    };
  }

  async member(prNumber: number): Promise<QueueLandingMemberState> {
    const pull = this.pulls.get(prNumber);
    if (pull === undefined) throw new Error("unknown pull request");
    return pull;
  }

  async checks(oid: string): Promise<QueueCiObservation> {
    return { sha: oid, complete: true, checks: this.checkRuns.get(oid) ?? [] };
  }

  async contains(descendant: string, ancestor: string): Promise<boolean | null> {
    return descendant === ancestor || this.ancestry.has(`${descendant}>${ancestor}`);
  }
}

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
    members: [
      { prNumber: 7, headSha: head },
      { prNumber: 8, headSha: otherHead },
    ],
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
  return new QueueLander({ repositoryId, ledger, transport: github, observer: github, now });
}

test("only the resolved active mode constructs a lander", async () => {
  await withLedger(async (open) => {
    const github = new FakeGitHub();
    const options = { repositoryId, ledger: await open(), transport: github, observer: github };
    const config = (mode: string, enabled = true) =>
      parseGromConfig(`version: 1\nqueue:\n  enabled: ${enabled}\n  mode: ${mode}\n`);
    const active = config("active");
    assert.ok(createQueueLander(resolveGromConfig(active, active).config.queue, options));
    for (const [instance, repository] of [
      [active, config("canary")],
      [config("canary"), active],
      [active, config("active", false)],
      [active, undefined],
    ] as const) {
      assert.equal(
        createQueueLander(resolveGromConfig(instance, repository).config.queue, options),
        null,
      );
    }
  });
});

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
      ledger.getOutboxIntent(`land:${repositoryId}:b1-7`)?.status,
      queueOutboxStatuses.landed,
    );
  });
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
    assert.deepEqual(await select(single), { eligible: false, reason: "checks_not_green" });
    github.checkRuns.set(head, [{ ...build, conclusion: "pending" }]);
    assert.deepEqual(await select(single), { eligible: false, reason: "checks_not_green" });
    github.checkRuns.set(head, [{ ...build, appId: 8, conclusion: "success" }]);
    assert.deepEqual(await select(single), { eligible: false, reason: "checks_not_green" });
    github.pull(7, otherHead);
    github.green(head);
    assert.deepEqual(await select(single), { eligible: false, reason: "member_head_changed" });
    await assert.rejects(
      queue.land({ ...speculative("x"), mode: "fast_path", candidateSha: head }),
      /exactly one member/u,
    );
    assert.deepEqual(github.updates, []);
  });
});

test("a tested batch lands through compare-and-swap on the exact base", async () => {
  await withLedger(async (open) => {
    const ledger = await open();
    const github = new FakeGitHub();
    readyBatch(github);
    const outcome = await lander(ledger, github).land(speculative("b3-1"));
    assert.deepEqual(outcome, {
      status: "landed",
      intentId: `land:${repositoryId}:b3-1`,
      landedSha: batch,
    });
    assert.deepEqual(github.updates, [
      { ref: main, beforeOid: base, afterOid: batch, force: false },
    ]);
    const intent = ledger.getOutboxIntent(`land:${repositoryId}:b3-1`);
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

test("live re-verification fails closed before any intent or mutation", async () => {
  await withLedger(async (open) => {
    const ledger = await open();
    const github = new FakeGitHub();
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
        () => github.refs.set(main, external),
        { status: "preempted_by_external_merge", intentId: null, observedSha: external },
      ],
      [() => github.pull(8, head), { status: "superseded", reason: "member_head_changed" }],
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
    ];
    for (const [arrange, expected] of cases) {
      github.refs.set(main, base);
      github.linearHistoryRequired = false;
      readyBatch(github);
      arrange();
      assert.deepEqual(await lander(ledger, github).land(speculative("b3-1")), expected);
    }
    assert.deepEqual(github.updates, []);
    assert.equal(ledger.getOutboxIntent(`land:${repositoryId}:b3-1`), undefined);
  });
});

test("an external merge during the compare-and-swap preempts without blaming members", async () => {
  await withLedger(async (open) => {
    const ledger = await open();
    const github = new FakeGitHub();
    readyBatch(github);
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
    const intent = ledger.getOutboxIntent(`land:${repositoryId}:b3-1`);
    assert.equal(intent?.status, queueOutboxStatuses.preemptedByExternalMerge);
    assert.equal(intent?.observedSha, external);
    // The target is free for the next batch, rebuilt on the new base.
    github.beforeUpdate = undefined;
    github.descends(batch, external);
    const next = await lander(ledger, github).land(speculative("b3-2", { baseSha: external }));
    assert.equal(next.status, "landed");
  });
});

test("a refusal that leaves the target unchanged is recorded as rejected", async () => {
  await withLedger(async (open) => {
    const ledger = await open();
    const github = new FakeGitHub();
    readyBatch(github);
    github.updateFailure = "refuse";
    assert.deepEqual(await lander(ledger, github).land(speculative("b3-1")), {
      status: "rejected",
      intentId: `land:${repositoryId}:b3-1`,
    });
    assert.equal(github.refs.get(main), base);
    assert.deepEqual(ledger.listUnresolvedOutbox(repositoryId), []);
  });
});

test("a lost response stays receipt_pending and is reconciled after a restart", async () => {
  await withLedger(async (open) => {
    let ledger = await open();
    const github = new FakeGitHub();
    readyBatch(github);
    github.updateFailure = "after_apply";
    assert.deepEqual(await lander(ledger, github).land(speculative("b3-1")), {
      status: "receipt_pending",
      intentId: `land:${repositoryId}:b3-1`,
    });
    assert.equal(
      ledger.getOutboxIntent(`land:${repositoryId}:b3-1`)?.status,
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
    const queue = lander(ledger, github);
    const intent = (batchId: string) => `land:${repositoryId}:${batchId}`;

    // A crash before the update reached GitHub: the target never moved.
    github.updateFailure = "before_apply";
    assert.equal((await queue.land(speculative("one"))).status, "receipt_pending");
    assert.deepEqual((await queue.reconcile()).outcomes, [
      { status: "not_applied", intentId: intent("one") },
    ]);

    // The update applied and another push landed on top of it before reconciliation.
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
  const canary = new QueueCanary(publisher);
  const ref = await canary.publish({
    lane: "services/a",
    batchId: "7",
    candidateSha: batch,
    missingDeadlineMs: 100,
    staleAtMs: 200,
  });
  assert.equal(github.refs.get(ref), batch);
  assert.deepEqual(github.updates.at(-1), {
    ref,
    beforeOid: zero,
    afterOid: batch,
    force: false,
  });
  canary.supersede(ref);
  await canary.cleanup(0);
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

test("the GitHub transport uses GraphQL updateRefs with beforeOid and classifies receipts", async () => {
  const requests: { method: string; url: string; body: unknown; auth: string | null }[] = [];
  let reply = (): Response => Response.json({ data: { updateRefs: { clientMutationId: null } } });
  const transport = new GitHubQueueRefTransport({
    tokens: { token: async () => "landing-token" },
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
  reply = () => new Response("bad gateway", { status: 502 });
  await assert.rejects(transport.updateRef(update), /unknown/u);
  reply = () => Response.json({ data: {} });
  await assert.rejects(transport.updateRef(update), /unknown/u);
  await assert.rejects(transport.updateRef({ ...update, afterOid: base }), /Invalid/u);
  await assert.rejects(transport.updateRef({ ...update, ref: "main" }), /Invalid/u);

  reply = () => Response.json({ ref: main, object: { sha: batch, type: "commit" } });
  assert.equal(await transport.readRef(main), batch);
  assert.equal(requests.at(-1)?.url, "https://api.github.com/repos/octo/repo/git/ref/heads/main");
  reply = () => Response.json({ message: "Not Found" }, { status: 404 });
  assert.equal(await transport.readRef("refs/heads/grom-queue/%2F/batch-9"), null);
  assert.equal(
    requests.at(-1)?.url,
    "https://api.github.com/repos/octo/repo/git/ref/heads/grom-queue/%252F/batch-9",
  );
  reply = () => Response.json({ ref: "refs/heads/other", object: { sha: batch } });
  await assert.rejects(transport.readRef(main), /different ref/u);
  // The transport never falls back to a non-CAS REST ref update.
  assert.deepEqual([...new Set(requests.map(({ method }) => method))].sort(), ["GET", "POST"]);
});

test("linear history or disabled merge commits block landing, unreadable policy is unknown", () => {
  const policy = (
    ruleTypes: readonly string[] | null,
    legacyProtection: boolean | null,
    allowMergeCommit: boolean | null,
  ) => linearHistoryRequirement({ ruleTypes, legacyProtection, allowMergeCommit });
  assert.equal(policy([], false, true), false);
  assert.equal(policy(["pull_request"], false, true), false);
  assert.equal(policy(["required_linear_history"], false, true), true);
  assert.equal(policy([], false, false), true);
  assert.equal(policy(null, false, false), true);
  assert.equal(policy(null, false, true), null);
  assert.equal(policy([], true, true), null);
  assert.equal(policy([], null, true), null);
  assert.equal(policy([], false, null), null);
});
