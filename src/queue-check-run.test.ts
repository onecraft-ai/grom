import assert from "node:assert/strict";
import test from "node:test";
import type { GitHubRestApi } from "./github-publication.js";
import { defaultGromConfig, type GromConfig } from "./grom-config.js";
import {
  buildQueueCheckRun,
  type PublishQueueCheckRunInput,
  publishQueueCheckRun,
  publishQueueCheckRunRejectionNote,
  queueCheckRunExternalId,
  queueCheckRunPermissions,
  queueCheckRunStates,
} from "./queue-check-run.js";

const head = "c".repeat(40);
const appId = 777;
const externalId = `grom-queue:20002:42:${head}`;
const listPath = `/repos/acme/grom/commits/${head}/check-runs?check_name=grom%2Fqueue&filter=all&per_page=100`;
const ownApp = { id: appId, slug: "grom" };

function activeConfig(overrides: Partial<GromConfig["queue"]> = {}): Pick<GromConfig, "queue"> {
  return {
    queue: {
      ...defaultGromConfig.queue,
      enabled: true,
      mode: "active",
      checkRun: { enabled: true },
      ...overrides,
    },
  };
}

function publishInput(
  overrides: Partial<PublishQueueCheckRunInput> = {},
): PublishQueueCheckRunInput {
  return {
    config: activeConfig(),
    repository: { owner: "acme", name: "grom" },
    repositoryId: "20002",
    prNumber: 42,
    headSha: head,
    state: "queued",
    appId,
    ...overrides,
  };
}

function forbiddenApi(): GitHubRestApi {
  return {
    async request() {
      assert.fail("this publication must not reach the GitHub API");
    },
  };
}

interface FakeGitHubOptions {
  readonly runs?: readonly Record<string, unknown>[];
  readonly repository?: unknown;
  readonly invalidListings?: number;
}

/** A stateful GitHub double that yields between requests so concurrent calls interleave. */
function fakeGitHub(options: FakeGitHubOptions = {}) {
  const runs = (options.runs ?? []).map((run) => ({ ...run }));
  const requests: string[] = [];
  const bodies: unknown[] = [];
  let invalidListings = options.invalidListings ?? 0;
  let nextId = 9001;
  const api: GitHubRestApi = {
    async request(method, path, body) {
      requests.push(`${method} ${path}`);
      if (body !== undefined) bodies.push(body);
      await new Promise((resolve) => setImmediate(resolve));
      if (method === "GET" && path === "/repos/acme/grom") {
        return Object.hasOwn(options, "repository") ? options.repository : { id: 20002 };
      }
      if (method === "GET") {
        if (invalidListings > 0) {
          invalidListings -= 1;
          return {};
        }
        const page = Number(/&page=(\d+)$/u.exec(path)?.[1] ?? "1");
        return { check_runs: runs.slice((page - 1) * 100, page * 100) };
      }
      if (method === "POST") {
        const run = { ...(body as Record<string, unknown>), id: nextId, app: ownApp };
        nextId += 1;
        runs.push(run);
        return run;
      }
      const id = /\/check-runs\/(\d+)$/u.exec(path)?.[1];
      const run = runs.find((candidate) => String(candidate.id) === id);
      assert.ok(run, `PATCH of unknown check run ${String(id)}`);
      Object.assign(run, body);
      return run;
    },
  };
  return { api, requests, bodies, runs };
}

test("queue check run uses checks write permission only", () => {
  assert.deepEqual(queueCheckRunPermissions, { checks: "write" });
});

test("queue check run payloads are deterministic for every state", () => {
  const expected = {
    queued: { status: "queued", conclusion: undefined },
    testing: { status: "in_progress", conclusion: undefined },
    landed: { status: "completed", conclusion: "success" },
    evicted: { status: "completed", conclusion: "failure" },
    blocked: { status: "completed", conclusion: "action_required" },
  } as const;
  assert.deepEqual(Object.keys(expected), [...queueCheckRunStates]);
  const titles = new Set<string>();
  for (const state of queueCheckRunStates) {
    const target = { repositoryId: "20002", prNumber: 42, headSha: head, state };
    const payload = buildQueueCheckRun(target);
    assert.deepEqual(buildQueueCheckRun(target), payload);
    assert.equal(payload.name, "grom/queue");
    assert.equal(payload.external_id, externalId);
    assert.equal(payload.status, expected[state].status, state);
    assert.equal(payload.conclusion, expected[state].conclusion, state);
    assert.equal("conclusion" in payload, expected[state].conclusion !== undefined, state);
    assert.ok(payload.output.summary.startsWith(`Pull request #42 at \`${head}\` `), state);
    assert.equal(payload.output.summary.includes("Reason:"), false);
    titles.add(payload.output.title);
  }
  assert.equal(titles.size, queueCheckRunStates.length);
  assert.deepEqual(
    buildQueueCheckRun({
      repositoryId: "20002",
      prNumber: 42,
      headSha: head,
      state: "blocked",
      reasonCode: "lane_barrier",
    }),
    {
      name: "grom/queue",
      external_id: externalId,
      status: "completed",
      conclusion: "action_required",
      output: {
        title: "Blocked in the merge queue",
        summary: `Pull request #42 at \`${head}\` cannot proceed in the merge queue until the blocking condition is resolved.\n\nReason: \`lane_barrier\`.`,
      },
    },
  );
});

test("queue check run names the isolated workflow landing path and the landed head", () => {
  const landed = buildQueueCheckRun({
    repositoryId: "20002",
    prNumber: 42,
    headSha: head,
    state: "landed",
    reasonCode: "workflow_isolated",
  });
  assert.equal(landed.conclusion, "success");
  assert.ok(
    landed.output.summary.startsWith(
      `Pull request #42 at \`${head}\` was landed by the merge queue.\n\nReason: \`workflow_isolated\`.\n\n`,
    ),
    landed.output.summary,
  );
  assert.match(landed.output.summary, /changes `\.github\/workflows\/`/u);
  const held = buildQueueCheckRun({
    repositoryId: "20002",
    prNumber: 43,
    headSha: head,
    state: "queued",
    reasonCode: "workflow_barrier",
  });
  assert.equal(held.status, "queued");
  assert.match(held.output.summary, /Reason: `workflow_barrier`\.\n\nA pull request that changes/u);
});

test("queue check run explains the outcome of a failed-singleton confirmation", () => {
  const target = { repositoryId: "20002", prNumber: 42, headSha: head };
  const confirming = buildQueueCheckRun({
    ...target,
    state: "testing",
    reasonCode: "confirming_failure",
  });
  assert.equal(confirming.status, "in_progress");
  assert.match(confirming.output.summary, /Reason: `confirming_failure`\.\n\nA required check/u);
  const flake = buildQueueCheckRun({ ...target, state: "landed", reasonCode: "flake_confirmed" });
  assert.equal(flake.conclusion, "success");
  assert.match(flake.output.summary, /Reason: `flake_confirmed`\./u);
  assert.match(flake.output.summary, /recorded as a flake\.$/u);
  const evicted = buildQueueCheckRun({
    ...target,
    state: "evicted",
    reasonCode: "singleton_failure_confirmed",
  });
  // Unlike leaving the queue by choice, a confirmed failure is a failing conclusion.
  assert.equal(evicted.conclusion, "failure");
  assert.match(evicted.output.summary, /Reason: `singleton_failure_confirmed`\./u);
  assert.match(evicted.output.summary, /new commit or, where command opt-in is enabled/u);
});

test("queue check run shows a stack member's position, landing prefix, and blocker", () => {
  const target = { repositoryId: "20002", prNumber: 12, headSha: head };
  const blocked = buildQueueCheckRun({
    ...target,
    state: "blocked",
    reasonCode: "missing_approval",
    stack: {
      number: 4,
      position: 2,
      size: 3,
      prefix: [11, 12, 13],
      blocking: { prNumber: 11, reasonCode: "missing_approval" },
      lastAttemptReasonCode: "stack_merge_rejected",
      githubMessage: "Pull request head branch was `modified`\n@octo",
    },
  });
  assert.equal(
    blocked.output.summary,
    [
      `Pull request #12 at \`${head}\` cannot proceed in the merge queue until the blocking condition is resolved.`,
      "Reason: `missing_approval`.",
      [
        "Native stack 4: position 2 of 3.",
        "Landing prefix: #11, #12, #13, landed together through GitHub's atomic stack merge.",
        "Blocked by #11: `missing_approval`.",
        "Last landing attempt: `stack_merge_rejected`.",
        // GitHub's own text is untrusted: it is shown verbatim inside inline code.
        "GitHub's answer: `` Pull request head branch was `modified` @octo ``",
      ].join("\n\n"),
    ].join("\n\n"),
  );
  const moved = buildQueueCheckRun({
    ...target,
    state: "landed",
    reasonCode: "landed_on_moved_base",
    stack: { number: 4, position: 2, size: 3, prefix: [11, 12, 13] },
    landingPath: "workflow_isolated",
  });
  assert.match(
    moved.output.summary,
    /Reason: `landed_on_moved_base`\.\n\nGitHub merged the stack/u,
  );
  // The isolated path is shown beside the moved base, not dropped.
  assert.match(moved.output.summary, /\n\nLanding path: `workflow_isolated`\. The stack changes/u);
  const idle = buildQueueCheckRun({
    ...target,
    state: "evicted",
    reasonCode: "not_opted_in",
    stack: { number: 4, position: 2, size: 3, prefix: [] },
  });
  assert.match(idle.output.summary, /No pull request at or above this one is opted in/u);
  assert.throws(
    () =>
      buildQueueCheckRun({
        ...target,
        state: "queued",
        stack: { number: 4, position: 0, size: 3, prefix: [11] },
      }),
    /stack context is invalid/u,
  );
});

test("queue check run rejects malformed identity and reason codes", () => {
  assert.equal(
    queueCheckRunExternalId({ repositoryId: "1", prNumber: 7, headSha: head }),
    `grom-queue:1:7:${head}`,
  );
  for (const target of [
    { repositoryId: "0", prNumber: 42, headSha: head },
    { repositoryId: "02", prNumber: 42, headSha: head },
    { repositoryId: "acme/grom", prNumber: 42, headSha: head },
    { repositoryId: "20002", prNumber: 0, headSha: head },
    { repositoryId: "20002", prNumber: 1.5, headSha: head },
    { repositoryId: "20002", prNumber: 42, headSha: "C".repeat(40) },
    { repositoryId: "20002", prNumber: 42, headSha: "c".repeat(39) },
  ]) {
    assert.throws(() => queueCheckRunExternalId(target), JSON.stringify(target));
  }
  for (const reasonCode of ["", "Bad", "has space", "x".repeat(65), "line\nbreak"]) {
    assert.throws(() =>
      buildQueueCheckRun({
        repositoryId: "20002",
        prNumber: 42,
        headSha: head,
        state: "evicted",
        reasonCode,
      }),
    );
  }
});

test("queue check run publication requires canary or active mode and explicit enablement", async () => {
  for (const [config, reason] of [
    [{ queue: defaultGromConfig.queue }, "queue_disabled"],
    [activeConfig({ enabled: false }), "queue_disabled"],
    [activeConfig({ mode: "shadow" }), "not_active"],
    [activeConfig({ mode: "shadow", checkRun: { enabled: false } }), "not_active"],
    [activeConfig({ mode: "canary", checkRun: { enabled: false } }), "check_run_disabled"],
    [activeConfig({ checkRun: { enabled: false } }), "check_run_disabled"],
  ] as const) {
    assert.deepEqual(
      await publishQueueCheckRun(forbiddenApi(), publishInput({ config })),
      { status: "skipped", reason },
      reason,
    );
  }
});

test("queue check run publication requires a valid App ID", async () => {
  for (const invalid of [0, -1, 1.5, Number.NaN]) {
    await assert.rejects(
      publishQueueCheckRun(forbiddenApi(), publishInput({ appId: invalid })),
      /App ID is invalid/u,
    );
  }
});

test("queue check run publication verifies the repository and creates a missing check run", async () => {
  for (const mode of ["active", "canary"] as const) {
    const github = fakeGitHub();
    const input = publishInput({ config: activeConfig({ mode }), state: "testing" });
    assert.deepEqual(await publishQueueCheckRun(github.api, input), {
      status: "created",
      checkRunId: "9001",
    });
    assert.deepEqual(github.requests, [
      `GET ${listPath}`,
      "GET /repos/acme/grom",
      "POST /repos/acme/grom/check-runs",
    ]);
    assert.deepEqual(github.bodies, [{ ...buildQueueCheckRun(input), head_sha: head }]);
  }
});

test("a withdrawal only updates an existing owned check run and never creates one", async () => {
  const input = publishInput({
    state: "evicted",
    reasonCode: "not_opted_in",
    createIfMissing: false,
  });
  const absent = fakeGitHub();
  assert.deepEqual(await publishQueueCheckRun(absent.api, input), {
    status: "skipped",
    reason: "check_run_absent",
  });
  assert.deepEqual(absent.requests, [`GET ${listPath}`]);
  const owned = { id: 8, name: "grom/queue", external_id: externalId, app: ownApp };
  const present = fakeGitHub({ runs: [owned] });
  assert.deepEqual(await publishQueueCheckRun(present.api, input), {
    status: "updated",
    checkRunId: "8",
  });
  assert.deepEqual(present.requests, [
    `GET ${listPath}`,
    "GET /repos/acme/grom",
    "PATCH /repos/acme/grom/check-runs/8",
  ]);
});

test("queue check run publication refuses to write to a repository with another ID", async () => {
  for (const repository of [{ id: 20003 }, { id: "20003" }, {}, null]) {
    const created = fakeGitHub({ repository });
    await assert.rejects(
      publishQueueCheckRun(created.api, publishInput()),
      /repository identity changed/u,
    );
    assert.deepEqual(created.requests, [`GET ${listPath}`, "GET /repos/acme/grom"]);
  }
  const owned = { id: 4, name: "grom/queue", external_id: externalId, app: ownApp };
  const updated = fakeGitHub({ runs: [owned], repository: { id: 20003 } });
  await assert.rejects(
    publishQueueCheckRun(updated.api, publishInput({ state: "testing" })),
    /repository identity changed/u,
  );
  assert.deepEqual(updated.requests, [`GET ${listPath}`, "GET /repos/acme/grom"]);
  // A string repository ID with the same value is the same repository.
  const stringId = fakeGitHub({ repository: { id: "20002" } });
  assert.equal((await publishQueueCheckRun(stringId.api, publishInput())).status, "created");
});

test("queue check run publication updates only a check run owned by its App", async () => {
  const otherPull = {
    id: 1,
    name: "grom/queue",
    external_id: `grom-queue:20002:43:${head}`,
    app: ownApp,
  };
  const otherApp = { id: 2, name: "grom/queue", external_id: externalId, app: { id: 778 } };
  const otherSlug = {
    id: 3,
    name: "grom/queue",
    external_id: externalId,
    app: { id: appId, slug: "impostor" },
  };
  const otherName = { id: 5, name: "grom/review", external_id: externalId, app: ownApp };
  const noApp = { id: 6, name: "grom/queue", external_id: externalId };
  const textAppId = { id: 7, name: "grom/queue", external_id: externalId, app: { id: "777" } };
  const foreign = [otherPull, otherApp, otherSlug, otherName, noApp, textAppId];
  const owned = {
    id: 8,
    name: "grom/queue",
    external_id: externalId,
    app: ownApp,
    status: "queued",
    conclusion: null,
    output: { title: "stale", summary: "stale" },
  };
  const github = fakeGitHub({ runs: [...foreign, owned] });
  const input = publishInput({ appSlug: "grom", state: "testing" });
  assert.deepEqual(await publishQueueCheckRun(github.api, input), {
    status: "updated",
    checkRunId: "8",
  });
  assert.deepEqual(github.requests, [
    `GET ${listPath}`,
    "GET /repos/acme/grom",
    "PATCH /repos/acme/grom/check-runs/8",
  ]);
  assert.deepEqual(github.bodies, [buildQueueCheckRun(input)]);

  // Without an App slug the App ID alone decides; a run without that ID is never owned.
  const unowned = fakeGitHub({ runs: [otherApp, noApp, textAppId] });
  assert.equal((await publishQueueCheckRun(unowned.api, publishInput())).status, "created");
  const slugless = fakeGitHub({ runs: [otherSlug] });
  assert.deepEqual(await publishQueueCheckRun(slugless.api, publishInput()), {
    status: "updated",
    checkRunId: "3",
  });
});

test("queue check run publication is idempotent for an unchanged state", async () => {
  const input = publishInput({ appSlug: "grom", state: "landed" });
  const payload = buildQueueCheckRun(input);
  const github = fakeGitHub({ runs: [{ id: 7, app: ownApp, ...payload }] });
  assert.deepEqual(await publishQueueCheckRun(github.api, input), {
    status: "unchanged",
    checkRunId: "7",
  });
  assert.deepEqual(github.requests, [`GET ${listPath}`]);

  const queued = publishInput({ state: "queued" });
  const pending = fakeGitHub({
    runs: [{ id: 8, app: ownApp, ...buildQueueCheckRun(queued), conclusion: null }],
  });
  assert.deepEqual(await publishQueueCheckRun(pending.api, queued), {
    status: "unchanged",
    checkRunId: "8",
  });
});

test("queue check run publication scans every page before creating", async () => {
  const filler = Array.from({ length: 100 }, (_, index) => ({
    id: 100 + index,
    name: "grom/queue",
    external_id: `other:${String(index)}`,
    app: ownApp,
  }));
  const owned = { id: 5, name: "grom/queue", external_id: externalId, app: ownApp };
  const found = fakeGitHub({ runs: [...filler, owned] });
  assert.deepEqual(await publishQueueCheckRun(found.api, publishInput()), {
    status: "updated",
    checkRunId: "5",
  });
  assert.deepEqual(found.requests, [
    `GET ${listPath}`,
    `GET ${listPath}&page=2`,
    "GET /repos/acme/grom",
    "PATCH /repos/acme/grom/check-runs/5",
  ]);

  const missing = fakeGitHub({ runs: filler });
  assert.equal((await publishQueueCheckRun(missing.api, publishInput())).status, "created");
  assert.deepEqual(missing.requests, [
    `GET ${listPath}`,
    `GET ${listPath}&page=2`,
    "GET /repos/acme/grom",
    "POST /repos/acme/grom/check-runs",
  ]);
});

test("queue check run publication never writes after an unreadable listing", async () => {
  for (const listing of [null, [], { check_runs: "none" }, {}]) {
    const requests: string[] = [];
    const api: GitHubRestApi = {
      async request(method, path) {
        requests.push(`${method} ${path}`);
        return listing;
      },
    };
    await assert.rejects(publishQueueCheckRun(api, publishInput()), /check run list is invalid/u);
    assert.deepEqual(requests, [`GET ${listPath}`]);
  }
  const badId = fakeGitHub({
    runs: [{ id: "x", name: "grom/queue", external_id: externalId, app: ownApp }],
  });
  await assert.rejects(publishQueueCheckRun(badId.api, publishInput()), /check run ID is invalid/u);
  assert.deepEqual(badId.requests, [`GET ${listPath}`]);
});

test("concurrent publications for one head create a single check run", async () => {
  const github = fakeGitHub();
  const results = await Promise.all([
    publishQueueCheckRun(github.api, publishInput()),
    publishQueueCheckRun(github.api, publishInput()),
    publishQueueCheckRun(github.api, publishInput({ state: "testing" })),
  ]);
  assert.deepEqual(
    results.map((result) => result.status),
    ["created", "unchanged", "updated"],
  );
  assert.equal(github.runs.length, 1);
  assert.equal(github.runs[0]?.status, "in_progress");
  const mutations = github.requests.filter((request) => !request.startsWith("GET "));
  assert.deepEqual(mutations, [
    "POST /repos/acme/grom/check-runs",
    "PATCH /repos/acme/grom/check-runs/9001",
  ]);
});

test("buildQueueCheckRun includes Re-queue action only for singleton_failure_confirmed when enabled", () => {
  const base = {
    repositoryId: "20002",
    prNumber: 42,
    headSha: head,
    state: "evicted" as const,
    reasonCode: "singleton_failure_confirmed",
  };
  const withAction = buildQueueCheckRun({ ...base, enableRequeueAction: true });
  assert.deepEqual(withAction.actions, [
    { label: "Re-queue", description: "Re-enter the merge queue", identifier: "requeue" },
  ]);
  const [action] = withAction.actions ?? [];
  assert.ok(action);
  assert.ok(action.label.length <= 20);
  assert.ok(action.description.length <= 40);
  assert.ok(action.identifier.length <= 20);

  assert.equal(buildQueueCheckRun(base).actions, undefined);
  assert.equal(buildQueueCheckRun({ ...base, enableRequeueAction: false }).actions, undefined);
  assert.equal(
    buildQueueCheckRun({
      ...base,
      reasonCode: "not_opted_in",
      enableRequeueAction: true,
    }).actions,
    undefined,
  );
  assert.equal(
    buildQueueCheckRun({
      ...base,
      state: "blocked",
      reasonCode: "singleton_failure_confirmed",
      enableRequeueAction: true,
    }).actions,
    undefined,
  );
});

test("buildQueueCheckRun appends rejectionNote to output.summary when provided", () => {
  const note = "`/grom queue` was rejected (`command_unauthorized`).";
  const payload = buildQueueCheckRun({
    repositoryId: "20002",
    prNumber: 42,
    headSha: head,
    state: "queued",
    rejectionNote: note,
  });
  assert.ok(payload.output.summary.endsWith(`\n\n${note}`));
});

test("publishQueueCheckRunRejectionNote updates existing owned run in place without POST or changing status/conclusion", async () => {
  const note = "`/grom queue` was rejected (`command_unauthorized`).";
  const baseInput = {
    config: activeConfig(),
    repository: { owner: "acme", name: "grom" },
    repositoryId: "20002",
    prNumber: 42,
    headSha: head,
    appId,
    rejectionNote: note,
  };

  // Never POSTs when check run is absent.
  const absentGithub = fakeGitHub();
  assert.deepEqual(await publishQueueCheckRunRejectionNote(absentGithub.api, baseInput), {
    status: "skipped",
    reason: "check_run_absent",
  });
  assert.equal(
    absentGithub.requests.some((request) => request.startsWith("POST ")),
    false,
  );

  // Never touches GitHub API in shadow or disabled modes.
  assert.deepEqual(
    await publishQueueCheckRunRejectionNote(forbiddenApi(), {
      ...baseInput,
      config: activeConfig({ mode: "shadow" }),
    }),
    { status: "skipped", reason: "not_active" },
  );
  assert.deepEqual(
    await publishQueueCheckRunRejectionNote(forbiddenApi(), {
      ...baseInput,
      config: activeConfig({ enabled: false }),
    }),
    { status: "skipped", reason: "queue_disabled" },
  );

  // Skips landed check runs (completed + success).
  const landedGithub = fakeGitHub({
    runs: [
      {
        id: 9001,
        name: "grom/queue",
        external_id: externalId,
        status: "completed",
        conclusion: "success",
        output: { title: "Landed by the merge queue", summary: "Pull request #42 landed." },
        app: ownApp,
      },
    ],
  });
  assert.deepEqual(await publishQueueCheckRunRejectionNote(landedGithub.api, baseInput), {
    status: "skipped",
    reason: "check_run_landed",
  });
  assert.equal(
    landedGithub.requests.some((request) => !request.startsWith("GET ")),
    false,
  );

  // Updates existing non-landed owned check run in place, preserving status and conclusion.
  const existingGithub = fakeGitHub({
    runs: [
      {
        id: 9002,
        name: "grom/queue",
        external_id: externalId,
        status: "completed",
        conclusion: "action_required",
        output: { title: "Blocked in the merge queue", summary: "Existing summary." },
        app: ownApp,
      },
    ],
  });
  assert.deepEqual(await publishQueueCheckRunRejectionNote(existingGithub.api, baseInput), {
    status: "updated",
    checkRunId: "9002",
  });
  assert.deepEqual(
    existingGithub.requests.filter((request) => !request.startsWith("GET ")),
    ["PATCH /repos/acme/grom/check-runs/9002"],
  );
  assert.deepEqual(existingGithub.bodies, [
    {
      output: {
        title: "Blocked in the merge queue",
        summary: `Existing summary.\n\n${note}`,
      },
    },
  ]);
  assert.equal(existingGithub.runs[0]?.status, "completed");
  assert.equal(existingGithub.runs[0]?.conclusion, "action_required");

  // Republishing the same rejection note is a no-op.
  assert.deepEqual(await publishQueueCheckRunRejectionNote(existingGithub.api, baseInput), {
    status: "unchanged",
    checkRunId: "9002",
  });
});

test("a failed publication does not block the next one for the same head", async () => {
  const github = fakeGitHub({ invalidListings: 1 });
  const [failed, created] = await Promise.allSettled([
    publishQueueCheckRun(github.api, publishInput()),
    publishQueueCheckRun(github.api, publishInput()),
  ]);
  assert.equal(failed?.status, "rejected");
  assert.ok(created?.status === "fulfilled");
  assert.deepEqual(created.value, { status: "created", checkRunId: "9001" });
  assert.equal(github.runs.length, 1);
});

test("publications for different heads are not serialized behind each other", async () => {
  const otherHead = "d".repeat(40);
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const api: GitHubRestApi = {
    async request(method, path) {
      if (path.includes(head) && path.includes("check-runs?")) await gate;
      if (path === "/repos/acme/grom") return { id: 20002 };
      return method === "GET" ? { check_runs: [] } : { id: 1 };
    },
  };
  // The first head stays blocked inside its listing; serializing across heads would deadlock here.
  const blocked = publishQueueCheckRun(api, publishInput());
  const other = await publishQueueCheckRun(api, publishInput({ headSha: otherHead }));
  assert.equal(other.status, "created");
  release();
  assert.equal((await blocked).status, "created");
});

test("opt-out eviction check runs conclude as neutral instead of failure", () => {
  for (const reasonCode of ["not_opted_in", "opted_out"]) {
    const payload = buildQueueCheckRun({
      repositoryId: "20002",
      prNumber: 42,
      headSha: head,
      state: "evicted",
      reasonCode,
    });
    assert.equal(payload.status, "completed");
    assert.equal(payload.conclusion, "neutral");
  }
  const failed = buildQueueCheckRun({
    repositoryId: "20002",
    prNumber: 42,
    headSha: head,
    state: "evicted",
    reasonCode: "required_check_failed",
  });
  assert.equal(failed.conclusion, "failure");
});

test("reopening a completed check run to queued or testing creates a new check run via POST", async () => {
  for (const state of ["queued", "testing"] as const) {
    const completed = {
      id: 10,
      name: "grom/queue",
      external_id: externalId,
      app: ownApp,
      status: "completed",
      conclusion: "failure",
      output: { title: "Removed from the merge queue", summary: "evicted" },
    };
    const github = fakeGitHub({ runs: [completed] });
    const input = publishInput({ state });
    assert.deepEqual(await publishQueueCheckRun(github.api, input), {
      status: "created",
      checkRunId: "9001",
    });
    assert.deepEqual(github.requests, [
      `GET ${listPath}`,
      "GET /repos/acme/grom",
      "POST /repos/acme/grom/check-runs",
    ]);
    assert.deepEqual(github.bodies, [{ ...buildQueueCheckRun(input), head_sha: head }]);
  }

  // Transitioning between completed states still updates in place via PATCH.
  const evicted = {
    id: 11,
    name: "grom/queue",
    external_id: externalId,
    app: ownApp,
    status: "completed",
    conclusion: "failure",
    output: { title: "Removed from the merge queue", summary: "evicted" },
  };
  const github = fakeGitHub({ runs: [evicted] });
  const landedInput = publishInput({ state: "landed" });
  assert.deepEqual(await publishQueueCheckRun(github.api, landedInput), {
    status: "updated",
    checkRunId: "11",
  });
  assert.deepEqual(github.requests, [
    `GET ${listPath}`,
    "GET /repos/acme/grom",
    "PATCH /repos/acme/grom/check-runs/11",
  ]);
});

test("publication scans all pages and picks the owned check run with the highest numeric ID", async () => {
  const filler = Array.from({ length: 99 }, (_, index) => ({
    id: 100 + index,
    name: "grom/queue",
    external_id: `other:${String(index)}`,
    app: ownApp,
  }));
  const olderOwned = {
    id: "9",
    name: "grom/queue",
    external_id: externalId,
    app: ownApp,
    status: "completed",
    conclusion: "failure",
    output: { title: "old", summary: "old" },
  };
  const newerOwned = {
    id: "10",
    name: "grom/queue",
    external_id: externalId,
    app: ownApp,
    status: "queued",
    conclusion: null,
    output: { title: "stale", summary: "stale" },
  };
  const foreignHigher = {
    id: 999999,
    name: "grom/queue",
    external_id: externalId,
    app: { id: 778, slug: "other-app" },
    status: "completed",
  };
  // Put olderOwned on page 1, newerOwned and a higher-ID foreign run on page 2.
  const github = fakeGitHub({ runs: [olderOwned, ...filler, newerOwned, foreignHigher] });
  assert.deepEqual(
    await publishQueueCheckRun(github.api, publishInput({ appSlug: "grom", state: "testing" })),
    {
      status: "updated",
      checkRunId: "10",
    },
  );
  assert.deepEqual(github.requests, [
    `GET ${listPath}`,
    `GET ${listPath}&page=2`,
    "GET /repos/acme/grom",
    "PATCH /repos/acme/grom/check-runs/10",
  ]);

  // Also verify BigInt ordering beyond Number.MAX_SAFE_INTEGER.
  const bigLow = {
    id: "9007199254740992",
    name: "grom/queue",
    external_id: externalId,
    app: ownApp,
    status: "completed",
  };
  const bigHigh = {
    id: "9007199254740993",
    name: "grom/queue",
    external_id: externalId,
    app: ownApp,
    status: "queued",
    output: { title: "stale", summary: "stale" },
  };
  const bigGithub = fakeGitHub({ runs: [bigHigh, ...filler, bigLow] });
  assert.deepEqual(await publishQueueCheckRun(bigGithub.api, publishInput({ state: "testing" })), {
    status: "updated",
    checkRunId: "9007199254740993",
  });
});

test("late-page listing error fails without creating or updating any check run", async () => {
  const ownedOnPage1 = {
    id: 5,
    name: "grom/queue",
    external_id: externalId,
    app: ownApp,
    status: "queued",
  };
  const filler = Array.from({ length: 99 }, (_, index) => ({
    id: 100 + index,
    name: "grom/queue",
    external_id: `other:${String(index)}`,
    app: ownApp,
  }));
  const requests: string[] = [];
  const api: GitHubRestApi = {
    async request(method, path) {
      requests.push(`${method} ${path}`);
      if (path === listPath) return { check_runs: [ownedOnPage1, ...filler] };
      if (path === `${listPath}&page=2`) throw new Error("GitHub 502 Bad Gateway");
      assert.fail(`unexpected write or repository check: ${method} ${path}`);
    },
  };
  await assert.rejects(
    publishQueueCheckRun(api, publishInput({ state: "testing" })),
    /502 Bad Gateway/u,
  );
  assert.deepEqual(requests, [`GET ${listPath}`, `GET ${listPath}&page=2`]);
});

test("subsequent sync after reopening matches the newly created check run without duplicate POST", async () => {
  const completed = {
    id: 10,
    name: "grom/queue",
    external_id: externalId,
    app: ownApp,
    status: "completed",
    conclusion: "failure",
    output: { title: "Removed from the merge queue", summary: "evicted" },
  };
  const github = fakeGitHub({ runs: [completed] });

  const first = await publishQueueCheckRun(github.api, publishInput({ state: "queued" }));
  assert.deepEqual(first, { status: "created", checkRunId: "9001" });

  const second = await publishQueueCheckRun(github.api, publishInput({ state: "queued" }));
  assert.deepEqual(second, { status: "unchanged", checkRunId: "9001" });

  const third = await publishQueueCheckRun(github.api, publishInput({ state: "testing" }));
  assert.deepEqual(third, { status: "updated", checkRunId: "9001" });

  const mutations = github.requests.filter((request) => !request.startsWith("GET "));
  assert.deepEqual(mutations, [
    "POST /repos/acme/grom/check-runs",
    "PATCH /repos/acme/grom/check-runs/9001",
  ]);
});

test("buildQueueCheckRun includes Re-queue action only for singleton_failure_confirmed when enabled", () => {
  const base = {
    repositoryId: "20002",
    prNumber: 42,
    headSha: head,
    state: "evicted" as const,
    reasonCode: "singleton_failure_confirmed",
  };
  const withAction = buildQueueCheckRun({ ...base, enableRequeueAction: true });
  assert.deepEqual(withAction.actions, [
    { label: "Re-queue", description: "Re-enter the merge queue", identifier: "requeue" },
  ]);
  const [action] = withAction.actions ?? [];
  assert.ok(action);
  assert.ok(action.label.length <= 20);
  assert.ok(action.description.length <= 40);
  assert.ok(action.identifier.length <= 20);

  assert.equal(buildQueueCheckRun(base).actions, undefined);
  assert.equal(buildQueueCheckRun({ ...base, enableRequeueAction: false }).actions, undefined);
  assert.equal(
    buildQueueCheckRun({
      ...base,
      reasonCode: "not_opted_in",
      enableRequeueAction: true,
    }).actions,
    undefined,
  );
  assert.equal(
    buildQueueCheckRun({
      ...base,
      state: "blocked",
      reasonCode: "singleton_failure_confirmed",
      enableRequeueAction: true,
    }).actions,
    undefined,
  );
});

test("buildQueueCheckRun appends rejectionNote to output.summary when provided", () => {
  const note = "`/grom queue` was rejected (`command_unauthorized`).";
  const payload = buildQueueCheckRun({
    repositoryId: "20002",
    prNumber: 42,
    headSha: head,
    state: "queued",
    rejectionNote: note,
  });
  assert.ok(payload.output.summary.endsWith(`\n\n${note}`));
});

test("publishQueueCheckRunRejectionNote updates existing owned run in place without POST or changing status/conclusion", async () => {
  const note = "`/grom queue` was rejected (`command_unauthorized`).";
  const baseInput = {
    config: activeConfig(),
    repository: { owner: "acme", name: "grom" },
    repositoryId: "20002",
    prNumber: 42,
    headSha: head,
    appId,
    rejectionNote: note,
  };

  // Never POSTs when check run is absent.
  const absentGithub = fakeGitHub();
  assert.deepEqual(await publishQueueCheckRunRejectionNote(absentGithub.api, baseInput), {
    status: "skipped",
    reason: "check_run_absent",
  });
  assert.equal(
    absentGithub.requests.some((request) => request.startsWith("POST ")),
    false,
  );

  // Never touches GitHub API in shadow or disabled modes.
  assert.deepEqual(
    await publishQueueCheckRunRejectionNote(forbiddenApi(), {
      ...baseInput,
      config: activeConfig({ mode: "shadow" }),
    }),
    { status: "skipped", reason: "not_active" },
  );
  assert.deepEqual(
    await publishQueueCheckRunRejectionNote(forbiddenApi(), {
      ...baseInput,
      config: activeConfig({ enabled: false }),
    }),
    { status: "skipped", reason: "queue_disabled" },
  );

  // Skips landed check runs (completed + success).
  const landedGithub = fakeGitHub({
    runs: [
      {
        id: 9001,
        name: "grom/queue",
        external_id: externalId,
        status: "completed",
        conclusion: "success",
        output: { title: "Landed by the merge queue", summary: "Pull request #42 landed." },
        app: ownApp,
      },
    ],
  });
  assert.deepEqual(await publishQueueCheckRunRejectionNote(landedGithub.api, baseInput), {
    status: "skipped",
    reason: "check_run_landed",
  });
  assert.equal(
    landedGithub.requests.some((request) => !request.startsWith("GET ")),
    false,
  );

  // Updates existing non-landed owned check run in place, preserving status and conclusion.
  const existingGithub = fakeGitHub({
    runs: [
      {
        id: 9002,
        name: "grom/queue",
        external_id: externalId,
        status: "completed",
        conclusion: "action_required",
        output: { title: "Blocked in the merge queue", summary: "Existing summary." },
        app: ownApp,
      },
    ],
  });
  assert.deepEqual(await publishQueueCheckRunRejectionNote(existingGithub.api, baseInput), {
    status: "updated",
    checkRunId: "9002",
  });
  assert.deepEqual(
    existingGithub.requests.filter((request) => !request.startsWith("GET ")),
    ["PATCH /repos/acme/grom/check-runs/9002"],
  );
  assert.deepEqual(existingGithub.bodies, [
    {
      output: {
        title: "Blocked in the merge queue",
        summary: `Existing summary.\n\n${note}`,
      },
    },
  ]);
  assert.equal(existingGithub.runs[0]?.status, "completed");
  assert.equal(existingGithub.runs[0]?.conclusion, "action_required");

  // Republishing the same rejection note is a no-op.
  assert.deepEqual(await publishQueueCheckRunRejectionNote(existingGithub.api, baseInput), {
    status: "unchanged",
    checkRunId: "9002",
  });
});

test("buildQueueCheckRun validates and includes batchId and startedAt for testing", () => {
  const payload = buildQueueCheckRun({
    repositoryId: "20002",
    prNumber: 42,
    headSha: head,
    state: "testing",
    batchId: "batch-abcdef1234567890",
    startedAt: "2026-12-08T18:06:00Z",
  });
  assert.equal(payload.started_at, "2026-12-08T18:06:00Z");
  assert.match(payload.output.summary, /Batch: `batch-abcdef`\./u);

  // Non-testing states do not emit started_at or batch line.
  const queued = buildQueueCheckRun({
    repositoryId: "20002",
    prNumber: 42,
    headSha: head,
    state: "queued",
    batchId: "batch-abcdef1234567890",
    startedAt: "2026-12-08T18:06:00Z",
  });
  assert.equal(queued.started_at, undefined);
  assert.doesNotMatch(queued.output.summary, /Batch:/u);

  assert.throws(
    () =>
      buildQueueCheckRun({
        repositoryId: "20002",
        prNumber: 42,
        headSha: head,
        state: "testing",
        batchId: "bad batch!",
      }),
    /batch ID is invalid/u,
  );
  assert.throws(
    () =>
      buildQueueCheckRun({
        repositoryId: "20002",
        prNumber: 42,
        headSha: head,
        state: "testing",
        startedAt: "not-a-timestamp",
      }),
    /startedAt is invalid/u,
  );
});

test("publishQueueCheckRun updates started_at and summary on PATCH when a new batch starts testing", async () => {
  const existing = {
    id: 9001,
    name: "grom/queue",
    external_id: externalId,
    app: ownApp,
    status: "in_progress",
    started_at: "2026-12-08T17:44:00Z",
    output: {
      title: "Testing the merge batch",
      summary: `Pull request #42 at \`${head}\` is being tested as part of a merge batch.\n\nBatch: \`batch-111111\`.`,
    },
  };
  const github = fakeGitHub({ runs: [existing] });

  // Matching batchId and startedAt is unchanged.
  assert.deepEqual(
    await publishQueueCheckRun(
      github.api,
      publishInput({
        state: "testing",
        batchId: "batch-1111110000",
        startedAt: "2026-12-08T17:44:00Z",
      }),
    ),
    { status: "unchanged", checkRunId: "9001" },
  );

  // Transitioning to a new batch sends PATCH with fresh started_at and new Batch summary.
  assert.deepEqual(
    await publishQueueCheckRun(
      github.api,
      publishInput({
        state: "testing",
        batchId: "batch-2222220000",
        startedAt: "2026-12-08T18:06:00Z",
      }),
    ),
    { status: "updated", checkRunId: "9001" },
  );
  assert.equal(github.bodies.length, 1);
  assert.equal((github.bodies[0] as { started_at?: string }).started_at, "2026-12-08T18:06:00Z");
});

test("buildQueueCheckRun renders conflict context safely within 65535 chars without ellipsis truncation", () => {
  const composition = buildQueueCheckRun({
    repositoryId: "20002",
    prNumber: 14,
    headSha: "a".repeat(40),
    state: "queued",
    conflictContext: {
      kind: "batch_composition",
      baseSha: "b".repeat(40),
      batchId: "batch-conflict-1234",
      prefixMembers: [{ prNumber: 11, headSha: "c".repeat(40) }],
      conflictPaths: ["src/app.ts", "weird`name\nline.ts"],
    },
  });
  assert.match(
    composition.output.summary,
    /Merge conflict in batch `batch-confli` at base `bbbbbbbbbbbb`/u,
  );
  assert.match(
    composition.output.summary,
    /Prefix PRs ahead of this step: #11 \(`cccccccccccc`\)\./u,
  );
  assert.match(composition.output.summary, /- `src\/app\.ts`/u);
  assert.match(composition.output.summary, /`` weird`name line\.ts ``/u);

  const manyPaths = Array.from(
    { length: 2000 },
    (_, i) => `packages/pkg-${String(i)}/src/index.ts`,
  );
  const bounded = buildQueueCheckRun({
    repositoryId: "20002",
    prNumber: 15,
    headSha: "d".repeat(40),
    state: "blocked",
    reasonCode: "merge_conflict",
    conflictContext: {
      kind: "target_base",
      baseSha: "e".repeat(40),
      conflictPaths: manyPaths,
    },
  });
  assert.ok(bounded.output.summary.length <= 65_535);
  assert.equal(bounded.output.summary.includes("…"), false);
  assert.match(
    bounded.output.summary,
    /additional conflicting paths omitted due to GitHub summary size limit/u,
  );
});

test("publishQueueCheckRunRejectionNote stays within 65535 chars when conflict context fills budget", async () => {
  const manyPaths = Array.from(
    { length: 2000 },
    (_, i) => `packages/pkg-${String(i)}/src/index.ts`,
  );
  const payload = buildQueueCheckRun({
    repositoryId: "20002",
    prNumber: 15,
    headSha: "d".repeat(40),
    state: "blocked",
    reasonCode: "merge_conflict",
    conflictContext: {
      kind: "target_base",
      baseSha: "e".repeat(40),
      conflictPaths: manyPaths,
    },
  });
  let patchedSummary = "";
  const api = {
    async request(method: string, path: string, body?: unknown): Promise<unknown> {
      if (method === "GET" && path === "/repos/octo/repo") return { id: 20002 };
      if (method === "GET" && path.includes("/check-runs")) {
        return {
          check_runs: [
            {
              id: 99,
              name: "grom/queue",
              external_id: payload.external_id,
              status: "completed",
              conclusion: "failure",
              app: { id: 42 },
              output: payload.output,
            },
          ],
        };
      }
      if (method === "PATCH" && path.endsWith("/check-runs/99")) {
        const out = (body as { output?: { summary?: string } })?.output;
        patchedSummary = out?.summary ?? "";
        return {};
      }
      throw new Error(`unexpected ${method} ${path}`);
    },
  };
  const res = await publishQueueCheckRunRejectionNote(api, {
    config: activeConfig(),
    repositoryId: "20002",
    prNumber: 15,
    headSha: "d".repeat(40),
    repository: { owner: "octo", name: "repo" },
    appId: 42,
    rejectionNote: "Command `/grom queue` ignored because another command is pending.",
  });
  assert.equal(res.status, "updated");
  assert.ok(patchedSummary.length <= 65_535);
  assert.match(patchedSummary, /Command `\/grom queue` ignored/u);
});

test("buildQueueCheckRun renders advisorDiagnosis safely within summary budget", () => {
  const payload = buildQueueCheckRun({
    repositoryId: "20002",
    prNumber: 16,
    headSha: "f".repeat(40),
    state: "evicted",
    reasonCode: "singleton_failure_confirmed",
    advisorDiagnosis: {
      category: "test_failure",
      summary: "Test `foo` failed.\nSee line 12.",
      evidence: [
        {
          file: "src/foo.test.ts",
          line: 12,
          snippet: "AssertionError: `a` !== `b`",
        },
      ],
      suggestedAction: "Fix `foo` expectation at src/foo.test.ts:12.",
      confidence: "high",
    },
  });
  assert.match(
    payload.output.summary,
    /### Failure diagnosis \(`test_failure`, confidence: `high`\)/u,
  );
  assert.match(payload.output.summary, /Test `foo` failed\. See line 12\./u);
  assert.match(payload.output.summary, /`src\/foo\.test\.ts:12`/u);
  assert.match(payload.output.summary, /`` AssertionError: `a` !== `b` ``/u);
  assert.ok(payload.output.summary.length <= 65_535);
});

test("buildQueueCheckRun surfaces behind_base, stale_head_sha, and testing workflow_isolated hints", () => {
  const behind = buildQueueCheckRun({
    repositoryId: "20002",
    prNumber: 17,
    headSha: head,
    state: "blocked",
    reasonCode: "behind_base",
  });
  assert.equal(behind.conclusion, "action_required");
  assert.match(behind.output.summary, /does not contain the current target branch tip/u);

  const stale = buildQueueCheckRun({
    repositoryId: "20002",
    prNumber: 18,
    headSha: head,
    state: "evicted",
    reasonCode: "stale_head_sha",
  });
  assert.equal(stale.conclusion, "neutral");
  assert.match(stale.output.summary, /bound to an earlier commit SHA/u);

  const testingIsolated = buildQueueCheckRun({
    repositoryId: "20002",
    prNumber: 19,
    headSha: head,
    state: "testing",
    batchId: "batch-iso-1",
    reasonCode: "workflow_isolated",
  });
  assert.equal(testingIsolated.status, "in_progress");
  assert.match(
    testingIsolated.output.summary,
    /testing an isolated candidate on the latest target base/u,
  );
});
