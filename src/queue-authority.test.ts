import assert from "node:assert/strict";
import test from "node:test";
import type { GitHubRestApi } from "./github-publication.js";
import { GitHubRestError } from "./github-publication.js";
import { defaultGromConfig, type GromConfig } from "./grom-config.js";
import {
  authorizeQueueCommand,
  evaluateQueueOptIn,
  parseGromQueueCommand,
  parseGromQueueCommandDetails,
  type QueueCommandFact,
} from "./queue-authority.js";

const head = "a".repeat(40);
const oldHead = "b".repeat(40);

function queueConfig(overrides: Partial<GromConfig["queue"]> = {}): Pick<GromConfig, "queue"> {
  return { queue: { ...defaultGromConfig.queue, enabled: true, ...overrides } };
}

test("queue command parser accepts only exact command lines", () => {
  assert.equal(parseGromQueueCommand("/grom queue"), "enqueue");
  assert.equal(parseGromQueueCommand("/grom queue remove"), "remove");
  assert.equal(parseGromQueueCommand("/grom dequeue"), "remove");
  assert.equal(parseGromQueueCommand("/grom dequeue now"), "unrecognized");
  assert.equal(parseGromQueueCommand("/grom queue cancel"), "cancel");
  assert.equal(parseGromQueueCommand("/grom queue status"), "status");
  assert.equal(parseGromQueueCommand("  /grom queue\r\n"), "enqueue");
  assert.equal(parseGromQueueCommand("\n/grom queue status\n"), "status");
  for (const raw of [
    "",
    "/grom",
    "/grom review",
    "/Grom queue",
    "/grom QUEUE",
    "/grom  queue",
    "/grom\tqueue",
    "/grom queue please",
    "/grom queue remove now",
    "/grom queuestatus",
    "please /grom queue",
    "/grom queue\n/grom queue remove",
    "/grom queue\nthanks",
    "> /grom queue",
    "`/grom queue`",
    "/grom queue constructor",
    "toString",
  ]) {
    assert.equal(parseGromQueueCommand(raw), "unrecognized", JSON.stringify(raw));
  }
});

test("queue command parser accepts explicit 40-hex SHA and normalizes to lowercase", () => {
  const upper = "A1B2C3D4E5F60718293A4B5C6D7E8F9012345678";
  const lower = upper.toLowerCase();
  assert.equal(parseGromQueueCommand(`/grom queue ${lower}`), "enqueue");
  assert.equal(parseGromQueueCommand(`  /grom queue ${upper}\r\n`), "enqueue");
  assert.deepEqual(parseGromQueueCommandDetails(`/grom queue ${lower}`), {
    command: "enqueue",
    explicitHeadSha: lower,
  });
  assert.deepEqual(parseGromQueueCommandDetails(`  /grom queue ${upper}\r\n`), {
    command: "enqueue",
    explicitHeadSha: lower,
  });
  assert.deepEqual(parseGromQueueCommandDetails("/grom queue"), {
    command: "enqueue",
    explicitHeadSha: null,
  });
  for (const raw of [
    `/grom queue ${"a".repeat(7)}`,
    `/grom queue ${"a".repeat(39)}`,
    `/grom queue ${"a".repeat(41)}`,
    `/grom queue ${"g".repeat(40)}`,
    `/grom queue  ${lower}`,
    `please /grom queue ${lower}`,
    `/grom queue ${lower} thanks`,
    `/grom queue remove ${lower}`,
  ]) {
    assert.equal(parseGromQueueCommand(raw), "unrecognized", JSON.stringify(raw));
    assert.deepEqual(
      parseGromQueueCommandDetails(raw),
      { command: "unrecognized", explicitHeadSha: null },
      JSON.stringify(raw),
    );
  }
});

test("queue opt-in requires the queue to be enabled", () => {
  assert.deepEqual(
    evaluateQueueOptIn({
      config: { queue: defaultGromConfig.queue },
      prHeadSha: head,
      labels: ["queue"],
      commands: [{ command: "enqueue", boundHeadSha: head }],
    }),
    { eligible: false, reason: "queue_disabled" },
  );
});

test("queue opt-in accepts the configured label without regard to case", () => {
  for (const labels of [["queue"], ["bug", "Queue"], ["QUEUE"]]) {
    assert.deepEqual(
      evaluateQueueOptIn({ config: queueConfig(), prHeadSha: head, labels, commands: [] }),
      { eligible: true, via: "label", headSha: head },
    );
  }
  const custom = queueConfig({ optIn: { commands: true, label: "merge-queue" } });
  assert.deepEqual(
    evaluateQueueOptIn({ config: custom, prHeadSha: head, labels: ["queue"], commands: [] }),
    { eligible: false, reason: "not_opted_in" },
  );
  assert.deepEqual(
    evaluateQueueOptIn({ config: custom, prHeadSha: head, labels: ["merge-queue"], commands: [] }),
    { eligible: true, via: "label", headSha: head },
  );
  // The label still opts in when command opt-in is disabled.
  assert.deepEqual(
    evaluateQueueOptIn({
      config: queueConfig({ optIn: { commands: false, label: "queue" } }),
      prHeadSha: head,
      labels: ["queue"],
      commands: [],
    }),
    { eligible: true, via: "label", headSha: head },
  );
});

test("queue opt-in accepts an enqueue command bound to the current head", () => {
  const enqueue: QueueCommandFact = { command: "enqueue", boundHeadSha: head };
  assert.deepEqual(
    evaluateQueueOptIn({ config: queueConfig(), prHeadSha: head, labels: [], commands: [enqueue] }),
    { eligible: true, via: "command", headSha: head },
  );
  // `status` and unrecognized entries never change membership.
  assert.deepEqual(
    evaluateQueueOptIn({
      config: queueConfig(),
      prHeadSha: head,
      labels: [],
      commands: [
        enqueue,
        { command: "status", boundHeadSha: oldHead },
        { command: "unrecognized", boundHeadSha: oldHead },
      ],
    }),
    { eligible: true, via: "command", headSha: head },
  );
  assert.deepEqual(
    evaluateQueueOptIn({
      config: queueConfig({ optIn: { commands: false, label: "queue" } }),
      prHeadSha: head,
      labels: [],
      commands: [enqueue],
    }),
    { eligible: false, reason: "not_opted_in" },
  );
  assert.deepEqual(
    evaluateQueueOptIn({
      config: queueConfig(),
      prHeadSha: head,
      labels: [],
      commands: [{ command: "status", boundHeadSha: head }],
    }),
    { eligible: false, reason: "not_opted_in" },
  );
});

test("queue opt-in rejects an enqueue command bound to a superseded head", () => {
  assert.deepEqual(
    evaluateQueueOptIn({
      config: queueConfig(),
      prHeadSha: head,
      labels: [],
      commands: [{ command: "enqueue", boundHeadSha: oldHead }],
    }),
    { eligible: false, reason: "stale_head_sha" },
  );
  // A fresh enqueue after the push restores eligibility.
  assert.deepEqual(
    evaluateQueueOptIn({
      config: queueConfig(),
      prHeadSha: head,
      labels: [],
      commands: [
        { command: "enqueue", boundHeadSha: oldHead },
        { command: "enqueue", boundHeadSha: head },
      ],
    }),
    { eligible: true, via: "command", headSha: head },
  );
  // A label opt-in is not bound to a commit.
  assert.deepEqual(
    evaluateQueueOptIn({
      config: queueConfig(),
      prHeadSha: head,
      labels: ["queue"],
      commands: [{ command: "enqueue", boundHeadSha: oldHead }],
    }),
    { eligible: true, via: "label", headSha: head },
  );
});

test("queue remove and cancel override earlier opt-in until a new enqueue", () => {
  for (const command of ["remove", "cancel"] as const) {
    assert.deepEqual(
      evaluateQueueOptIn({
        config: queueConfig(),
        prHeadSha: head,
        labels: ["queue"],
        commands: [
          { command: "enqueue", boundHeadSha: head },
          { command, boundHeadSha: head },
        ],
      }),
      { eligible: false, reason: "opted_out" },
      command,
    );
    assert.deepEqual(
      evaluateQueueOptIn({
        config: queueConfig(),
        prHeadSha: head,
        labels: [],
        commands: [
          { command, boundHeadSha: oldHead },
          { command: "status", boundHeadSha: head },
        ],
      }),
      { eligible: false, reason: "opted_out" },
      command,
    );
    assert.deepEqual(
      evaluateQueueOptIn({
        config: queueConfig(),
        prHeadSha: head,
        labels: [],
        commands: [
          { command, boundHeadSha: oldHead },
          { command: "enqueue", boundHeadSha: head },
        ],
      }),
      { eligible: true, via: "command", headSha: head },
      command,
    );
  }
});

test("disabled command opt-in cannot undo an earlier remove or cancel", () => {
  const config = queueConfig({ optIn: { commands: false, label: "queue" } });
  for (const command of ["remove", "cancel"] as const) {
    for (const labels of [[], ["queue"]]) {
      assert.deepEqual(
        evaluateQueueOptIn({
          config,
          prHeadSha: head,
          labels,
          commands: [
            { command, boundHeadSha: head },
            { command: "enqueue", boundHeadSha: head },
          ],
        }),
        { eligible: false, reason: "opted_out" },
        `${command}:${labels.join(",")}`,
      );
    }
  }
  // An ignored enqueue does not change the label decision either.
  assert.deepEqual(
    evaluateQueueOptIn({
      config,
      prHeadSha: head,
      labels: ["queue"],
      commands: [{ command: "enqueue", boundHeadSha: oldHead }],
    }),
    { eligible: true, via: "label", headSha: head },
  );
});

function permissionApi(permission: string, user = { id: 30003, login: "maintainer" }) {
  const paths: string[] = [];
  const api: GitHubRestApi = {
    async request(method, path) {
      assert.equal(method, "GET");
      paths.push(path);
      return path.startsWith("/repositories/")
        ? { id: 20002, owner: { login: "acme" }, name: "grom" }
        : { permission, user };
    },
  };
  return { api, paths };
}

const human = {
  repositoryId: "20002",
  actorId: "30003",
  actorLogin: "maintainer",
  actorType: "User",
  commandActors: [],
} as const;

test("queue command authorization accepts write, maintain, and admin humans only", async () => {
  for (const [permission, allowed] of [
    ["none", false],
    ["read", false],
    ["triage", false],
    ["write", true],
    ["maintain", true],
    ["admin", true],
  ] as const) {
    const { api, paths } = permissionApi(permission);
    assert.deepEqual(await authorizeQueueCommand(api, human), { allowed, permission });
    assert.deepEqual(paths, [
      "/repositories/20002",
      "/repos/acme/grom/collaborators/maintainer/permission",
    ]);
  }
});

test("queue command authorization fails closed on changed identities", async () => {
  const changedActor = permissionApi("admin", { id: 99999, login: "maintainer" });
  assert.deepEqual(await authorizeQueueCommand(changedActor.api, human), {
    allowed: false,
    permission: "actor_identity_changed",
  });
  const changedRepository: GitHubRestApi = {
    async request() {
      return { id: 20003, owner: { login: "acme" }, name: "grom" };
    },
  };
  assert.deepEqual(await authorizeQueueCommand(changedRepository, human), {
    allowed: false,
    permission: "repository_identity_changed",
  });
});

test("queue command authorization rejects unconfigured bots without a permission lookup", async () => {
  const api: GitHubRestApi = {
    async request() {
      assert.fail("an unconfigured bot must not reach the GitHub API");
    },
  };
  for (const actor of [
    { actorType: "Bot", actorLogin: "helper[bot]" },
    { actorType: "User", actorLogin: "helper[bot]" },
    { actorType: "Bot", actorLogin: "helper" },
  ]) {
    assert.deepEqual(
      await authorizeQueueCommand(api, {
        ...human,
        ...actor,
        actorId: "40004",
        commandActors: ["other[bot]#50005"],
      }),
      { allowed: false, permission: "unconfigured_bot_actor" },
    );
  }
});

test("queue command authorization verifies configured bot identity", async () => {
  const bot = {
    ...human,
    actorId: "40004",
    actorLogin: "helper[bot]",
    actorType: "Bot",
    commandActors: ["other[bot]#50005", "helper[bot]#40004"],
  };
  const paths: string[] = [];
  const api: GitHubRestApi = {
    async request(_method, path) {
      paths.push(path);
      return { id: 40004, login: "helper[bot]" };
    },
  };
  assert.deepEqual(await authorizeQueueCommand(api, bot), {
    allowed: true,
    permission: "configured_actor",
  });
  assert.deepEqual(paths, ["/user/40004"]);

  const impostor: GitHubRestApi = {
    async request() {
      assert.fail("an identifier mismatch is decided without a request");
    },
  };
  assert.deepEqual(await authorizeQueueCommand(impostor, { ...bot, actorId: "40005" }), {
    allowed: false,
    permission: "configured_actor_identity_changed",
  });

  const renamed: GitHubRestApi = {
    async request() {
      return { id: 40004, login: "renamed[bot]" };
    },
  };
  assert.deepEqual(await authorizeQueueCommand(renamed, bot), {
    allowed: false,
    permission: "configured_actor_identity_changed",
  });

  const deleted: GitHubRestApi = {
    async request() {
      throw new GitHubRestError(404);
    },
  };
  assert.deepEqual(await authorizeQueueCommand(deleted, bot), {
    allowed: false,
    permission: "configured_actor_identity_changed",
  });

  const unavailable: GitHubRestApi = {
    async request() {
      throw new GitHubRestError(503);
    },
  };
  await assert.rejects(authorizeQueueCommand(unavailable, bot), GitHubRestError);
});
