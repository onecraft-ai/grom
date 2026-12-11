import assert from "node:assert/strict";
import test from "node:test";
import { type GitHubRestApi, GitHubRestError } from "./github-publication.js";
import { defaultGromConfig, parseGromConfig } from "./grom-config.js";
import type { PublishQueueCheckRunResult } from "./queue-check-run.js";
import type { QueueCommandDelivery } from "./queue-delivery-consumer.js";
import {
  commandSawHead,
  confirmedFailureStands,
  formatQueueCommandRejectionComment,
  gateQueueReadiness,
  parseQueueLabels,
  QueueCheckRunSync,
  QueueCommandLedger,
  QueueExactBasePolicy,
  type QueuePolicy,
  queueCheckRunsAllowed,
  queueCheckRunStateFor,
  queueCommandClockMarginMs,
  queueReadOnlyApi,
} from "./queue-runtime-policy.js";
import type { QueueDeliveryRecord, QueuePrHeadObservation } from "./storage/queue-repository.js";

const head = "a".repeat(40);
const newerHead = "b".repeat(40);
const base = "c".repeat(40);
const commentAt = 10_000_000;
// The poll saw the current head a minute before the comment and again after it.
const sawHead: readonly QueuePrHeadObservation[] = [
  { headSha: head, atMs: commentAt - 60_000, synchronize: false },
  { headSha: head, atMs: commentAt + 60_000, synchronize: false },
];

function policy(overrides: Partial<QueuePolicy> = {}): QueuePolicy {
  return { ...defaultGromConfig.queue, enabled: true, ...overrides };
}

const active = policy({ mode: "active", checkRun: { enabled: true } });

test("only enabled canary and active queues may publish an enabled Check Run", () => {
  assert.equal(queueCheckRunsAllowed(active), true);
  assert.equal(queueCheckRunsAllowed({ ...active, mode: "canary" }), true);
  assert.equal(queueCheckRunsAllowed(defaultGromConfig.queue), false);
  assert.equal(queueCheckRunsAllowed({ ...active, enabled: false }), false);
  assert.equal(queueCheckRunsAllowed({ ...active, mode: "shadow" }), false);
  assert.equal(queueCheckRunsAllowed({ ...active, checkRun: { enabled: false } }), false);
});

test("the read-only adapter refuses mutations and maps HTTP failures", async () => {
  const paths: string[] = [];
  const api = queueReadOnlyApi({
    async get(path) {
      paths.push(path);
      if (path === "/missing") return { status: 404, headers: new Headers(), body: null };
      if (path === "/cached") return { status: 304, headers: new Headers(), body: { id: 2 } };
      return { status: 200, headers: new Headers(), body: { id: 1 } };
    },
  });
  assert.deepEqual(await api.request("GET", "/fresh"), { id: 1 });
  assert.deepEqual(await api.request("GET", "/cached"), { id: 2 });
  await assert.rejects(
    api.request("GET", "/missing"),
    (error) => error instanceof GitHubRestError && error.status === 404,
  );
  for (const method of ["POST", "PATCH", "PUT", "DELETE"] as const) {
    await assert.rejects(api.request(method, "/repos/acme/grom/check-runs", {}), /refuses/u);
  }
  assert.deepEqual(paths, ["/fresh", "/cached", "/missing"]);
});

function contentsApi(files: ReadonlyMap<string, string>) {
  const paths: string[] = [];
  const api: GitHubRestApi = {
    async request(method, path) {
      assert.equal(method, "GET");
      paths.push(path);
      const ref = new URL(path, "https://api.github.com").searchParams.get("ref") ?? "";
      const text = files.get(ref);
      if (text === undefined) throw new GitHubRestError(404);
      return {
        type: "file",
        encoding: "base64",
        content: Buffer.from(text).toString("base64"),
        sha: "d".repeat(40),
      };
    },
  };
  return { api, paths };
}

test("queue policy comes from the exact-base repository config and is cached per base", async () => {
  const instanceConfig = parseGromConfig(
    "version: 1\nqueue:\n  enabled: true\n  mode: active\n  checkRun:\n    enabled: true\n",
  );
  const repositoryYaml =
    "version: 1\nqueue:\n  enabled: true\n  mode: active\n  checkRun:\n    enabled: true\n" +
    "  optIn:\n    label: merge-me\n";
  const { api, paths } = contentsApi(new Map([[base, repositoryYaml]]));
  const source = new QueueExactBasePolicy({ api, owner: "acme", name: "grom", instanceConfig });
  const resolved = await source.resolve(base);
  assert.equal(queueCheckRunsAllowed(resolved), true);
  assert.equal(resolved.optIn.label, "merge-me");
  await source.resolve(base);
  assert.deepEqual(paths, [`/repos/acme/grom/contents/.grom/grom.yaml?ref=${base}`]);
  // A base without repository config keeps the queue disabled: either side alone keeps it off.
  const missing = await source.resolve(head);
  assert.equal(missing.enabled, false);
  assert.equal(queueCheckRunsAllowed(missing), false);
});

test("an invalid exact-base queue config fails instead of falling back", async () => {
  const { api } = contentsApi(new Map([[base, "version: 1\nqueue:\n  mode: landing\n"]]));
  const source = new QueueExactBasePolicy({
    api,
    owner: "acme",
    name: "grom",
    instanceConfig: { version: 1 },
  });
  await assert.rejects(source.resolve(base), /invalid GROM configuration/u);
});

function command(overrides: Partial<QueueCommandDelivery> = {}): QueueCommandDelivery {
  return {
    source: "comment",
    deliveryId: "delivery-1",
    repositoryId: "20002",
    prNumber: 7,
    command: "enqueue",
    commentId: "501",
    actorId: "30003",
    actorLogin: "maintainer",
    actorType: "User",
    commentCreatedAtMs: commentAt,
    headBeforeCommand: null,
    headChangedAfterCommand: false,
    ...overrides,
  };
}

function permissionApi(permission: string) {
  const paths: string[] = [];
  const api: GitHubRestApi = {
    async request(method, path) {
      assert.equal(method, "GET");
      paths.push(path);
      return path.startsWith("/repositories/")
        ? { id: 20002, owner: { login: "acme" }, name: "grom" }
        : { permission, user: { id: 30003, login: "maintainer" } };
    },
  };
  return { api, paths };
}

test("authorized commands bind to the current head and feed the opt-in decision", async () => {
  const ledger = new QueueCommandLedger();
  const { api, paths } = permissionApi("write");
  const apply = (delivery: QueueCommandDelivery, currentHeadSha: string | null = head) =>
    ledger.apply({
      api,
      commandActors: [],
      command: delivery,
      currentHeadSha,
      headHistory: sawHead,
    });
  assert.deepEqual(await apply(command()), {
    disposition: "processed",
    reasonCode: "command_authorized",
    headSha: head,
  });
  assert.deepEqual(paths, [
    "/repositories/20002",
    "/repos/acme/grom/collaborators/maintainer/permission",
  ]);
  assert.deepEqual(ledger.facts(7), [{ command: "enqueue", boundHeadSha: head }]);
  const enabled = policy();
  const readiness = { status: "eligible" } as const;
  const gate = (headSha: string) =>
    gateQueueReadiness({
      policy: enabled,
      open: true,
      headSha,
      labels: [],
      commands: ledger.facts(7),
      readiness,
    });
  assert.deepEqual(gate(head), {
    readiness,
    optIn: { eligible: true, via: "command", headSha: head },
  });
  // A push after the command is not covered by it.
  assert.deepEqual(gate(newerHead), {
    readiness: { status: "blocked", reason: "not_opted_in" },
    optIn: { eligible: false, reason: "stale_head_sha" },
  });
});

test("commands fail closed on moved heads, missing subjects, and missing permission", async () => {
  const ledger = new QueueCommandLedger();
  const denied = permissionApi("read");
  const unreachable: GitHubRestApi = {
    async request() {
      assert.fail("a command rejected before authorization must not reach GitHub");
    },
  };
  const apply = (
    api: GitHubRestApi,
    delivery: QueueCommandDelivery,
    current: string | null,
    headHistory: readonly QueuePrHeadObservation[] = sawHead,
  ) => {
    const input = { api, commandActors: [], command: delivery, currentHeadSha: current };
    return ledger.apply({ ...input, headHistory });
  };
  const stale = { disposition: "ignored", reasonCode: "command_stale_head" };
  assert.deepEqual(await apply(unreachable, command({ headChangedAfterCommand: true }), head), {
    disposition: "ignored",
    reasonCode: "command_stale_head",
  });
  // Without recorded evidence that the author saw the current head, nothing is bound.
  assert.deepEqual(await apply(unreachable, command(), head, []), stale);
  // A push recorded after the comment may have replaced the code the author saw.
  const pushedAfter = [...sawHead, { headSha: head, atMs: commentAt + 1_000, synchronize: true }];
  assert.deepEqual(await apply(unreachable, command(), head, pushedAfter), stale);
  assert.deepEqual(await apply(unreachable, command({ headBeforeCommand: newerHead }), head), {
    disposition: "ignored",
    reasonCode: "command_stale_head",
  });
  assert.deepEqual(await apply(unreachable, command(), null), {
    disposition: "ignored",
    reasonCode: "command_subject_unavailable",
  });
  assert.deepEqual(await apply(unreachable, command({ command: "status" }), head), {
    disposition: "processed",
    reasonCode: "command_status_only",
  });
  assert.deepEqual(await apply(denied.api, command(), head), {
    disposition: "ignored",
    reasonCode: "command_unauthorized",
  });
  assert.deepEqual(ledger.facts(7), []);
  // Opting out only narrows the queue, so it applies even after the head moved.
  const allowed = permissionApi("maintain");
  const remove = command({ command: "remove", headChangedAfterCommand: true });
  assert.deepEqual(await apply(allowed.api, remove, head), {
    disposition: "processed",
    reasonCode: "command_authorized",
    headSha: head,
  });
  assert.deepEqual(ledger.facts(7), [{ command: "remove", boundHeadSha: head }]);
});

test("an enabled queue admits only opted-in pull requests; a disabled one observes all", () => {
  const readiness = { status: "eligible" } as const;
  const input = { open: true, headSha: head, labels: [], commands: [], readiness };
  assert.deepEqual(gateQueueReadiness({ ...input, policy: defaultGromConfig.queue }), {
    readiness,
    optIn: null,
  });
  assert.deepEqual(gateQueueReadiness({ ...input, policy: policy() }), {
    readiness: { status: "blocked", reason: "not_opted_in" },
    optIn: { eligible: false, reason: "not_opted_in" },
  });
  assert.deepEqual(gateQueueReadiness({ ...input, labels: ["Queue"], policy: policy() }), {
    readiness,
    optIn: { eligible: true, via: "label", headSha: head },
  });
  assert.deepEqual(parseQueueLabels({ labels: [{ name: "queue" }, { id: 1 }, "x"] }), ["queue"]);
  assert.deepEqual(parseQueueLabels({}), []);
});

test("a command binds only to a head recorded before the comment and unchanged since", () => {
  const margin = queueCommandClockMarginMs;
  const at = (headSha: string, atMs: number, synchronize = false) => ({
    headSha,
    atMs,
    synchronize,
  });
  assert.equal(commandSawHead(sawHead, commentAt, head), true);
  assert.equal(commandSawHead([], commentAt, head), false);
  // The latest head before the comment is what its author could have seen.
  assert.equal(commandSawHead([at(head, 1), at(newerHead, 2)], commentAt, head), false);
  assert.equal(commandSawHead([at(head, 1), at(newerHead, 2)], commentAt, newerHead), true);
  // Evidence within the clock margin of the comment cannot be ordered against it.
  assert.equal(commandSawHead([at(head, commentAt - margin + 1)], commentAt, head), false);
  assert.equal(commandSawHead([at(head, commentAt - margin - 1)], commentAt, head), true);
  // A different head or a push after the comment means the current head may postdate it.
  assert.equal(commandSawHead([at(head, 1), at(newerHead, commentAt)], commentAt, head), false);
  assert.equal(commandSawHead([at(head, 1), at(head, commentAt, true)], commentAt, head), false);
  // A pull_request.opened webhook arriving a few seconds after comment.created_at still confirms
  // the initial head, unless a later push or mismatched head was observed.
  const openedAt = (headSha: string, atMs: number) => ({
    headSha,
    atMs,
    synchronize: false,
    opened: true,
  });
  assert.equal(commandSawHead([openedAt(head, commentAt + 2_000)], commentAt, head), true);
  assert.equal(commandSawHead([openedAt(newerHead, commentAt + 2_000)], commentAt, head), false);
  assert.equal(
    commandSawHead(
      [openedAt(head, commentAt + 2_000), at(head, commentAt + 3_000, true)],
      commentAt,
      head,
    ),
    false,
  );
  assert.equal(commandSawHead([openedAt(head, 1), at(newerHead, 2)], commentAt, head), false);
  assert.equal(commandSawHead([openedAt(head, 1), at(newerHead, 2)], commentAt, newerHead), true);
});

test("commandSawHead accepts same-actor synchronize within 5s of comment and rejects all other syncs", () => {
  const comment178 = Date.parse("2026-12-08T16:01:28Z");
  const sync178 = Date.parse("2026-12-08T16:01:31Z");
  const sync = (
    headSha: string,
    atMs: number,
    senderId: string | null,
  ): QueuePrHeadObservation => ({
    headSha,
    atMs,
    synchronize: true,
    senderId,
  });

  // Same-actor synchronize at 16:01:31Z for comment at 16:01:28Z is accepted.
  assert.equal(commandSawHead([sync(head, sync178, "30003")], comment178, head, "30003"), true);
  // Also accepted when prior history had an older head before the push.
  assert.equal(
    commandSawHead(
      [
        { headSha: newerHead, atMs: comment178 - 60_000, synchronize: false },
        sync(head, sync178, "30003"),
      ],
      comment178,
      head,
      "30003",
    ),
    true,
  );
  // Also accepted within [comment - 5s, comment + 5s] boundaries.
  assert.equal(
    commandSawHead([sync(head, comment178 - 5_000, "30003")], comment178, head, "30003"),
    true,
  );
  assert.equal(
    commandSawHead([sync(head, comment178 + 5_000, "30003")], comment178, head, "30003"),
    true,
  );

  // Cross-actor, null senderId (legacy), different SHA, or > commentCreatedAtMs + 5s are rejected.
  assert.equal(commandSawHead([sync(head, sync178, "99999")], comment178, head, "30003"), false);
  assert.equal(commandSawHead([sync(head, sync178, null)], comment178, head, "30003"), false);
  assert.equal(
    commandSawHead([sync(newerHead, sync178, "30003")], comment178, head, "30003"),
    false,
  );
  assert.equal(
    commandSawHead([sync(head, comment178 + 5_001, "30003")], comment178, head, "30003"),
    false,
  );
  // Another observation >= cutoffMs with a different SHA rejects even with a same-actor sync.
  assert.equal(
    commandSawHead(
      [
        { headSha: newerHead, atMs: comment178 - 2_000, synchronize: false },
        sync(head, sync178, "30003"),
      ],
      comment178,
      head,
      "30003",
    ),
    false,
  );
});

test("QueueCommandLedger.apply accepts same-actor #178 sync and explicit-SHA commands with strict guards", async () => {
  const comment178 = Date.parse("2026-12-08T16:01:28Z");
  const sync178 = Date.parse("2026-12-08T16:01:31Z");
  const ledger = new QueueCommandLedger();
  const allowed = permissionApi("write").api;
  const denied = permissionApi("read").api;
  const unreachable: GitHubRestApi = {
    async request() {
      assert.fail("rejected command must not reach GitHub");
    },
  };

  // Same-actor sync in #178 timeline: accepted.
  assert.deepEqual(
    await ledger.apply({
      api: allowed,
      commandActors: [],
      command: command({
        deliveryId: "d-same-actor",
        commentCreatedAtMs: comment178,
        headsAfterCommand: [head],
      }),
      currentHeadSha: head,
      headHistory: [{ headSha: head, atMs: sync178, synchronize: true, senderId: "30003" }],
    }),
    { disposition: "processed", reasonCode: "command_authorized", headSha: head },
  );

  // Cross-actor / legacy null sender / > +5s sync: rejected as command_stale_head.
  for (const [label, obs] of [
    ["cross-actor", { headSha: head, atMs: sync178, synchronize: true, senderId: "99999" }],
    ["legacy-null", { headSha: head, atMs: sync178, synchronize: true, senderId: null }],
    ["different-sha", { headSha: newerHead, atMs: sync178, synchronize: true, senderId: "30003" }],
    ["after-5s", { headSha: head, atMs: comment178 + 5_001, synchronize: true, senderId: "30003" }],
  ] as const) {
    assert.deepEqual(
      await ledger.apply({
        api: unreachable,
        commandActors: [],
        command: command({ deliveryId: `d-${label}`, commentCreatedAtMs: comment178 }),
        currentHeadSha: head,
        headHistory: [obs],
      }),
      { disposition: "ignored", reasonCode: "command_stale_head" },
      label,
    );
  }

  // Explicit SHA matches currentHeadSha even with empty history, stale headBeforeCommand, and 5s bypass.
  assert.deepEqual(
    await ledger.apply({
      api: allowed,
      commandActors: [],
      command: command({
        deliveryId: "d-explicit-ok",
        explicitHeadSha: head,
        headBeforeCommand: newerHead,
        headChangedAfterCommand: true,
        headsAfterCommand: [head],
        commentCreatedAtMs: comment178,
      }),
      currentHeadSha: head,
      headHistory: [],
    }),
    { disposition: "processed", reasonCode: "command_authorized", headSha: head },
  );

  // Explicit SHA mismatch with currentHeadSha -> command_stale_head.
  assert.deepEqual(
    await ledger.apply({
      api: unreachable,
      commandActors: [],
      command: command({
        deliveryId: "d-explicit-mismatch",
        explicitHeadSha: newerHead,
        headsAfterCommand: [],
      }),
      currentHeadSha: head,
      headHistory: sawHead,
    }),
    { disposition: "ignored", reasonCode: "command_stale_head" },
  );

  // Explicit SHA with later headsAfterCommand containing a different SHA -> command_stale_head.
  assert.deepEqual(
    await ledger.apply({
      api: unreachable,
      commandActors: [],
      command: command({
        deliveryId: "d-explicit-moved",
        explicitHeadSha: head,
        headsAfterCommand: [newerHead],
      }),
      currentHeadSha: head,
      headHistory: sawHead,
    }),
    { disposition: "ignored", reasonCode: "command_stale_head" },
  );

  // Explicit SHA still enforces authorizeQueueCommand().
  assert.deepEqual(
    await ledger.apply({
      api: denied,
      commandActors: [],
      command: command({
        deliveryId: "d-explicit-denied",
        explicitHeadSha: head,
        headsAfterCommand: [],
      }),
      currentHeadSha: head,
      headHistory: [],
    }),
    { disposition: "ignored", reasonCode: "command_unauthorized" },
  );
});

test("QueueCommandLedger.restore preserves both explicit-SHA and bare enqueue commands", () => {
  const restored = new QueueCommandLedger();
  restored.restore([
    commandDelivery("bare-1", "/grom queue", 7, commentAt, head),
    commandDelivery("explicit-1", `/grom queue ${newerHead}`, 8, commentAt + 1_000, newerHead),
  ]);
  assert.deepEqual(restored.facts(7), [{ command: "enqueue", boundHeadSha: head }]);
  assert.deepEqual(restored.facts(8), [{ command: "enqueue", boundHeadSha: newerHead }]);
});

test("queueCheckRunStateFor keeps opted-in PRs queued while waiting for CI or mergeability", () => {
  assert.deepEqual(queueCheckRunStateFor({ status: "eligible" }), { state: "queued" });
  assert.deepEqual(queueCheckRunStateFor({ status: "blocked", reason: "required_check_pending" }), {
    state: "queued",
    reasonCode: "required_check_pending",
  });
  assert.deepEqual(queueCheckRunStateFor({ status: "unknown", reason: "check_never_reported" }), {
    state: "queued",
    reasonCode: "check_never_reported",
  });
  assert.deepEqual(queueCheckRunStateFor({ status: "unknown", reason: "mergeability_pending" }), {
    state: "queued",
    reasonCode: "mergeability_pending",
  });
  assert.equal(queueCheckRunStateFor({ status: "unknown", reason: "coverage_partial" }), null);
  assert.deepEqual(queueCheckRunStateFor({ status: "blocked", reason: "required_check_failed" }), {
    state: "blocked",
    reasonCode: "required_check_failed",
  });
});

test("formatQueueCommandRejectionComment explains each rejection reason without echoing input", () => {
  for (const reason of [
    "command_unauthorized",
    "command_stale_head",
    "command_subject_unavailable",
    "queue_disabled",
  ] as const) {
    const body = formatQueueCommandRejectionComment("enqueue", reason);
    assert.ok(body.includes("/grom queue"));
    assert.ok(body.includes(reason));
  }
});

function commandDelivery(
  id: string,
  body: string,
  prNumber = 7,
  createdAt = commentAt,
  headSha: string | null = null,
): QueueDeliveryRecord {
  return {
    id,
    githubDeliveryId: `github-${id}`,
    installationId: "10",
    repositoryId: "20002",
    eventName: "issue_comment",
    action: "created",
    subjectNumber: prNumber,
    headSha,
    payloadDigest: `sha256:${"0".repeat(64)}`,
    payloadJson: JSON.stringify({
      comment: {
        id: 501,
        body,
        created_at: new Date(createdAt).toISOString(),
        user: { id: 30003, login: "maintainer", type: "User" },
      },
    }),
    disposition: "processed",
    reasonCode: "command_authorized",
    receivedAtMs: 1,
    processedAtMs: 2,
  };
}

test("a restart restores the ordered commands, and restored opt-ins authorize no head", () => {
  const ledger = new QueueCommandLedger();
  ledger.restore([
    commandDelivery("1", "/grom queue", 7),
    commandDelivery("2", "/grom dequeue", 7),
    commandDelivery("3", "/grom queue remove", 8),
    commandDelivery("4", "/grom queue", 8),
    commandDelivery("5", "/grom queue", 9),
    commandDelivery("6", "/grom queue status", 9),
  ]);
  assert.deepEqual(ledger.facts(8), [
    { command: "remove", boundHeadSha: "" },
    { command: "enqueue", boundHeadSha: "" },
  ]);
  const decide = (prNumber: number, labels: readonly string[], commands = true) =>
    gateQueueReadiness({
      policy: policy({ optIn: { commands, label: "queue" } }),
      open: true,
      headSha: head,
      labels,
      commands: ledger.facts(prNumber),
      readiness: { status: "eligible" },
    }).optIn;
  // A restored opt-out still outranks the opt-in label.
  assert.deepEqual(decide(7, ["queue"]), { eligible: false, reason: "opted_out" });
  // With command opt-in disabled, an opt-in after an opt-out is skipped exactly as before the
  // restart, so the earlier opt-out stands and the label cannot re-admit the pull request.
  assert.deepEqual(decide(8, ["queue"], false), { eligible: false, reason: "opted_out" });
  // With command opt-in enabled, the later opt-in lifts the opt-out, so only the label decides.
  assert.deepEqual(decide(8, ["queue"]), { eligible: true, via: "label", headSha: head });
  // A restored opt-in without a persisted head still never admits code on its own.
  assert.deepEqual(decide(9, []), { eligible: false, reason: "stale_head_sha" });
  assert.deepEqual(decide(9, ["queue"]), { eligible: true, via: "label", headSha: head });
});

test("a restart preserves persisted head_sha bindings and rejects moved heads", async () => {
  const live = new QueueCommandLedger();
  const { api } = permissionApi("write");
  const settlement = await live.apply({
    api,
    commandActors: [],
    command: command(),
    currentHeadSha: head,
    headHistory: sawHead,
  });
  assert.deepEqual(settlement, {
    disposition: "processed",
    reasonCode: "command_authorized",
    headSha: head,
  });

  const restarted = new QueueCommandLedger();
  restarted.restore([
    commandDelivery("1", "/grom queue", 7, commentAt, settlement.headSha ?? null),
  ]);
  assert.deepEqual(restarted.facts(7), [{ command: "enqueue", boundHeadSha: head }]);
  assert.deepEqual(
    gateQueueReadiness({
      policy: policy({ optIn: { commands: true, label: "queue" } }),
      open: true,
      headSha: head,
      labels: [],
      commands: restarted.facts(7),
      readiness: { status: "eligible" },
    }).optIn,
    { eligible: true, via: "command", headSha: head },
  );
  assert.deepEqual(
    gateQueueReadiness({
      policy: policy({ optIn: { commands: true, label: "queue" } }),
      open: true,
      headSha: "d".repeat(40),
      labels: [],
      commands: restarted.facts(7),
      readiness: { status: "eligible" },
    }).optIn,
    { eligible: false, reason: "stale_head_sha" },
  );
});

test("a retried earlier enqueue cannot supersede a later opt-out live or after restart", async () => {
  const live = new QueueCommandLedger();
  const { api } = permissionApi("write");
  const apply = (command: QueueCommandDelivery) =>
    live.apply({
      api,
      commandActors: [],
      command,
      currentHeadSha: head,
      headHistory: sawHead,
    });
  const later = command({
    deliveryId: "a-remove",
    command: "remove",
    commentCreatedAtMs: commentAt + 1_000,
  });
  const earlier = command({ deliveryId: "z-enqueue" });
  await apply(later);
  await apply(earlier);

  const restarted = new QueueCommandLedger();
  restarted.restore([
    commandDelivery(later.deliveryId, "/grom dequeue", 7, later.commentCreatedAtMs),
    commandDelivery(earlier.deliveryId, "/grom queue"),
  ]);
  for (const ledger of [live, restarted]) {
    assert.equal(ledger.facts(7).at(-1)?.command, "remove");
    assert.deepEqual(
      gateQueueReadiness({
        policy: policy(),
        open: true,
        headSha: head,
        labels: ["queue"],
        commands: ledger.facts(7),
        readiness: { status: "eligible" },
      }).optIn,
      { eligible: false, reason: "opted_out" },
    );
  }
});

function recordingPublisher() {
  const existing = new Set<string>();
  const calls: string[] = [];
  const publish = async (content: {
    readonly headSha: string;
    readonly state: string;
    readonly reasonCode?: string;
    readonly createIfMissing: boolean;
  }): Promise<PublishQueueCheckRunResult> => {
    const target = content.headSha === head ? "head" : "newer";
    calls.push(`${target}:${content.state}:${content.reasonCode ?? ""}`);
    if (!existing.has(content.headSha) && !content.createIfMissing) {
      return { status: "skipped", reason: "check_run_absent" };
    }
    existing.add(content.headSha);
    return { status: "created", checkRunId: "1" };
  };
  return { calls, publish };
}

test("a confirmed singleton failure holds its head until a new head or a re-enqueue", () => {
  const evictedAt = commentAt;
  const evicted = {
    prNumber: 7,
    headSha: head,
    baseRef: "main",
    state: "evicted",
    terminalReason: "singleton_failure_confirmed",
    terminalAtMs: evictedAt,
  } as const;
  type Held = Parameters<typeof confirmedFailureStands>[0];
  const stands = (overrides: Partial<Held> = {}): boolean =>
    confirmedFailureStands({
      items: [evicted],
      prNumber: 7,
      headSha: head,
      baseRef: "main",
      requeuedAtMs: null,
      ...overrides,
    });
  // Nothing about the base is consulted, so a base advance cannot lift the eviction.
  assert.equal(stands(), true);
  assert.equal(stands({ headSha: newerHead }), false);
  assert.equal(stands({ prNumber: 8 }), false);
  assert.equal(stands({ baseRef: "release" }), false);
  // Only a command written after the eviction is an explicit re-enqueue.
  assert.equal(stands({ requeuedAtMs: evictedAt - 1 }), true);
  assert.equal(stands({ requeuedAtMs: evictedAt }), true);
  assert.equal(stands({ requeuedAtMs: evictedAt + 1 }), false);
  // A second confirmed failure after that re-enqueue holds again.
  const again = { ...evicted, terminalAtMs: evictedAt + 10 };
  assert.equal(stands({ items: [evicted, again], requeuedAtMs: evictedAt + 1 }), true);
  // Other ways of leaving the queue never hold a head.
  for (const other of [
    { ...evicted, terminalReason: "max_bypass_invalid" },
    { ...evicted, state: "withdrawn", terminalReason: "not_opted_in" },
    { ...evicted, state: "queued", terminalReason: null, terminalAtMs: null },
  ] as const) {
    assert.equal(stands({ items: [other] }), false);
  }
  assert.deepEqual(
    queueCheckRunStateFor({ status: "blocked", reason: "singleton_failure_confirmed" }),
    { state: "evicted", reasonCode: "singleton_failure_confirmed" },
  );
});

test("the latest enqueue time covers the bound head and survives a restart", async () => {
  const live = new QueueCommandLedger();
  assert.equal(live.latestEnqueueAtMs(7, head), null);
  const { api } = permissionApi("write");
  for (const [deliveryId, kind, at] of [
    ["1", "enqueue", commentAt],
    ["2", "remove", commentAt + 5_000],
  ] as const) {
    await live.apply({
      api,
      commandActors: [],
      command: command({ deliveryId, command: kind, commentCreatedAtMs: at }),
      currentHeadSha: head,
      headHistory: sawHead,
    });
  }
  // An opt-out is not a re-enqueue, and a command bound to another head says nothing here.
  assert.equal(live.latestEnqueueAtMs(7, head), commentAt);
  assert.equal(live.latestEnqueueAtMs(7, newerHead), null);
  assert.equal(live.latestEnqueueAtMs(8, head), null);

  const restarted = new QueueCommandLedger();
  restarted.restore([
    commandDelivery("1", "/grom queue", 7, commentAt),
    commandDelivery("2", "/grom queue", 7, commentAt + 60_000),
    commandDelivery("3", "/grom queue status", 7, commentAt + 120_000),
  ]);
  assert.equal(restarted.latestEnqueueAtMs(7, head), commentAt + 60_000);
});

test("check runs show a confirmation in progress and a landing after a flake", async () => {
  const { calls, publish } = recordingPublisher();
  const sync = new QueueCheckRunSync(publish);
  const verify = async () => true;
  const optIn = { eligible: true, via: "label", headSha: head } as const;
  const target = { repositoryId: "20002", prNumber: 7, headSha: head, policy: active, verify };
  const readiness = { status: "eligible" } as const;
  await sync.sync({ ...target, optIn, readiness, testing: true });
  await sync.sync({ ...target, optIn, readiness, testing: true, confirming: true });
  await sync.sync({ ...target, optIn, readiness, testing: true, confirming: true });
  assert.equal(await sync.landed({ ...target, reasonCode: "flake_confirmed" }), true);
  assert.deepEqual(calls, [
    "head:testing:",
    "head:testing:confirming_failure",
    "head:landed:flake_confirmed",
  ]);
});

test("check runs of pull requests held by a workflow barrier say so until it ends", async () => {
  const { calls, publish } = recordingPublisher();
  const sync = new QueueCheckRunSync(publish);
  const verify = async () => true;
  const optIn = { eligible: true, via: "label", headSha: head } as const;
  const target = { repositoryId: "20002", prNumber: 7, headSha: head, policy: active, verify };
  const eligible = { status: "eligible" } as const;
  await sync.sync({ ...target, optIn, readiness: eligible, held: true });
  await sync.sync({ ...target, optIn, readiness: eligible, testing: true, held: true });
  // An existing reason and a state other than waiting or testing are never overwritten.
  await sync.sync({
    ...target,
    optIn,
    readiness: eligible,
    testing: true,
    confirming: true,
    held: true,
  });
  const failed = { status: "blocked", reason: "required_check_failed" } as const;
  await sync.sync({ ...target, optIn, readiness: failed, held: true });
  await sync.sync({ ...target, optIn, readiness: eligible });
  assert.deepEqual(calls, [
    "head:queued:workflow_barrier",
    "head:testing:workflow_barrier",
    "head:testing:confirming_failure",
    "head:blocked:required_check_failed",
    "head:queued:",
  ]);
});

test("check runs are never published in shadow mode or after a failed live re-check", async () => {
  const { calls, publish } = recordingPublisher();
  const sync = new QueueCheckRunSync(publish);
  let verified = 0;
  const verify = async () => {
    verified += 1;
    return true;
  };
  const optIn = { eligible: true, via: "label", headSha: head } as const;
  const target = { repositoryId: "20002", prNumber: 7, headSha: head, optIn, verify };
  const readiness = { status: "eligible" } as const;
  for (const shadow of [
    policy(),
    policy({ checkRun: { enabled: true } }),
    policy({ mode: "active" }),
    { ...active, enabled: false },
  ]) {
    assert.equal(await sync.sync({ ...target, policy: shadow, readiness }), null);
  }
  assert.equal(verified, 0);
  const unknown = { status: "unknown", reason: "coverage_partial" } as const;
  assert.equal(await sync.sync({ ...target, policy: active, readiness: unknown }), null);
  // GitHub no longer shows what the decision was based on: nothing is written.
  const changed = async () => false;
  assert.equal(await sync.sync({ ...target, policy: active, readiness, verify: changed }), null);
  assert.deepEqual(calls, []);
});

test("active check runs publish each state once and withdraw a pull request that left", async () => {
  const { calls, publish } = recordingPublisher();
  let verified = 0;
  const verify = async () => {
    verified += 1;
    return true;
  };
  const target = { repositoryId: "20002", prNumber: 7, headSha: head, policy: active, verify };
  const optIn = { eligible: true, via: "command", headSha: head } as const;
  const optedOut = { eligible: false, reason: "opted_out" } as const;
  const eligible = { status: "eligible" } as const;
  const blocked = { status: "blocked", reason: "required_check_failed" } as const;
  const sync = new QueueCheckRunSync(publish);
  await sync.sync({ ...target, optIn, readiness: eligible });
  await sync.sync({ ...target, optIn, readiness: eligible });
  await sync.sync({ ...target, optIn, readiness: blocked });
  await sync.sync({ ...target, optIn: optedOut, readiness: blocked });
  await sync.sync({ ...target, optIn: optedOut, readiness: blocked });
  // A head without a check run is checked once and never gets one created.
  const newer = { ...target, headSha: newerHead, optIn: optedOut, readiness: blocked };
  assert.deepEqual(await sync.sync(newer), { status: "skipped", reason: "check_run_absent" });
  assert.equal(await sync.sync(newer), null);
  assert.deepEqual(calls, [
    "head:queued:",
    "head:blocked:required_check_failed",
    "head:evicted:not_opted_in",
    "newer:evicted:not_opted_in",
  ]);
  // Every write was preceded by its own live re-check.
  assert.equal(verified, 4);

  // After a restart the cache is empty, yet the published check run is still withdrawn.
  const restarted = new QueueCheckRunSync(publish);
  await restarted.sync({ ...target, optIn: optedOut, readiness: blocked });
  assert.equal(calls.at(-1), "head:evicted:not_opted_in");
  assert.equal(calls.length, 5);

  // `/grom queue status` invalidates what was settled, so GitHub is checked again.
  await restarted.sync({ ...target, optIn: optedOut, readiness: blocked });
  assert.equal(calls.length, 5);
  restarted.invalidate(7);
  await restarted.sync({ ...target, optIn: optedOut, readiness: blocked });
  assert.equal(calls.length, 6);
});

test("check_run requeue command binds via check run metadata, skips commandSawHead, and restores across restarts", async () => {
  const ledger = new QueueCommandLedger();
  const { api } = permissionApi("write");
  const checkRunCmd: QueueCommandDelivery = {
    source: "check_run",
    deliveryId: "cr-1",
    repositoryId: "20002",
    prNumber: 7,
    command: "enqueue",
    checkRunId: "9001",
    checkRunExternalId: `grom-queue:20002:7:${head}`,
    checkRunHeadSha: head,
    checkRunAppId: "777",
    actorId: "30003",
    actorLogin: "maintainer",
    actorType: "User",
    commentCreatedAtMs: commentAt,
    headBeforeCommand: newerHead,
    headChangedAfterCommand: true,
  };

  // Even with empty headHistory and moved-head flags, check_run proves exact head binding.
  const settled = await ledger.apply({
    api,
    commandActors: [],
    command: checkRunCmd,
    currentHeadSha: head,
    headHistory: [],
    appId: 777,
    isLatestOwnedCompletedCheckRun: async () => true,
  });
  assert.deepEqual(settled, {
    disposition: "processed",
    reasonCode: "command_authorized",
    headSha: head,
  });
  assert.equal(ledger.latestEnqueueAtMs(7, head), commentAt);

  // Rejects foreign appId, changed headSha, mismatched externalId, and stale check run ID.
  assert.deepEqual(
    await ledger.apply({
      api,
      commandActors: [],
      command: { ...checkRunCmd, deliveryId: "cr-foreign", checkRunAppId: "888" },
      currentHeadSha: head,
      headHistory: [],
      appId: 777,
    }),
    { disposition: "ignored", reasonCode: "command_unauthorized" },
  );
  assert.deepEqual(
    await ledger.apply({
      api,
      commandActors: [],
      command: { ...checkRunCmd, deliveryId: "cr-moved" },
      currentHeadSha: newerHead,
      headHistory: [],
      appId: 777,
    }),
    { disposition: "ignored", reasonCode: "command_stale_head" },
  );
  assert.deepEqual(
    await ledger.apply({
      api,
      commandActors: [],
      command: {
        ...checkRunCmd,
        deliveryId: "cr-ext",
        checkRunExternalId: `grom-queue:20002:99:${head}`,
      },
      currentHeadSha: head,
      headHistory: [],
      appId: 777,
    }),
    { disposition: "ignored", reasonCode: "command_stale_head" },
  );
  assert.deepEqual(
    await ledger.apply({
      api,
      commandActors: [],
      command: { ...checkRunCmd, deliveryId: "cr-stale" },
      currentHeadSha: head,
      headHistory: [],
      appId: 777,
      isLatestOwnedCompletedCheckRun: async () => false,
    }),
    { disposition: "ignored", reasonCode: "command_stale_head" },
  );

  // Restores across restarts.
  const restarted = new QueueCommandLedger();
  restarted.restore([
    {
      id: "cr-1",
      githubDeliveryId: "gh-cr-1",
      installationId: "100",
      repositoryId: "20002",
      eventName: "check_run",
      action: "requested_action",
      subjectNumber: 7,
      headSha: head,
      payloadDigest: "sha256:test",
      payloadJson: JSON.stringify({
        check_run: {
          id: 9001,
          external_id: `grom-queue:20002:7:${head}`,
          head_sha: head,
          app: { id: 777 },
        },
        requested_action: { identifier: "requeue" },
        sender: { id: 30003, login: "maintainer", type: "User" },
      }),
      disposition: "processed",
      reasonCode: "command_authorized",
      receivedAtMs: commentAt,
      processedAtMs: commentAt + 10,
    },
  ]);
  assert.equal(restarted.latestEnqueueAtMs(7, head), commentAt);
});

test("QueueCheckRunSync updates evicted check run when optIn.commands toggles", async () => {
  const seenActions: boolean[] = [];
  const sync = new QueueCheckRunSync(async (content) => {
    seenActions.push(Boolean(content.enableRequeueAction));
    return { status: "updated", checkRunId: "9001" };
  });
  const verify = async () => true;
  const optIn = { eligible: true, via: "label", headSha: head } as const;
  const readiness = { status: "blocked", reason: "singleton_failure_confirmed" } as const;

  await sync.sync({
    policy: { ...active, optIn: { ...active.optIn, commands: false } },
    repositoryId: "20002",
    prNumber: 7,
    headSha: head,
    optIn,
    readiness,
    verify,
  });
  await sync.sync({
    policy: { ...active, optIn: { ...active.optIn, commands: true } },
    repositoryId: "20002",
    prNumber: 7,
    headSha: head,
    optIn,
    readiness,
    verify,
  });
  await sync.sync({
    policy: { ...active, optIn: { ...active.optIn, commands: true } },
    repositoryId: "20002",
    prNumber: 7,
    headSha: head,
    optIn,
    readiness,
    verify,
  });
  assert.deepEqual(seenActions, [false, true]);
});

test("QueueCheckRunSync preserves recorded rejectionNote across syncs until head changes or cleared", async () => {
  const seenNotes: Array<string | undefined> = [];
  const sync = new QueueCheckRunSync(async (content) => {
    seenNotes.push(content.rejectionNote);
    return { status: "updated", checkRunId: "9001" };
  });
  const verify = async () => true;
  const optIn = { eligible: true, via: "label", headSha: head } as const;
  const eligible = { status: "eligible" } as const;
  const blocked = { status: "blocked", reason: "required_check_failed" } as const;
  const note = "`/grom queue` was rejected (`command_unauthorized`).";

  await sync.sync({
    policy: active,
    repositoryId: "20002",
    prNumber: 7,
    headSha: head,
    optIn,
    readiness: eligible,
    verify,
  });
  sync.recordRejectionNote(7, head, note);

  // Next sync on a new readiness state preserves the rejection note.
  await sync.sync({
    policy: active,
    repositoryId: "20002",
    prNumber: 7,
    headSha: head,
    optIn,
    readiness: blocked,
    verify,
  });
  // Invalidate + re-sync on same head still preserves the rejection note.
  sync.invalidate(7);
  await sync.sync({
    policy: active,
    repositoryId: "20002",
    prNumber: 7,
    headSha: head,
    optIn,
    readiness: blocked,
    verify,
  });

  // Clearing on accepted command removes the rejection note on next sync.
  sync.clearRejectionNote(7, head);
  await sync.sync({
    policy: active,
    repositoryId: "20002",
    prNumber: 7,
    headSha: head,
    optIn,
    readiness: blocked,
    verify,
  });

  // Re-recording for old head does not leak onto a new head.
  sync.recordRejectionNote(7, head, note);
  await sync.sync({
    policy: active,
    repositoryId: "20002",
    prNumber: 7,
    headSha: newerHead,
    optIn: { eligible: true, via: "label", headSha: newerHead },
    readiness: eligible,
    verify,
  });

  assert.deepEqual(seenNotes, [undefined, note, note, undefined, undefined]);
});

test("QueueCheckRunSync republishes testing when batchId changes directly or via queued", async () => {
  const seen: Array<{ state: string; batchId?: string; startedAt?: string }> = [];
  const sync = new QueueCheckRunSync(async (content) => {
    seen.push({
      state: content.state,
      ...(content.batchId === undefined ? {} : { batchId: content.batchId }),
      ...(content.startedAt === undefined ? {} : { startedAt: content.startedAt }),
    });
    return { status: "updated", checkRunId: "9001" };
  });
  const verify = async () => true;
  const optIn = { eligible: true, via: "label", headSha: head } as const;
  const eligible = { status: "eligible" } as const;

  await sync.sync({
    policy: active,
    repositoryId: "20002",
    prNumber: 7,
    headSha: head,
    optIn,
    readiness: eligible,
    testing: true,
    batchId: "batch-1",
    startedAt: "2026-12-08T17:44:00Z",
    verify,
  });
  // Duplicate sync for batch-1 is skipped.
  await sync.sync({
    policy: active,
    repositoryId: "20002",
    prNumber: 7,
    headSha: head,
    optIn,
    readiness: eligible,
    testing: true,
    batchId: "batch-1",
    startedAt: "2026-12-08T17:44:00Z",
    verify,
  });
  // Direct transition to batch-2 republishes with fresh startedAt.
  await sync.sync({
    policy: active,
    repositoryId: "20002",
    prNumber: 7,
    headSha: head,
    optIn,
    readiness: eligible,
    testing: true,
    batchId: "batch-2",
    startedAt: "2026-12-08T18:06:00Z",
    verify,
  });
  // Transition through queued and into batch-3 republishes again.
  await sync.sync({
    policy: active,
    repositoryId: "20002",
    prNumber: 7,
    headSha: head,
    optIn,
    readiness: eligible,
    testing: false,
    verify,
  });
  await sync.sync({
    policy: active,
    repositoryId: "20002",
    prNumber: 7,
    headSha: head,
    optIn,
    readiness: eligible,
    testing: true,
    batchId: "batch-3",
    startedAt: "2026-12-08T18:20:00Z",
    verify,
  });

  assert.deepEqual(seen, [
    { state: "testing", batchId: "batch-1", startedAt: "2026-12-08T17:44:00Z" },
    { state: "testing", batchId: "batch-2", startedAt: "2026-12-08T18:06:00Z" },
    { state: "queued" },
    { state: "testing", batchId: "batch-3", startedAt: "2026-12-08T18:20:00Z" },
  ]);
});

test("QueueCheckRunSync deduplicates identical conflictContext updates via fingerprint", async () => {
  const published: unknown[] = [];
  const sync = new QueueCheckRunSync(async (input) => {
    published.push(input.conflictContext);
    return { status: "updated", checkRunId: "1" };
  });
  const active = {
    ...defaultGromConfig.queue,
    enabled: true,
    mode: "active" as const,
    checkRun: { enabled: true },
  };
  const head = "a".repeat(40);
  const optIn = {
    eligible: true,
    via: "command",
    headSha: head,
  } as const;
  const blocked = { status: "blocked", reason: "merge_conflict" } as const;
  const verify = async () => true;
  const conflictContext = {
    kind: "target_base" as const,
    baseSha: "b".repeat(40),
    conflictPaths: ["src/index.ts"],
  };

  await sync.sync({
    policy: active,
    repositoryId: "20002",
    prNumber: 8,
    headSha: head,
    optIn,
    readiness: blocked,
    conflictContext,
    verify,
  });
  await sync.sync({
    policy: active,
    repositoryId: "20002",
    prNumber: 8,
    headSha: head,
    optIn,
    readiness: blocked,
    conflictContext,
    verify,
  });
  assert.equal(published.length, 1);

  await sync.sync({
    policy: active,
    repositoryId: "20002",
    prNumber: 8,
    headSha: head,
    optIn,
    readiness: blocked,
    conflictContext: {
      kind: "target_base",
      baseSha: "b".repeat(40),
      conflictPaths: ["src/index.ts", "src/other.ts"],
    },
    verify,
  });
  assert.equal(published.length, 2);
});
