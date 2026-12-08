import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  type DiscoverReposOptions,
  parseDiscoverReposArguments,
  runDiscoverRepos,
} from "./discover-repos.js";
import { parseRepositoryRegistry } from "./repository-registry.js";
import { GROM_VERSION } from "./version.js";

const privateKeyPem = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ type: "pkcs8", format: "pem" })
  .toString();
const keyBody = privateKeyPem.split("\n")[1] ?? "";
const installationToken = "ghs_discoverReposTestInstallationToken0123";
const nowMs = Date.parse("2026-12-03T00:00:00Z");
const api = "https://api.github.com";
const installationsUrl = `${api}/app/installations?per_page=100`;
const repositoriesUrl = `${api}/installation/repositories?per_page=100`;

interface RouteResponse {
  readonly status?: number;
  readonly body: unknown;
  readonly next?: string;
  /** A raw Link header, for the shapes `next` cannot express. */
  readonly link?: string;
}

interface RecordedRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string | undefined;
  readonly redirect: string | undefined;
  readonly hasSignal: boolean;
}

function stubGitHub(routes: Record<string, RouteResponse>) {
  const requests: RecordedRequest[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    const method = init?.method ?? "GET";
    requests.push({
      url,
      method,
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: typeof init?.body === "string" ? init.body : undefined,
      redirect: init?.redirect,
      hasSignal: init?.signal instanceof AbortSignal,
    });
    const route = routes[`${method} ${url}`];
    if (route === undefined) return new Response("not found body", { status: 404 });
    const link =
      route.link ?? (route.next === undefined ? undefined : `<${route.next}>; rel="next"`);
    return new Response(JSON.stringify(route.body), {
      status: route.status ?? 200,
      headers: link === undefined ? {} : { link },
    });
  };
  return { fetch, requests };
}

function installation(
  id: number,
  login: string,
  suspended = false,
  targetType: string | null = "Organization",
) {
  return {
    id,
    account: { login },
    suspended_at: suspended ? "2026-11-01T00:00:00Z" : null,
    ...(targetType === null ? {} : { target_type: targetType }),
  };
}

function repository(id: number, owner: string, name: string) {
  return { id, name, owner: { login: owner } };
}

function tokenRoute(
  installationId: number,
  permissions: Record<string, string> | null = { metadata: "read" },
): Record<string, RouteResponse> {
  return {
    [`POST ${api}/app/installations/${String(installationId)}/access_tokens`]: {
      status: 201,
      body: {
        token: installationToken,
        expires_at: new Date(nowMs + 3_600_000).toISOString(),
        ...(permissions === null ? {} : { permissions }),
      },
    },
  };
}

function singleInstallationRoutes(
  repositories: readonly unknown[],
  installationId = 42,
): Record<string, RouteResponse> {
  return {
    [`GET ${installationsUrl}`]: { body: [installation(installationId, "acme")] },
    ...tokenRoute(installationId),
    [`GET ${repositoriesUrl}`]: {
      body: { total_count: repositories.length, repositories },
    },
  };
}

function withTempDirectory(run: (directory: string) => Promise<void>): () => Promise<void> {
  return async () => {
    const directory = mkdtempSync(join(tmpdir(), "grom-discover-repos-"));
    try {
      await run(directory);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  };
}

function writeKey(path: string, mode = 0o600): string {
  writeFileSync(path, privateKeyPem, { mode });
  chmodSync(path, mode);
  return path;
}

function options(overrides: Partial<DiscoverReposOptions> = {}): DiscoverReposOptions {
  return { repositories: [], force: false, ...overrides };
}

async function run(
  discoverOptions: DiscoverReposOptions,
  routes: Record<string, RouteResponse>,
  extra: { environment?: NodeJS.ProcessEnv; cwd?: string; openFile?: typeof open } = {},
) {
  const github = stubGitHub(routes);
  let stdout = "";
  let stderr = "";
  const code = await runDiscoverRepos(
    discoverOptions,
    { stdout: (text) => (stdout += text), stderr: (text) => (stderr += text) },
    {
      environment: extra.environment ?? {},
      fetch: github.fetch,
      nowMs: () => nowMs,
      ...(extra.cwd === undefined ? {} : { cwd: extra.cwd }),
      ...(extra.openFile === undefined ? {} : { openFile: extra.openFile }),
    },
  );
  const jwts = github.requests
    .map((request) => request.headers.authorization ?? "")
    .filter((value) => value.startsWith("Bearer ey"))
    .map((value) => value.slice("Bearer ".length));
  for (const secret of [installationToken, keyBody, "PRIVATE KEY", ...jwts]) {
    assert.ok(!stdout.includes(secret), "stdout must not carry credentials");
    assert.ok(!stderr.includes(secret), "stderr must not carry credentials");
  }
  return { code, stdout, stderr, requests: github.requests };
}

function assertFailure(
  result: { code: number; stdout: string; stderr: string },
  pattern: RegExp,
): void {
  assert.equal(result.code, 1);
  assert.equal(result.stdout, "");
  const lines = result.stderr.split("\n").filter((line) => line.length > 0);
  const last = lines.at(-1) ?? "";
  assert.match(last, /^discover-repos failed: /);
  assert.match(last, pattern);
  assert.equal(lines.filter((line) => line.startsWith("discover-repos failed")).length, 1);
  assert.ok(result.stderr.endsWith("\n"));
}

function jwtIssuer(authorization: string | undefined): unknown {
  const payload = (authorization ?? "").slice("Bearer ".length).split(".")[1] ?? "";
  return JSON.parse(Buffer.from(payload, "base64url").toString("utf8")).iss;
}

test("parser accepts every flag in both forms, repeated and comma-separated --repo", () => {
  assert.deepEqual(
    parseDiscoverReposArguments([
      "--directory",
      "deploy",
      "--app-id=123",
      "--private-key-path",
      "key.pem",
      "--installation-id=42",
      "--repo",
      "acme/one,Acme/two",
      "--repo=other/three",
      "--output",
      "out.json",
      "--force",
    ]),
    {
      directory: "deploy",
      appId: "123",
      privateKeyPath: "key.pem",
      installationId: "42",
      repositories: ["acme/one", "Acme/two", "other/three"],
      output: "out.json",
      force: true,
    },
  );
  assert.deepEqual(parseDiscoverReposArguments([]), { repositories: [], force: false });
  assert.equal(parseDiscoverReposArguments(["--bogus", "-h"]), "help");
  assert.equal(parseDiscoverReposArguments(["--repo=a/b", "--help"]), "help");
});

test("parser rejects every usage error", () => {
  const invalid: readonly (readonly string[])[] = [
    ["positional"],
    [""],
    ["--unknown", "x"],
    ["--app-id"],
    ["--app-id="],
    ["--app-id", "--force"],
    ["--app-id", "0"],
    ["--app-id", "12a"],
    ["--installation-id", "-1"],
    ["--installation-id=007"],
    ["--app-id=1", "--app-id=2"],
    ["--directory", "a", "--directory=b"],
    ["--output", "a", "--output", "b"],
    ["--private-key-path", "a", "--private-key-path", "b"],
    ["--installation-id=1", "--installation-id=2"],
    ["--repo", "noslash"],
    ["--repo", "a/b/c"],
    ["--repo", "a/b,"],
    ["--repo", "a b/c"],
    ["--repo", `${"x".repeat(101)}/name`],
    ["--repo", "a/b", "--repo", "A/B"],
    ["--repo", "a/b,a/b"],
    ["--force"],
    ["--force", "--force", "--output", "x"],
    ["--force=yes", "--output", "x"],
  ];
  for (const values of invalid) {
    assert.equal(parseDiscoverReposArguments(values), null, values.join(" "));
  }
});

test(
  "prints a registry for the single installation with scoped, guarded requests",
  withTempDirectory(async (directory) => {
    const keyPath = writeKey(join(directory, "key.pem"));
    const result = await run(
      options({ appId: "123", privateKeyPath: keyPath }),
      singleInstallationRoutes([
        repository(9, "acme", "zeta"),
        repository(7, "Acme", "Alpha"),
        repository(8, "acme", "beta"),
      ]),
    );
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(parseRepositoryRegistry(result.stdout), {
      version: 1,
      repositories: [
        { installationId: "42", repositoryId: "7", owner: "Acme", name: "Alpha" },
        { installationId: "42", repositoryId: "8", owner: "acme", name: "beta" },
        { installationId: "42", repositoryId: "9", owner: "acme", name: "zeta" },
      ],
    });
    assert.ok(result.stdout.startsWith('{\n  "version": 1,'));
    assert.match(result.stderr, /using installation 42 \(acme\)/);
    assert.deepEqual(
      result.requests.map(({ method, url }) => `${method} ${url}`),
      [
        `GET ${installationsUrl}`,
        `POST ${api}/app/installations/42/access_tokens`,
        `GET ${repositoriesUrl}`,
      ],
    );
    for (const request of result.requests) {
      assert.equal(request.redirect, "error");
      assert.equal(request.hasSignal, true);
      assert.equal(request.headers.accept, "application/vnd.github+json");
      assert.equal(request.headers["x-github-api-version"], "2022-11-28");
      assert.equal(request.headers["user-agent"], `grom/${GROM_VERSION}`);
    }
    const [listing, exchange, repositories] = result.requests;
    assert.equal(jwtIssuer(listing?.headers.authorization), "123");
    assert.equal(jwtIssuer(exchange?.headers.authorization), "123");
    assert.equal(exchange?.body, '{"permissions":{"metadata":"read"}}');
    assert.equal(repositories?.headers.authorization, `Bearer ${installationToken}`);
  }),
);

test(
  "follows multi-page installations and repositories and filters across pages",
  withTempDirectory(async (directory) => {
    const keyPath = writeKey(join(directory, "key.pem"));
    const installationsPage2 = `${api}/app/installations?per_page=100&page=2`;
    const repositoriesPage2 = `${api}/installation/repositories?per_page=100&page=2`;
    const routes: Record<string, RouteResponse> = {
      [`GET ${installationsUrl}`]: { body: [installation(1, "one")], next: installationsPage2 },
      [`GET ${installationsPage2}`]: { body: [installation(2, "two")] },
      ...tokenRoute(2),
      [`GET ${repositoriesUrl}`]: {
        body: {
          total_count: 3,
          repositories: [repository(5, "two", "a"), repository(6, "two", "b")],
        },
        next: repositoriesPage2,
      },
      [`GET ${repositoriesPage2}`]: {
        body: { total_count: 3, repositories: [repository(7, "two", "c")] },
      },
    };
    const all = await run(
      options({ appId: "1", privateKeyPath: keyPath, installationId: "2" }),
      routes,
    );
    assert.equal(all.code, 0, all.stderr);
    assert.equal(parseRepositoryRegistry(all.stdout).repositories.length, 3);

    const filtered = await run(
      options({
        appId: "1",
        privateKeyPath: keyPath,
        installationId: "2",
        repositories: ["TWO/C", "two/a"],
      }),
      routes,
    );
    assert.equal(filtered.code, 0, filtered.stderr);
    assert.deepEqual(
      parseRepositoryRegistry(filtered.stdout).repositories.map(({ name }) => name),
      ["a", "c"],
    );

    const miss = await run(
      options({
        appId: "1",
        privateKeyPath: keyPath,
        installationId: "2",
        repositories: ["two/a", "two/missing"],
      }),
      routes,
    );
    assertFailure(miss, /cannot access two\/missing/);
  }),
);

test(
  "rejects every pagination anomaly and fails closed on a failing later page",
  withTempDirectory(async (directory) => {
    const keyPath = writeKey(join(directory, "key.pem"));
    const outputPath = join(directory, "repositories.json");
    const anomalies: readonly [string, RegExp][] = [
      ["https://evil.example/installation/repositories?page=2", /unexpected next page/],
      [`${api}/installation/other?page=2`, /unexpected next page/],
      ["http://api.github.com/installation/repositories?page=2", /unexpected next page/],
      ["https://user:pass@api.github.com/installation/repositories?page=2", /unexpected/],
      ["https://api.github.com:8443/installation/repositories?page=2", /unexpected/],
      [repositoriesUrl, /repeated a page/],
      ["not a url", /invalid next page/],
    ];
    for (const [next, pattern] of anomalies) {
      const result = await run(
        options({ appId: "1", privateKeyPath: keyPath, output: outputPath }),
        {
          ...singleInstallationRoutes([]),
          [`GET ${repositoriesUrl}`]: {
            body: { total_count: 2, repositories: [repository(1, "acme", "a")] },
            next,
          },
        },
      );
      assertFailure(result, pattern);
      assert.ok(!result.stderr.includes("pass@"), "credentials in URLs must not be echoed");
      assert.equal(existsSync(outputPath), false);
    }

    const installationCycle = await run(options({ appId: "1", privateKeyPath: keyPath }), {
      [`GET ${installationsUrl}`]: { body: [installation(1, "one")], next: installationsUrl },
    });
    assertFailure(installationCycle, /\/app\/installations repeated a page/);

    const page2 = `${api}/installation/repositories?per_page=100&page=2`;
    for (const page2Route of [
      { status: 500, body: { message: "secret body text" } },
      { body: { total_count: 2, repositories: [{ id: "x" }] } },
      { body: { total_count: 3, repositories: [repository(2, "acme", "b")] } },
      { body: { total_count: 2, repositories: [repository(1, "acme", "a")] } },
      { body: { total_count: 2, repositories: [] } },
    ] satisfies RouteResponse[]) {
      const result = await run(
        options({ appId: "1", privateKeyPath: keyPath, output: outputPath }),
        {
          ...singleInstallationRoutes([]),
          [`GET ${repositoriesUrl}`]: {
            body: { total_count: 2, repositories: [repository(1, "acme", "a")] },
            next: page2,
          },
          [`GET ${page2}`]: page2Route,
        },
      );
      assertFailure(result, /\/installation\/repositories|repository 1 twice/);
      assert.ok(!result.stderr.includes("secret body text"));
      assert.equal(existsSync(outputPath), false);
    }

    const emptyBeforeEnd = await run(options({ appId: "1", privateKeyPath: keyPath }), {
      ...singleInstallationRoutes([]),
      [`GET ${repositoriesUrl}`]: { body: { total_count: 1, repositories: [] }, next: page2 },
    });
    assertFailure(emptyBeforeEnd, /empty page before the end/);
  }),
);

test(
  "fails closed on a Link header outside the RFC 8288 grammar instead of ending pagination",
  withTempDirectory(async (directory) => {
    const keyPath = writeKey(join(directory, "key.pem"));
    const outputPath = join(directory, "repositories.json");
    const page2 = `${api}/installation/repositories?per_page=100&page=2`;
    const malformed: readonly string[] = [
      `<${page2}; rel="next"`,
      `<${page2}>; rel="next`,
      `<${page2}>; rel=`,
      `<${page2}>; rel="next\\`,
      `<${page2}>; =next`,
      `<${page2}> rel="next"`,
      `<${page2}>; rel="next" <${page2}>; rel="last"`,
      `${page2}; rel="next"`,
      `<<${page2}>; rel="next"`,
      `<${repositoriesUrl}>; rel="prev", <${page2}`,
    ];
    for (const link of malformed) {
      // total_count matches the first page, so only the Link header reveals the truncation.
      const result = await run(
        options({ appId: "1", privateKeyPath: keyPath, output: outputPath }),
        {
          ...singleInstallationRoutes([]),
          [`GET ${repositoriesUrl}`]: {
            body: { total_count: 1, repositories: [repository(1, "acme", "a")] },
            link,
          },
        },
      );
      assertFailure(result, /malformed Link header for \/installation\/repositories/);
      assert.equal(existsSync(outputPath), false, link);
      assert.deepEqual(readdirSync(directory), ["key.pem"], link);
    }

    const installations = await run(options({ appId: "1", privateKeyPath: keyPath }), {
      ...singleInstallationRoutes([repository(1, "acme", "a")]),
      [`GET ${installationsUrl}`]: {
        body: [installation(42, "acme")],
        link: `<${api}/app/installations?per_page=100&page=2`,
      },
    });
    assertFailure(installations, /malformed Link header for \/app\/installations/);
    assert.equal(installations.requests.length, 1);

    // Well-formed headers in every legal spelling still paginate or end normally.
    const wellFormed: readonly (readonly [string, number])[] = [
      [`<${page2}>; rel="next"`, 2],
      [`<${page2}>;rel=next`, 2],
      [`<${page2}> ; REL = "prev next" ; title="a \\"quoted\\", <b>; rel=x"`, 2],
      [` , <${repositoriesUrl}>; rel="first", <${page2}>; rel="next"; rel="last",`, 2],
      [`<${page2}>; rel="last"; rel="next"`, 1],
      [`<${page2}>; rel`, 1],
      [`<${page2}>`, 1],
      ["", 1],
    ];
    for (const [link, expected] of wellFormed) {
      const result = await run(options({ appId: "1", privateKeyPath: keyPath }), {
        ...singleInstallationRoutes([]),
        [`GET ${repositoriesUrl}`]: {
          body: { total_count: expected, repositories: [repository(1, "acme", "a")] },
          link,
        },
        [`GET ${page2}`]: {
          body: { total_count: expected, repositories: [repository(2, "acme", "b")] },
        },
      });
      assert.equal(result.code, 0, `${link}: ${result.stderr}`);
      assert.equal(parseRepositoryRegistry(result.stdout).repositories.length, expected, link);
    }
  }),
);

test(
  "reports rate limits, malformed bodies, and transport errors by status and path only",
  withTempDirectory(async (directory) => {
    const keyPath = writeKey(join(directory, "key.pem"));
    const limited = await run(options({ appId: "1", privateKeyPath: keyPath }), {
      [`GET ${installationsUrl}`]: { status: 429, body: { message: "secret body text" } },
    });
    assertFailure(limited, /GET \/app\/installations returned status 429 \(rate limited/);
    assert.ok(!limited.stderr.includes("secret body text"));

    const malformed = await run(options({ appId: "1", privateKeyPath: keyPath }), {
      [`GET ${installationsUrl}`]: { body: [{ id: 1, account: null }] },
    });
    assertFailure(malformed, /malformed installation/);

    const tokenRefused = await run(options({ appId: "1", privateKeyPath: keyPath }), {
      [`GET ${installationsUrl}`]: { body: [installation(42, "acme")] },
    });
    assertFailure(tokenRefused, /installation authentication failed: 404/);

    let stderr = "";
    const code = await runDiscoverRepos(
      options({ appId: "1", privateKeyPath: keyPath }),
      { stdout: () => assert.fail("no stdout"), stderr: (text) => (stderr += text) },
      {
        environment: {},
        nowMs: () => nowMs,
        fetch: async () => {
          throw new TypeError("redirect mode is set to error");
        },
      },
    );
    assert.equal(code, 1);
    assert.equal(
      stderr,
      "discover-repos failed: GitHub request GET /app/installations did not complete " +
        "(network error, redirect, or timeout)\n",
    );
  }),
);

test(
  "selects exactly one non-suspended installation",
  withTempDirectory(async (directory) => {
    const keyPath = writeKey(join(directory, "key.pem"));
    const base = options({ appId: "1", privateKeyPath: keyPath });
    const many = {
      [`GET ${installationsUrl}`]: {
        body: [installation(10, "first"), installation(11, "second")],
      },
      ...tokenRoute(11),
      [`GET ${repositoriesUrl}`]: {
        body: { total_count: 1, repositories: [repository(3, "second", "repo")] },
      },
    };

    assertFailure(
      await run(base, { [`GET ${installationsUrl}`]: { body: [] } }),
      /no installations; install it on at least one account or organization/,
    );
    assertFailure(
      await run(base, many),
      /2 installations: 10 \(first\), 11 \(second\); .*pass --installation-id <id>/,
    );
    assertFailure(
      await run({ ...base, installationId: "12" }, many),
      /installation 12 is not an installation of this GitHub App; available: 10 \(first\), 11 \(second\)/,
    );
    const chosen = await run({ ...base, installationId: "11" }, many);
    assert.equal(chosen.code, 0, chosen.stderr);
    assert.equal(parseRepositoryRegistry(chosen.stdout).repositories[0]?.installationId, "11");
    assertFailure(
      await run(base, { [`GET ${installationsUrl}`]: { body: [installation(5, "acme", true)] } }),
      /installation 5 \(acme\) is suspended; unsuspend it/,
    );
  }),
);

test(
  "rejects enterprise and untyped installations before requesting a token",
  withTempDirectory(async (directory) => {
    const keyPath = writeKey(join(directory, "key.pem"));
    const base = options({ appId: "1", privateKeyPath: keyPath });
    const routes = (targetType: string | null) => ({
      ...singleInstallationRoutes([repository(1, "acme", "repo")]),
      [`GET ${installationsUrl}`]: { body: [installation(42, "acme", false, targetType)] },
    });
    const cases: readonly (readonly [string | null, RegExp])[] = [
      ["Enterprise", /installation 42 \(acme\) has target type "Enterprise"; .*only User and Org/],
      ["Something", /installation 42 \(acme\) has target type "Something"/],
      [null, /installation 42 \(acme\) has no target type/],
    ];
    for (const [targetType, pattern] of cases) {
      const result = await run(base, routes(targetType));
      assertFailure(result, pattern);
      assert.deepEqual(
        result.requests.map(({ method, url }) => `${method} ${url}`),
        [`GET ${installationsUrl}`],
      );
    }
    const user = await run(base, routes("User"));
    assert.equal(user.code, 0, user.stderr);

    // An unsupported installation the operator did not select does not block the chosen one.
    const mixed = await run(
      { ...base, installationId: "42" },
      {
        ...singleInstallationRoutes([repository(1, "acme", "repo")]),
        [`GET ${installationsUrl}`]: {
          body: [installation(7, "corp", false, "Enterprise"), installation(42, "acme")],
        },
      },
    );
    assert.equal(mixed.code, 0, mixed.stderr);
  }),
);

test(
  "refuses an installation token that is not scoped to exactly metadata: read",
  withTempDirectory(async (directory) => {
    const keyPath = writeKey(join(directory, "key.pem"));
    const outputPath = join(directory, "repositories.json");
    const cases: readonly (readonly [Record<string, string> | null, RegExp])[] = [
      [{ metadata: "read", contents: "write" }, /granted contents: write, metadata: read/],
      [{ metadata: "read", issues: "read" }, /granted issues: read, metadata: read/],
      [{ metadata: "write" }, /granted metadata: write/],
      [{ contents: "read" }, /granted contents: read/],
      [{}, /granted nothing/],
      [null, /granted nothing/],
    ];
    for (const [permissions, pattern] of cases) {
      const result = await run(
        options({ appId: "1", privateKeyPath: keyPath, output: outputPath }),
        {
          ...singleInstallationRoutes([repository(1, "acme", "repo")]),
          ...tokenRoute(42, permissions),
        },
      );
      assertFailure(result, /not scoped to exactly metadata: read .*refusing to use it/);
      assertFailure(result, pattern);
      assert.deepEqual(
        result.requests.map(({ method }) => method),
        ["GET", "POST"],
        "the elevated token must never be sent",
      );
      assert.equal(existsSync(outputPath), false);
    }
  }),
);

test(
  "discovers more than 500 repositories and enforces non-empty registry and syntax by construction",
  withTempDirectory(async (directory) => {
    const keyPath = writeKey(join(directory, "key.pem"));
    const base = options({ appId: "1", privateKeyPath: keyPath });
    assertFailure(
      await run(base, singleInstallationRoutes([])),
      /no accessible repositories; grant repository access/,
    );

    const total = 505;
    const many = Array.from({ length: total }, (_, index) =>
      repository(index + 1, "acme", `repo-${String(index).padStart(3, "0")}`),
    );
    const pageUrl = (page: number) => `${api}/installation/repositories?per_page=100&page=${page}`;
    const routes = {
      ...singleInstallationRoutes([]),
      [`GET ${repositoriesUrl}`]: {
        body: { total_count: total, repositories: many.slice(0, 100) },
        next: pageUrl(2),
      },
      [`GET ${pageUrl(2)}`]: {
        body: { total_count: total, repositories: many.slice(100, 200) },
        next: pageUrl(3),
      },
      [`GET ${pageUrl(3)}`]: {
        body: { total_count: total, repositories: many.slice(200, 300) },
        next: pageUrl(4),
      },
      [`GET ${pageUrl(4)}`]: {
        body: { total_count: total, repositories: many.slice(300, 400) },
        next: pageUrl(5),
      },
      [`GET ${pageUrl(5)}`]: {
        body: { total_count: total, repositories: many.slice(400, 500) },
        next: pageUrl(6),
      },
      [`GET ${pageUrl(6)}`]: {
        body: { total_count: total, repositories: many.slice(500) },
      },
    };
    const all = await run(base, routes);
    assert.equal(all.code, 0, all.stderr);
    assert.equal(parseRepositoryRegistry(all.stdout).repositories.length, total);

    const narrowed = await run(
      { ...base, repositories: ["acme/repo-504", "acme/repo-000"] },
      routes,
    );
    assert.equal(narrowed.code, 0, narrowed.stderr);
    assert.equal(parseRepositoryRegistry(narrowed.stdout).repositories.length, 2);

    assertFailure(
      await run(base, singleInstallationRoutes([repository(1, "acme", "bad name")])),
      /generated registry is invalid: repositories\[0\]\.name/,
    );
  }),
);

test(
  "resolves the App ID and key from flags, deployment .env, then the environment",
  withTempDirectory(async (directory) => {
    const deployment = join(directory, "deploy");
    mkdirSync(join(deployment, "secrets"), { recursive: true });
    writeKey(join(deployment, "secrets", "github-app.pem"));
    const otherKey = writeKey(join(directory, "other.pem"));
    const routes = singleInstallationRoutes([repository(1, "acme", "repo")]);
    const issuer = (result: Awaited<ReturnType<typeof run>>) =>
      jwtIssuer(result.requests[0]?.headers.authorization);

    // Default key under <dir>/secrets, App ID from .env with comments and unrelated keys.
    writeFileSync(
      join(deployment, ".env"),
      "# comment\n\nOPENAI_API_KEY=sk-never-echo\nGROM_GITHUB_APP_ID=777\nGROM_GITHUB_APP_PRIVATE_KEY_PATH=\n",
    );
    const fromEnvFile = await run(options({ directory: deployment }), routes, {
      environment: { GROM_GITHUB_APP_ID: "555" },
    });
    assert.equal(fromEnvFile.code, 0, fromEnvFile.stderr);
    assert.equal(issuer(fromEnvFile), "777");
    assert.ok(!fromEnvFile.stderr.includes("sk-never-echo"));

    // Flag beats .env; .env key path beats the environment.
    writeFileSync(
      join(deployment, ".env"),
      "GROM_GITHUB_APP_ID=777\nGROM_GITHUB_APP_PRIVATE_KEY_PATH=secrets/github-app.pem\n",
    );
    const flagged = await run(options({ directory: deployment, appId: "888" }), routes, {
      environment: { GROM_GITHUB_APP_PRIVATE_KEY_PATH: join(directory, "missing.pem") },
    });
    assert.equal(flagged.code, 0, flagged.stderr);
    assert.equal(issuer(flagged), "888");

    // The Compose container path maps to the deployment's secrets directory on the host.
    if (!existsSync("/run/secrets/github-app.pem")) {
      writeFileSync(
        join(deployment, ".env"),
        "GROM_GITHUB_APP_ID=777\r\nGROM_GITHUB_APP_PRIVATE_KEY_PATH=/run/secrets/github-app.pem\r\n",
      );
      const compose = await run(options({ directory: deployment }), routes);
      assert.equal(compose.code, 0, compose.stderr);
      assertFailure(
        await run(options({}), routes, {
          environment: {
            GROM_GITHUB_APP_ID: "1",
            GROM_GITHUB_APP_PRIVATE_KEY_PATH: "/run/secrets/github-app.pem",
          },
        }),
        /private key not found at \/run\/secrets\/github-app\.pem/,
      );
    }

    // Without --directory the environment is used, relative to cwd; a flag beats it.
    const fromEnvironment = await run(options({}), routes, {
      environment: { GROM_GITHUB_APP_ID: "321", GROM_GITHUB_APP_PRIVATE_KEY_PATH: "other.pem" },
      cwd: directory,
    });
    assert.equal(fromEnvironment.code, 0, fromEnvironment.stderr);
    assert.equal(issuer(fromEnvironment), "321");
    const keyFlag = await run(options({ privateKeyPath: otherKey }), routes, {
      environment: { GROM_GITHUB_APP_ID: "321", GROM_GITHUB_APP_PRIVATE_KEY_PATH: "/missing" },
    });
    assert.equal(keyFlag.code, 0, keyFlag.stderr);
  }),
);

test(
  "reads the deployment .env in Compose syntax: quotes, escapes, and inline comments",
  withTempDirectory(async (directory) => {
    const deployment = join(directory, "deploy");
    mkdirSync(join(deployment, "secrets"), { recursive: true });
    writeKey(join(deployment, "secrets", "github-app.pem"));
    writeKey(join(deployment, "secrets", "my key #1.pem"));
    writeKey(join(deployment, "secrets", 'it\'s "the" key.pem'));
    const routes = singleInstallationRoutes([repository(1, "acme", "repo")]);
    const missing = /private key not found at /;
    const cases: readonly (readonly [string, string | RegExp])[] = [
      ['GROM_GITHUB_APP_ID="123"\n', "123"],
      ["GROM_GITHUB_APP_ID='123'\n", "123"],
      ["GROM_GITHUB_APP_ID=123 # app id\n", "123"],
      ['GROM_GITHUB_APP_ID="123" # app id\n', "123"],
      ["  GROM_GITHUB_APP_ID = 123\t# app id\r\n", "123"],
      ["# GROM_GITHUB_APP_ID=999\nGROM_GITHUB_APP_ID=123\n", "123"],
      [
        'GROM_GITHUB_APP_ID=123\nGROM_GITHUB_APP_PRIVATE_KEY_PATH="secrets/github-app.pem"\n',
        "123",
      ],
      [
        "GROM_GITHUB_APP_ID=123\nGROM_GITHUB_APP_PRIVATE_KEY_PATH='secrets/github-app.pem' # key\n",
        "123",
      ],
      [
        'GROM_GITHUB_APP_ID=123\nGROM_GITHUB_APP_PRIVATE_KEY_PATH="secrets/my key #1.pem" # key\n',
        "123",
      ],
      ["GROM_GITHUB_APP_ID=123\nGROM_GITHUB_APP_PRIVATE_KEY_PATH='secrets/my key #1.pem'\n", "123"],
      [
        'GROM_GITHUB_APP_ID=123\nGROM_GITHUB_APP_PRIVATE_KEY_PATH="secrets/it\'s \\"the\\" key.pem"\n',
        "123",
      ],
      [
        "GROM_GITHUB_APP_ID=123\nGROM_GITHUB_APP_PRIVATE_KEY_PATH='secrets/it\\'s \"the\" key.pem'\n",
        "123",
      ],
      ["GROM_GITHUB_APP_ID=123\nGROM_GITHUB_APP_PRIVATE_KEY_PATH= # default key\n", "123"],
      // An unquoted `#` without preceding whitespace is part of the value, as in Compose.
      ["GROM_GITHUB_APP_ID=123\nGROM_GITHUB_APP_PRIVATE_KEY_PATH=secrets/absent#1.pem\n", missing],
      ["GROM_GITHUB_APP_ID=123#4\n", /App ID from GROM_GITHUB_APP_ID in .* must be a positive/],
      ['GROM_GITHUB_APP_ID="123\n', /\.env has a malformed quoted value for GROM_GITHUB_APP_ID/],
      ["GROM_GITHUB_APP_ID='123\n", /\.env has a malformed quoted value for GROM_GITHUB_APP_ID/],
      ['GROM_GITHUB_APP_ID="123"4\n', /\.env has a malformed quoted value for GROM_GITHUB_APP_ID/],
      [
        'GROM_GITHUB_APP_ID=123\nGROM_GITHUB_APP_PRIVATE_KEY_PATH="secrets/github-app.pem\n',
        /malformed quoted value for GROM_GITHUB_APP_PRIVATE_KEY_PATH/,
      ],
    ];
    for (const [envText, expected] of cases) {
      writeFileSync(join(deployment, ".env"), `OPENAI_API_KEY="sk-never-echo\n${envText}`);
      const result = await run(options({ directory: deployment }), routes);
      if (typeof expected === "string") {
        assert.equal(result.code, 0, `${envText}: ${result.stderr}`);
        assert.equal(jwtIssuer(result.requests[0]?.headers.authorization), expected, envText);
      } else {
        assertFailure(result, expected);
        assert.equal(result.requests.length, 0, envText);
      }
      assert.ok(!result.stderr.includes("sk-never-echo"));
    }
  }),
);

test(
  "refuses unsafe or missing credentials before any request",
  withTempDirectory(async (directory) => {
    const routes = singleInstallationRoutes([repository(1, "acme", "repo")]);
    const goodKey = writeKey(join(directory, "good.pem"));
    const check = async (
      discoverOptions: DiscoverReposOptions,
      environment: NodeJS.ProcessEnv,
      pattern: RegExp,
    ) => {
      const result = await run(discoverOptions, routes, { environment });
      assertFailure(result, pattern);
      assert.equal(result.requests.length, 0);
    };

    await check(options({ privateKeyPath: goodKey }), {}, /App ID is not set; pass --app-id/);
    await check(
      options({ privateKeyPath: goodKey }),
      { GROM_GITHUB_APP_ID: "12x" },
      /App ID from GROM_GITHUB_APP_ID must be a positive decimal/,
    );
    await check(
      options({ appId: "1" }),
      {},
      /private key path is not set; pass --private-key-path/,
    );

    const looseKey = writeKey(join(directory, "loose.pem"), 0o644);
    await check(
      options({ appId: "1", privateKeyPath: looseKey }),
      {},
      /GitHub App private key must be a mode 0600 regular file/,
    );
    const linkedKey = join(directory, "linked.pem");
    symlinkSync(goodKey, linkedKey);
    await check(
      options({ appId: "1", privateKeyPath: linkedKey }),
      {},
      /GitHub App private key must be a mode 0600 regular file/,
    );
    await check(
      options({ appId: "1", privateKeyPath: directory }),
      {},
      /GitHub App private key must be a mode 0600 regular file/,
    );
    const garbage = join(directory, "garbage.pem");
    writeFileSync(garbage, "-----BEGIN PRIVATE KEY-----\nnot-a-key\n", { mode: 0o600 });
    chmodSync(garbage, 0o600);
    await check(
      options({ appId: "1", privateKeyPath: garbage }),
      {},
      /is not a valid PEM private key/,
    );

    const deployment = join(directory, "deploy");
    mkdirSync(deployment);
    const realEnv = join(directory, "real.env");
    writeFileSync(realEnv, "GROM_GITHUB_APP_ID=1\n");
    symlinkSync(realEnv, join(deployment, ".env"));
    await check(
      options({ directory: deployment, privateKeyPath: goodKey }),
      {},
      /\.env must be a regular file, not a symlink/,
    );
    await check(
      options({ directory: join(directory, "absent"), appId: "1" }),
      {},
      /is not an existing directory/,
    );
  }),
);

test(
  "writes --output as a new mode 0600 file and guards existing targets",
  withTempDirectory(async (directory) => {
    const keyPath = writeKey(join(directory, "key.pem"));
    const routes = singleInstallationRoutes([repository(1, "acme", "repo")]);
    const outputPath = join(directory, "repositories.json");

    const created = await run(
      options({ appId: "1", privateKeyPath: keyPath, output: "repositories.json" }),
      routes,
      {
        cwd: directory,
      },
    );
    assert.equal(created.code, 0, created.stderr);
    assert.deepEqual(JSON.parse(created.stdout), {
      output: outputPath,
      installationId: "42",
      account: "acme",
      repositories: 1,
    });
    assert.equal(created.stdout.split("\n").length, 2);
    assert.equal(lstatSync(outputPath).mode & 0o777, 0o600);
    const generated = readFileSync(outputPath, "utf8");
    assert.equal(parseRepositoryRegistry(generated).repositories[0]?.repositoryId, "1");

    assert.deepEqual(readdirSync(directory).sort(), ["key.pem", "repositories.json"]);

    writeFileSync(outputPath, "active registry");
    chmodSync(outputPath, 0o644);
    const refused = await run(
      options({ appId: "1", privateKeyPath: keyPath, output: outputPath }),
      routes,
    );
    assertFailure(refused, /refusing to overwrite existing .*pass --force/);
    assert.equal(refused.requests.length, 0);
    assert.equal(readFileSync(outputPath, "utf8"), "active registry");

    const forced = await run(
      options({ appId: "1", privateKeyPath: keyPath, output: outputPath, force: true }),
      routes,
    );
    assert.equal(forced.code, 0, forced.stderr);
    assert.equal(readFileSync(outputPath, "utf8"), generated);
    assert.equal(lstatSync(outputPath).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(directory).sort(), ["key.pem", "repositories.json"]);

    const linkPath = join(directory, "link.json");
    symlinkSync(outputPath, linkPath);
    const throughLink = await run(
      options({ appId: "1", privateKeyPath: keyPath, output: linkPath, force: true }),
      routes,
    );
    assertFailure(throughLink, /refusing to write through symlink/);
    assert.equal(throughLink.requests.length, 0);

    const notFile = await run(
      options({ appId: "1", privateKeyPath: keyPath, output: directory, force: true }),
      routes,
    );
    assertFailure(notFile, /not a regular file/);

    const realParent = join(directory, "real");
    mkdirSync(realParent);
    symlinkSync(realParent, join(directory, "linked"));
    const throughParent = await run(
      options({
        appId: "1",
        privateKeyPath: keyPath,
        output: join(directory, "linked", "repositories.json"),
        force: true,
      }),
      routes,
    );
    assertFailure(throughParent, /refusing to write .*linked is not a real directory/);
    assert.equal(throughParent.requests.length, 0);
    assert.deepEqual(readdirSync(realParent), []);
  }),
);

function enospc(): Error {
  return Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
}

// Opens the real file, but its writeFile stores a truncated prefix and then fails.
function failingWrites(beforeFailure: (path: string) => void = () => undefined): typeof open {
  return async (path, flags, mode) => {
    const handle = await open(path, flags, mode);
    return new Proxy(handle, {
      get(target, property) {
        if (property === "writeFile") {
          return async () => {
            await target.write('{"version"');
            beforeFailure(String(path));
            throw enospc();
          };
        }
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  };
}

test(
  "--force replaces the registry atomically and a failed write keeps the previous file",
  withTempDirectory(async (directory) => {
    const keyPath = writeKey(join(directory, "key.pem"));
    const routes = singleInstallationRoutes([repository(1, "acme", "repo")]);
    const target = join(directory, "config");
    mkdirSync(target);
    const outputPath = join(target, "repositories.json");
    const aliasPath = join(target, "alias.json");
    writeFileSync(outputPath, "active registry");
    chmodSync(outputPath, 0o644);
    linkSync(outputPath, aliasPath);
    const forcedOptions = options({
      appId: "1",
      privateKeyPath: keyPath,
      output: outputPath,
      force: true,
    });

    const failed = await run(forcedOptions, routes, { openFile: failingWrites() });
    assertFailure(failed, /ENOSPC: no space left on device/);
    assert.equal(readFileSync(outputPath, "utf8"), "active registry");
    assert.equal(lstatSync(outputPath).mode & 0o777, 0o644);
    assert.deepEqual(readdirSync(target).sort(), ["alias.json", "repositories.json"]);

    // The replacement is a new file: another hard link to the old registry keeps its contents.
    const forced = await run(forcedOptions, routes);
    assert.equal(forced.code, 0, forced.stderr);
    assert.equal(parseRepositoryRegistry(readFileSync(outputPath, "utf8")).repositories.length, 1);
    assert.equal(lstatSync(outputPath).mode & 0o777, 0o600);
    assert.equal(lstatSync(outputPath).nlink, 1);
    assert.equal(readFileSync(aliasPath, "utf8"), "active registry");
    assert.deepEqual(readdirSync(target).sort(), ["alias.json", "repositories.json"]);
  }),
);

test(
  "a failed write of a new --output file leaves nothing behind or names the leftover",
  withTempDirectory(async (directory) => {
    const keyPath = writeKey(join(directory, "key.pem"));
    const routes = singleInstallationRoutes([repository(1, "acme", "repo")]);
    const target = join(directory, "config");
    mkdirSync(target);
    const outputPath = join(target, "repositories.json");
    const newOptions = options({ appId: "1", privateKeyPath: keyPath, output: outputPath });

    const failed = await run(newOptions, routes, { openFile: failingWrites() });
    assertFailure(failed, /ENOSPC: no space left on device/);
    assert.deepEqual(readdirSync(target), []);

    // A file that appears between the check and the write is never clobbered without --force.
    const raced = await run(newOptions, routes, {
      openFile: async (path, flags, mode) => {
        writeFileSync(String(path), "raced registry");
        return open(path, flags, mode);
      },
    });
    assertFailure(raced, /EEXIST/);
    assert.equal(readFileSync(outputPath, "utf8"), "raced registry");
    rmSync(outputPath);

    if (process.getuid?.() === 0) return;
    try {
      const stuck = await run(newOptions, routes, {
        openFile: failingWrites(() => chmodSync(target, 0o500)),
      });
      assertFailure(
        stuck,
        /ENOSPC: no space left on device.*; the partial file .*repositories\.json could not be removed, delete it manually/,
      );
    } finally {
      chmodSync(target, 0o700);
    }
    assert.deepEqual(readdirSync(target), ["repositories.json"]);
  }),
);
