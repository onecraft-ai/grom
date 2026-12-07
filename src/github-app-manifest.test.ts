import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  createGitHubAppManifest,
  type GitHubAppInitDependencies,
  type GitHubAppInitOptions,
  type GitHubAppInitSignal,
  githubAppInitUsage,
  githubAppManifestEvents,
  githubAppManifestFormAction,
  githubAppManifestPermissions,
  parseGitHubAppInitArguments,
  runGitHubAppInit,
} from "./github-app-manifest.js";
import { queueWebhookEvents } from "./queue-webhook.js";
import { GROM_VERSION } from "./version.js";

const rsaPem = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ type: "pkcs1", format: "pem" })
  .toString();
const ecPem = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
  .privateKey.export({ type: "pkcs8", format: "pem" })
  .toString();
const issuedWebhookSecret = "whsec-0123456789abcdef0123456789abcdef";
const clientSecret = "client-secret-value-0123456789";

function conversionBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 4242,
    slug: "grom-reviewer",
    html_url: "https://github.com/apps/grom-reviewer",
    pem: rsaPem,
    webhook_secret: issuedWebhookSecret,
    client_id: "Iv1.0123456789abcdef",
    client_secret: clientSecret,
    ...overrides,
  };
}

interface RecordedFetch {
  readonly url: string;
  readonly init: RequestInit | undefined;
}

function fetchStub(
  respond: () => Response | Promise<Response> = () =>
    new Response(JSON.stringify(conversionBody()), { status: 201 }),
): { readonly fetch: typeof globalThis.fetch; readonly calls: RecordedFetch[] } {
  const calls: RecordedFetch[] = [];
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    calls.push({ url: String(input), init });
    return respond();
  };
  return { fetch, calls };
}

function temporaryRoot(): string {
  return mkdtempSync(join(tmpdir(), "grom-github-app-"));
}

function options(directory: string, overrides: Partial<GitHubAppInitOptions> = {}) {
  return {
    directory,
    name: "grom-reviewer",
    url: "https://github.com/onecraft-ai/grom",
    bindHost: "127.0.0.1" as const,
    port: 0,
    timeoutMs: 20_000,
    ...overrides,
  };
}

interface Running {
  readonly exit: Promise<number>;
  readonly startUrl: Promise<string>;
  readonly stdout: string[];
  readonly stderr: string[];
  readonly signal: (name: GitHubAppInitSignal) => void;
  readonly signalsRegistered: () => number;
  readonly openCalls: () => number;
}

function run(
  initOptions: GitHubAppInitOptions,
  dependencies: Partial<GitHubAppInitDependencies> = {},
): Running {
  const stdout: string[] = [];
  const stderr: string[] = [];
  let handler: ((signal: GitHubAppInitSignal) => void) | undefined;
  let registered = 0;
  let opened = 0;
  let resolveStart: (url: string) => void = () => undefined;
  const startUrl = new Promise<string>((resolveUrl) => {
    resolveStart = resolveUrl;
  });
  const exit = runGitHubAppInit(
    initOptions,
    { stdout: (text) => stdout.push(text), stderr: (text) => stderr.push(text) },
    {
      openUrl: (url) => {
        opened += 1;
        resolveStart(url);
      },
      registerSignals: (onSignal) => {
        handler = onSignal;
        registered += 1;
        return () => {
          handler = undefined;
          registered -= 1;
        };
      },
      ...dependencies,
    },
  );
  return {
    exit,
    startUrl,
    stdout,
    stderr,
    signal: (name) => handler?.(name),
    signalsRegistered: () => registered,
    openCalls: () => opened,
  };
}

interface HttpResult {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}

function send(
  port: number,
  path: string,
  init: { readonly method?: string; readonly host?: string } = {},
): Promise<HttpResult> {
  return new Promise((resolveResult, rejectResult) => {
    const outgoing = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path,
        method: init.method ?? "GET",
        headers: { host: init.host ?? `127.0.0.1:${String(port)}`, connection: "close" },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () =>
          resolveResult({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    outgoing.on("error", rejectResult);
    outgoing.end();
  });
}

function decodeAttribute(value: string): string {
  return value
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

interface StartPage {
  readonly port: number;
  readonly startPath: string;
  readonly state: string;
  readonly action: string;
  readonly manifest: Record<string, unknown>;
  readonly page: HttpResult;
}

async function openStartPage(
  running: Running,
  connectPort?: number,
  host?: string,
): Promise<StartPage> {
  const url = new URL(await running.startUrl);
  const port = connectPort ?? Number(url.port);
  const page = await send(port, url.pathname, host === undefined ? {} : { host });
  assert.equal(page.status, 200);
  const action = decodeAttribute(/action="([^"]*)"/u.exec(page.body)?.[1] ?? "");
  const state = new URL(action).searchParams.get("state") ?? "";
  const manifestJson = decodeAttribute(
    /name="manifest" value="([^"]*)"/u.exec(page.body)?.[1] ?? "",
  );
  return {
    port,
    startPath: url.pathname,
    state,
    action,
    manifest: JSON.parse(manifestJson) as Record<string, unknown>,
    page,
  };
}

async function assertClosed(port: number): Promise<void> {
  await assert.rejects(send(port, "/callback"), (error: NodeJS.ErrnoException) => {
    assert.equal(error.code, "ECONNREFUSED");
    return true;
  });
}

function assertNoSecrets(text: string, extra: readonly string[] = []): void {
  for (const secret of [
    rsaPem.split("\n")[1] ?? "BEGIN",
    "PRIVATE KEY",
    issuedWebhookSecret,
    clientSecret,
    ...extra,
  ]) {
    assert.equal(text.includes(secret), false, `leaked ${secret.slice(0, 8)}`);
  }
}

function modeOf(path: string): number {
  return lstatSync(path).mode & 0o777;
}

function deferred(): { readonly promise: Promise<void>; readonly release: () => void } {
  let release: () => void = () => undefined;
  const promise = new Promise<void>((resolvePromise) => {
    release = resolvePromise;
  });
  return { promise, release };
}

// Opens the real file, but for matching paths writeFile stores a truncated prefix and then fails.
function failingWrites(
  fails: (path: string) => boolean,
  beforeFailure: () => void = () => undefined,
): typeof open {
  return async (path, flags, mode) => {
    const handle = await open(path, flags, mode);
    if (!fails(String(path))) return handle;
    return new Proxy(handle, {
      get(target, property) {
        if (property === "writeFile") {
          return async () => {
            await target.write("partial");
            beforeFailure();
            throw Object.assign(new Error("ENOSPC: no space left on device, write"), {
              code: "ENOSPC",
            });
          };
        }
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  };
}

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolveListen) => probe.listen(0, "127.0.0.1", resolveListen));
  const address = probe.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  await new Promise<void>((resolveClose) => probe.close(() => resolveClose()));
  return port;
}

test("usage text starts with the github-app synopsis", () => {
  assert.ok(githubAppInitUsage.startsWith("Usage: grom init --directory <path> --github-app"));
  assert.ok(githubAppInitUsage.endsWith("\n"));
});

test("parser applies defaults", () => {
  assert.deepEqual(parseGitHubAppInitArguments(["--directory", "out", "--github-app"]), {
    directory: "out",
    name: "grom-reviewer",
    url: "https://github.com/onecraft-ai/grom",
    bindHost: "127.0.0.1",
    port: 0,
    timeoutMs: 600_000,
  });
});

test("parser accepts every flag in both forms", () => {
  const pairs: readonly (readonly [string, string])[] = [
    ["--directory", "/out"],
    ["--host-state-path", "/srv/grom/data"],
    ["--org", "onecraft-ai"],
    ["--name", "My GROM"],
    ["--url", "http://example.com/grom"],
    ["--webhook-url", "https://grom.example.com/webhooks/github"],
    ["--bind-host", "0.0.0.0"],
    ["--port", "8788"],
    ["--public-port", "9788"],
    ["--timeout-ms", "1500"],
  ];
  const expected = {
    directory: "/out",
    hostStatePath: "/srv/grom/data",
    org: "onecraft-ai",
    name: "My GROM",
    url: "http://example.com/grom",
    webhookUrl: "https://grom.example.com/webhooks/github",
    bindHost: "0.0.0.0",
    port: 8788,
    publicPort: 9788,
    timeoutMs: 1500,
  };
  const separated = ["--github-app", ...pairs.flat()];
  const joined = [...pairs.map(([flag, value]) => `${flag}=${value}`), "--github-app"];
  assert.deepEqual(parseGitHubAppInitArguments(separated), expected);
  assert.deepEqual(parseGitHubAppInitArguments(joined), expected);
});

test("parser rejects usage errors", () => {
  const base = ["--directory", "out", "--github-app"];
  const invalid: readonly (readonly string[])[] = [
    [],
    ["--directory", "out"],
    ["--github-app"],
    [...base, "--github-app"],
    ["--github-app=true", "--directory", "out"],
    [...base, "--directory", "again"],
    [...base, "--force"],
    [...base, "--unknown", "x"],
    [...base, "positional"],
    ["--directory", "--github-app"],
    ["--directory=", "--github-app"],
    [...base, "--org"],
    [...base, "--org", "-bad"],
    [...base, "--org", "bad-"],
    [...base, "--org", "a--b"],
    [...base, "--org", "a".repeat(40)],
    [...base, "--org", "bad/slug"],
    [...base, "--name", "x".repeat(35)],
    [...base, "--name", " padded"],
    [...base, "--name", "line\nbreak"],
    [...base, "--url", "ftp://example.com"],
    [...base, "--url", "not a url"],
    [...base, "--webhook-url", "http://example.com/webhooks/github"],
    [...base, "--webhook-url", "nope"],
    [...base, "--bind-host", "localhost"],
    [...base, "--bind-host", "::1"],
    [...base, "--port", "0"],
    [...base, "--port", "65536"],
    [...base, "--port", "80a"],
    [...base, "--port", "-1"],
    [...base, "--public-port", "0"],
    [...base, "--public-port", "1.5"],
    [...base, "--timeout-ms", "0"],
    [...base, "--timeout-ms", "-5"],
    [...base, "--timeout-ms", "1e3"],
    [...base, "--timeout-ms", "2147483648"],
  ];
  for (const values of invalid) {
    assert.equal(parseGitHubAppInitArguments(values), null, JSON.stringify(values));
  }
  assert.equal(
    parseGitHubAppInitArguments([...base, "--name", "x".repeat(34)])?.name,
    "x".repeat(34),
  );
});

test("manifest declares the runtime permissions, events, and redirect", () => {
  const placeholder = createGitHubAppManifest(
    { name: "grom-reviewer", url: "https://github.com/onecraft-ai/grom" },
    8788,
  );
  assert.deepEqual(placeholder, {
    name: "grom-reviewer",
    url: "https://github.com/onecraft-ai/grom",
    public: false,
    redirect_url: "http://127.0.0.1:8788/callback",
    hook_attributes: { url: "https://example.invalid/webhooks/github", active: false },
    default_permissions: {
      issues: "write",
      pull_requests: "write",
      checks: "write",
      contents: "write",
      metadata: "read",
      statuses: "read",
      actions: "read",
    },
    default_events: [
      "pull_request",
      "issue_comment",
      "issues",
      "sub_issues",
      "issue_dependencies",
      "pull_request_review",
      "check_run",
      "check_suite",
      "status",
      "push",
    ],
  });
  const active = createGitHubAppManifest(
    {
      name: "n",
      url: "https://example.com",
      webhookUrl: "https://grom.example.com/webhooks/github",
    },
    1234,
  );
  assert.deepEqual(active.hook_attributes, {
    url: "https://grom.example.com/webhooks/github",
    active: true,
  });
  assert.equal(
    githubAppManifestFormAction(undefined, "abc"),
    "https://github.com/settings/apps/new?state=abc",
  );
  assert.equal(
    githubAppManifestFormAction("onecraft-ai", "abc"),
    "https://github.com/organizations/onecraft-ai/settings/apps/new?state=abc",
  );
});

test("manifest permissions and events equal what the runtime sources declare", () => {
  const operator = readFileSync("src/operator.ts", "utf8");
  const permissionsBlock = /const requiredPermissions[^{]*\{([^}]*)\}/u.exec(operator)?.[1] ?? "";
  const declaredPermissions = Object.fromEntries(
    [...permissionsBlock.matchAll(/(\w+): "(read|write)"/gu)].map((match) => [match[1], match[2]]),
  );
  assert.ok(Object.keys(declaredPermissions).length > 0);
  assert.deepEqual({ ...githubAppManifestPermissions }, declaredPermissions);

  const webhookServer = readFileSync("src/github-webhook-server.ts", "utf8");
  const eventsBlock =
    /const supportedEvents = new Set<[^>]*>\(\[([^\]]*)\]\)/u.exec(webhookServer)?.[1] ?? "";
  const declaredEvents = [...eventsBlock.matchAll(/"([a-z_]+)"/gu)].map((match) => match[1]);
  assert.ok(declaredEvents.length > 0);
  assert.deepEqual(
    [...githubAppManifestEvents].sort(),
    [...new Set([...declaredEvents, ...queueWebhookEvents])].sort(),
  );
});

test("the full flow creates the App and saves 0600 credentials and .env", async () => {
  const root = temporaryRoot();
  try {
    const directory = join(root, "instance");
    const github = fetchStub();
    const running = run(options(directory), { fetch: github.fetch });
    const start = await openStartPage(running);

    const headers = start.page.headers;
    assert.equal(headers["content-type"], "text/html; charset=utf-8");
    assert.equal(headers["cache-control"], "no-store");
    assert.equal(headers["x-content-type-options"], "nosniff");
    assert.equal(headers["referrer-policy"], "no-referrer");
    const csp = String(headers["content-security-policy"]);
    assert.match(
      csp,
      /^default-src 'none'; form-action https:\/\/github\.com; base-uri 'none'; frame-ancestors 'none'; script-src 'nonce-[A-Za-z0-9+/=]+'$/u,
    );
    const nonce = /'nonce-([^']+)'/u.exec(csp)?.[1] ?? "";
    assert.ok(start.page.body.includes(`<script nonce="${nonce}">`));
    assert.ok(start.page.body.includes('method="post"'));
    assert.ok(start.page.body.includes('<button type="submit">'));
    assert.ok(start.action.startsWith("https://github.com/settings/apps/new?state="));
    assert.ok(start.state.length >= 43);
    assert.equal(start.manifest.redirect_url, `http://127.0.0.1:${String(start.port)}/callback`);
    assert.deepEqual(start.manifest.hook_attributes, {
      url: "https://example.invalid/webhooks/github",
      active: false,
    });
    const secondPage = await openStartPage(running);
    assert.notEqual(
      /'nonce-([^']+)'/u.exec(String(secondPage.page.headers["content-security-policy"]))?.[1],
      nonce,
    );

    const code = "temporary_code-123";
    const callback = await send(start.port, `/callback?code=${code}&state=${start.state}`);
    assert.equal(callback.status, 200);
    assert.match(callback.body, /GitHub App created/u);
    assert.equal(callback.body.includes(code), false);
    assert.equal(callback.body.includes(start.state), false);
    assert.equal(callback.headers["referrer-policy"], "no-referrer");
    assert.equal(await running.exit, 0);

    assert.equal(github.calls.length, 1);
    const [call] = github.calls;
    assert.equal(call?.url, `https://api.github.com/app-manifests/${code}/conversions`);
    assert.equal(call?.init?.method, "POST");
    assert.equal(call?.init?.redirect, "error");
    assert.equal(call?.init?.body, undefined);
    assert.ok(call?.init?.signal instanceof AbortSignal);
    assert.deepEqual(call?.init?.headers, {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": `grom/${GROM_VERSION}`,
    });

    const resolved = resolve(directory);
    const pemPath = join(resolved, "secrets", "github-app.pem");
    const secretPath = join(resolved, "secrets", "github-webhook-secret");
    const envPath = join(resolved, ".env");
    assert.equal(readFileSync(pemPath, "utf8"), rsaPem.endsWith("\n") ? rsaPem : `${rsaPem}\n`);
    assert.equal(readFileSync(secretPath, "utf8"), `${issuedWebhookSecret}\n`);
    for (const path of [pemPath, secretPath, envPath]) assert.equal(modeOf(path), 0o600, path);
    const template = readFileSync(join(resolved, ".env.example"), "utf8");
    assert.equal(
      readFileSync(envPath, "utf8"),
      template.replace(/^GROM_GITHUB_APP_ID=$/mu, "GROM_GITHUB_APP_ID=4242"),
    );
    assert.match(template, /^GROM_GITHUB_APP_PRIVATE_KEY_PATH=\/run\/secrets\/github-app\.pem$/mu);

    assert.equal(running.stdout.length, 1);
    const output = running.stdout.join("");
    assert.ok(output.endsWith("\n"));
    const result = JSON.parse(output) as Record<string, unknown>;
    assert.equal(result.directory, resolved);
    assert.equal(result.appId, "4242");
    assert.equal(result.slug, "grom-reviewer");
    assert.equal(result.htmlUrl, "https://github.com/apps/grom-reviewer");
    assert.equal(result.webhookConfigured, false);
    assert.deepEqual(result.secretFiles, [pemPath, secretPath]);
    assert.deepEqual(result.envFile, { path: envPath, created: true });
    const nextSteps = (result.nextSteps as string[]).join("\n");
    assert.match(nextSteps, /https:\/\/github\.com\/apps\/grom-reviewer\/installations\/new/u);
    assert.ok(
      nextSteps.includes(
        `grom discover-repos --directory ${resolved} --output ${resolved}/config/repositories.json --force`,
      ),
    );
    assert.match(nextSteps, /webhooks\/github/u);
    assert.match(nextSteps, /provider API key/u);
    assert.equal(nextSteps.includes("webhook secret to the contents"), false);

    const stderr = running.stderr.join("");
    assert.ok(stderr.includes(`http://127.0.0.1:${String(start.port)}${start.startPath}`));
    assert.match(stderr, /inactive placeholder webhook/u);
    assertNoSecrets(output, [code, start.state, start.startPath.slice("/start/".length)]);
    assertNoSecrets(stderr, [code, start.state]);
    assert.equal(running.signalsRegistered(), 0);
    await assertClosed(start.port);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an organization App with a webhook URL is configured end to end", async () => {
  const root = temporaryRoot();
  try {
    const github = fetchStub();
    const running = run(
      options(join(root, "instance"), {
        org: "onecraft-ai",
        webhookUrl: "https://grom.example.com/webhooks/github",
      }),
      { fetch: github.fetch },
    );
    const start = await openStartPage(running);
    assert.ok(
      start.action.startsWith("https://github.com/organizations/onecraft-ai/settings/apps/new?"),
    );
    assert.deepEqual(start.manifest.hook_attributes, {
      url: "https://grom.example.com/webhooks/github",
      active: true,
    });
    await send(start.port, `/callback?code=abc&state=${start.state}`);
    assert.equal(await running.exit, 0);
    const result = JSON.parse(running.stdout.join("")) as Record<string, unknown>;
    assert.equal(result.webhookConfigured, true);
    const nextSteps = (result.nextSteps as string[]).join("\n");
    assert.equal(nextSteps.includes("<your-host>"), false);
    assert.equal(running.stderr.join("").includes("placeholder"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("requests with a wrong host, method, path, or token are refused without ending the flow", async () => {
  const root = temporaryRoot();
  try {
    const github = fetchStub();
    const running = run(options(join(root, "instance")), { fetch: github.fetch });
    const start = await openStartPage(running);
    const { port, startPath } = start;
    assert.equal((await send(port, startPath, { host: `localhost:${String(port)}` })).status, 400);
    assert.equal((await send(port, startPath, { host: "evil.example.com" })).status, 400);
    assert.equal((await send(port, startPath, { method: "POST" })).status, 405);
    assert.equal((await send(port, "/callback", { method: "HEAD" })).status, 405);
    assert.equal((await send(port, "/start/wrong-token")).status, 404);
    assert.equal((await send(port, `${startPath}x`)).status, 404);
    assert.equal((await send(port, `${startPath}?x=1`)).status, 404);
    assert.equal((await send(port, "/")).status, 404);
    assert.equal((await send(port, "/start/../callback")).status, 404);
    const wrongToken = await send(port, "/start/wrong-token");
    assert.equal(wrongToken.body.includes("manifest"), false);
    assert.equal(github.calls.length, 0);
    running.signal("SIGINT");
    assert.equal(await running.exit, 1);
    assert.match(running.stderr.join(""), /Init failed: interrupted by SIGINT before GitHub/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("malformed or unknown callbacks are rejected without consuming the state", async () => {
  const root = temporaryRoot();
  try {
    const github = fetchStub();
    const running = run(options(join(root, "instance")), { fetch: github.fetch });
    const start = await openStartPage(running);
    const { port, state } = start;
    const rejected = [
      "/callback",
      `/callback?state=${state}`,
      "/callback?code=abc",
      `/callback?code=&state=${state}`,
      `/callback?code=abc&state=`,
      `/callback?code=abc&code=def&state=${state}`,
      `/callback?code=abc&state=${state}&state=${state}`,
      `/callback?code=a%20b&state=${state}`,
      `/callback?code=${"a".repeat(256)}&state=${state}`,
      "/callback?code=abc&state=unknown",
      `/callback?code=abc&state=${state}x`,
    ];
    for (const path of rejected) {
      const response = await send(port, path);
      assert.equal(response.status, 400, path);
    }
    assert.equal(github.calls.length, 0);
    const accepted = await send(port, `/callback?code=abc&state=${state}`);
    assert.equal(accepted.status, 200);
    assert.equal(await running.exit, 0);
    assert.equal(github.calls.length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("concurrent and reused callbacks exchange the code exactly once", async () => {
  const root = temporaryRoot();
  try {
    const gate = deferred();
    const github = fetchStub(async () => {
      await gate.promise;
      return new Response(JSON.stringify(conversionBody()), { status: 201 });
    });
    const running = run(options(join(root, "instance")), { fetch: github.fetch });
    const start = await openStartPage(running);
    const first = send(start.port, `/callback?code=first&state=${start.state}`);
    const second = send(start.port, `/callback?code=second&state=${start.state}`);
    assert.equal((await second).status, 400);
    const reused = await send(start.port, `/callback?code=third&state=${start.state}`);
    assert.equal(reused.status, 400);
    gate.release();
    assert.equal((await first).status, 200);
    assert.equal(await running.exit, 0);
    assert.equal(github.calls.length, 1);
    assert.ok(github.calls[0]?.url.includes("/first/"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("invalid conversion responses fail without writing credentials", async () => {
  const cases: readonly (readonly [string, () => Response])[] = [
    ["status 200", () => new Response(JSON.stringify(conversionBody()), { status: 200 })],
    ["status 422", () => new Response("{}", { status: 422 })],
    ["non-JSON", () => new Response("<html>", { status: 201 })],
    ["array", () => new Response("[]", { status: 201 })],
    ["zero id", () => Response.json(conversionBody({ id: 0 }), { status: 201 })],
    ["string id", () => Response.json(conversionBody({ id: "42" }), { status: 201 })],
    ["fractional id", () => Response.json(conversionBody({ id: 1.5 }), { status: 201 })],
    ["bad slug", () => Response.json(conversionBody({ slug: "Bad_Slug" }), { status: 201 })],
    ["empty slug", () => Response.json(conversionBody({ slug: "" }), { status: 201 })],
    ["garbage pem", () => Response.json(conversionBody({ pem: "garbage" }), { status: 201 })],
    ["EC pem", () => Response.json(conversionBody({ pem: ecPem }), { status: 201 })],
    ["missing pem", () => Response.json(conversionBody({ pem: undefined }), { status: 201 })],
    ["empty secret", () => Response.json(conversionBody({ webhook_secret: "" }), { status: 201 })],
    ["numeric secret", () => Response.json(conversionBody({ webhook_secret: 7 }), { status: 201 })],
  ];
  for (const [label, respond] of cases) {
    const root = temporaryRoot();
    try {
      const directory = join(root, "instance");
      const github = fetchStub(respond);
      const running = run(options(directory), { fetch: github.fetch });
      const start = await openStartPage(running);
      const callback = await send(start.port, `/callback?code=abc&state=${start.state}`);
      assert.equal(callback.status, 502, label);
      assert.match(callback.body, /failed/u, label);
      assert.equal(await running.exit, 1, label);
      assert.deepEqual(running.stdout, [], label);
      const stderr = running.stderr.join("");
      assert.equal(stderr.split("Init failed: ").length, 2, label);
      assert.match(stderr, /settings\/apps/u, label);
      assertNoSecrets(stderr, ["code=abc"]);
      for (const path of ["secrets/github-app.pem", "secrets/github-webhook-secret", ".env"]) {
        assert.equal(existsSync(join(directory, path)), false, `${label}: ${path}`);
      }
      await assertClosed(start.port);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("a failing conversion request reports neither the code nor the transport error", async () => {
  const root = temporaryRoot();
  try {
    const github = fetchStub(() => {
      throw new TypeError("fetch failed for https://api.github.com/app-manifests/abc/conversions");
    });
    const running = run(options(join(root, "instance")), { fetch: github.fetch });
    const start = await openStartPage(running);
    await send(start.port, `/callback?code=abc&state=${start.state}`);
    assert.equal(await running.exit, 1);
    const stderr = running.stderr.join("");
    assert.match(stderr, /Init failed: the GitHub manifest conversion request failed/u);
    assert.equal(stderr.includes("app-manifests/abc"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a null webhook secret is replaced by a locally generated one", async () => {
  const root = temporaryRoot();
  try {
    const directory = join(root, "instance");
    const github = fetchStub(() =>
      Response.json(
        conversionBody({ webhook_secret: null, html_url: "http://evil.example.com/app" }),
        { status: 201 },
      ),
    );
    const running = run(
      options(directory, { webhookUrl: "https://grom.example.com/webhooks/github" }),
      { fetch: github.fetch },
    );
    const start = await openStartPage(running);
    await send(start.port, `/callback?code=abc&state=${start.state}`);
    assert.equal(await running.exit, 0);
    const secretPath = join(resolve(directory), "secrets", "github-webhook-secret");
    const secret = readFileSync(secretPath, "utf8");
    assert.match(secret, /^[0-9a-f]{64}\n$/u);
    assert.equal(modeOf(secretPath), 0o600);
    const output = running.stdout.join("");
    const result = JSON.parse(output) as Record<string, unknown>;
    assert.equal(result.webhookConfigured, false);
    assert.equal(result.htmlUrl, "https://github.com/apps/grom-reviewer");
    assert.match(
      (result.nextSteps as string[]).join("\n"),
      new RegExp(`webhook secret to the contents of ${secretPath.replaceAll("/", "\\/")}`, "u"),
    );
    assertNoSecrets(output, [secret.trim()]);
    assertNoSecrets(running.stderr.join(""), [secret.trim()]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an existing .env is left untouched and the App ID becomes a next step", async () => {
  const root = temporaryRoot();
  try {
    const directory = join(root, "instance");
    mkdirSync(directory);
    const envPath = join(directory, ".env");
    writeFileSync(envPath, "OPENAI_API_KEY=keep\nGROM_GITHUB_APP_ID=\n", { mode: 0o600 });
    const running = run(options(directory), { fetch: fetchStub().fetch });
    const start = await openStartPage(running);
    await send(start.port, `/callback?code=abc&state=${start.state}`);
    assert.equal(await running.exit, 0);
    assert.equal(readFileSync(envPath, "utf8"), "OPENAI_API_KEY=keep\nGROM_GITHUB_APP_ID=\n");
    const result = JSON.parse(running.stdout.join("")) as Record<string, unknown>;
    assert.deepEqual(result.envFile, { path: resolve(envPath), created: false });
    assert.ok(
      (result.nextSteps as string[]).includes(
        `Set GROM_GITHUB_APP_ID=4242 in ${resolve(envPath)}.`,
      ),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test(".env is built from a preserved operator template", async () => {
  const root = temporaryRoot();
  try {
    const directory = join(root, "instance");
    mkdirSync(directory);
    const template = "# operator template\r\nFOO=bar\r\nGROM_GITHUB_APP_ID=old\r\nBAZ=$qux\r\n";
    writeFileSync(join(directory, ".env.example"), template);
    const running = run(options(directory), { fetch: fetchStub().fetch });
    const start = await openStartPage(running);
    await send(start.port, `/callback?code=abc&state=${start.state}`);
    assert.equal(await running.exit, 0);
    assert.equal(
      readFileSync(join(directory, ".env"), "utf8"),
      "# operator template\r\nFOO=bar\r\nGROM_GITHUB_APP_ID=4242\r\nBAZ=$qux\r\n",
    );

    const second = join(root, "second");
    mkdirSync(second);
    writeFileSync(join(second, ".env.example"), "FOO=bar");
    const appended = run(options(second), { fetch: fetchStub().fetch });
    const appendedStart = await openStartPage(appended);
    await send(appendedStart.port, `/callback?code=abc&state=${appendedStart.state}`);
    assert.equal(await appended.exit, 0);
    assert.equal(readFileSync(join(second, ".env"), "utf8"), "FOO=bar\nGROM_GITHUB_APP_ID=4242\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("pre-flight refusals happen before any listener or URL", async () => {
  const setups: readonly (readonly [string, (directory: string, root: string) => void, RegExp])[] =
    [
      [
        "symlinked directory",
        (directory, root) => {
          mkdirSync(join(root, "target"));
          symlinkSync(join(root, "target"), directory);
        },
        /is a symbolic link/u,
      ],
      [
        "symlinked secrets",
        (directory, root) => {
          mkdirSync(directory);
          mkdirSync(join(root, "elsewhere"));
          symlinkSync(join(root, "elsewhere"), join(directory, "secrets"));
        },
        /secrets is a symbolic link/u,
      ],
      [
        "symlinked config",
        (directory, root) => {
          mkdirSync(directory);
          mkdirSync(join(root, "elsewhere"));
          symlinkSync(join(root, "elsewhere"), join(directory, "config"));
        },
        /config is a symbolic link/u,
      ],
      [
        "symlinked .env",
        (directory, root) => {
          mkdirSync(directory);
          writeFileSync(join(root, "real-env"), "X=1\n");
          symlinkSync(join(root, "real-env"), join(directory, ".env"));
        },
        /\.env exists but is not a regular file/u,
      ],
      [
        ".env directory",
        (directory) => mkdirSync(join(directory, ".env"), { recursive: true }),
        /\.env exists but is not a regular file/u,
      ],
      [
        "symlinked .env.example",
        (directory, root) => {
          mkdirSync(directory);
          writeFileSync(join(root, "template"), "X=1\n");
          symlinkSync(join(root, "template"), join(directory, ".env.example"));
        },
        /\.env\.example is a symbolic link/u,
      ],
      [
        "existing pem",
        (directory) => {
          mkdirSync(join(directory, "secrets"), { recursive: true });
          writeFileSync(join(directory, "secrets", "github-app.pem"), "old\n");
        },
        /github-app\.pem already exists; existing GitHub App credentials are never overwritten/u,
      ],
      [
        "existing secret directory",
        (directory) =>
          mkdirSync(join(directory, "secrets", "github-webhook-secret"), { recursive: true }),
        /github-webhook-secret already exists; existing GitHub App credentials are never overwritten/u,
      ],
      [
        "dangling secret symlink",
        (directory, root) => {
          mkdirSync(join(directory, "secrets"), { recursive: true });
          symlinkSync(join(root, "missing"), join(directory, "secrets", "github-webhook-secret"));
        },
        /github-webhook-secret already exists/u,
      ],
      [
        "invalid host state path",
        () => undefined,
        /--host-state-path must be an absolute POSIX path/u,
      ],
    ];
  for (const [label, setup, message] of setups) {
    const root = temporaryRoot();
    try {
      const directory = join(root, "instance");
      setup(directory, root);
      const github = fetchStub();
      const running = run(
        options(
          directory,
          label === "invalid host state path" ? { hostStatePath: "relative/path" } : {},
        ),
        { fetch: github.fetch },
      );
      assert.equal(await running.exit, 1, label);
      const stderr = running.stderr.join("");
      assert.match(stderr, /^Init failed: /u, label);
      assert.match(stderr, message, label);
      assert.equal(stderr.split("\n").length, 2, label);
      assert.equal(stderr.includes("http://"), false, label);
      assert.equal(running.openCalls(), 0, label);
      assert.equal(running.signalsRegistered(), 0, label);
      assert.deepEqual(running.stdout, [], label);
      assert.equal(github.calls.length, 0, label);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("a failing webhook secret write removes the new private key", async () => {
  const root = temporaryRoot();
  try {
    const directory = join(root, "instance");
    const running = run(options(directory), { fetch: fetchStub().fetch });
    const start = await openStartPage(running);
    const secretPath = join(directory, "secrets", "github-webhook-secret");
    writeFileSync(secretPath, "raced\n");
    await send(start.port, `/callback?code=abc&state=${start.state}`);
    assert.equal(await running.exit, 1);
    assert.equal(existsSync(join(directory, "secrets", "github-app.pem")), false);
    assert.equal(readFileSync(secretPath, "utf8"), "raced\n");
    assert.equal(existsSync(join(directory, ".env")), false);
    const stderr = running.stderr.join("");
    assert.match(
      stderr,
      /Init failed: GitHub App grom-reviewer \(ID 4242\) now exists on GitHub at https:\/\/github\.com\/apps\/grom-reviewer, but its credentials were not saved/u,
    );
    assert.match(stderr, /Delete that App, or generate a new private key and webhook secret/u);
    assertNoSecrets(stderr);
    assert.deepEqual(running.stdout, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a failing private key write keeps the existing file and reports the orphaned App", async () => {
  const root = temporaryRoot();
  try {
    const directory = join(root, "instance");
    const running = run(options(directory), { fetch: fetchStub().fetch });
    const start = await openStartPage(running);
    const pemPath = join(directory, "secrets", "github-app.pem");
    writeFileSync(pemPath, "raced\n");
    await send(start.port, `/callback?code=abc&state=${start.state}`);
    assert.equal(await running.exit, 1);
    assert.equal(readFileSync(pemPath, "utf8"), "raced\n");
    assert.equal(existsSync(join(directory, "secrets", "github-webhook-secret")), false);
    assert.match(running.stderr.join(""), /now exists on GitHub/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a write that fails midway removes every file this run created", async () => {
  for (const failing of ["github-app.pem", "github-webhook-secret"]) {
    const root = temporaryRoot();
    try {
      const directory = join(root, "instance");
      const running = run(options(directory), {
        fetch: fetchStub().fetch,
        openFile: failingWrites((path) => path.endsWith(failing)),
      });
      const start = await openStartPage(running);
      const callback = await send(start.port, `/callback?code=abc&state=${start.state}`);
      assert.equal(callback.status, 502, failing);
      assert.equal(await running.exit, 1, failing);
      assert.deepEqual(readdirSync(join(directory, "secrets")), [], failing);
      assert.equal(existsSync(join(directory, ".env")), false, failing);
      const stderr = running.stderr.join("");
      assert.match(
        stderr,
        /now exists on GitHub at .*, but its credentials were not saved \(ENOSPC: no space left/u,
        failing,
      );
      assert.equal(stderr.includes("could not be removed"), false, failing);
      assertNoSecrets(stderr);
      assert.deepEqual(running.stdout, [], failing);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("a failed .env write removes the partial file and keeps the saved secrets", async () => {
  const root = temporaryRoot();
  try {
    const directory = join(root, "instance");
    const running = run(options(directory), {
      fetch: fetchStub().fetch,
      openFile: failingWrites((path) => path.endsWith(".env")),
    });
    const start = await openStartPage(running);
    await send(start.port, `/callback?code=abc&state=${start.state}`);
    assert.equal(await running.exit, 1);
    assert.equal(existsSync(join(directory, ".env")), false);
    assert.deepEqual(readdirSync(join(directory, "secrets")).sort(), [
      "github-app.pem",
      "github-webhook-secret",
    ]);
    const stderr = running.stderr.join("");
    assert.match(stderr, /\.env could not be written \(ENOSPC.*set GROM_GITHUB_APP_ID=4242/u);
    assert.equal(stderr.includes("could not be removed"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a partial file that cannot be removed is named in the failure", async (context) => {
  if (process.getuid?.() === 0) {
    context.skip("root ignores directory permissions");
    return;
  }
  const root = temporaryRoot();
  const directory = join(root, "instance");
  const secrets = join(directory, "secrets");
  try {
    const running = run(options(directory), {
      fetch: fetchStub().fetch,
      openFile: failingWrites(
        (path) => path.endsWith("github-webhook-secret"),
        () => chmodSync(secrets, 0o500),
      ),
    });
    const start = await openStartPage(running);
    await send(start.port, `/callback?code=abc&state=${start.state}`);
    assert.equal(await running.exit, 1);
    chmodSync(secrets, 0o700);
    const pemPath = join(resolve(secrets), "github-app.pem");
    const secretPath = join(resolve(secrets), "github-webhook-secret");
    assert.equal(readFileSync(secretPath, "utf8"), "partial");
    assert.equal(existsSync(pemPath), true);
    const stderr = running.stderr.join("");
    assert.match(stderr, /its credentials were not saved \(ENOSPC: no space left/u);
    assert.ok(
      stderr.includes(
        `Partial ${pemPath} and ${secretPath} could not be removed; delete them manually.`,
      ),
      stderr,
    );
    assertNoSecrets(stderr);
  } finally {
    if (existsSync(secrets)) chmodSync(secrets, 0o700);
    rmSync(root, { recursive: true, force: true });
  }
});

test("directories swapped for symlinks after pre-flight are refused at write time", async () => {
  const root = temporaryRoot();
  try {
    // The secrets directory is replaced while the browser flow is in progress.
    const directory = join(root, "instance");
    const elsewhere = join(root, "elsewhere");
    mkdirSync(elsewhere);
    const running = run(options(directory), { fetch: fetchStub().fetch });
    const start = await openStartPage(running);
    renameSync(join(directory, "secrets"), join(root, "moved-secrets"));
    symlinkSync(elsewhere, join(directory, "secrets"));
    const callback = await send(start.port, `/callback?code=abc&state=${start.state}`);
    assert.equal(callback.status, 502);
    assert.equal(await running.exit, 1);
    assert.deepEqual(readdirSync(elsewhere), []);
    assert.deepEqual(readdirSync(join(root, "moved-secrets")), []);
    assert.equal(existsSync(join(directory, ".env")), false);
    assert.match(
      running.stderr.join(""),
      /its credentials were not saved \(.*secrets is not a real directory\)/u,
    );

    // The instance directory itself is replaced: neither the secrets nor .env follow the link.
    const second = join(root, "second");
    const moved = join(root, "moved-second");
    const decoy = join(root, "decoy");
    mkdirSync(join(decoy, "secrets"), { recursive: true });
    const again = run(options(second), { fetch: fetchStub().fetch });
    const againStart = await openStartPage(again);
    renameSync(second, moved);
    symlinkSync(decoy, second);
    await send(againStart.port, `/callback?code=abc&state=${againStart.state}`);
    assert.equal(await again.exit, 1);
    assert.deepEqual(readdirSync(join(decoy, "secrets")), []);
    assert.deepEqual(readdirSync(decoy), ["secrets"]);
    assert.deepEqual(readdirSync(join(moved, "secrets")), []);
    assert.match(again.stderr.join(""), /its credentials were not saved \(.*second is not a real/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an unwritable .env after saved secrets asks for the App ID manually", async (context) => {
  if (process.getuid?.() === 0) {
    context.skip("root ignores directory permissions");
    return;
  }
  const root = temporaryRoot();
  const directory = join(root, "instance");
  try {
    const running = run(options(directory), { fetch: fetchStub().fetch });
    const start = await openStartPage(running);
    chmodSync(directory, 0o500);
    await send(start.port, `/callback?code=abc&state=${start.state}`);
    assert.equal(await running.exit, 1);
    chmodSync(directory, 0o700);
    assert.equal(existsSync(join(directory, "secrets", "github-app.pem")), true);
    assert.equal(existsSync(join(directory, ".env")), false);
    assert.match(
      running.stderr.join(""),
      /credentials were saved in .*, but .*\.env could not be written .*set GROM_GITHUB_APP_ID=4242/u,
    );
  } finally {
    if (existsSync(directory)) chmodSync(directory, 0o700);
    rmSync(root, { recursive: true, force: true });
  }
});

test("the flow times out and closes the listener", async () => {
  const root = temporaryRoot();
  try {
    const running = run(options(join(root, "instance"), { timeoutMs: 150 }), {
      fetch: fetchStub().fetch,
    });
    const port = Number(new URL(await running.startUrl).port);
    assert.equal(await running.exit, 1);
    assert.match(running.stderr.join(""), /Init failed: timed out after 150 ms before GitHub/u);
    assert.deepEqual(running.stdout, []);
    assert.equal(running.signalsRegistered(), 0);
    await assertClosed(port);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a signal during the exchange aborts it and closes the listener", async () => {
  const root = temporaryRoot();
  try {
    const directory = join(root, "instance");
    let aborted = false;
    let called = false;
    const fetch = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> =>
      new Promise<Response>((_resolve, reject) => {
        called = true;
        init?.signal?.addEventListener("abort", () => {
          aborted = true;
          reject(new Error("aborted"));
        });
      });
    const running = run(options(directory), { fetch });
    const start = await openStartPage(running);
    const callback = send(start.port, `/callback?code=abc&state=${start.state}`).catch(
      (error: unknown) => error,
    );
    while (!called) await new Promise((resolveTick) => setTimeout(resolveTick, 5));
    running.signal("SIGTERM");
    assert.equal(await running.exit, 1);
    await callback;
    assert.equal(aborted, true);
    assert.match(
      running.stderr.join(""),
      /Init failed: interrupted by SIGTERM while saving the GitHub App credentials; check https:\/\/github\.com\/settings\/apps/u,
    );
    assert.equal(running.signalsRegistered(), 0);
    assert.equal(existsSync(join(directory, "secrets", "github-app.pem")), false);
    await assertClosed(start.port);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("--public-port changes the redirect, the printed URL, and the accepted Host", async () => {
  const port = await freePort();
  const publicPort = port === 65_535 ? 65_534 : port + 1;
  const root = temporaryRoot();
  try {
    const running = run(options(join(root, "instance"), { port, publicPort }), {
      fetch: fetchStub().fetch,
    });
    const startUrl = new URL(await running.startUrl);
    assert.equal(startUrl.host, `127.0.0.1:${String(publicPort)}`);
    assert.ok(running.stderr.join("").includes(startUrl.href));
    assert.equal((await send(port, startUrl.pathname)).status, 400);
    const publicHost = `127.0.0.1:${String(publicPort)}`;
    const start = await openStartPage(running, port, publicHost);
    assert.equal(start.manifest.redirect_url, `http://${publicHost}/callback`);
    const callback = await send(port, `/callback?code=abc&state=${start.state}`, {
      host: publicHost,
    });
    assert.equal(callback.status, 200);
    assert.equal(await running.exit, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("--public-port 80 uses the origin a browser sends, without the default port", async () => {
  const port = await freePort();
  const root = temporaryRoot();
  try {
    const running = run(options(join(root, "instance"), { port, publicPort: 80 }), {
      fetch: fetchStub().fetch,
    });
    const printed = await running.startUrl;
    assert.ok(printed.startsWith("http://127.0.0.1/start/"), printed);
    assert.ok(running.stderr.join("").includes(printed));
    const startPath = new URL(printed).pathname;
    assert.equal((await send(port, startPath)).status, 400);
    const start = await openStartPage(running, port, "127.0.0.1");
    assert.equal(start.manifest.redirect_url, "http://127.0.0.1/callback");
    const callback = await send(port, `/callback?code=abc&state=${start.state}`, {
      host: "127.0.0.1",
    });
    assert.equal(callback.status, 200);
    assert.equal(await running.exit, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a late callback near --timeout-ms finishes the conversion instead of stranding the App", async () => {
  const root = temporaryRoot();
  try {
    const directory = join(root, "instance");
    const fetch: typeof globalThis.fetch = async (_url, init) => {
      await new Promise<void>((resolveDelay, rejectDelay) => {
        const delay = setTimeout(resolveDelay, 90);
        init?.signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(delay);
            rejectDelay(new Error("aborted"));
          },
          { once: true },
        );
      });
      return new Response(JSON.stringify(conversionBody()), {
        status: 201,
        headers: { "content-type": "application/json" },
      });
    };
    const running = run(options(directory, { timeoutMs: 120 }), { fetch });
    const start = await openStartPage(running);
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 70));
    const callback = await send(start.port, `/callback?code=late&state=${start.state}`);
    assert.equal(callback.status, 200);
    assert.equal(await running.exit, 0);
    assert.equal(existsSync(join(directory, "secrets", "github-app.pem")), true);
    assert.equal(existsSync(join(directory, "secrets", "github-webhook-secret")), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
