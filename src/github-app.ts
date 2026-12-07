import { createPrivateKey, type KeyLike, type KeyObject, sign } from "node:crypto";
import { GROM_VERSION } from "./version.js";

interface CreateGitHubAppJwtInput {
  readonly appId: string;
  readonly privateKey: KeyLike;
  readonly nowMs: number;
}

interface GitHubInstallationToken {
  readonly token: string;
  readonly expiresAtMs: number;
  readonly permissions: Readonly<Record<string, string>>;
}

interface GitHubInstallationTokenProviderOptions {
  readonly appId: string;
  readonly installationId: string;
  readonly privateKey: KeyLike;
  readonly nowMs?: () => number;
  readonly fetch?: typeof globalThis.fetch;
  readonly repositoryIds?: readonly string[];
  readonly permissions?: Readonly<Record<string, "read" | "write">>;
}

interface GitHubAppIdentity {
  readonly id: string;
  readonly slug: string;
}

// GitHub signs App JWTs only with RS256 and generates 2048-bit App keys; refusing anything else
// at load time turns a later opaque authentication failure into a startup diagnostic.
const minimumGitHubAppKeyBits = 2048;

export function loadGitHubAppPrivateKey(pem: string): KeyObject {
  let key: KeyObject;
  try {
    key = createPrivateKey(pem);
  } catch (cause) {
    throw new Error("GitHub App private key is not a valid PEM private key", { cause });
  }
  const keyType = key.asymmetricKeyType ?? "an unknown key type";
  if (keyType !== "rsa") {
    throw new Error(`GitHub App private key must be an RSA key, found ${keyType}`);
  }
  const modulusLength = key.asymmetricKeyDetails?.modulusLength;
  if (modulusLength === undefined || modulusLength < minimumGitHubAppKeyBits) {
    const minimum = String(minimumGitHubAppKeyBits);
    const found = modulusLength === undefined ? "an unknown size" : `${String(modulusLength)} bits`;
    throw new Error(`GitHub App private key must be at least ${minimum} bits, found ${found}`);
  }
  return key;
}

function encode(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

export function createGitHubAppJwt(input: CreateGitHubAppJwtInput): string {
  const nowSeconds = Math.floor(input.nowMs / 1000);
  const header = encode({ alg: "RS256", typ: "JWT" });
  const payload = encode({
    iat: nowSeconds - 60,
    exp: nowSeconds + 9 * 60,
    iss: input.appId,
  });
  const unsigned = `${header}.${payload}`;
  const signature = sign("RSA-SHA256", Buffer.from(unsigned), input.privateKey).toString(
    "base64url",
  );
  return `${unsigned}.${signature}`;
}

export async function observeGitHubAppIdentity(
  input: CreateGitHubAppJwtInput & { readonly fetch?: typeof globalThis.fetch },
): Promise<GitHubAppIdentity> {
  const response = await (input.fetch ?? globalThis.fetch)("https://api.github.com/app", {
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${createGitHubAppJwt(input)}`,
      "user-agent": `grom/${GROM_VERSION}`,
      "x-github-api-version": "2022-11-28",
    },
  });
  if (!response.ok) throw new Error(`GitHub App authentication failed: ${response.status}`);
  const value: unknown = await response.json();
  if (value === null || Array.isArray(value) || typeof value !== "object") {
    throw new Error("GitHub returned an invalid App identity");
  }
  const id = Reflect.get(value, "id");
  const slug = Reflect.get(value, "slug");
  if (
    !(
      (typeof id === "number" && Number.isSafeInteger(id) && id > 0) ||
      (typeof id === "string" && /^[1-9][0-9]*$/.test(id))
    ) ||
    String(id) !== input.appId ||
    typeof slug !== "string" ||
    !/^[a-z0-9][a-z0-9-]*$/.test(slug)
  ) {
    throw new Error("GitHub returned an invalid App identity");
  }
  return { id: String(id), slug };
}

function parseInstallationToken(value: unknown, nowMs: number): GitHubInstallationToken {
  if (value === null || Array.isArray(value) || typeof value !== "object") {
    throw new Error("GitHub returned an invalid installation token response");
  }
  const token = Reflect.get(value, "token");
  const expiresAt = Reflect.get(value, "expires_at");
  const rawPermissions = Reflect.get(value, "permissions");
  const expiresAtMs = typeof expiresAt === "string" ? Date.parse(expiresAt) : Number.NaN;
  if (
    typeof token !== "string" ||
    token.length === 0 ||
    !Number.isFinite(expiresAtMs) ||
    expiresAtMs <= nowMs + 60_000
  ) {
    throw new Error("GitHub returned an invalid installation token response");
  }
  if (
    rawPermissions !== undefined &&
    (rawPermissions === null || Array.isArray(rawPermissions) || typeof rawPermissions !== "object")
  ) {
    throw new Error("GitHub returned an invalid installation token response");
  }
  const permissions: [string, string][] = [];
  for (const [name, level] of Object.entries(rawPermissions ?? {})) {
    if (typeof level !== "string" || !["read", "write"].includes(level)) {
      throw new Error("GitHub returned an invalid installation token response");
    }
    permissions.push([name, level]);
  }
  return { token, expiresAtMs, permissions: Object.freeze(Object.fromEntries(permissions)) };
}

export class GitHubInstallationTokenProvider {
  readonly #appId: string;
  readonly #installationId: string;
  readonly #privateKey: KeyLike;
  readonly #nowMs: () => number;
  readonly #fetch: typeof globalThis.fetch;
  readonly #requestBody: Readonly<Record<string, unknown>> | undefined;
  #cached: GitHubInstallationToken | undefined;

  constructor(options: GitHubInstallationTokenProviderOptions) {
    this.#appId = options.appId;
    this.#installationId = options.installationId;
    this.#privateKey = options.privateKey;
    this.#nowMs = options.nowMs ?? Date.now;
    this.#fetch = options.fetch ?? globalThis.fetch;
    const repositoryIds = options.repositoryIds?.map((id) => {
      if (!/^[1-9][0-9]*$/.test(id)) throw new Error("invalid GitHub token repository ID");
      const value = Number(id);
      if (!Number.isSafeInteger(value)) throw new Error("GitHub token repository ID is unsafe");
      return value;
    });
    if (repositoryIds !== undefined && new Set(repositoryIds).size !== repositoryIds.length) {
      throw new Error("duplicate GitHub token repository ID");
    }
    const permissions = options.permissions === undefined ? undefined : { ...options.permissions };
    if (
      permissions !== undefined &&
      Object.entries(permissions).some(
        ([name, level]) =>
          !/^[a-z][a-z0-9_]{0,63}$/.test(name) || !["read", "write"].includes(level),
      )
    ) {
      throw new Error("invalid GitHub token permission scope");
    }
    this.#requestBody =
      repositoryIds === undefined && permissions === undefined
        ? undefined
        : Object.freeze({
            ...(repositoryIds === undefined ? {} : { repository_ids: repositoryIds }),
            ...(permissions === undefined ? {} : { permissions }),
          });
  }

  async getToken(): Promise<GitHubInstallationToken> {
    const nowMs = this.#nowMs();
    if (this.#cached !== undefined && this.#cached.expiresAtMs > nowMs + 60_000) {
      return this.#cached;
    }
    const appJwt = createGitHubAppJwt({
      appId: this.#appId,
      privateKey: this.#privateKey,
      nowMs,
    });
    const response = await this.#fetch(
      `https://api.github.com/app/installations/${this.#installationId}/access_tokens`,
      {
        method: "POST",
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${appJwt}`,
          "user-agent": `grom/${GROM_VERSION}`,
          "x-github-api-version": "2022-11-28",
          ...(this.#requestBody === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(this.#requestBody === undefined ? {} : { body: JSON.stringify(this.#requestBody) }),
      },
    );
    if (!response.ok) {
      throw new Error(`GitHub installation authentication failed: ${response.status}`);
    }
    let value: unknown;
    try {
      value = await response.json();
    } catch (error) {
      throw new Error("GitHub returned an invalid installation token response", { cause: error });
    }
    this.#cached = parseInstallationToken(value, nowMs);
    return this.#cached;
  }
}
