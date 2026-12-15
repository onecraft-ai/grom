import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { defaultGromConfig } from "./grom-config.js";
import { discoverQueuePulls, openPullListing } from "./queue-github-observations.js";
import {
  QueueGitHubInstallationGate,
  QueueGitHubPaused,
  QueueGitHubPoller,
  QueueTokenRejected,
} from "./queue-github-poller.js";

import { commandSawHead } from "./queue-runtime-policy.js";
import { openQueueRepository } from "./storage/queue-sqlite-repository.js";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const tokenPath = "/app/installations/17/access_tokens";
const readPermissions = {
  metadata: "read",
  contents: "read",
  pull_requests: "read",
  checks: "read",
  statuses: "read",
};

function fixture(
  paths: readonly string[],
  handler: (url: URL, init: RequestInit) => Response | Promise<Response>,
  granted: (call: number) => Record<string, string> = () => readPermissions,
) {
  let now = Date.parse("2026-03-01T10:00:00Z");
  let tokens = 0;
  let pausedUntil = 0;
  const violations: string[] = [];
  const nonGets: string[] = [];
  const tokenBodies: RequestInit["body"][] = [];
  const poller = new QueueGitHubPoller({
    appId: "3",
    installationId: "17",
    privateKey,
    now: () => now,
    installationGate: new QueueGitHubInstallationGate("17", {
      loadGitHubPause: () => pausedUntil,
      recordGitHubPause: (_installationId, deadline) => {
        pausedUntil = deadline;
      },
    }),
    fetch: async (target, init = {}) => {
      const url = new URL(String(target));
      const request = `${init.method} ${url.pathname}`;
      if (init.method !== "GET") nonGets.push(request);
      if (url.origin !== "https://api.github.com") violations.push(url.href);
      if (init.redirect !== "error") violations.push(`unexpected redirect mode for ${request}`);
      if (url.pathname === tokenPath) {
        if (init.method !== "POST") violations.push(request);
        tokenBodies.push(init.body);
        tokens++;
        return Response.json(
          {
            token: `fixture-token-${tokens}`,
            expires_at: new Date(now + 3_600_000).toISOString(),
            permissions: granted(tokens),
          },
          { status: 201 },
        );
      }
      if (init.method !== "GET" || !paths.includes(url.pathname)) {
        violations.push(request);
        return Response.json({}, { status: 400 });
      }
      return handler(url, init);
    },
  });
  return {
    poller,
    now: () => now,
    pausedUntil: () => pausedUntil,
    verifyRequests: (tokenPosts = 1, repositoryId?: number) => {
      assert.deepEqual(violations, []);
      assert.deepEqual(
        nonGets,
        Array.from({ length: tokenPosts }, () => `POST ${tokenPath}`),
      );
      for (const body of tokenBodies) {
        assert.deepEqual(JSON.parse(String(body)), {
          permissions: readPermissions,
          ...(repositoryId === undefined ? {} : { repository_ids: [repositoryId] }),
        });
      }
    },
    advance: (ms: number) => {
      now += ms;
    },
  };
}

test("conditional GET preserves response headers and reuses the body after token rotation", async () => {
  const calls: Headers[] = [];
  const { poller, advance, verifyRequests } = fixture(["/pulls"], (_url, init) => {
    calls.push(new Headers(init.headers));
    return calls.length === 1
      ? Response.json([{ number: 7 }], { headers: { etag: '"first"' } })
      : new Response(null, { status: 304, headers: { "X-Poll-Interval": "75" } });
  });
  const first = await poller.get("/pulls?state=open");
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("etag"), '"first"');
  advance(3_600_000);
  const second = await poller.get("/pulls?state=open");
  assert.equal(second.status, 304);
  assert.deepEqual(second.body, first.body);
  assert.equal(poller.pollIntervalMs, 75_000);
  poller.resetPollInterval();
  assert.equal(poller.pollIntervalMs, 0);
  assert.deepEqual(
    calls.map((h) => [h.get("authorization"), h.get("if-none-match")]),
    [
      ["Bearer fixture-token-1", null],
      ["Bearer fixture-token-2", '"first"'],
    ],
  );
  verifyRequests(2);
});

test("a permission change invalidates conditions and an orphan 304 retries unconditionally", async () => {
  const headers: (string | null)[] = [];
  const { poller, advance, verifyRequests } = fixture(
    ["/resource"],
    (_url, init) => {
      headers.push(new Headers(init.headers).get("if-none-match"));
      return headers.length === 2
        ? new Response(null, { status: 304 })
        : Response.json(headers.length, { headers: { ETag: '"cached"' } });
    },
    (call) => (call === 1 ? readPermissions : { metadata: "read", contents: "read" }),
  );
  assert.equal((await poller.get("/resource")).body, 1);
  advance(3_600_000);
  assert.equal((await poller.get("/resource")).body, 3);
  assert.deepEqual(headers, [null, null, null]);
  verifyRequests(2);
});

test("a grant of any write permission stops reads and prevents handing credentials to Git", async () => {
  const { poller, advance, verifyRequests } = fixture(
    ["/resource"],
    () => Response.json({}),
    (call) => (call === 1 ? readPermissions : { ...readPermissions, issues: "write" }),
  );
  assert.equal((await poller.get("/resource")).status, 200);
  advance(3_600_000);
  await assert.rejects(poller.tokenForMirror(), QueueTokenRejected);
  await assert.rejects(poller.get("/resource"), QueueTokenRejected);
  verifyRequests(2);
});

test("pagination follows independent ETags and refuses cross-origin links", async () => {
  const requests: (string | null)[] = [];
  const pageSizes: (string | null)[] = [];
  const parse = (body: unknown): number[] => {
    assert.ok(Array.isArray(body) && body.every((value) => typeof value === "number"));
    return body;
  };
  const { poller, verifyRequests } = fixture(["/items", "/blocked-link"], (url, init) => {
    const etag = new Headers(init.headers).get("if-none-match");
    requests.push(etag);
    pageSizes.push(url.searchParams.get("per_page"));
    if (etag !== null) return new Response(null, { status: 304 });
    if (url.pathname === "/blocked-link")
      return Response.json([9], {
        headers: { link: '<https://example.invalid/page>; rel="next"' },
      });
    return url.searchParams.has("page")
      ? Response.json([2], { headers: { etag: '"second"' } })
      : Response.json([1], {
          headers: {
            etag: '"first"',
            link: '<https://api.github.com/items?per_page=100&page=2>; rel="next"',
          },
        });
  });
  assert.deepEqual(await poller.pages("/items", parse), { items: [1, 2], complete: true });
  assert.deepEqual(await poller.pages("/items", parse), { items: [1, 2], complete: true });
  assert.deepEqual(await poller.pages("/blocked-link", parse), { items: [9], complete: false });
  assert.deepEqual(requests, [null, null, '"first"', '"second"', null]);
  assert.deepEqual(pageSizes, ["100", "100", "100", "100", "100"]);
  verifyRequests();
});

test("repository pagination only follows HTTPS links for the same resource", async () => {
  const firstPath = "/repos/fixture/sample/pulls";
  const nextPath = "/repositories/51/pulls";
  const valid = `https://api.github.com${nextPath}?state=open&per_page=100&page=2`;
  let next = valid;
  const requests: string[] = [];
  const { poller, verifyRequests } = fixture([firstPath, nextPath], (url) => {
    requests.push(url.pathname);
    return url.pathname === firstPath
      ? Response.json([{ number: 2, updated_at: "2026-03-01T10:00:00Z" }], {
          headers: { link: `<${next}>; rel="next"` },
        })
      : Response.json([{ number: 1, updated_at: "2026-03-01T09:00:00Z" }]);
  });
  poller.scopeToRepository(51);
  const crawl = () =>
    poller.pages(`${firstPath}?state=open`, openPullListing, { number: (pull) => pull.number });
  const complete = await crawl();
  assert.equal(complete.complete, true);
  assert.deepEqual(
    complete.items.map(({ number }) => number),
    [2, 1],
  );
  assert.deepEqual(requests.splice(0), [firstPath, nextPath]);
  for (const foreign of [
    valid.replace("api.github.com", "example.invalid"),
    valid.replace("https:", "http:"),
    valid.replace("api.github.com", "user@api.github.com"),
    valid.replace("/51/", "/sample/"),
    valid.replace("/51/", "/52/"),
    `https://api.github.com/repos/fixture/another/pulls?state=open&per_page=100&page=2`,
    valid.replace("/pulls?", "/issues?"),
  ]) {
    next = foreign;
    const incomplete = await crawl();
    assert.equal(incomplete.complete, false, foreign);
    assert.deepEqual(
      incomplete.items.map(({ number }) => number),
      [2],
    );
    assert.deepEqual(requests.splice(0), [firstPath]);
  }
  verifyRequests(1, 51);
});

test("pagination rejects a failed second page or a truncated reported count", async () => {
  const count = 2;
  let second = Response.json({}, { status: 502 });
  const { poller } = fixture(["/items"], (url) =>
    url.searchParams.has("page")
      ? second
      : Response.json(
          { total_count: count, items: [1] },
          {
            headers: { link: `<${url.href}&page=2>; rel="next"` },
          },
        ),
  );
  const crawl = () =>
    poller.pages("/items", (body) => (body as { items: number[] }).items, {
      totalCount: (body) => (body as { total_count: number }).total_count,
    });
  assert.deepEqual(await crawl(), { items: [1], complete: false });
  second = Response.json({ total_count: count, items: [] });
  assert.deepEqual(await crawl(), { items: [1], complete: false });
  second = Response.json({ total_count: count, items: [2] });
  assert.deepEqual(await crawl(), { items: [1, 2], complete: true });
});

test("discovery reads all open pages and selects opted-in pulls, stack peers and tracked exits", async () => {
  const head = "a".repeat(40);
  const policy = {
    ...defaultGromConfig.queue,
    enabled: true,
    optIn: { commands: true, label: "merge-me" },
  };
  const pull = (number: number, label = false, ref = "main") => ({
    number,
    head: { sha: head },
    base: { ref },
    labels: label ? [{ name: "Merge-Me" }] : [],
  });
  const stack = { number: 7, position: 1, size: 2, base: { ref: "main", sha: null } };
  const pages: string[] = [];
  let duplicate = false;
  const { poller, verifyRequests } = fixture(["/pulls"], (url) => {
    pages.push(url.searchParams.get("state") ?? "");
    if (url.searchParams.has("page")) {
      return Response.json([
        { ...pull(7, true, "parent"), stack: { ...stack, position: 2 } },
        pull(8, true, "other"),
        pull(9, true),
        ...(duplicate ? [{ ...pull(1), head: { sha: "c".repeat(40) } }] : []),
      ]);
    }
    return Response.json(
      [pull(1), pull(2, true), pull(3), pull(4), { ...pull(5), stack }, pull(6, true)],
      { headers: { link: `<${url.href}&page=2>; rel="next"` } },
    );
  });
  const discover = () =>
    discoverQueuePulls(
      poller,
      "",
      "main",
      policy,
      (number) => {
        if (number === 3 || number === 4)
          return [{ command: "enqueue", boundHeadSha: number === 3 ? head : "b".repeat(40) }];
        if (number === 6) return [{ command: "remove", boundHeadSha: head }];
        return [];
      },
      new Set([10]),
    );
  assert.deepEqual(await discover(), {
    numbers: new Set([2, 3, 5, 7, 9, 10]),
    heads: new Map([1, 2, 3, 4, 5, 6, 7, 9].map((number) => [number, head])),
    complete: true,
  });
  assert.deepEqual(pages, ["open", "open"]);
  duplicate = true;
  const incomplete = await discover();
  assert.equal(incomplete.complete, false);
  assert.ok(incomplete.numbers.has(1), "read the duplicate pull directly");
  assert.deepEqual(
    incomplete.heads,
    new Map([2, 3, 4, 5, 6, 7, 9].map((number) => [number, head])),
  );
  verifyRequests();
});

test("a later page failure cannot erase an intervening head seen before a bare enqueue", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "queue-listed-head-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const original = "a".repeat(40);
  const changed = "b".repeat(40);
  const { poller, verifyRequests } = fixture(["/pulls"], (url) =>
    url.searchParams.has("page")
      ? Response.json({}, { status: 500 })
      : Response.json([{ number: 42, head: { sha: changed }, base: { ref: "main" }, labels: [] }], {
          headers: { link: `<${url.href}&page=2>; rel="next"` },
        }),
  );
  const discovery = await discoverQueuePulls(
    poller,
    "",
    "main",
    { ...defaultGromConfig.queue, enabled: true },
    () => [],
    new Set(),
  );
  assert.equal(discovery.complete, false);
  assert.equal(discovery.numbers.size, 0);
  const repository = await openQueueRepository(join(directory, "queue.sqlite"));
  try {
    repository.recordListedHeads("7", new Map([[42, original]]), 1000);
    repository.recordListedHeads("7", discovery.heads, 60_000);
    // The branch moved back to the original commit after the comment.
    const history = repository.listPrHeadObservations("7", 42);
    assert.equal(commandSawHead(history, 90_000, original), false);
  } finally {
    await repository.close();
  }
  verifyRequests();
});

test("secondary and primary rate limits set separate deadlines and prevent requests during pauses", async () => {
  let calls = 0;
  const { poller, now, advance, pausedUntil, verifyRequests } = fixture(["/resource"], () => {
    calls++;
    if (calls === 1) return Response.json({}, { status: 429, headers: { "Retry-After": "42" } });
    if (calls === 2)
      return Response.json(
        { message: "You have exceeded a secondary rate limit." },
        { status: 403 },
      );
    return Response.json(
      {},
      {
        headers: {
          "X-RateLimit-Remaining": "0",
          "X-RateLimit-Reset": String((now() + 120_000) / 1000),
        },
      },
    );
  });
  for (const [status, delay] of [
    [429, 42_000],
    [403, 60_000],
    [200, 120_000],
  ] as const) {
    assert.equal((await poller.get("/resource")).status, status);
    assert.equal(pausedUntil(), now() + delay);
    await assert.rejects(poller.get("/resource"), QueueGitHubPaused);
    advance(delay);
  }
  assert.equal(calls, 3);
  verifyRequests();
});

for (const status of [403, 429]) {
  test(`an installation shares and restores a ${status} pause across repository pollers`, async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "queue-github-pause-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const database = join(directory, "queue.sqlite");
    let now = Date.parse("2026-03-01T10:00:00Z");
    const started = Promise.withResolvers<void>();
    const limited = Promise.withResolvers<Response>();
    const requests: string[] = [];
    const makePoller = (repositoryId: number, installationGate: QueueGitHubInstallationGate) => {
      const poller = new QueueGitHubPoller({
        appId: "3",
        installationId: "17",
        installationGate,
        privateKey,
        now: () => now,
        fetch: async (target) => {
          const { pathname } = new URL(String(target));
          requests.push(pathname);
          if (pathname === tokenPath) {
            return Response.json({
              token: "fixture-token",
              expires_at: new Date(now + 3_600_000).toISOString(),
              permissions: readPermissions,
            });
          }
          if (pathname === "/repos/acme/a") {
            started.resolve();
            return limited.promise;
          }
          assert.equal(pathname, "/repos/acme/b");
          return Response.json({});
        },
      });
      poller.scopeToRepository(repositoryId);
      return poller;
    };

    const ledger = await openQueueRepository(database);
    try {
      const gate = new QueueGitHubInstallationGate("17", ledger);
      const a = makePoller(1, gate);
      const b = makePoller(2, gate);
      await b.get("/repos/acme/b"); // Warm B's token so its GET competes directly with A's GET.
      requests.length = 0;
      const response = a.get("/repos/acme/a");
      await started.promise;
      const blocked = assert.rejects(b.get("/repos/acme/b"), QueueGitHubPaused);
      try {
        await new Promise((resolve) => setImmediate(resolve));
        assert.deepEqual(requests, [tokenPath, "/repos/acme/a"]);
      } finally {
        limited.resolve(
          status === 403
            ? Response.json({ message: "Secondary rate limit" }, { status })
            : Response.json({}, { status, headers: { "Retry-After": "60" } }),
        );
      }
      assert.equal((await response).status, status);
      await blocked;
      assert.equal(b.pauseUntilMs, now + 60_000);
      assert.deepEqual(requests, [tokenPath, "/repos/acme/a"]);
      assert.equal(ledger.loadGitHubPause("17"), b.pauseUntilMs);
    } finally {
      await ledger.close();
    }

    const reopened = await openQueueRepository(database);
    try {
      const restarted = makePoller(2, new QueueGitHubInstallationGate("17", reopened));
      requests.length = 0;
      await assert.rejects(restarted.get("/repos/acme/b"), QueueGitHubPaused);
      assert.deepEqual(requests, []);
      now += 60_000;
      assert.equal((await restarted.get("/repos/acme/b")).status, 200);
      assert.deepEqual(requests, [tokenPath, "/repos/acme/b"]);
    } finally {
      await reopened.close();
    }
  });
}

test("poller respects custom maxPages and treats 0 as unbounded", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const now = 1_700_000_000_000;
  const totalPages = 4;
  const makePoller = (maxPages: number) => {
    const poller = new QueueGitHubPoller({
      appId: "3",
      installationId: "17",
      privateKey,
      now: () => now,
      maxPages,
      fetch: async (target) => {
        const url = new URL(String(target));
        if (url.pathname === tokenPath) {
          return Response.json({
            token: "fixture-token",
            expires_at: new Date(now + 3_600_000).toISOString(),
            permissions: readPermissions,
          });
        }
        const page = Number(url.searchParams.get("page") ?? "1");
        const next =
          page < totalPages
            ? `<https://api.github.com/repos/acme/a/pulls?per_page=100&page=${String(page + 1)}>; rel="next"`
            : null;
        return Response.json(
          [{ number: page }],
          next === null ? undefined : { headers: { Link: next } },
        );
      },
    });
    poller.scopeToRepository(1);
    return poller;
  };

  const limited = await makePoller(2).pages(
    "/repos/acme/a/pulls",
    (body) => body as { number: number }[],
  );
  assert.equal(limited.complete, false);
  assert.deepEqual(limited.items, [{ number: 1 }, { number: 2 }]);

  const unbounded = await makePoller(0).pages(
    "/repos/acme/a/pulls",
    (body) => body as { number: number }[],
  );
  assert.equal(unbounded.complete, true);
  assert.deepEqual(unbounded.items, [{ number: 1 }, { number: 2 }, { number: 3 }, { number: 4 }]);

  assert.throws(
    () =>
      new QueueGitHubPoller({
        appId: "3",
        installationId: "17",
        privateKey,
        maxPages: -1,
      }),
    RangeError,
  );

  // setMaxPages updates the page limit dynamically and rejects invalid values.
  const dynamic = makePoller(1);
  assert.equal(
    (await dynamic.pages("/repos/acme/a/pulls", (body) => body as { number: number }[])).complete,
    false,
  );
  dynamic.setMaxPages(0);
  assert.equal(
    (await dynamic.pages("/repos/acme/a/pulls", (body) => body as { number: number }[])).complete,
    true,
  );
  assert.throws(() => dynamic.setMaxPages(-1), RangeError);
});

test("poller reports endpoint and error code to onResponse and onNetworkError", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const now = 1_700_000_000_000;
  const responses: Array<{ status: number; endpoint: string }> = [];
  const networkErrors: Array<{ endpoint: string; code: string }> = [];
  let mode: "http422" | "econnreset" = "http422";
  const poller = new QueueGitHubPoller({
    appId: "3",
    installationId: "17",
    privateKey,
    now: () => now,
    onResponse: (status, endpoint) => responses.push({ status, endpoint }),
    onNetworkError: (endpoint, code) => networkErrors.push({ endpoint, code }),
    fetch: async (target) => {
      const url = new URL(String(target));
      if (url.pathname === tokenPath) {
        return Response.json({
          token: "fixture-token",
          expires_at: new Date(now + 3_600_000).toISOString(),
          permissions: readPermissions,
        });
      }
      if (mode === "econnreset") {
        const error = new TypeError("fetch failed", { cause: { code: "ECONNRESET" } });
        throw error;
      }
      return new Response("unprocessable", { status: 422 });
    },
  });
  poller.scopeToRepository(1);

  const first = await poller.get("/repos/acme/a/pulls/12?per_page=100");
  assert.equal(first.status, 422);
  assert.deepEqual(
    responses.filter((r) => r.endpoint !== tokenPath),
    [{ status: 422, endpoint: "/repos/acme/a/pulls/12" }],
  );

  mode = "econnreset";
  await assert.rejects(poller.get("/repos/acme/a/pulls/13"), TypeError);
  assert.deepEqual(networkErrors, [{ endpoint: "/repos/acme/a/pulls/13", code: "ECONNRESET" }]);
});
