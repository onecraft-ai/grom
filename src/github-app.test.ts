import assert from "node:assert/strict";
import { generateKeyPairSync, type KeyObject, verify } from "node:crypto";
import test from "node:test";
import {
  createGitHubAppJwt,
  GitHubInstallationTokenProvider,
  loadGitHubAppPrivateKey,
  maxGitHubTokenRepositoryIds,
  RepositoryScopedGitHubInstallationTokenProvider,
} from "./github-app.js";

function pkcs8Pem(privateKey: KeyObject): string {
  return String(privateKey.export({ type: "pkcs8", format: "pem" }));
}

test("GitHub App private key loading rejects non-RSA keys", () => {
  const ec = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey;
  const ed25519 = generateKeyPairSync("ed25519").privateKey;
  assert.throws(
    () => loadGitHubAppPrivateKey(pkcs8Pem(ec)),
    /^Error: GitHub App private key must be an RSA key, found ec$/u,
  );
  assert.throws(
    () => loadGitHubAppPrivateKey(pkcs8Pem(ed25519)),
    /^Error: GitHub App private key must be an RSA key, found ed25519$/u,
  );
});

test("GitHub App private key loading rejects RSA keys shorter than 2048 bits", () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 1024 });
  assert.throws(
    () => loadGitHubAppPrivateKey(pkcs8Pem(privateKey)),
    /^Error: GitHub App private key must be at least 2048 bits, found 1024 bits$/u,
  );
});

test("GitHub App private key loading rejects malformed PEM without echoing it", () => {
  assert.throws(
    () => loadGitHubAppPrivateKey("-----BEGIN PRIVATE KEY-----\nnot-a-key\n"),
    /^Error: GitHub App private key is not a valid PEM private key$/u,
  );
});

test("GitHub App private key loading accepts RSA keys of at least 2048 bits", () => {
  for (const modulusLength of [2048, 3072]) {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength });
    const loaded = loadGitHubAppPrivateKey(pkcs8Pem(privateKey));
    assert.equal(loaded.asymmetricKeyType, "rsa");
    assert.equal(loaded.asymmetricKeyDetails?.modulusLength, modulusLength);
    // PKCS#1 is the format GitHub downloads App keys in.
    const pkcs1 = String(privateKey.export({ type: "pkcs1", format: "pem" }));
    assert.equal(loadGitHubAppPrivateKey(pkcs1).asymmetricKeyType, "rsa");
  }
});

function decodeSegment(value: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as Record<string, unknown>;
}

test("GitHub App JWT is short-lived, RS256-signed, and bound to the configured App", () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const nowMs = Date.UTC(2026, 7, 1, 12, 0, 0);
  const jwt = createGitHubAppJwt({ appId: "4000001", privateKey, nowMs });
  const segments = jwt.split(".");
  assert.equal(segments.length, 3);
  const [encodedHeader = "", encodedPayload = "", signature = ""] = segments;
  assert.deepEqual(decodeSegment(encodedHeader), { alg: "RS256", typ: "JWT" });
  assert.deepEqual(decodeSegment(encodedPayload), {
    iat: Math.floor(nowMs / 1000) - 60,
    exp: Math.floor(nowMs / 1000) + 540,
    iss: "4000001",
  });
  assert.equal(
    verify(
      "RSA-SHA256",
      Buffer.from(`${encodedHeader}.${encodedPayload}`),
      publicKey,
      Buffer.from(signature, "base64url"),
    ),
    true,
  );
});

test("installation token is fetched once and reused before its refresh boundary", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const nowMs = Date.UTC(2026, 7, 1, 12, 0, 0);
  const calls: Array<{ url: string; authorization: string }> = [];
  const provider = new GitHubInstallationTokenProvider({
    appId: "4000001",
    installationId: "100000001",
    privateKey,
    nowMs: () => nowMs,
    fetch: async (input, init) => {
      const headers = new Headers(init?.headers);
      calls.push({
        url: String(input),
        authorization: headers.get("authorization") ?? "",
      });
      return new Response(
        JSON.stringify({
          token: "installation-token",
          expires_at: new Date(nowMs + 60 * 60_000).toISOString(),
          permissions: { issues: "write", organization_projects: "write" },
        }),
        { status: 201, headers: { "content-type": "application/json" } },
      );
    },
  });

  assert.deepEqual((await provider.getToken()).permissions, {
    issues: "write",
    organization_projects: "write",
  });
  assert.equal((await provider.getToken()).token, "installation-token");
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, "https://api.github.com/app/installations/100000001/access_tokens");
  assert.match(calls[0]?.authorization ?? "", /^Bearer [^.]+\.[^.]+\.[^.]+$/);
});

test("installation authentication fails closed on a rejected or malformed response", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const common = {
    appId: "4000001",
    installationId: "100000001",
    privateKey,
    nowMs: () => Date.UTC(2026, 7, 1, 12, 0, 0),
  } as const;
  const rejected = new GitHubInstallationTokenProvider({
    ...common,
    fetch: async () => new Response("denied", { status: 401 }),
  });
  await assert.rejects(rejected.getToken(), /GitHub installation authentication failed: 401/);

  const malformed = new GitHubInstallationTokenProvider({
    ...common,
    fetch: async () => new Response(JSON.stringify({ token: "", expires_at: "invalid" })),
  });
  await assert.rejects(malformed.getToken(), /invalid installation token response/);
});

test("installation token can be downscoped to exact repositories and permissions", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const nowMs = Date.UTC(2026, 7, 1, 12, 0, 0);
  let requestBody: unknown;
  const provider = new GitHubInstallationTokenProvider({
    appId: "4000001",
    installationId: "100000001",
    privateKey,
    repositoryIds: ["200000001"],
    permissions: {
      metadata: "read",
      contents: "read",
      issues: "write",
      pull_requests: "write",
      checks: "write",
    },
    nowMs: () => nowMs,
    fetch: async (_input, init) => {
      requestBody = JSON.parse(String(init?.body));
      return new Response(
        JSON.stringify({
          token: "scoped-token",
          expires_at: new Date(nowMs + 60 * 60_000).toISOString(),
          permissions: { contents: "read" },
        }),
        { status: 201 },
      );
    },
  });
  await provider.getToken();
  assert.deepEqual(requestBody, {
    repository_ids: [200000001],
    permissions: {
      metadata: "read",
      contents: "read",
      issues: "write",
      pull_requests: "write",
      checks: "write",
    },
  });
});

test("GitHubInstallationTokenProvider rejects more than 500 repositoryIds", () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const tooMany = Array.from({ length: maxGitHubTokenRepositoryIds + 1 }, (_, i) => String(i + 1));
  assert.throws(
    () =>
      new GitHubInstallationTokenProvider({
        appId: "4000001",
        installationId: "100000001",
        privateKey,
        repositoryIds: tooMany,
      }),
    /cannot exceed 500/,
  );
});

test("RepositoryScopedGitHubInstallationTokenProvider issues cached per-repository tokens for >500 repositories", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const nowMs = Date.UTC(2026, 7, 1, 12, 0, 0);
  const repositoryIds = Array.from({ length: 505 }, (_, i) => String(1000 + i));
  const requests: Array<{ repository_ids: number[] }> = [];
  const provider = new RepositoryScopedGitHubInstallationTokenProvider({
    appId: "4000001",
    installationId: "100000001",
    privateKey,
    repositoryIds,
    permissions: { metadata: "read", contents: "read" },
    nowMs: () => nowMs,
    fetch: async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { repository_ids: number[] };
      requests.push(body);
      return new Response(
        JSON.stringify({
          token: `token-${String(body.repository_ids[0])}`,
          expires_at: new Date(nowMs + 60 * 60_000).toISOString(),
          permissions: { metadata: "read", contents: "read" },
        }),
        { status: 201 },
      );
    },
  });

  const first = await provider.getToken();
  assert.equal(first.token, "token-1000");
  const last = await provider.getToken("1504");
  assert.equal(last.token, "token-1504");
  const cachedLast = await provider.getToken("1504");
  assert.equal(cachedLast.token, "token-1504");
  assert.equal(requests.length, 2);
  for (const request of requests) {
    assert.ok(request.repository_ids.length <= maxGitHubTokenRepositoryIds);
    assert.equal(request.repository_ids.length, 1);
  }
  await assert.rejects(provider.getToken("9999"), /not in the token scope/);
});
