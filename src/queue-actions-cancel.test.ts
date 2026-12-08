import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import test from "node:test";
import { cancelSupersededActionRuns, createQueueActionsCancelApi } from "./queue-actions-cancel.js";
import { QueueSpeculation } from "./queue-speculation.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("disabled cancelSupersededRuns never mints an actions: write token", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const calls: string[] = [];
  const api = createQueueActionsCancelApi({
    appId: "12345",
    installationId: "99",
    privateKey,
    repositoryId: "42",
    fetch: async (input) => {
      calls.push(String(input));
      throw new Error("unexpected fetch");
    },
  });

  const cancelled = await cancelSupersededActionRuns({
    enabled: false,
    api,
    repositoryId: "42",
    owner: "acme",
    name: "grom",
    ephemeralBranchName: "grom-queue/%2F/batch-abc123",
    batchSha: "deadbeef",
  });

  assert.deepEqual(cancelled, []);
  assert.deepEqual(calls, []);
});

test("enabled cancelSupersededRuns mints scoped actions: write token and cancels only matching runs across pages", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const branch = "grom-queue/%2F/batch-abc123";
  const sha = "a".repeat(40);
  const requests: Array<{
    readonly method: string;
    readonly url: string;
    readonly body?: unknown;
    readonly hasSignal: boolean;
  }> = [];

  const page1Noise = Array.from({ length: 99 }, (_, index) => ({
    id: 1000 + index,
    status: "in_progress",
    head_branch: "main",
    head_sha: sha,
    event: "push",
    repository: { id: 42, full_name: "acme/grom" },
  }));

  const api = createQueueActionsCancelApi({
    appId: "12345",
    installationId: "99",
    privateKey,
    repositoryId: "42",
    timeoutMs: 5_000,
    fetch: async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      requests.push({ method, url, body, hasSignal: init?.signal !== undefined });

      if (url === "https://api.github.com/app/installations/99/access_tokens") {
        return jsonResponse({
          token: "actions-write-token",
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
          permissions: { actions: "write" },
        });
      }
      if (
        url ===
        `https://api.github.com/repos/acme/grom/actions/runs?head_sha=${sha}&per_page=100&page=1`
      ) {
        return jsonResponse({
          total_count: 105,
          workflow_runs: [
            ...page1Noise,
            {
              id: 101,
              status: "queued",
              head_branch: branch,
              head_sha: sha,
              event: "push",
              repository: { id: 42, full_name: "acme/grom" },
            },
          ],
        });
      }
      if (
        url ===
        `https://api.github.com/repos/acme/grom/actions/runs?head_sha=${sha}&per_page=100&page=2`
      ) {
        return jsonResponse({
          total_count: 105,
          workflow_runs: [
            {
              id: 201,
              status: "in_progress",
              head_branch: branch,
              head_sha: sha,
              event: "push",
              repository: { id: 42, full_name: "acme/grom" },
            },
            {
              id: 202,
              status: "completed",
              head_branch: branch,
              head_sha: sha,
              event: "push",
              repository: { id: 42, full_name: "acme/grom" },
            },
            {
              id: 203,
              status: "in_progress",
              head_branch: branch,
              head_sha: "b".repeat(40),
              event: "push",
              repository: { id: 42, full_name: "acme/grom" },
            },
            {
              id: 204,
              status: "in_progress",
              head_branch: branch,
              head_sha: sha,
              event: "pull_request",
              repository: { id: 42, full_name: "acme/grom" },
            },
            {
              id: 205,
              status: "in_progress",
              head_branch: branch,
              head_sha: sha,
              event: "push",
              repository: { id: 999, full_name: "other/repo" },
            },
          ],
        });
      }
      if (
        url === "https://api.github.com/repos/acme/grom/actions/runs/101/cancel" ||
        url === "https://api.github.com/repos/acme/grom/actions/runs/201/cancel"
      ) {
        return jsonResponse({}, 202);
      }
      throw new Error(`unexpected request: ${method} ${url}`);
    },
  });

  const cancelled = await cancelSupersededActionRuns({
    enabled: true,
    api,
    repositoryId: "42",
    owner: "acme",
    name: "grom",
    ephemeralBranchName: branch,
    batchSha: sha,
  });

  assert.deepEqual(cancelled, [101, 201]);
  assert.equal(requests[0]?.url, "https://api.github.com/app/installations/99/access_tokens");
  assert.deepEqual(requests[0]?.body, {
    repository_ids: [42],
    permissions: { actions: "write" },
  });
  assert.ok(requests.every((request) => request.hasSignal));
  assert.deepEqual(
    requests.filter((request) => request.url.endsWith("/cancel")).map((request) => request.url),
    [
      "https://api.github.com/repos/acme/grom/actions/runs/101/cancel",
      "https://api.github.com/repos/acme/grom/actions/runs/201/cancel",
    ],
  );
});

test("API errors during list and cancel are logged and do not break cleanup", async () => {
  const failures: Array<{ readonly phase: string; readonly runId?: number }> = [];
  const sha = "c".repeat(40);
  const branch = "grom-queue/%2F/batch-err";

  const listFailureResult = await cancelSupersededActionRuns({
    enabled: true,
    api: {
      request: async () => {
        throw new Error("list failed");
      },
    },
    repositoryId: "42",
    owner: "acme",
    name: "grom",
    ephemeralBranchName: branch,
    batchSha: sha,
    onFailure: (_error, context) => failures.push(context),
  });
  assert.deepEqual(listFailureResult, []);
  assert.deepEqual(failures, [{ phase: "list" }]);

  failures.length = 0;
  const partialCancelResult = await cancelSupersededActionRuns({
    enabled: true,
    api: {
      request: async (method, path) => {
        if (method === "GET") {
          return {
            total_count: 2,
            workflow_runs: [
              { id: 301, status: "queued", head_branch: branch, head_sha: sha, event: "push" },
              { id: 302, status: "in_progress", head_branch: branch, head_sha: sha, event: "push" },
            ],
          };
        }
        if (path.endsWith("/301/cancel")) throw new Error("conflict");
        return {};
      },
    },
    repositoryId: "42",
    owner: "acme",
    name: "grom",
    ephemeralBranchName: branch,
    batchSha: sha,
    onFailure: (_error, context) => failures.push(context),
  });
  assert.deepEqual(partialCancelResult, [302]);
  assert.deepEqual(failures, [{ phase: "cancel", runId: 301 }]);
});

test("QueueSpeculation.cleanBeforeFinish invokes onCleanBeforeFinish with the ephemeral branch", async () => {
  const cleared: Array<{ readonly repositoryId: string; readonly batchId: string }> = [];
  const deleted: Array<{ readonly ref: string; readonly sha: string }> = [];
  const cleaned: Array<{
    readonly batchId: string;
    readonly batchSha: string;
    readonly ref: string;
    readonly branch: string;
  }> = [];

  const speculation = new QueueSpeculation({
    owner: "acme",
    name: "grom",
    repositoryId: 42,
    targetRef: "main",
    repository: {
      getPendingRef: (repositoryId: string, batchId: string) =>
        repositoryId === "42" && batchId === "batch-1234567890abcdef"
          ? { id: batchId, laneKey: "/", batchSha: "batch-sha-1" }
          : undefined,
      clearPendingRef: (repositoryId: string, batchId: string) => {
        cleared.push({ repositoryId, batchId });
      },
    } as never,
    flight: {} as never,
    mirror: {} as never,
    api: {} as never,
    refPublisher: {
      create: async () => {},
      delete: async (ref, sha) => {
        deleted.push({ ref, sha });
      },
    },
    onCleanBeforeFinish: async (info) => {
      cleaned.push(info);
    },
  });

  await speculation.cleanBeforeFinish("batch-1234567890abcdef", {});
  assert.deepEqual(cleared, [{ repositoryId: "42", batchId: "batch-1234567890abcdef" }]);
  assert.deepEqual(deleted, [
    { ref: "refs/heads/grom-queue/%2F/batch-batch1234567890abcde", sha: "batch-sha-1" },
  ]);
  assert.deepEqual(cleaned, [
    {
      batchId: "batch-1234567890abcdef",
      batchSha: "batch-sha-1",
      ref: "refs/heads/grom-queue/%2F/batch-batch1234567890abcde",
      branch: "grom-queue/%2F/batch-batch1234567890abcde",
    },
  ]);
});
