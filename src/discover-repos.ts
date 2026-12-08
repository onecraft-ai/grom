import { createPrivateKey, type KeyObject, randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  rmSync,
  type Stats,
  statSync,
} from "node:fs";
import { open, rename } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { createGitHubAppJwt, GitHubInstallationTokenProvider } from "./github-app.js";
import { parseRepositoryRegistry } from "./repository-registry.js";
import { GROM_VERSION } from "./version.js";

export const discoverReposUsage = `Usage: grom discover-repos [--directory <path>] [--app-id <id>]
    [--private-key-path <path>] [--installation-id <id>] [--repo <owner/name>]...
    [--output <path> [--force]]
  grom discover-repos --help

Lists the repositories the GitHub App installation can access and prints a
config/repositories.json registry (version 1) to stdout. Only the App ID and the App private
key are used; the installation token is scoped to metadata: read. Only User and Organization
installations are supported.

Options:
  --directory <path>         Deployment directory created by grom init: reads
                             GROM_GITHUB_APP_ID and GROM_GITHUB_APP_PRIVATE_KEY_PATH from
                             <path>/.env (Compose syntax: quoted values, # comments) and
                             defaults the key to <path>/secrets/github-app.pem
                             (also used when .env names the Compose path
                             /run/secrets/github-app.pem and that path does not exist)
  --app-id <id>              GitHub App ID (default: GROM_GITHUB_APP_ID)
  --private-key-path <path>  Mode 0600 App private key (default:
                             GROM_GITHUB_APP_PRIVATE_KEY_PATH)
  --installation-id <id>     Installation to use; required when the App has several
  --repo <owner/name>        Keep only these repositories; repeatable and comma-separated
  --output <path>            Write the registry to a new mode 0600 file instead of stdout
  --force                    Atomically replace an existing --output regular file
  -h, --help                 Show this help

Exit codes: 0 registry produced, 1 technical failure, 2 usage error.
`;

export interface DiscoverReposOptions {
  readonly directory?: string;
  readonly appId?: string;
  readonly privateKeyPath?: string;
  readonly installationId?: string;
  readonly repositories: readonly string[];
  readonly output?: string;
  readonly force: boolean;
}

const valueFlags: Readonly<Record<string, keyof DiscoverReposOptions>> = {
  "--directory": "directory",
  "--app-id": "appId",
  "--private-key-path": "privateKeyPath",
  "--installation-id": "installationId",
  "--output": "output",
};
const decimalPattern = /^[1-9][0-9]*$/;
const fullNamePattern = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;

function lowerCase(value: string): string {
  return value.toLocaleLowerCase("en-US");
}

// Returns `null` for any usage error so the caller prints the usage and exits with code 2.
export function parseDiscoverReposArguments(
  values: readonly string[],
): DiscoverReposOptions | "help" | null {
  if (values.some((value) => value === "--help" || value === "-h")) return "help";
  const flags = new Map<keyof DiscoverReposOptions, string>();
  const repositories: string[] = [];
  const seenRepositories = new Set<string>();
  let force = false;
  for (let index = 0; index < values.length; index += 1) {
    const token = values[index] ?? "";
    if (!token.startsWith("-")) return null;
    if (token === "--force") {
      if (force) return null;
      force = true;
      continue;
    }
    const separator = token.indexOf("=");
    const name = separator === -1 ? token : token.slice(0, separator);
    let value: string | undefined;
    if (separator === -1) {
      index += 1;
      value = values[index];
      if (value?.startsWith("--")) return null;
    } else {
      value = token.slice(separator + 1);
    }
    if (!value) return null;
    if (name === "--repo") {
      for (const entry of value.split(",")) {
        if (!fullNamePattern.test(entry) || seenRepositories.has(lowerCase(entry))) return null;
        seenRepositories.add(lowerCase(entry));
        repositories.push(entry);
      }
      continue;
    }
    const key = valueFlags[name];
    if (key === undefined || flags.has(key)) return null;
    if ((key === "appId" || key === "installationId") && !decimalPattern.test(value)) return null;
    flags.set(key, value);
  }
  if (force && !flags.has("output")) return null;
  const optional = (
    key: "directory" | "appId" | "privateKeyPath" | "installationId" | "output",
  ) => {
    const value = flags.get(key);
    return value === undefined ? {} : { [key]: value };
  };
  return {
    ...optional("directory"),
    ...optional("appId"),
    ...optional("privateKeyPath"),
    ...optional("installationId"),
    repositories,
    ...optional("output"),
    force,
  };
}

export interface DiscoverReposIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

export interface DiscoverReposDependencies {
  readonly environment?: NodeJS.ProcessEnv;
  readonly fetch?: typeof globalThis.fetch;
  readonly nowMs?: () => number;
  readonly cwd?: string;
  /** Opens the --output file; defaults to `open` from `node:fs/promises`. */
  readonly openFile?: typeof open;
}

const defaultIo: DiscoverReposIo = {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
};

const apiOrigin = "https://api.github.com";
const requestTimeoutMs = 30_000;
const composePrivateKeyPath = "/run/secrets/github-app.pem";
const keyFileError = "GitHub App private key must be a mode 0600 regular file";

function errorCode(error: unknown): unknown {
  return error instanceof Error ? Reflect.get(error, "code") : undefined;
}

function lstatIfPresent(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    throw error;
  }
}

// lstat gives the clear refusal message; O_NOFOLLOW plus fstat closes the swap-after-check window.
function readRegularFile(path: string, refusal: string): { text: string; mode: number } {
  let descriptor: number;
  try {
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if (errorCode(error) === "ELOOP") throw new Error(refusal);
    throw error;
  }
  try {
    const metadata = fstatSync(descriptor);
    if (!metadata.isFile()) throw new Error(refusal);
    return { text: readFileSync(descriptor, "utf8"), mode: metadata.mode & 0o777 };
  } finally {
    closeSync(descriptor);
  }
}

const envKeys = ["GROM_GITHUB_APP_ID", "GROM_GITHUB_APP_PRIVATE_KEY_PATH"] as const;
type EnvKey = (typeof envKeys)[number];

const envEscapes: Readonly<Record<string, string>> = { n: "\n", r: "\r", t: "\t", "\\": "\\" };

// One value in Compose `.env` syntax: single- or double-quoted (a backslash escapes the quote, and
// double quotes also take \n, \r, \t, \\), or unquoted up to a whitespace-preceded `#` comment.
// Returns `undefined` for a quoted value that is unterminated or followed by anything but a comment.
function parseEnvValue(raw: string): string | undefined {
  const value = raw.trimStart();
  const quote = value[0];
  if (quote !== '"' && quote !== "'") {
    const comment = raw.search(/\s#/);
    return (comment === -1 ? raw : raw.slice(0, comment)).trim();
  }
  let text = "";
  for (let index = 1; index < value.length; index += 1) {
    const character = value[index] ?? "";
    if (character === quote) {
      return /^(?:\s+#.*|\s*)$/.test(value.slice(index + 1)) ? text : undefined;
    }
    const escaped: string | undefined = character === "\\" ? value[index + 1] : undefined;
    if (escaped === quote) {
      text += quote;
      index += 1;
    } else if (escaped !== undefined && quote === '"' && envEscapes[escaped] !== undefined) {
      text += envEscapes[escaped];
      index += 1;
    } else {
      text += character;
    }
  }
  return undefined;
}

// Only the two App keys are read: the same file holds provider API keys that must never surface.
function readDeploymentEnv(directory: string): Partial<Record<EnvKey, string>> {
  const path = resolve(directory, ".env");
  const metadata = lstatIfPresent(path);
  if (metadata === undefined) return {};
  const refusal = `${path} must be a regular file, not a symlink`;
  if (!metadata.isFile()) throw new Error(refusal);
  const values: Partial<Record<EnvKey, string>> = {};
  for (const line of readRegularFile(path, refusal).text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    const separator = trimmed.indexOf("=");
    if (separator === -1) continue;
    const key = envKeys.find((known) => known === trimmed.slice(0, separator).trim());
    if (key === undefined) continue;
    const value = parseEnvValue(trimmed.slice(separator + 1));
    if (value === undefined) throw new Error(`${path} has a malformed quoted value for ${key}`);
    if (value.length > 0) values[key] = value;
  }
  return values;
}

interface Credentials {
  readonly appId: string;
  readonly privateKey: KeyObject;
}

function nonEmpty(value: string | undefined): string | undefined {
  return value === undefined || value.length === 0 ? undefined : value;
}

function loadCredentials(
  options: DiscoverReposOptions,
  environment: NodeJS.ProcessEnv,
  cwd: string,
): Credentials {
  const directory = options.directory === undefined ? undefined : resolve(cwd, options.directory);
  if (directory !== undefined) {
    let isDirectory = false;
    try {
      isDirectory = statSync(directory).isDirectory();
    } catch {
      isDirectory = false;
    }
    if (!isDirectory) throw new Error(`--directory ${directory} is not an existing directory`);
  }
  const deploymentEnv = directory === undefined ? {} : readDeploymentEnv(directory);
  const envFileName = directory === undefined ? undefined : resolve(directory, ".env");

  let appId: string | undefined;
  let appIdSource: string;
  if (options.appId !== undefined) {
    appId = options.appId;
    appIdSource = "--app-id";
  } else if (deploymentEnv.GROM_GITHUB_APP_ID !== undefined) {
    appId = deploymentEnv.GROM_GITHUB_APP_ID;
    appIdSource = `GROM_GITHUB_APP_ID in ${envFileName ?? ".env"}`;
  } else {
    appId = nonEmpty(environment.GROM_GITHUB_APP_ID);
    appIdSource = "GROM_GITHUB_APP_ID";
  }
  if (appId === undefined) {
    throw new Error(
      "GitHub App ID is not set; pass --app-id <id>, set GROM_GITHUB_APP_ID, or pass " +
        "--directory <path> whose .env sets GROM_GITHUB_APP_ID",
    );
  }
  if (!decimalPattern.test(appId)) {
    throw new Error(`GitHub App ID from ${appIdSource} must be a positive decimal number`);
  }

  let keyPath: string | undefined;
  if (options.privateKeyPath !== undefined) {
    keyPath = resolve(cwd, options.privateKeyPath);
  } else if (directory !== undefined && deploymentEnv.GROM_GITHUB_APP_PRIVATE_KEY_PATH) {
    keyPath = resolve(directory, deploymentEnv.GROM_GITHUB_APP_PRIVATE_KEY_PATH);
  } else {
    const fromEnvironment = nonEmpty(environment.GROM_GITHUB_APP_PRIVATE_KEY_PATH);
    if (fromEnvironment !== undefined) keyPath = resolve(cwd, fromEnvironment);
    else if (directory !== undefined) keyPath = resolve(directory, "secrets", "github-app.pem");
  }
  if (keyPath === undefined) {
    throw new Error(
      "GitHub App private key path is not set; pass --private-key-path <path>, set " +
        "GROM_GITHUB_APP_PRIVATE_KEY_PATH, or pass --directory <path> of a grom init deployment",
    );
  }
  // The generated .env names the path inside the Compose container; on the host the same file
  // lives in the deployment's secrets directory.
  if (
    directory !== undefined &&
    keyPath === composePrivateKeyPath &&
    lstatIfPresent(composePrivateKeyPath) === undefined
  ) {
    keyPath = resolve(directory, "secrets", "github-app.pem");
  }
  return { appId, privateKey: loadPrivateKey(keyPath) };
}

function loadPrivateKey(path: string): KeyObject {
  const metadata = lstatIfPresent(path);
  if (metadata === undefined) throw new Error(`GitHub App private key not found at ${path}`);
  const refusal = `${keyFileError}: ${path}`;
  if (!metadata.isFile()) throw new Error(refusal);
  const { text, mode } = readRegularFile(path, refusal);
  if (mode !== 0o600) throw new Error(refusal);
  try {
    return createPrivateKey(text);
  } catch {
    throw new Error(`GitHub App private key at ${path} is not a valid PEM private key`);
  }
}

function requestPath(input: Parameters<typeof globalThis.fetch>[0]): string {
  const href = input instanceof Request ? input.url : String(input);
  try {
    return new URL(href).pathname;
  } catch {
    return "(invalid URL)";
  }
}

// Every request, including the token exchange inside GitHubInstallationTokenProvider, refuses
// redirects and is bounded in time; transport errors are reduced to the method and path.
function guardedFetch(fetchImpl: typeof globalThis.fetch): typeof globalThis.fetch {
  return async (input, init) => {
    try {
      return await fetchImpl(input, {
        ...init,
        redirect: "error",
        signal: AbortSignal.timeout(requestTimeoutMs),
      });
    } catch {
      throw new Error(
        `GitHub request ${init?.method ?? "GET"} ${requestPath(input)} did not complete ` +
          "(network error, redirect, or timeout)",
      );
    }
  };
}

type ListingPath = "/app/installations" | "/installation/repositories";

interface LinkValue {
  readonly target: string;
  readonly rel: string | undefined;
}

const linkTokenCharacter = /[!#$%&'*+\-.^_`|~0-9A-Za-z]/;

// RFC 8288 section 3: `<URI-Reference>` followed by `;`-separated parameters whose values are
// tokens or quoted strings; only the first `rel` of a link counts. Returns `undefined` for anything
// outside that grammar, because a header that cannot be read in full cannot prove the last page.
function parseLinkHeader(header: string): LinkValue[] | undefined {
  const links: LinkValue[] = [];
  let index = 0;
  const skipWhitespace = (): void => {
    while (header[index] === " " || header[index] === "\t") index += 1;
  };
  const readToken = (): string | undefined => {
    const start = index;
    while (index < header.length && linkTokenCharacter.test(header[index] ?? "")) index += 1;
    return index === start ? undefined : header.slice(start, index);
  };
  const readQuotedString = (): string | undefined => {
    let text = "";
    for (index += 1; index < header.length; index += 1) {
      const character = header[index] ?? "";
      if (character === '"') {
        index += 1;
        return text;
      }
      if (character === "\\") {
        index += 1;
        if (index === header.length) return undefined;
      }
      text += header[index] ?? "";
    }
    return undefined;
  };
  for (;;) {
    skipWhitespace();
    if (index === header.length) return links;
    // Empty list elements are legal in HTTP list syntax.
    if (header[index] === ",") {
      index += 1;
      continue;
    }
    if (header[index] !== "<") return undefined;
    const end = header.indexOf(">", index);
    if (end === -1) return undefined;
    const target = header.slice(index + 1, end);
    if (target.includes("<")) return undefined;
    index = end + 1;
    let rel: string | undefined;
    for (;;) {
      skipWhitespace();
      if (header[index] !== ";") break;
      index += 1;
      skipWhitespace();
      const name = readToken();
      if (name === undefined) return undefined;
      skipWhitespace();
      let value = "";
      if (header[index] === "=") {
        index += 1;
        skipWhitespace();
        const parsed = header[index] === '"' ? readQuotedString() : readToken();
        if (parsed === undefined) return undefined;
        value = parsed;
      }
      if (rel === undefined && lowerCase(name) === "rel") rel = value;
    }
    links.push({ target, rel });
    skipWhitespace();
    if (index !== header.length && header[index] !== ",") return undefined;
  }
}

function nextPageUrl(
  link: string | null,
  path: ListingPath,
  visited: Set<string>,
): URL | undefined {
  if (link === null) return undefined;
  const links = parseLinkHeader(link);
  if (links === undefined) throw new Error(`GitHub returned a malformed Link header for ${path}`);
  let next: string | undefined;
  for (const { target, rel } of links) {
    if (rel?.split(/\s+/).includes("next")) {
      if (next !== undefined) throw new Error(`GitHub returned several next pages for ${path}`);
      next = target;
    }
  }
  if (next === undefined) return undefined;
  let url: URL;
  try {
    url = new URL(next);
  } catch {
    throw new Error(`GitHub returned an invalid next page URL for ${path}`);
  }
  if (
    url.origin !== apiOrigin ||
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.pathname !== path
  ) {
    throw new Error(`GitHub returned an unexpected next page URL for ${path}`);
  }
  if (visited.has(url.href)) throw new Error(`GitHub pagination for ${path} repeated a page`);
  return url;
}

async function listPages(
  fetchImpl: typeof globalThis.fetch,
  path: ListingPath,
  authorization: string,
  consume: (body: unknown) => number,
): Promise<void> {
  const visited = new Set<string>();
  let url: URL | undefined = new URL(`${apiOrigin}${path}?per_page=100`);
  while (url !== undefined) {
    visited.add(url.href);
    const response = await fetchImpl(url.href, {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${authorization}`,
        "user-agent": `grom/${GROM_VERSION}`,
        "x-github-api-version": "2022-11-28",
      },
    });
    if (!response.ok) {
      const hint =
        response.status === 403 || response.status === 429 ? " (rate limited or forbidden)" : "";
      throw new Error(`GitHub GET ${path} returned status ${response.status}${hint}`);
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new Error(`GitHub returned a malformed response for GET ${path}`);
    }
    const added = consume(body);
    url = nextPageUrl(response.headers.get("link"), path, visited);
    if (url !== undefined && added === 0) {
      throw new Error(`GitHub pagination for ${path} returned an empty page before the end`);
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function positiveId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

interface Installation {
  readonly id: number;
  readonly account: string;
  readonly suspended: boolean;
  readonly targetType: string | undefined;
}

// An enterprise installation is not a repository installation: its token cannot be relied on to
// narrow to `metadata: read`, so only the two account kinds GROM serves are accepted.
const supportedTargetTypes: readonly string[] = ["User", "Organization"];

async function listInstallations(
  fetchImpl: typeof globalThis.fetch,
  credentials: Credentials,
  nowMs: () => number,
): Promise<Installation[]> {
  const path = "/app/installations";
  const jwt = createGitHubAppJwt({ ...credentials, nowMs: nowMs() });
  const installations: Installation[] = [];
  const ids = new Set<number>();
  await listPages(fetchImpl, path, jwt, (body) => {
    if (!Array.isArray(body)) throw new Error(`GitHub returned a malformed response for ${path}`);
    for (const entry of body) {
      const account = isRecord(entry) ? entry.account : undefined;
      const login = isRecord(account) ? account.login : undefined;
      const suspendedAt = isRecord(entry) ? entry.suspended_at : undefined;
      if (
        !isRecord(entry) ||
        !positiveId(entry.id) ||
        typeof login !== "string" ||
        login.length === 0 ||
        !(suspendedAt === undefined || suspendedAt === null || typeof suspendedAt === "string")
      ) {
        throw new Error(`GitHub returned a malformed installation for ${path}`);
      }
      if (ids.has(entry.id)) throw new Error(`GitHub listed installation ${entry.id} twice`);
      ids.add(entry.id);
      installations.push({
        id: entry.id,
        account: login,
        suspended: typeof suspendedAt === "string",
        targetType: typeof entry.target_type === "string" ? entry.target_type : undefined,
      });
    }
    return body.length;
  });
  return installations;
}

function describeInstallations(installations: readonly Installation[]): string {
  return installations.map(({ id, account }) => `${id} (${account})`).join(", ");
}

function selectInstallation(
  installations: readonly Installation[],
  requested: string | undefined,
): Installation {
  if (installations.length === 0) {
    throw new Error(
      "the GitHub App has no installations; install it on at least one account or organization " +
        "first (App settings > Install App, or https://github.com/apps/<app-slug>/installations/new)",
    );
  }
  let selected: Installation | undefined;
  if (requested !== undefined) {
    selected = installations.find(({ id }) => String(id) === requested);
    if (selected === undefined) {
      throw new Error(
        `installation ${requested} is not an installation of this GitHub App; available: ` +
          describeInstallations(installations),
      );
    }
  } else if (installations.length === 1) {
    selected = installations[0];
  } else {
    throw new Error(
      `the GitHub App has ${installations.length} installations: ` +
        `${describeInstallations(installations)}; a GROM instance serves exactly one ` +
        "installation, pass --installation-id <id>",
    );
  }
  if (selected === undefined) throw new Error("no installation selected");
  if (selected.targetType === undefined || !supportedTargetTypes.includes(selected.targetType)) {
    throw new Error(
      `installation ${selected.id} (${selected.account}) has ` +
        `${selected.targetType === undefined ? "no target type" : `target type ${JSON.stringify(selected.targetType)}`}; ` +
        "discover-repos supports only User and Organization installations",
    );
  }
  if (selected.suspended) {
    throw new Error(
      `installation ${selected.id} (${selected.account}) is suspended; unsuspend it in the ` +
        "GitHub installation settings first",
    );
  }
  return selected;
}

interface Repository {
  readonly id: number;
  readonly owner: string;
  readonly name: string;
}

async function listRepositories(
  fetchImpl: typeof globalThis.fetch,
  credentials: Credentials,
  installation: Installation,
  nowMs: () => number,
): Promise<Repository[]> {
  const path = "/installation/repositories";
  const provider = new GitHubInstallationTokenProvider({
    appId: credentials.appId,
    installationId: String(installation.id),
    privateKey: credentials.privateKey,
    nowMs,
    fetch: fetchImpl,
    permissions: { metadata: "read" },
  });
  const { token, permissions } = await provider.getToken();
  const granted = Object.entries(permissions).map(([name, level]) => `${name}: ${level}`);
  if (granted.length !== 1 || granted[0] !== "metadata: read") {
    throw new Error(
      "GitHub issued an installation token that is not scoped to exactly metadata: read " +
        `(granted ${granted.length === 0 ? "nothing" : granted.sort().join(", ")}); ` +
        "refusing to use it",
    );
  }
  const repositories: Repository[] = [];
  const ids = new Set<number>();
  let totalCount: number | undefined;
  await listPages(fetchImpl, path, token, (body) => {
    const list = isRecord(body) ? body.repositories : undefined;
    const pageTotal = isRecord(body) ? body.total_count : undefined;
    if (
      !Array.isArray(list) ||
      typeof pageTotal !== "number" ||
      !Number.isSafeInteger(pageTotal) ||
      pageTotal < 0
    ) {
      throw new Error(`GitHub returned a malformed response for ${path}`);
    }
    if (totalCount !== undefined && totalCount !== pageTotal) {
      throw new Error(`GitHub pagination for ${path} changed total_count between pages`);
    }
    totalCount = pageTotal;
    for (const entry of list) {
      const owner = isRecord(entry) ? entry.owner : undefined;
      const login = isRecord(owner) ? owner.login : undefined;
      if (
        !isRecord(entry) ||
        !positiveId(entry.id) ||
        typeof entry.name !== "string" ||
        typeof login !== "string"
      ) {
        throw new Error(`GitHub returned a malformed repository for ${path}`);
      }
      if (ids.has(entry.id)) throw new Error(`GitHub listed repository ${entry.id} twice`);
      ids.add(entry.id);
      repositories.push({ id: entry.id, owner: login, name: entry.name });
    }
    if (repositories.length > pageTotal) {
      throw new Error(`GitHub pagination for ${path} returned more than total_count repositories`);
    }
    return list.length;
  });
  if (repositories.length !== totalCount) {
    throw new Error(`GitHub pagination for ${path} ended before total_count repositories`);
  }
  return repositories;
}

function fullName(repository: Repository): string {
  return lowerCase(`${repository.owner}/${repository.name}`);
}

function compareRepositories(left: Repository, right: Repository): number {
  const leftName = fullName(left);
  const rightName = fullName(right);
  if (leftName !== rightName) return leftName < rightName ? -1 : 1;
  return left.id - right.id;
}

function selectRepositories(
  repositories: readonly Repository[],
  filters: readonly string[],
  installation: Installation,
): Repository[] {
  const sorted = [...repositories].sort(compareRepositories);
  let selected = sorted;
  if (filters.length > 0) {
    const wanted = new Set(filters.map(lowerCase));
    selected = sorted.filter((repository) => wanted.has(fullName(repository)));
    const found = new Set(selected.map(fullName));
    const missing = filters.filter((filter) => !found.has(lowerCase(filter)));
    if (missing.length > 0) {
      throw new Error(
        `installation ${installation.id} (${installation.account}) cannot access ` +
          `${missing.join(", ")}; grant access in the installation settings or fix --repo`,
      );
    }
  }
  if (selected.length === 0) {
    throw new Error(
      `installation ${installation.id} (${installation.account}) has no accessible ` +
        "repositories; grant repository access in the installation settings",
    );
  }
  return selected;
}

// Refuses a symlinked or missing parent directory and any existing target that is not a regular
// file to replace with --force.
function assertOutputTarget(path: string, force: boolean): void {
  const parent = lstatIfPresent(dirname(path));
  if (parent === undefined || parent.isSymbolicLink() || !parent.isDirectory()) {
    throw new Error(`refusing to write ${path}: ${dirname(path)} is not a real directory`);
  }
  const metadata = lstatIfPresent(path);
  if (metadata === undefined) return;
  if (metadata.isSymbolicLink()) throw new Error(`refusing to write through symlink ${path}`);
  if (!metadata.isFile()) throw new Error(`refusing to write ${path}: not a regular file`);
  if (!force) throw new Error(`refusing to overwrite existing ${path}; pass --force to replace it`);
}

// Creates `path` exclusively with mode 0600 and the complete text flushed to disk, or leaves
// nothing behind.
async function writeNewFile(openFile: typeof open, path: string, text: string): Promise<void> {
  const handle = await openFile(
    path,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    try {
      await handle.chmod(0o600);
      await handle.writeFile(text, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (error) {
    removeCreated(path, error);
  }
}

function removeCreated(path: string, cause: unknown): never {
  try {
    rmSync(path, { force: true });
  } catch {
    throw new Error(
      `${failureMessage(cause)}; the partial file ${path} could not be removed, delete it manually`,
    );
  }
  throw cause;
}

// Without --force the target is created exclusively, so a file that appears after the check is
// never clobbered. With --force the complete registry is written to a sibling file and renamed
// over the target: readers see the old or the new registry, never a truncated one, and other hard
// links to the old file keep its contents.
async function writeOutput(
  openFile: typeof open,
  path: string,
  text: string,
  force: boolean,
): Promise<void> {
  assertOutputTarget(path, force);
  if (force) {
    const temporaryPath = resolve(
      dirname(path),
      `.${basename(path)}.${randomBytes(8).toString("hex")}.tmp`,
    );
    await writeNewFile(openFile, temporaryPath, text);
    try {
      await rename(temporaryPath, path);
    } catch (error) {
      removeCreated(temporaryPath, error);
    }
  } else {
    await writeNewFile(openFile, path, text);
  }
  const written = lstatSync(path);
  if (!written.isFile() || (written.mode & 0o777) !== 0o600) {
    throw new Error(`${path} was written but is not a mode 0600 regular file`);
  }
}

function failureMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/\s*[\r\n]+\s*/g, " ");
}

// Resolves to the process exit code; every network call and validation finishes before the
// output is emitted, so a failure never leaves partial JSON on stdout or in the output file.
export async function runDiscoverRepos(
  options: DiscoverReposOptions,
  io: DiscoverReposIo = defaultIo,
  dependencies: DiscoverReposDependencies = {},
): Promise<number> {
  try {
    const cwd = dependencies.cwd ?? process.cwd();
    const nowMs = dependencies.nowMs ?? Date.now;
    const fetchImpl = guardedFetch(dependencies.fetch ?? globalThis.fetch);
    const outputPath = options.output === undefined ? undefined : resolve(cwd, options.output);
    if (outputPath !== undefined) assertOutputTarget(outputPath, options.force);
    const credentials = loadCredentials(options, dependencies.environment ?? process.env, cwd);
    const installation = selectInstallation(
      await listInstallations(fetchImpl, credentials, nowMs),
      options.installationId,
    );
    io.stderr(`discover-repos: using installation ${installation.id} (${installation.account})\n`);
    const accessible = await listRepositories(fetchImpl, credentials, installation, nowMs);
    const selected = selectRepositories(accessible, options.repositories, installation);
    io.stderr(
      `discover-repos: ${accessible.length} accessible repositories, ${selected.length} selected\n`,
    );
    const payload = {
      version: 1,
      repositories: selected.map((repository) => ({
        installationId: String(installation.id),
        repositoryId: String(repository.id),
        owner: repository.owner,
        name: repository.name,
      })),
    };
    const text = `${JSON.stringify(payload, null, 2)}\n`;
    try {
      parseRepositoryRegistry(text);
    } catch (error) {
      throw new Error(`the generated registry is invalid: ${failureMessage(error)}`);
    }
    if (outputPath === undefined) {
      io.stdout(text);
      return 0;
    }
    await writeOutput(dependencies.openFile ?? open, outputPath, text, options.force);
    io.stdout(
      `${JSON.stringify({
        output: outputPath,
        installationId: String(installation.id),
        account: installation.account,
        repositories: selected.length,
      })}\n`,
    );
    return 0;
  } catch (error) {
    io.stderr(`discover-repos failed: ${failureMessage(error)}\n`);
    return 1;
  }
}
