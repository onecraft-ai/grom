import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { digestJson } from "./engines/contract.js";
import type { GitHubRestApi } from "./github-publication.js";
import { codedError, runFailureReasonCode } from "./github-run-status-comment.js";
import { createGitHubWebhookServer } from "./github-webhook-server.js";
import { defaultGromConfig } from "./grom-config.js";
import {
  LiveReviewCommandProcessor,
  pendingCommandDeadlineMs,
} from "./live-review-command-processor.js";
import type { CoordinatorRepository, PendingCommandDelivery } from "./storage/repository.js";
import { openCoordinatorRepository } from "./storage/sqlite-repository.js";

// Keep the delivery within its lifetime so these cases exercise authorization.
const recentlyReceivedAtMs = Date.now();

test("failed authorized command stays pending for periodic recovery", async () => {
  let delivery: PendingCommandDelivery | undefined = {
    id: "delivery-1",
    githubDeliveryId: "github-delivery-1",
    installationId: "100",
    repositoryId: "200",
    eventName: "issue_comment",
    action: "created",
    subjectNumber: 7,
    actorId: "42",
    actorLogin: "maintainer",
    subjectType: "issue",
    route: "review",
    authorization: "pending",
    payload: { comment: { body: "/grom review" } },
    payloadDigest: "sha256:payload",
    receivedAtMs: recentlyReceivedAtMs,
  };
  const repository = {
    listPendingCommandDeliveries: () => (delivery === undefined ? [] : [delivery]),
    authorizeCommandRoute: () => {
      if (delivery === undefined) throw new Error("delivery disappeared");
      delivery = { ...delivery, authorization: "allowed" };
    },
    decideDelivery: () => {
      delivery = undefined;
    },
  } as unknown as CoordinatorRepository;
  let authorityCalls = 0;
  const api: GitHubRestApi = {
    async request(_method, path) {
      authorityCalls += 1;
      if (path === "/repositories/200") {
        return { id: 200, owner: { login: "acme" }, name: "grom" };
      }
      return { permission: "write", user: { id: 42, login: "maintainer" } };
    },
  };
  let reviewCalls = 0;
  const errors: unknown[] = [];
  const failures: string[] = [];
  const processor = new LiveReviewCommandProcessor({
    repository,
    api,
    onAuthorizedReview: () => {
      reviewCalls += 1;
      throw new Error("transient issue observation failure");
    },
    onFailure: (failed) => {
      failures.push(failed.id);
    },
    onError: (error) => errors.push(error),
  });

  await processor.processPending();
  assert.equal(delivery?.authorization, "allowed");
  assert.equal(reviewCalls, 1);
  assert.equal(authorityCalls, 2);
  assert.equal(errors.length, 1);
  assert.deepEqual(failures, ["delivery-1"]);
});

test("a configured assistant is authorized by configuration, never by collaborator permission", async () => {
  let delivery: PendingCommandDelivery | undefined = {
    id: "delivery-2",
    githubDeliveryId: "github-delivery-2",
    installationId: "100",
    repositoryId: "200",
    eventName: "issue_comment",
    action: "created",
    subjectNumber: 7,
    actorId: "123456",
    actorLogin: "automation[bot]",
    subjectType: "issue",
    route: "triage",
    authorization: "pending",
    payload: { comment: { body: "/grom triage" } },
    payloadDigest: "sha256:payload",
    receivedAtMs: recentlyReceivedAtMs,
  };
  const authorizations: { authorization: string; permission: string | null }[] = [];
  const repository = {
    listPendingCommandDeliveries: () => (delivery === undefined ? [] : [delivery]),
    authorizeCommandRoute: (command: { authorization: string; permission: string | null }) => {
      if (delivery === undefined) throw new Error("delivery disappeared");
      authorizations.push({
        authorization: command.authorization,
        permission: command.permission,
      });
      delivery = { ...delivery, authorization: "allowed" };
    },
    decideDelivery: () => {
      delivery = undefined;
    },
  } as unknown as CoordinatorRepository;
  let authorityCalls = 0;
  const identityCalls: string[] = [];
  const api: GitHubRestApi = {
    async request(_method: string, path: string) {
      if (path.includes("/collaborators/")) authorityCalls += 1;
      else identityCalls.push(path);
      return {
        permission: "none",
        user: { id: 123456, login: "automation[bot]" },
        id: 123456,
        login: "automation[bot]",
      };
    },
  };
  let triageCalls = 0;
  const processor = new LiveReviewCommandProcessor({
    repository,
    api,
    commandActors: ["automation[bot]#123456"],
    onAuthorizedTriage: () => {
      triageCalls += 1;
      repository.decideDelivery({
        deliveryId: "delivery-2",
        disposition: "ignored",
        reasonCode: "test_complete",
      });
    },
    onError: (error) => {
      throw error;
    },
  });
  await processor.processPending();
  assert.equal(triageCalls, 1);
  assert.equal(authorityCalls, 0, "a configured actor never needs the collaborator endpoint");
  assert.deepEqual(
    identityCalls,
    ["/user/123456"],
    "configuration grants the right, but the account behind the login is still verified live",
  );
  assert.deepEqual(authorizations, [{ authorization: "allowed", permission: "configured_actor" }]);
});

test("a recycled assistant login is refused even though configuration names it", async () => {
  let delivery: PendingCommandDelivery | undefined = {
    id: "delivery-3",
    githubDeliveryId: "github-delivery-3",
    installationId: "100",
    repositoryId: "200",
    eventName: "issue_comment",
    action: "created",
    subjectNumber: 7,
    actorId: "999000",
    actorLogin: "automation[bot]",
    subjectType: "issue",
    route: "triage",
    authorization: "pending",
    payload: { comment: { body: "/grom triage" } },
    payloadDigest: "sha256:payload",
    receivedAtMs: recentlyReceivedAtMs,
  };
  const authorizations: string[] = [];
  const decisions: string[] = [];
  const rejected: string[] = [];
  const repository = {
    listPendingCommandDeliveries: () => (delivery === undefined ? [] : [delivery]),
    authorizeCommandRoute: (record: { authorization: string }) => {
      authorizations.push(record.authorization);
    },
    decideDelivery: (decision: { reasonCode: string }) => {
      decisions.push(decision.reasonCode);
      delivery = undefined;
    },
  } as unknown as CoordinatorRepository;
  const api: GitHubRestApi = {
    // GitHub returns the same login and ID as the incoming command. Only the comparison with the
    // configured ID should reject it.
    async request() {
      return { id: 999_000, login: "automation[bot]" };
    },
  };
  const processor = new LiveReviewCommandProcessor({
    repository,
    api,
    commandActors: ["automation[bot]#123456"],
    onAuthorizedTriage: () => {
      throw new Error("a changed identity must not reach triage");
    },
    onRejected: (delivery, reasonCode) => {
      rejected.push(`${delivery.id}:${reasonCode}`);
    },
    onError: (error) => {
      throw error;
    },
  });
  await processor.processPending();
  assert.deepEqual(authorizations, ["denied"]);
  assert.deepEqual(decisions, ["command_actor_identity_changed"]);
  assert.deepEqual(rejected, ["delivery-3:command_actor_identity_changed"]);
});

test("a configured login without an identifier grants nothing", async () => {
  let delivery: PendingCommandDelivery | undefined = {
    id: "delivery-5",
    githubDeliveryId: "github-delivery-5",
    installationId: "100",
    repositoryId: "200",
    eventName: "issue_comment",
    action: "created",
    subjectNumber: 7,
    actorId: "999000",
    actorLogin: "automation[bot]",
    subjectType: "issue",
    route: "triage",
    authorization: "pending",
    payload: { comment: { body: "/grom triage" } },
    payloadDigest: "sha256:payload",
    receivedAtMs: recentlyReceivedAtMs,
  };
  const decisions: string[] = [];
  const repository = {
    listPendingCommandDeliveries: () => (delivery === undefined ? [] : [delivery]),
    authorizeCommandRoute: () => undefined,
    decideDelivery: (decision: { reasonCode: string }) => {
      decisions.push(decision.reasonCode);
      delivery = undefined;
    },
  } as unknown as CoordinatorRepository;
  const paths: string[] = [];
  const api: GitHubRestApi = {
    async request(_method: string, path: string) {
      paths.push(path);
      return {
        id: 200,
        name: "grom",
        owner: { login: "maintainer" },
        permission: "none",
        user: { id: 999_000, login: "automation[bot]" },
      };
    },
  };
  const processor = new LiveReviewCommandProcessor({
    repository,
    api,
    commandActors: ["automation[bot]"],
    onAuthorizedTriage: () => {
      throw new Error("a login without an identifier must not be trusted by configuration");
    },
    onError: (error) => {
      throw error;
    },
  });
  await processor.processPending();
  assert.deepEqual(decisions, ["command_actor_unauthorized"]);
  assert.ok(
    paths.some((path) => path.includes("/collaborators/")),
    "the run falls back to repository permission instead of the configured grant",
  );
});

test("a changed configured identity is denied instead of blocking the queue", async () => {
  const pending: PendingCommandDelivery[] = [
    {
      id: "delivery-6",
      githubDeliveryId: "github-delivery-6",
      installationId: "100",
      repositoryId: "200",
      eventName: "issue_comment",
      action: "created",
      subjectNumber: 7,
      actorId: "999000",
      actorLogin: "automation[bot]",
      subjectType: "issue",
      route: "triage",
      authorization: "pending",
      payload: { comment: { body: "/grom triage" } },
      payloadDigest: "sha256:payload",
      receivedAtMs: recentlyReceivedAtMs,
    },
    {
      id: "delivery-7",
      githubDeliveryId: "github-delivery-7",
      installationId: "100",
      repositoryId: "200",
      eventName: "issue_comment",
      action: "created",
      subjectNumber: 8,
      actorId: "123456",
      actorLogin: "automation[bot]",
      subjectType: "issue",
      route: "triage",
      authorization: "pending",
      payload: { comment: { body: "/grom triage" } },
      payloadDigest: "sha256:payload",
      receivedAtMs: recentlyReceivedAtMs + 1,
    },
  ];
  const decisions: string[] = [];
  const rejected: string[] = [];
  let triaged = 0;
  const repository = {
    listPendingCommandDeliveries: () => pending.slice(0, 1),
    authorizeCommandRoute: () => undefined,
    decideDelivery: (decision: { reasonCode: string }) => {
      decisions.push(decision.reasonCode);
      pending.shift();
    },
  } as unknown as CoordinatorRepository;
  const api: GitHubRestApi = {
    async request() {
      return { id: 123_456, login: "automation[bot]" };
    },
  };
  const processor = new LiveReviewCommandProcessor({
    repository,
    api,
    commandActors: ["automation[bot]#123456"],
    onAuthorizedTriage: () => {
      triaged += 1;
      pending.shift();
      return Promise.resolve();
    },
    onRejected: (delivery, reasonCode) => {
      rejected.push(`${delivery.id}:${reasonCode}`);
    },
    onError: (error) => {
      throw error;
    },
  });
  await processor.processPending();
  assert.deepEqual(
    decisions,
    ["command_actor_identity_changed"],
    "the poisoned delivery is decided, not left pending",
  );
  assert.equal(triaged, 1, "the next delivery still runs");
  assert.deepEqual(rejected, ["delivery-6:command_actor_identity_changed"]);
});

const webhookSecret = "command-stand-secret";
const commandRepositoryId = "200000001";
const commandInstallationId = "100000001";

interface CommandSender {
  readonly id: number;
  readonly login: string;
}

const maintainer: CommandSender = { id: 7001, login: "maintainer" };

function reviewCommandPayload(subjectNumber: number, sender: CommandSender = maintainer): string {
  return JSON.stringify({
    action: "created",
    installation: { id: Number(commandInstallationId) },
    repository: {
      id: Number(commandRepositoryId),
      full_name: "acme/service",
      owner: { login: "acme" },
      name: "service",
    },
    issue: {
      number: subjectNumber,
      pull_request: { url: `https://api.github.test/pulls/${String(subjectNumber)}` },
    },
    comment: { id: 9000 + subjectNumber, body: "/grom review" },
    sender: { id: sender.id, login: sender.login, type: "User" },
  });
}

const collaboratorApi: GitHubRestApi = {
  async request(_method: string, path: string) {
    if (path === `/repositories/${commandRepositoryId}`) {
      return {
        id: Number(commandRepositoryId),
        owner: { login: "acme" },
        name: "service",
      };
    }
    return { permission: "admin", user: { id: 7001, login: "maintainer" } };
  },
};

/**
 * This setup mirrors serve.ts. The real webhook server persists deliveries and wakes the real
 * command processor. A repository stub would bypass the SQLite delivery query.
 */
async function startCommandStand(options: {
  readonly onAuthorizedReview: () => void | Promise<void>;
  readonly nowMs?: () => number;
  readonly api?: GitHubRestApi;
}): Promise<{
  readonly repository: CoordinatorRepository;
  readonly processor: LiveReviewCommandProcessor;
  readonly errors: unknown[];
  readonly failures: { readonly deliveryId: string; readonly reasonCode: string }[];
  readonly rejections: { readonly deliveryId: string; readonly reasonCode: string }[];
  readonly sendCommand: (subjectNumber: number, sender?: CommandSender) => Promise<number>;
  readonly drainStarted: () => Promise<void>;
  readonly settle: () => Promise<void>;
  readonly close: () => Promise<void>;
}> {
  const directory = mkdtempSync(join(tmpdir(), "grom-command-stand-"));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  const errors: unknown[] = [];
  const failures: { readonly deliveryId: string; readonly reasonCode: string }[] = [];
  const rejections: { readonly deliveryId: string; readonly reasonCode: string }[] = [];
  const drains: Promise<void>[] = [];
  const processor = new LiveReviewCommandProcessor({
    repository,
    api: options.api ?? collaboratorApi,
    onAuthorizedReview: options.onAuthorizedReview,
    onFailure: (delivery, error) => {
      failures.push({ deliveryId: delivery.id, reasonCode: runFailureReasonCode(error) });
    },
    onRejected: (delivery, reasonCode) => {
      rejections.push({ deliveryId: delivery.id, reasonCode });
    },
    onError: (error) => errors.push(error),
  });
  const server = createGitHubWebhookServer({
    repository,
    webhookSecret,
    installationId: commandInstallationId,
    repositoryId: commandRepositoryId,
    ...(options.nowMs === undefined ? {} : { nowMs: options.nowMs }),
    onReviewCommandDelivery: () => {
      const drain = processor.processPending();
      drains.push(drain);
      return drain;
    },
    onError: (error) => errors.push(error),
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address() as AddressInfo;
  return {
    repository,
    processor,
    errors,
    failures,
    rejections,
    sendCommand: async (subjectNumber: number, sender?: CommandSender) => {
      const body = reviewCommandPayload(subjectNumber, sender);
      const response = await fetch(`http://127.0.0.1:${String(port)}/webhooks/github`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-delivery": randomUUID(),
          "x-github-event": "issue_comment",
          "x-hub-signature-256": `sha256=${createHmac("sha256", webhookSecret).update(body).digest("hex")}`,
        },
        body,
      });
      return response.status;
    },
    drainStarted: async () => {
      while (drains.length === 0) await new Promise((resolve) => setImmediate(resolve));
    },
    settle: async () => {
      while (drains.length > 0) await Promise.all(drains.splice(0));
      await processor.waitForIdle();
    },
    close: async () => {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error === undefined ? resolve() : reject(error)));
      });
      await repository.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

test("a command the review pass leaves pending is attempted once instead of spun on forever", async (t) => {
  let reviewCalls = 0;
  const stand = await startCommandStand({
    // An early review return can leave the delivery pending, for example when the subject already
    // has an active run. The queue must continue.
    onAuthorizedReview: () => {
      reviewCalls += 1;
      if (reviewCalls > 8) throw new Error("command drain spun without progress");
    },
  });
  t.after(() => stand.close());

  assert.equal(await stand.sendCommand(846), 202);
  await stand.drainStarted();
  await stand.settle();

  assert.equal(reviewCalls, 1, "an unclaimed delivery is not re-selected in the same pass");
  assert.deepEqual(stand.errors, []);
  assert.equal(
    stand.repository.listPendingCommandDeliveries(10).length,
    1,
    "the delivery stays in the queue for periodic recovery",
  );
});

test("a poisoned command does not kill the deliveries queued behind it", async (t) => {
  const served: number[] = [];
  const queued = Promise.withResolvers<void>();
  let reviewCalls = 0;
  const stand = await startCommandStand({
    onAuthorizedReview: async () => {
      reviewCalls += 1;
      if (reviewCalls > 8) throw new Error("command drain spun without progress");
      // Fail the first command after both are queued so the second waits behind the failing
      // delivery in the same drain.
      if (reviewCalls === 1) {
        await queued.promise;
        throw codedError("review_observation_failed", "boom");
      }
      const [head] = stand.repository.listPendingCommandDeliveries(1);
      if (head === undefined) return;
      served.push(head.subjectNumber);
      stand.repository.decideDelivery({
        deliveryId: head.id,
        disposition: "ignored",
        reasonCode: "test_admitted",
      });
    },
  });
  t.after(() => stand.close());

  assert.equal(await stand.sendCommand(846), 202);
  await stand.drainStarted();
  assert.equal(await stand.sendCommand(847), 202);
  queued.resolve();
  await stand.settle();

  assert.deepEqual(served, [846, 847], "the queue keeps draining even when one run fails");
  assert.deepEqual(stand.repository.listPendingCommandDeliveries(10), []);
  assert.deepEqual(
    stand.failures.map(({ reasonCode }) => reasonCode),
    ["review_observation_failed"],
    "the author of the failed command sees the failure reason on GitHub",
  );
  assert.equal(stand.errors.length, 1);
});

test("a command pending past the deadline ends in a failure notice instead of silence", async (t) => {
  let reviewCalls = 0;
  const stand = await startCommandStand({
    nowMs: () => Date.now() - pendingCommandDeadlineMs - 1,
    onAuthorizedReview: () => {
      reviewCalls += 1;
      if (reviewCalls > 8) throw new Error("command drain spun without progress");
    },
  });
  t.after(() => stand.close());

  assert.equal(await stand.sendCommand(846), 202);
  await stand.drainStarted();
  await stand.settle();

  assert.equal(reviewCalls, 0, "an expired command is not sent for review");
  assert.deepEqual(stand.failures, [], "canonical status is not published to an unverified author");
  assert.deepEqual(
    stand.rejections.map(({ reasonCode }) => reasonCode),
    ["command_not_started"],
    "the author receives a request-local reason rather than silence",
  );
  assert.deepEqual(stand.repository.listPendingCommandDeliveries(10), []);
  assert.deepEqual(stand.errors, []);
});

test("the pending deadline outlasts several queued review windows", () => {
  assert.ok(
    pendingCommandDeadlineMs > 3 * defaultGromConfig.review.budgets.timeoutMs,
    "a command genuinely waiting behind other queued reviews must not receive command_not_started",
  );
});

test("a command whose authorization throws does not stop the deliveries queued behind it", async (t) => {
  const unreachable: CommandSender = { id: 7002, login: "unreachable" };
  const queued = Promise.withResolvers<void>();
  const served: number[] = [];
  let authorizationCalls = 0;
  const stand = await startCommandStand({
    api: {
      async request(method, path) {
        if (path.includes(`/collaborators/${unreachable.login}/`)) {
          authorizationCalls += 1;
          // Hold the first authorization check until both commands are queued so the second waits
          // behind the failing check in the same drain.
          if (authorizationCalls === 1) await queued.promise;
          throw new Error("GitHub authorization endpoint is unavailable");
        }
        return await collaboratorApi.request(method, path);
      },
    },
    onAuthorizedReview: () => {
      const next = stand.repository
        .listPendingCommandDeliveries(10)
        .find((candidate) => candidate.actorLogin === maintainer.login);
      if (next === undefined) return;
      served.push(next.subjectNumber);
      stand.repository.decideDelivery({
        deliveryId: next.id,
        disposition: "ignored",
        reasonCode: "test_admitted",
      });
    },
  });
  t.after(() => stand.close());

  assert.equal(await stand.sendCommand(846, unreachable), 202);
  await stand.drainStarted();
  assert.equal(await stand.sendCommand(847), 202);
  queued.resolve();
  await stand.settle();

  assert.deepEqual(served, [847], "a command behind unreachable authorization reaches review");
  assert.equal(stand.errors.length, 2, "the loop revisits the failed authorization after rotating");
  assert.deepEqual(stand.failures, [], "an active delivery within its deadline is not rejected");
  assert.deepEqual(
    stand.repository.listPendingCommandDeliveries(10).map(({ actorLogin }) => actorLogin),
    [unreachable.login],
    "the delivery remains queued until its own deadline",
  );
});

test("a command past its deadline ends even while authorization keeps throwing", async (t) => {
  const paths: string[] = [];
  let reviewCalls = 0;
  const stand = await startCommandStand({
    nowMs: () => Date.now() - pendingCommandDeadlineMs - 1,
    api: {
      request(_method, path) {
        paths.push(path);
        return Promise.reject(new Error("GitHub authorization endpoint is unavailable"));
      },
    },
    onAuthorizedReview: () => {
      reviewCalls += 1;
    },
  });
  t.after(() => stand.close());

  assert.equal(await stand.sendCommand(846), 202);
  await stand.drainStarted();
  await stand.settle();

  assert.deepEqual(
    paths,
    [],
    "the deadline is checked arithmetically without calling unavailable GitHub",
  );
  assert.equal(reviewCalls, 0);
  assert.deepEqual(stand.failures, [], "unverified permissions produce no canonical notification");
  assert.deepEqual(
    stand.rejections.map(({ reasonCode }) => reasonCode),
    ["command_not_started"],
    "the author learns the outcome even though authorization never responded",
  );
  assert.deepEqual(stand.repository.listPendingCommandDeliveries(10), []);
  assert.equal(stand.errors.length, 0);
});

function expiredCommandDelivery(id: string): PendingCommandDelivery {
  return {
    id,
    githubDeliveryId: `github-${id}`,
    installationId: "100",
    repositoryId: "200",
    eventName: "issue_comment",
    action: "created",
    subjectNumber: 846,
    actorId: "42",
    actorLogin: "maintainer",
    subjectType: "pull_request",
    route: "review",
    authorization: "allowed",
    payload: { comment: { body: "/grom review" } },
    payloadDigest: "sha256:payload",
    receivedAtMs: Date.now() - pendingCommandDeadlineMs - 1,
  };
}

const unusedAuthorityApi: GitHubRestApi = {
  request: () => Promise.reject(new Error("an expired delivery needs no authority call")),
};

test("an expired delivery is decided before its refusal reaches GitHub", async () => {
  const calls: string[] = [];
  let delivery: PendingCommandDelivery | undefined = expiredCommandDelivery("delivery-8");
  const repository = {
    listPendingCommandDeliveries: () => (delivery === undefined ? [] : [delivery]),
    authorizeCommandRoute: () => {
      calls.push("authorizeCommandRoute");
    },
    decideDelivery: () => {
      calls.push("decideDelivery");
      delivery = undefined;
    },
  } as unknown as CoordinatorRepository;
  const processor = new LiveReviewCommandProcessor({
    repository,
    api: unusedAuthorityApi,
    onAuthorizedReview: () => {
      throw new Error("an expired command must not reach the review pass");
    },
    onFailure: () => {
      throw new Error("an expired command must not touch the canonical subject status");
    },
    onRejected: (rejected, reasonCode) => {
      calls.push(`onRejected:${rejected.id}:${reasonCode}`);
    },
    onError: (error) => {
      throw error;
    },
  });

  await processor.processPending();
  assert.deepEqual(calls, ["decideDelivery", "onRejected:delivery-8:command_not_started"]);
});

test("an expired command whose subject is mid-preparation is left for the next pass", async () => {
  let listed = 0;
  const delivery = expiredCommandDelivery("delivery-10");
  const repository = {
    listPendingCommandDeliveries: () => {
      listed += 1;
      return listed > 2 ? [] : [delivery];
    },
    decideDelivery: () => {
      throw new Error("a busy subject must not be terminalized mid-preparation");
    },
  } as unknown as CoordinatorRepository;
  const processor = new LiveReviewCommandProcessor({
    repository,
    api: unusedAuthorityApi,
    onAuthorizedReview: () => {
      throw new Error("an expired command must not reach the review pass");
    },
    onRejected: () => {
      throw new Error("a busy subject must not get a reaction");
    },
    isSubjectBusy: () => true,
    onError: (error) => {
      throw error;
    },
  });

  await processor.processPending();
});

test("an expired command gets a request-local outcome, never a canonical one", async () => {
  const calls: string[] = [];
  let delivery: PendingCommandDelivery | undefined = {
    ...expiredCommandDelivery("delivery-9"),
    authorization: "pending",
  };
  const repository = {
    listPendingCommandDeliveries: () => (delivery === undefined ? [] : [delivery]),
    decideDelivery: () => {
      calls.push("decideDelivery");
      delivery = undefined;
    },
  } as unknown as CoordinatorRepository;
  const processor = new LiveReviewCommandProcessor({
    repository,
    api: unusedAuthorityApi,
    onAuthorizedReview: () => {
      throw new Error("an expired command must not reach the review pass");
    },
    onFailure: () => {
      throw new Error("canonical status must not reach an unverified author");
    },
    onRejected: (rejected, reasonCode) => {
      calls.push(`onRejected:${rejected.id}:${reasonCode}`);
    },
    onExpired: (expired) => {
      calls.push(`onExpired:${expired.id}`);
    },
    onError: (error) => {
      throw error;
    },
  });

  await processor.processPending();
  assert.deepEqual(calls, [
    "decideDelivery",
    "onExpired:delivery-9",
    "onRejected:delivery-9:command_not_started",
  ]);
});

test("a delivery a parallel pass already admitted gets no refusal published", async () => {
  const delivery = expiredCommandDelivery("delivery-9");
  const errors: unknown[] = [];
  let failures = 0;
  const repository = {
    listPendingCommandDeliveries: () => [delivery],
    authorizeCommandRoute: () => undefined,
    // A parallel worker admitted the delivery while this worker selected it as expired.
    decideDelivery: () => {
      throw new Error("delivery delivery-9 is not pending");
    },
  } as unknown as CoordinatorRepository;
  const processor = new LiveReviewCommandProcessor({
    repository,
    api: unusedAuthorityApi,
    onAuthorizedReview: () => {
      throw new Error("an expired command must not reach the review pass");
    },
    onFailure: () => {
      failures += 1;
    },
    onError: (error) => errors.push(error),
  });

  await processor.processPending();
  assert.equal(failures, 0, "the rejection must not overtake a run already started in parallel");
  assert.equal(errors.length, 1);
});

test("bursts of over 100 queued commands drain past already-inspected entries", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-command-burst-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  t.after(() => repository.close());

  const payload = { comment: { body: "/grom review" } };
  const payloadDigest = digestJson(payload);
  const baseMs = Date.now() - 10_000;
  // First 105 deliveries target busy subject 1; the remaining 5 target subject 2.
  for (let index = 0; index < 110; index += 1) {
    const id = `burst-${String(index).padStart(3, "0")}`;
    const subjectNumber = index < 105 ? 1 : 2;
    repository.recordDelivery(
      {
        id,
        githubDeliveryId: `gh-${id}`,
        installationId: "100000001",
        repositoryId: "200000001",
        eventName: "issue_comment",
        action: "created",
        subjectNumber,
        actorId: "7",
        actorLogin: "reviewer",
        payload,
        payloadDigest,
        receivedAtMs: baseMs + index,
      },
      {
        id: `route-${id}`,
        deliveryId: id,
        installationId: "100000001",
        repositoryId: "200000001",
        subjectType: "pull_request",
        subjectNumber,
        commentId: `comment-${id}`,
        actorId: "7",
        actorLogin: "reviewer",
        rawCommandDigest: digestJson("/grom review"),
        route: "review",
        createdAtMs: baseMs + index,
      },
    );
    repository.authorizeCommandRoute({
      deliveryId: id,
      authorization: "allowed",
      permission: "write",
      authorizedAtMs: baseMs + index,
    });
  }

  const processed: string[] = [];
  const processor = new LiveReviewCommandProcessor({
    repository,
    api: unusedAuthorityApi,
    onAuthorizedReview: () => {
      for (const candidate of repository.listPendingCommandDeliveries(200)) {
        if (candidate.subjectNumber === 2) {
          processed.push(candidate.id);
          repository.decideDelivery({
            deliveryId: candidate.id,
            disposition: "ignored",
            reasonCode: "command_superseded",
          });
        }
      }
    },
    onError: (error) => {
      throw error;
    },
  });

  await processor.processPending();
  assert.deepEqual(processed, ["burst-105", "burst-106", "burst-107", "burst-108", "burst-109"]);
  assert.equal(repository.listPendingCommandDeliveries(200).length, 105);
});
