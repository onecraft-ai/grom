import { createPrivateKey, randomBytes, timingSafeEqual } from "node:crypto";
import { constants, lstatSync, readFileSync, rmSync, type Stats } from "node:fs";
import { open } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { resolve } from "node:path";
import { initializeGrom } from "./init.js";
import { GROM_VERSION } from "./version.js";

export const githubAppInitUsage = `Usage: grom init --directory <path> --github-app [--host-state-path <host-path>]
    [--org <slug>] [--name <app-name>] [--url <homepage-url>] [--webhook-url <https-url>]
    [--bind-host 127.0.0.1|0.0.0.0] [--port <port>] [--public-port <port>]
    [--timeout-ms <ms>]

Scaffolds <path> like plain init, then registers a private GitHub App from a manifest. GROM
prints an http://127.0.0.1 start URL to stderr that stays valid for this run only; open it in a
browser, confirm the App on GitHub, and GROM saves secrets/github-app.pem,
secrets/github-webhook-secret, and the App ID in .env (only when .env does not exist yet).
Existing App credentials are never overwritten.

Options:
  --directory <path>          Instance directory to scaffold (required)
  --host-state-path <path>    Host path of <path>/data when init runs inside a container
  --org <slug>                Register the App under this organization (default: your account)
  --name <app-name>           App name, at most 34 characters (default: grom-reviewer)
  --url <homepage-url>        App homepage (default: https://github.com/onecraft-ai/grom)
  --webhook-url <https-url>   Public https://.../webhooks/github URL of the instance; without it
                              the App gets an inactive placeholder webhook to configure later
  --bind-host <address>       127.0.0.1 (default) or 0.0.0.0 inside a container
  --port <port>               Local listener port (default: an ephemeral port)
  --public-port <port>        Port the browser reaches on 127.0.0.1 (default: --port), for
                              docker run -p 127.0.0.1:<public-port>:<port>
  --timeout-ms <ms>           How long to wait for the browser flow (default: 600000)
  -h, --help                  Show this help

Exit codes: 0 the App was created and its credentials saved, 1 failure, 2 usage error.
`;

export interface GitHubAppInitOptions {
  readonly directory: string;
  readonly hostStatePath?: string;
  readonly org?: string;
  readonly name: string;
  readonly url: string;
  readonly webhookUrl?: string;
  readonly bindHost: "127.0.0.1" | "0.0.0.0";
  readonly port: number;
  readonly publicPort?: number;
  readonly timeoutMs: number;
}

// Installation permissions for Review, Triage, and Queue, as checked by `grom doctor`.
export const githubAppManifestPermissions: Readonly<Record<string, "read" | "write">> =
  Object.freeze({
    issues: "write",
    pull_requests: "write",
    checks: "write",
    contents: "write",
    metadata: "read",
    statuses: "read",
    actions: "read",
  });

// Webhook subscriptions for Review, Triage, and Queue.
export const githubAppManifestEvents: readonly string[] = Object.freeze([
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
]);

const placeholderWebhookUrl = "https://example.invalid/webhooks/github";
const defaultName = "grom-reviewer";
const defaultUrl = "https://github.com/onecraft-ai/grom";
const defaultTimeoutMs = 600_000;
// setTimeout silently fires immediately above this value.
const maxTimeoutMs = 2_147_483_647;
const exchangeTimeoutMs = 30_000;

const valueFlags: ReadonlySet<string> = new Set([
  "--directory",
  "--host-state-path",
  "--org",
  "--name",
  "--url",
  "--webhook-url",
  "--bind-host",
  "--port",
  "--public-port",
  "--timeout-ms",
]);

function parsePort(value: string): number | null {
  if (!/^[0-9]{1,5}$/u.test(value)) return null;
  const port = Number(value);
  return port >= 1 && port <= 65_535 ? port : null;
}

function isHttpUrl(value: string, protocols: readonly string[]): boolean {
  try {
    return protocols.includes(new URL(value).protocol);
  } catch {
    return false;
  }
}

function isValidAppName(value: string): boolean {
  const characters = [...value];
  return (
    characters.length >= 1 &&
    characters.length <= 34 &&
    value.trim() === value &&
    characters.every((character) => {
      const codePoint = character.codePointAt(0) ?? 0;
      return codePoint >= 0x20 && codePoint !== 0x7f;
    })
  );
}

// `values` are the arguments after `init`, including `--github-app`. Returns `null` for any usage
// error so the caller prints the usage and exits with code 2.
export function parseGitHubAppInitArguments(
  values: readonly string[],
): GitHubAppInitOptions | null {
  const flags = new Map<string, string>();
  let githubApp = false;
  for (let index = 0; index < values.length; index += 1) {
    const token = values[index] ?? "";
    if (token === "--github-app") {
      if (githubApp) return null;
      githubApp = true;
      continue;
    }
    const separator = token.indexOf("=");
    const name = separator === -1 ? token : token.slice(0, separator);
    if (!valueFlags.has(name) || flags.has(name)) return null;
    let value: string | undefined;
    if (separator === -1) {
      index += 1;
      value = values[index];
      if (value?.startsWith("--")) return null;
    } else {
      value = token.slice(separator + 1);
    }
    if (!value) return null;
    flags.set(name, value);
  }
  const directory = flags.get("--directory");
  if (!githubApp || directory === undefined) return null;

  const org = flags.get("--org");
  if (org !== undefined && !/^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/u.test(org)) {
    return null;
  }
  const name = flags.get("--name") ?? defaultName;
  if (!isValidAppName(name)) return null;
  const url = flags.get("--url") ?? defaultUrl;
  if (!isHttpUrl(url, ["http:", "https:"])) return null;
  const webhookUrl = flags.get("--webhook-url");
  if (webhookUrl !== undefined && !isHttpUrl(webhookUrl, ["https:"])) return null;
  const bindHost = flags.get("--bind-host") ?? "127.0.0.1";
  if (bindHost !== "127.0.0.1" && bindHost !== "0.0.0.0") return null;
  const portValue = flags.get("--port");
  const port = portValue === undefined ? 0 : parsePort(portValue);
  if (port === null) return null;
  const publicPortValue = flags.get("--public-port");
  const publicPort = publicPortValue === undefined ? undefined : parsePort(publicPortValue);
  if (publicPort === null) return null;
  const timeoutValue = flags.get("--timeout-ms");
  let timeoutMs = defaultTimeoutMs;
  if (timeoutValue !== undefined) {
    if (!/^[1-9][0-9]*$/u.test(timeoutValue)) return null;
    timeoutMs = Number(timeoutValue);
    if (timeoutMs > maxTimeoutMs) return null;
  }
  const hostStatePath = flags.get("--host-state-path");
  return {
    directory,
    ...(hostStatePath === undefined ? {} : { hostStatePath }),
    ...(org === undefined ? {} : { org }),
    name,
    url,
    ...(webhookUrl === undefined ? {} : { webhookUrl }),
    bindHost,
    port,
    ...(publicPort === undefined ? {} : { publicPort }),
    timeoutMs,
  };
}

export interface GitHubAppManifest {
  readonly name: string;
  readonly url: string;
  readonly public: false;
  readonly redirect_url: string;
  readonly hook_attributes: { readonly url: string; readonly active: boolean };
  readonly default_permissions: Readonly<Record<string, "read" | "write">>;
  readonly default_events: readonly string[];
}

// The origin exactly as a browser spells it: the default port 80 is omitted, so the redirect URL,
// the printed start URL, and the expected Host header all agree with what the browser sends.
function localOrigin(publicPort: number): URL {
  return new URL(`http://127.0.0.1:${String(publicPort)}`);
}

export function createGitHubAppManifest(
  options: Pick<GitHubAppInitOptions, "name" | "url" | "webhookUrl">,
  publicPort: number,
): GitHubAppManifest {
  return {
    name: options.name,
    url: options.url,
    public: false,
    redirect_url: `${localOrigin(publicPort).origin}/callback`,
    hook_attributes:
      options.webhookUrl === undefined
        ? { url: placeholderWebhookUrl, active: false }
        : { url: options.webhookUrl, active: true },
    default_permissions: { ...githubAppManifestPermissions },
    default_events: [...githubAppManifestEvents],
  };
}

export function githubAppManifestFormAction(org: string | undefined, state: string): string {
  const base =
    org === undefined
      ? "https://github.com/settings/apps/new"
      : `https://github.com/organizations/${encodeURIComponent(org)}/settings/apps/new`;
  return `${base}?state=${encodeURIComponent(state)}`;
}

export interface GitHubAppInitIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

export type GitHubAppInitSignal = "SIGINT" | "SIGTERM";

export interface GitHubAppInitDependencies {
  readonly fetch?: typeof globalThis.fetch;
  readonly nowMs?: () => number;
  /** Receives the start URL once the listener is ready; there is no default browser launcher. */
  readonly openUrl?: (url: string) => void;
  /** Registers SIGINT/SIGTERM handlers and returns a function that removes them. */
  readonly registerSignals?: (handler: (signal: GitHubAppInitSignal) => void) => () => void;
  /** Opens the credential files; defaults to `open` from `node:fs/promises`. */
  readonly openFile?: typeof open;
}

export interface GitHubAppInitResult {
  readonly directory: string;
  readonly appId: string;
  readonly slug: string;
  readonly htmlUrl: string;
  readonly webhookConfigured: boolean;
  readonly secretFiles: readonly string[];
  readonly envFile: { readonly path: string; readonly created: boolean };
  readonly nextSteps: readonly string[];
}

const defaultIo: GitHubAppInitIo = {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
};

function registerProcessSignals(handler: (signal: GitHubAppInitSignal) => void): () => void {
  const onInterrupt = (): void => handler("SIGINT");
  const onTerminate = (): void => handler("SIGTERM");
  process.once("SIGINT", onInterrupt);
  process.once("SIGTERM", onTerminate);
  return () => {
    process.off("SIGINT", onInterrupt);
    process.off("SIGTERM", onTerminate);
  };
}

class GitHubAppInitFailure extends Error {}

function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

interface Layout {
  readonly root: string;
  readonly secretsDirectory: string;
  readonly privateKeyPath: string;
  readonly webhookSecretPath: string;
  readonly envPath: string;
  readonly envExamplePath: string;
}

function layoutFor(directory: string): Layout {
  const root = resolve(directory);
  const secretsDirectory = resolve(root, "secrets");
  return {
    root,
    secretsDirectory,
    privateKeyPath: resolve(secretsDirectory, "github-app.pem"),
    webhookSecretPath: resolve(secretsDirectory, "github-webhook-secret"),
    envPath: resolve(root, ".env"),
    envExamplePath: resolve(root, ".env.example"),
  };
}

function refuseNonDirectory(path: string): void {
  const stats = lstatOrNull(path);
  if (stats === null) return;
  if (stats.isSymbolicLink()) {
    throw new GitHubAppInitFailure(`${path} is a symbolic link; refusing to follow it`);
  }
  if (!stats.isDirectory()) throw new GitHubAppInitFailure(`${path} is not a directory`);
}

interface Preflight {
  readonly envExisted: boolean;
  readonly envTemplate: string;
}

// Everything that can refuse runs before a listener exists, so a refusal never strands an App
// that GitHub already created.
function preflight(layout: Layout, options: GitHubAppInitOptions): Preflight {
  refuseNonDirectory(layout.root);
  for (const child of ["secrets", "config", "data"])
    refuseNonDirectory(resolve(layout.root, child));
  for (const path of [layout.privateKeyPath, layout.webhookSecretPath]) {
    if (lstatOrNull(path) !== null) {
      throw new GitHubAppInitFailure(
        `${path} already exists; existing GitHub App credentials are never overwritten`,
      );
    }
  }
  const env = lstatOrNull(layout.envPath);
  if (env !== null && (env.isSymbolicLink() || !env.isFile())) {
    throw new GitHubAppInitFailure(`${layout.envPath} exists but is not a regular file`);
  }
  if (lstatOrNull(layout.envExamplePath)?.isSymbolicLink() === true) {
    throw new GitHubAppInitFailure(`${layout.envExamplePath} is a symbolic link`);
  }
  initializeGrom(
    layout.root,
    options.hostStatePath === undefined ? {} : { hostStatePath: options.hostStatePath },
  );
  const secrets = lstatOrNull(layout.secretsDirectory);
  if (secrets === null || secrets.isSymbolicLink() || !secrets.isDirectory()) {
    throw new GitHubAppInitFailure(`${layout.secretsDirectory} is not a real directory`);
  }
  const example = lstatOrNull(layout.envExamplePath);
  if (example === null || example.isSymbolicLink() || !example.isFile()) {
    throw new GitHubAppInitFailure(`${layout.envExamplePath} is not a regular file`);
  }
  return { envExisted: env !== null, envTemplate: readFileSync(layout.envExamplePath, "utf8") };
}

function randomToken(): string {
  return randomBytes(32).toString("base64url");
}

function tokenEquals(candidate: string, expected: string): boolean {
  const left = Buffer.from(candidate, "utf8");
  const right = Buffer.from(expected, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

function escapeHtmlAttribute(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function securityHeaders(nonce?: string): Record<string, string> {
  const scriptSource = nonce === undefined ? "" : `; script-src 'nonce-${nonce}'`;
  return {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    // The start URL carries the start token, which must not reach github.com via Referer.
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": `default-src 'none'; form-action https://github.com; base-uri 'none'; frame-ancestors 'none'${scriptSource}`,
  };
}

function startPage(formAction: string, manifest: GitHubAppManifest, nonce: string): string {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Create the GROM GitHub App</title></head>
<body>
<form id="manifest-form" method="post" action="${escapeHtmlAttribute(formAction)}">
<input type="hidden" name="manifest" value="${escapeHtmlAttribute(JSON.stringify(manifest))}">
<p>Redirecting to GitHub to create the App. If nothing happens, press the button.</p>
<button type="submit">Create GitHub App on GitHub</button>
</form>
<script nonce="${nonce}">document.getElementById("manifest-form").submit();</script>
</body>
</html>
`;
}

const successPage = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>GROM GitHub App created</title></head>
<body><p>GitHub App created. Return to the terminal for the next steps.</p></body>
</html>
`;

const failurePage = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>GROM GitHub App setup failed</title></head>
<body><p>GitHub App setup failed. See the terminal for details.</p></body>
</html>
`;

function sendPlain(
  response: ServerResponse,
  status: number,
  extraHeaders: Record<string, string> = {},
): void {
  response.writeHead(status, {
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders,
  });
  response.end();
}

function sendHtml(response: ServerResponse, status: number, body: string): Promise<void> {
  return new Promise((resolveSent) => {
    if (response.destroyed) {
      resolveSent();
      return;
    }
    response.once("finish", () => resolveSent());
    response.once("close", () => resolveSent());
    response.writeHead(status, securityHeaders());
    response.end(body);
  });
}

interface ConvertedApp {
  readonly id: number;
  readonly slug: string;
  readonly htmlUrl: string;
  readonly pem: string;
  readonly webhookSecret: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateConversion(body: unknown): ConvertedApp {
  if (!isRecord(body)) throw new GitHubAppInitFailure("the conversion response is not an object");
  const { id, slug, pem, html_url: htmlUrl, webhook_secret: webhookSecret } = body;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
    throw new GitHubAppInitFailure("the conversion response has no valid App id");
  }
  if (typeof slug !== "string" || !/^[a-z0-9][a-z0-9-]*$/u.test(slug)) {
    throw new GitHubAppInitFailure("the conversion response has no valid App slug");
  }
  let keyType: string | undefined;
  if (typeof pem === "string") {
    try {
      keyType = createPrivateKey(pem).asymmetricKeyType;
    } catch {
      keyType = undefined;
    }
  }
  if (typeof pem !== "string" || keyType !== "rsa") {
    throw new GitHubAppInitFailure("the conversion response has no valid RSA private key");
  }
  if (webhookSecret !== undefined && webhookSecret !== null) {
    if (typeof webhookSecret !== "string" || webhookSecret.length === 0) {
      throw new GitHubAppInitFailure("the conversion response has an invalid webhook secret");
    }
  }
  return {
    id,
    slug,
    htmlUrl: githubHtmlUrl(htmlUrl) ?? `https://github.com/apps/${slug}`,
    pem,
    webhookSecret: webhookSecret ?? null,
  };
}

function githubHtmlUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return url.origin === "https://github.com" && url.username === "" && url.password === ""
      ? url.href.replace(/\/$/u, "")
      : null;
  } catch {
    return null;
  }
}

function errorReason(error: unknown): string {
  if (error instanceof Error) return error.message;
  return "unknown error";
}

// Pre-flight ran before the browser flow, possibly minutes earlier, so the directories are checked
// again right before each file is created; O_EXCL with O_NOFOLLOW covers the file name itself.
function requireRealDirectory(path: string): void {
  const stats = lstatOrNull(path);
  if (stats === null || stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error(`${path} is not a real directory`);
  }
}

async function writeOwnerOnlyFile(
  openFile: typeof open,
  directories: readonly string[],
  path: string,
  content: string,
  owned: string[],
): Promise<void> {
  for (const directory of directories) requireRealDirectory(directory);
  const handle = await openFile(
    path,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  // The file is this run's from the moment the exclusive open succeeds, so a write that fails
  // below still gets its partial file removed.
  owned.push(path);
  try {
    await handle.chmod(0o600);
    await handle.writeFile(content, "utf8");
    const stats = await handle.stat();
    if (!stats.isFile() || (stats.mode & 0o777) !== 0o600) {
      throw new Error(`${path} is not a regular file with mode 0600 after writing`);
    }
  } finally {
    await handle.close();
  }
}

// Removes the files this run created and returns the ones that could not be removed.
function removeOwned(owned: readonly string[]): string[] {
  return owned.filter((path) => {
    try {
      rmSync(path, { force: true });
      return false;
    } catch {
      return true;
    }
  });
}

function leftoverNotice(leftovers: readonly string[]): string {
  if (leftovers.length === 0) return "";
  const pronoun = leftovers.length === 1 ? "it" : "them";
  return ` Partial ${leftovers.join(" and ")} could not be removed; delete ${pronoun} manually.`;
}

function environmentFile(template: string, appId: number): string {
  const line = `GROM_GITHUB_APP_ID=${String(appId)}`;
  const pattern = /^GROM_GITHUB_APP_ID=.*$/mu;
  if (pattern.test(template)) return template.replace(pattern, () => line);
  const separator = template.length === 0 || template.endsWith("\n") ? "" : "\n";
  return `${template}${separator}${line}\n`;
}

function appsSettingsUrl(org: string | undefined): string {
  return org === undefined
    ? "https://github.com/settings/apps"
    : `https://github.com/organizations/${encodeURIComponent(org)}/settings/apps`;
}

async function saveCredentials(
  layout: Layout,
  options: GitHubAppInitOptions,
  checks: Preflight,
  app: ConvertedApp,
  openFile: typeof open,
): Promise<GitHubAppInitResult> {
  const appSettings = `${appsSettingsUrl(options.org)}/${app.slug}`;
  const secretOwned: string[] = [];
  const secretDirectories = [layout.root, layout.secretsDirectory];
  try {
    await writeOwnerOnlyFile(
      openFile,
      secretDirectories,
      layout.privateKeyPath,
      app.pem.endsWith("\n") ? app.pem : `${app.pem}\n`,
      secretOwned,
    );
    await writeOwnerOnlyFile(
      openFile,
      secretDirectories,
      layout.webhookSecretPath,
      `${app.webhookSecret ?? randomBytes(32).toString("hex")}\n`,
      secretOwned,
    );
  } catch (error) {
    const leftovers = removeOwned(secretOwned);
    throw new GitHubAppInitFailure(
      `GitHub App ${app.slug} (ID ${String(app.id)}) now exists on GitHub at ${app.htmlUrl}, but ` +
        `its credentials were not saved (${errorReason(error)}). Delete that App, or generate a ` +
        `new private key and webhook secret in its settings (${appSettings}) and place them in ` +
        `${layout.secretsDirectory}.${leftoverNotice(leftovers)}`,
    );
  }

  let envCreated = false;
  let envSkipped = checks.envExisted;
  if (!envSkipped) {
    const envOwned: string[] = [];
    try {
      await writeOwnerOnlyFile(
        openFile,
        [layout.root],
        layout.envPath,
        environmentFile(checks.envTemplate, app.id),
        envOwned,
      );
      envCreated = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        envSkipped = true;
      } else {
        const leftovers = removeOwned(envOwned);
        throw new GitHubAppInitFailure(
          `GitHub App ${app.slug} credentials were saved in ${layout.secretsDirectory}, but ` +
            `${layout.envPath} could not be written (${errorReason(error)}); set ` +
            `GROM_GITHUB_APP_ID=${String(app.id)} in it manually.${leftoverNotice(leftovers)}`,
        );
      }
    }
  }

  const webhookConfigured = options.webhookUrl !== undefined && app.webhookSecret !== null;
  const nextSteps: string[] = [];
  if (envSkipped) {
    nextSteps.push(`Set GROM_GITHUB_APP_ID=${String(app.id)} in ${layout.envPath}.`);
  }
  nextSteps.push(
    `Fill the remaining values in ${layout.envPath}: the provider API key, GROM_IMAGE and ` +
      "GROM_CODEX_IMAGE, GROM_UID and GROM_GID.",
  );
  if (options.webhookUrl === undefined) {
    nextSteps.push(
      `In the App settings (${appSettings}), set the webhook URL to the public ` +
        "https://<your-host>/webhooks/github URL of this instance and mark the webhook active.",
    );
  }
  if (app.webhookSecret === null) {
    nextSteps.push(
      `GitHub did not issue a webhook secret; in the App settings (${appSettings}), set the ` +
        `webhook secret to the contents of ${layout.webhookSecretPath}.`,
    );
  }
  nextSteps.push(
    `Install the App on the account or organization: ${app.htmlUrl}/installations/new`,
    `Replace the placeholder repository registry: grom discover-repos --directory ${layout.root} ` +
      `--output ${resolve(layout.root, "config", "repositories.json")} --force`,
  );
  return {
    directory: layout.root,
    appId: String(app.id),
    slug: app.slug,
    htmlUrl: app.htmlUrl,
    webhookConfigured,
    secretFiles: [layout.privateKeyPath, layout.webhookSecretPath],
    envFile: { path: layout.envPath, created: envCreated },
    nextSteps,
  };
}

function listen(server: Server, port: number, host: string): Promise<number> {
  return new Promise((resolveListening, rejectListening) => {
    const onError = (error: Error): void => rejectListening(error);
    server.once("error", onError);
    server.listen(port, host, () => {
      server.off("error", onError);
      const address = server.address();
      if (address === null || typeof address === "string") {
        rejectListening(new Error("the local listener has no TCP address"));
        return;
      }
      resolveListening(address.port);
    });
  });
}

type Outcome =
  | { readonly ok: true; readonly result: GitHubAppInitResult }
  | { readonly ok: false; readonly error: unknown };

async function runFlow(
  options: GitHubAppInitOptions,
  io: GitHubAppInitIo,
  dependencies: GitHubAppInitDependencies,
): Promise<GitHubAppInitResult> {
  const fetchImpl = dependencies.fetch ?? globalThis.fetch;
  const registerSignals = dependencies.registerSignals ?? registerProcessSignals;
  const openFile = dependencies.openFile ?? open;
  const layout = layoutFor(options.directory);
  const checks = preflight(layout, options);

  const startToken = randomToken();
  const state = randomToken();
  let stateConsumed = false;
  let saving = false;
  let timer: NodeJS.Timeout | undefined;
  const flowAbort = new AbortController();
  let settle: (outcome: Outcome) => void = () => undefined;
  let settled = false;
  const outcome = new Promise<Outcome>((resolveOutcome) => {
    settle = (value) => {
      if (settled) return;
      settled = true;
      flowAbort.abort();
      resolveOutcome(value);
    };
  });
  const settingsHint = `check ${appsSettingsUrl(options.org)} for an App that may already have been created`;

  let expectedHost = "";
  let formAction = "";
  let manifest: GitHubAppManifest | null = null;

  // Once GitHub has already created the App and redirected with a code, give the conversion its own
  // exchange budget rather than truncating it to whatever remained of the browser-wait deadline.
  const exchange = async (code: string): Promise<ConvertedApp> => {
    let response: Response;
    try {
      response = await fetchImpl(
        `https://api.github.com/app-manifests/${encodeURIComponent(code)}/conversions`,
        {
          method: "POST",
          headers: {
            Accept: "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": `grom/${GROM_VERSION}`,
          },
          redirect: "error",
          signal: AbortSignal.any([flowAbort.signal, AbortSignal.timeout(exchangeTimeoutMs)]),
        },
      );
    } catch {
      // The underlying error text can echo the request URL, which carries the temporary code.
      throw new GitHubAppInitFailure(
        `the GitHub manifest conversion request failed; ${settingsHint}`,
      );
    }
    if (response.status !== 201 || !response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new GitHubAppInitFailure(
        `the GitHub manifest conversion failed with HTTP status ${String(response.status)}; ${settingsHint}`,
      );
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new GitHubAppInitFailure(
        `the GitHub manifest conversion response is not JSON; ${settingsHint}`,
      );
    }
    try {
      return validateConversion(body);
    } catch (error) {
      throw new GitHubAppInitFailure(`${errorReason(error)}; ${settingsHint}`);
    }
  };

  const handleCallback = (url: URL, response: ServerResponse): void => {
    const codes = url.searchParams.getAll("code");
    const states = url.searchParams.getAll("state");
    const [code] = codes;
    const [callbackState] = states;
    if (
      codes.length !== 1 ||
      states.length !== 1 ||
      code === undefined ||
      callbackState === undefined ||
      !/^[A-Za-z0-9_-]{1,255}$/u.test(code) ||
      !tokenEquals(callbackState, state)
    ) {
      sendPlain(response, 400);
      return;
    }
    if (stateConsumed) {
      sendPlain(response, 400);
      return;
    }
    // Consumed before the first await so two racing callbacks can never both exchange the code,
    // and the browser-wait timer is cancelled because GitHub has already created the App.
    stateConsumed = true;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    void (async () => {
      let result: GitHubAppInitResult;
      try {
        const app = await exchange(code);
        if (settled) return;
        saving = true;
        result = await saveCredentials(layout, options, checks, app, openFile);
      } catch (error) {
        if (settled) return;
        await sendHtml(response, 502, failurePage);
        settle({ ok: false, error });
        return;
      }
      await sendHtml(response, 200, successPage);
      settle({ ok: true, result });
    })();
  };

  const handleRequest = (request: IncomingMessage, response: ServerResponse): void => {
    if (settled) {
      sendPlain(response, 404);
      return;
    }
    // DNS-rebinding defence: only the exact origin printed to the operator is served.
    if (request.headers.host !== expectedHost) {
      sendPlain(response, 400);
      return;
    }
    if (request.method !== "GET") {
      sendPlain(response, 405, { Allow: "GET" });
      return;
    }
    const target = request.url ?? "";
    const queryIndex = target.indexOf("?");
    const path = queryIndex === -1 ? target : target.slice(0, queryIndex);
    if (path === "/callback") {
      handleCallback(new URL(target, `http://${expectedHost}`), response);
      return;
    }
    if (
      queryIndex === -1 &&
      path.startsWith("/start/") &&
      tokenEquals(path.slice("/start/".length), startToken) &&
      manifest !== null
    ) {
      const nonce = randomBytes(16).toString("base64");
      response.writeHead(200, securityHeaders(nonce));
      response.end(startPage(formAction, manifest, nonce));
      return;
    }
    sendPlain(response, 404);
  };

  const server = createServer(handleRequest);
  let unregisterSignals: (() => void) | undefined;
  try {
    const boundPort = await listen(server, options.port, options.bindHost);
    server.on("error", (error) => settle({ ok: false, error }));
    const publicPort = options.publicPort ?? boundPort;
    expectedHost = localOrigin(publicPort).host;
    manifest = createGitHubAppManifest(options, publicPort);
    formAction = githubAppManifestFormAction(options.org, state);
    const abandoned = (what: string): GitHubAppInitFailure =>
      new GitHubAppInitFailure(
        stateConsumed
          ? `${what} while saving the GitHub App credentials; ${settingsHint}`
          : `${what} before GitHub redirected back; no credentials were saved`,
      );
    // Once a valid callback arrives, the App already exists on GitHub, so only an explicit signal
    // aborts the conversion; saving itself still ignores signals because it finishes in ms.
    timer = setTimeout(() => {
      if (!stateConsumed && !saving) {
        settle({ ok: false, error: abandoned(`timed out after ${String(options.timeoutMs)} ms`) });
      }
    }, options.timeoutMs);
    unregisterSignals = registerSignals((signal) => {
      if (!saving) settle({ ok: false, error: abandoned(`interrupted by ${signal}`) });
    });

    const startUrl = `http://${expectedHost}/start/${startToken}`;
    io.stderr(
      `init: open this URL in a browser on this machine to create the GitHub App ` +
        `(waiting up to ${String(Math.round(options.timeoutMs / 1000))} s):\n  ${startUrl}\n`,
    );
    if (options.webhookUrl === undefined) {
      io.stderr(
        "init: without --webhook-url the App is created with an inactive placeholder webhook; " +
          "point it at the public /webhooks/github URL of this instance and activate it in the " +
          "App settings later.\n",
      );
    }
    if (dependencies.openUrl !== undefined) {
      try {
        dependencies.openUrl(startUrl);
      } catch {
        io.stderr("init: could not open the browser automatically; open the URL manually.\n");
      }
    }
    const finalOutcome = await outcome;
    if (!finalOutcome.ok) throw finalOutcome.error;
    return finalOutcome.result;
  } finally {
    settled = true;
    flowAbort.abort();
    if (timer !== undefined) clearTimeout(timer);
    unregisterSignals?.();
    server.close();
    server.closeAllConnections();
  }
}

// Resolves to the process exit code and never throws: 0 on success, 1 on any runtime failure.
export async function runGitHubAppInit(
  options: GitHubAppInitOptions,
  io: GitHubAppInitIo = defaultIo,
  dependencies: GitHubAppInitDependencies = {},
): Promise<number> {
  try {
    const result = await runFlow(options, io, dependencies);
    io.stdout(`${JSON.stringify(result)}\n`);
    return 0;
  } catch (error) {
    io.stderr(`Init failed: ${errorReason(error)}\n`);
    return 1;
  }
}
