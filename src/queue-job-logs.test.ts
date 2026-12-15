import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import test from "node:test";
import {
  createQueueJobLogFetcher,
  detectRunnerShutdownInLog,
  fetchQueueJobLog,
  hasOnlyGenericStepFailureErrors,
  isAllowedGitHubLogHost,
} from "./queue-job-logs.js";

test("fetchQueueJobLog follows a single 302 to an allowlisted host without forwarding Authorization", async () => {
  const calls: {
    url: string;
    auth: string | null;
    redirect: string | undefined;
    credentials: RequestCredentials | undefined;
  }[] = [];
  const result = await fetchQueueJobLog({
    owner: "fixture",
    name: "sample",
    jobId: 12345,
    getToken: async () => "ghs_secret_token",
    fetch: async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const headers = new Headers(init?.headers);
      calls.push({
        url,
        auth: headers.get("authorization"),
        redirect: init?.redirect,
        credentials: init?.credentials,
      });
      if (url.startsWith("https://api.github.com/")) {
        return new Response(null, {
          status: 302,
          headers: {
            location: "https://pipelinesactions.actions.githubusercontent.com/logs/123?sig=abc",
          },
        });
      }
      return new Response(
        "line 1\n##[error]The runner has received a shutdown signal. This can happen when the runner service is stopped, or a manually started runner is canceled.\n",
        { status: 200 },
      );
    },
  });

  assert.equal(result.status, "ok");
  assert.equal(detectRunnerShutdownInLog(result.text), true);
  assert.equal(calls.length, 2);
  assert.equal(calls[0]?.auth, "Bearer ghs_secret_token");
  assert.equal(calls[0]?.redirect, "manual");
  assert.equal(calls[1]?.auth, null);
  assert.equal(calls[1]?.redirect, "error");
  assert.equal(calls[1]?.credentials, "omit");
});

test("fetchQueueJobLog rejects disallowed redirects, missing Location, and handles 200/403/404/second-hop errors", async () => {
  for (const location of [
    "https://evil.example.com/logs",
    "http://pipelines.actions.githubusercontent.com/logs",
    "https://user:pass@pipelines.actions.githubusercontent.com/logs",
    "https://pipelines.actions.githubusercontent.com:8443/logs",
    "https://attacker.blob.core.windows.net/logs",
  ]) {
    let secondCalled = false;
    const result = await fetchQueueJobLog({
      owner: "fixture",
      name: "sample",
      jobId: 99,
      getToken: async () => "ghs_token",
      fetch: async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.startsWith("https://api.github.com/")) {
          return new Response(null, { status: 302, headers: { location } });
        }
        secondCalled = true;
        return new Response("should not happen", { status: 200 });
      },
    });
    assert.equal(result.status, "disallowed_redirect_host");
    assert.equal(secondCalled, false);
  }

  const missingLocation = await fetchQueueJobLog({
    owner: "fixture",
    name: "sample",
    jobId: 100,
    getToken: async () => "ghs_token",
    fetch: async () => new Response(null, { status: 302 }),
  });
  assert.equal(missingLocation.status, "disallowed_redirect_host");

  const directOk = await fetchQueueJobLog({
    owner: "fixture",
    name: "sample",
    jobId: 101,
    getToken: async () => "ghs_token",
    fetch: async () => new Response("plain log", { status: 200 }),
  });
  assert.equal(directOk.status, "ok");

  const notFound = await fetchQueueJobLog({
    owner: "fixture",
    name: "sample",
    jobId: 102,
    getToken: async () => "ghs_token",
    fetch: async () => new Response(null, { status: 404 }),
  });
  assert.equal(notFound.status, "not_found");

  const forbidden = await fetchQueueJobLog({
    owner: "fixture",
    name: "sample",
    jobId: 103,
    getToken: async () => "ghs_token",
    fetch: async () => new Response(null, { status: 403 }),
  });
  assert.equal(forbidden.status, "forbidden");

  const secondHopError = await fetchQueueJobLog({
    owner: "fixture",
    name: "sample",
    jobId: 104,
    getToken: async () => "ghs_token",
    fetch: async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith("https://api.github.com/")) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://productionresultssa1.blob.core.windows.net/logs/1" },
        });
      }
      return new Response(null, { status: 502 });
    },
  });
  assert.equal(secondHopError.status, "http_error");
});

test("fetchQueueJobLog streams body and cancels immediately when exceeding maxBytes without Content-Length", async () => {
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(new Uint8Array([65, 66, 67, 68, 69, 70]));
    },
    cancel() {
      cancelled = true;
    },
  });
  const tooLarge = await fetchQueueJobLog({
    owner: "fixture",
    name: "sample",
    jobId: 105,
    maxBytes: 10,
    getToken: async () => "ghs_token",
    fetch: async () => new Response(stream, { status: 200 }),
  });
  assert.equal(tooLarge.status, "too_large");
  assert.equal(cancelled, true);

  const timedOut = await fetchQueueJobLog({
    owner: "fixture",
    name: "sample",
    jobId: 106,
    timeoutMs: 25,
    getToken: async () => "ghs_token",
    fetch: (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("Aborted", "AbortError"));
        });
      }),
  });
  assert.equal(timedOut.status, "timeout");

  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const fetcher = createQueueJobLogFetcher({
    appId: "1",
    installationId: "2",
    privateKey,
    repositoryId: "3",
    owner: "fixture",
    name: "sample",
    timeoutMs: 30,
    fetch: (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("Aborted", "AbortError"));
        });
      }),
  });
  const wrapperTimeout = await fetcher(107, 30);
  assert.equal(wrapperTimeout.status, "timeout");
});

test("detectRunnerShutdownInLog requires ##[error] prefix and matches full GitHub Actions runner message", () => {
  assert.equal(
    detectRunnerShutdownInLog(
      "2026-12-08T10:00:00.1234567Z \u001b[31m##[error]The runner has received a shutdown signal. This can happen when the runner service is stopped, or a manually started runner is canceled.\u001b[0m",
    ),
    true,
  );
  assert.equal(
    detectRunnerShutdownInLog(
      "2026-12-08T10:00:00.1234567Z The runner has received a shutdown signal.",
    ),
    false,
  );
  assert.equal(
    detectRunnerShutdownInLog('echo "The runner has received a shutdown signal"'),
    false,
  );
  assert.equal(detectRunnerShutdownInLog("FAIL src/app.test.ts: expected 200 got 500"), false);
  assert.equal(isAllowedGitHubLogHost("productionresultssa12.blob.core.windows.net"), true);
  assert.equal(isAllowedGitHubLogHost("attacker.blob.core.windows.net"), false);
  assert.equal(isAllowedGitHubLogHost("api.github.com"), false);
});

test("hasOnlyGenericStepFailureErrors accepts only the runner's generic step failure error lines", () => {
  assert.equal(
    hasOnlyGenericStepFailureErrors(
      [
        '2026-12-08T10:00:00.1000000Z ##[group]Run test "$LANE_RESULT" = success',
        "2026-12-08T10:00:00.2000000Z ##[endgroup]",
        "2026-12-08T10:00:00.3000000Z \u001b[31m##[error]Process completed with exit code 1.\u001b[0m",
      ].join("\r\n"),
    ),
    true,
  );
  assert.equal(
    hasOnlyGenericStepFailureErrors(
      "##[error]Process completed with exit code 1.\n##[error]Process completed with exit code 2.",
    ),
    true,
  );
  assert.equal(
    hasOnlyGenericStepFailureErrors(
      "##[error]lane-a failed\n##[error]Process completed with exit code 1.",
    ),
    false,
  );
  assert.equal(
    hasOnlyGenericStepFailureErrors(
      "##[error]Process completed with exit code 1.\n##[error]The runner has received a shutdown signal.",
    ),
    false,
  );
  assert.equal(
    hasOnlyGenericStepFailureErrors("##[error]Process completed with exit code one."),
    false,
  );
  assert.equal(hasOnlyGenericStepFailureErrors("Process completed with exit code 1."), false);
  assert.equal(
    hasOnlyGenericStepFailureErrors("##[warning]Node 16 is deprecated\nall good"),
    false,
  );
  assert.equal(hasOnlyGenericStepFailureErrors(""), false);
});

test("fetchQueueJobLog reports stage and safe errorCode on network failures", async () => {
  const tokenFail = await fetchQueueJobLog({
    owner: "octo",
    name: "repo",
    jobId: 1,
    getToken: async () => {
      throw Object.assign(new Error("token failed"), { code: "ECONNREFUSED" });
    },
  });
  assert.deepEqual(tokenFail, {
    status: "network_error",
    stage: "token",
    errorCode: "ECONNREFUSED",
  });

  const apiFail = await fetchQueueJobLog({
    owner: "octo",
    name: "repo",
    jobId: 2,
    getToken: async () => "tok",
    fetch: async () => {
      throw new TypeError("fetch failed", {
        cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }),
      });
    },
  });
  assert.deepEqual(apiFail, {
    status: "network_error",
    stage: "api",
    errorCode: "ECONNRESET",
  });

  const downloadFail = await fetchQueueJobLog({
    owner: "octo",
    name: "repo",
    jobId: 3,
    getToken: async () => "tok",
    fetch: async (url) => {
      if (String(url).startsWith("https://api.github.com/")) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://productionresultssa5.blob.core.windows.net/logs/3" },
        });
      }
      throw new TypeError("fetch failed", {
        cause: Object.assign(new Error("self signed"), { code: "SELF_SIGNED_CERT_IN_CHAIN" }),
      });
    },
  });
  assert.deepEqual(downloadFail, {
    status: "network_error",
    stage: "log_download",
    errorCode: "SELF_SIGNED_CERT_IN_CHAIN",
  });
});
