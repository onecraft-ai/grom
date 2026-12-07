import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  AnalysisContainerNotStartedError,
  trustedDockerExecutable,
} from "../analysis-container.js";
import { createAnalysisEnvironment } from "../analysis-process.js";
import { GROM_VERSION } from "../version.js";
import type { ClaudeRuntimeMode } from "./claude-agent-turn.js";
import { claudeMessagesGatewayReady, parseAnthropicCustomHeaders } from "./claude-auth-status.js";
import { ClaudeSubscriptionEngine } from "./claude-subscription-engine.js";
import { CodexSubscriptionEngine } from "./codex-subscription-engine.js";
import type { AgenticToolEventV1, EngineAdapter } from "./contract.js";

export type LocalReviewProvider = "codex" | "claude";
export type LocalReviewCredential = "api_key" | "subscription" | "gateway";

// Preflight/usage problems the operator can fix; `message` is the full actionable text.
export class LocalReviewSetupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LocalReviewSetupError";
  }
}

const providers: readonly LocalReviewProvider[] = ["codex", "claude"];
const credentials: readonly LocalReviewCredential[] = ["api_key", "subscription", "gateway"];
const localImageId = /^sha256:[a-f0-9]{64}$/u;
const pinnedImage = /^(?:[a-z0-9][a-z0-9./:_-]*@)?sha256:[a-f0-9]{64}$/u;
const absentImage = /no such (?:image|object)/iu;
const dockerClientEnvironmentNames = [
  "DOCKER_CONFIG",
  "DOCKER_CONTEXT",
  "DOCKER_HOST",
  "HOME",
  "TMPDIR",
] as const;
const dockerInspectTimeoutMs = 10_000;
const dockerPullTimeoutMs = 10 * 60_000;
const portableDockerHint =
  "The portable way is to run `grom review-local` from the coordinator container.";

function present(environment: NodeJS.ProcessEnv, name: string): boolean {
  return (environment[name] ?? "").trim().length > 0;
}

function codexHomeDirectory(environment: NodeJS.ProcessEnv): string {
  const configured = environment.CODEX_HOME;
  return configured !== undefined && configured.trim().length > 0
    ? configured
    : join(homedir(), ".codex");
}

function isRegularFile(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isFile() === true;
}

function assertLocalReviewCredential(
  provider: LocalReviewProvider,
  credential: LocalReviewCredential,
  environment: NodeJS.ProcessEnv,
  runtime: ClaudeRuntimeMode,
): void {
  if (!providers.includes(provider)) {
    throw new LocalReviewSetupError("Unknown engine; use --engine codex|claude.");
  }
  if (!credentials.includes(credential)) {
    throw new LocalReviewSetupError(
      "Unknown credential mode; use --credential api_key|subscription|gateway.",
    );
  }
  if (provider === "codex") {
    if (credential === "api_key") {
      if (!present(environment, "OPENAI_API_KEY")) {
        throw new LocalReviewSetupError(
          "Codex api_key review requires OPENAI_API_KEY to be set to a non-empty value.",
        );
      }
      return;
    }
    if (credential === "subscription") {
      const authFile = join(codexHomeDirectory(environment), "auth.json");
      if (!isRegularFile(authFile)) {
        throw new LocalReviewSetupError(
          `Codex subscription review requires a signed-in auth.json in $CODEX_HOME or ~/.codex; ` +
            `none was found at ${authFile}. Run \`codex login\` or set CODEX_HOME.`,
        );
      }
      return;
    }
    throw new LocalReviewSetupError(
      "Codex does not support --credential gateway; use --credential api_key or subscription.",
    );
  }
  if (credential === "api_key") {
    if (!present(environment, "ANTHROPIC_API_KEY")) {
      throw new LocalReviewSetupError(
        "Claude api_key review requires ANTHROPIC_API_KEY to be set to a non-empty value.",
      );
    }
    return;
  }
  if (credential === "subscription") {
    if (runtime === "messages_api") {
      throw new LocalReviewSetupError(
        "The Claude messages_api runtime does not support --credential subscription; use " +
          "api_key or gateway, or set engine.providers.claude.runtime to agent_sdk.",
      );
    }
    const home = environment.GROM_CLAUDE_HOME ?? "";
    const stat = home.trim().length === 0 ? undefined : statSync(home, { throwIfNoEntry: false });
    if (stat === undefined || !stat.isDirectory()) {
      throw new LocalReviewSetupError(
        "Claude subscription review requires GROM_CLAUDE_HOME set to an existing directory " +
          "holding the Claude credential.",
      );
    }
    // The container layer refuses a credential directory readable by others; say so up front.
    if ((stat.mode & 0o077) !== 0) {
      throw new LocalReviewSetupError(
        "GROM_CLAUDE_HOME must not be accessible to group or others; run `chmod 700` on it.",
      );
    }
    return;
  }
  if (runtime === "messages_api") {
    if (!claudeMessagesGatewayReady(environment)) {
      throw new LocalReviewSetupError(
        "Claude messages_api gateway review requires ANTHROPIC_BASE_URL and either " +
          "ANTHROPIC_AUTH_TOKEN or an x-api-key or authorization header in " +
          "ANTHROPIC_CUSTOM_HEADERS to be set to non-empty values.",
      );
    }
  } else if (
    !present(environment, "ANTHROPIC_BASE_URL") ||
    (!present(environment, "ANTHROPIC_AUTH_TOKEN") &&
      !present(environment, "CLAUDE_CODE_OAUTH_TOKEN"))
  ) {
    throw new LocalReviewSetupError(
      "Claude gateway review requires ANTHROPIC_BASE_URL and either ANTHROPIC_AUTH_TOKEN or " +
        "CLAUDE_CODE_OAUTH_TOKEN to be set to non-empty values.",
    );
  }
  const caPath = environment.GROM_CLAUDE_GATEWAY_CA ?? "";
  if (caPath.length > 0 && !isRegularFile(caPath)) {
    throw new LocalReviewSetupError(
      "GROM_CLAUDE_GATEWAY_CA must point to an existing PEM certificate file.",
    );
  }
}

export function resolveLocalReviewProvider(input: {
  readonly engine?: LocalReviewProvider;
  readonly credential?: LocalReviewCredential;
  readonly runtime?: ClaudeRuntimeMode;
  readonly environment?: NodeJS.ProcessEnv;
}): { readonly provider: LocalReviewProvider; readonly credential: LocalReviewCredential } {
  const environment = input.environment ?? process.env;
  const credential = input.credential ?? "api_key";
  let provider = input.engine;
  if (provider === undefined) {
    if (credential !== "api_key") {
      throw new LocalReviewSetupError(
        `--engine codex|claude is required with --credential ${credential}.`,
      );
    }
    const openai = present(environment, "OPENAI_API_KEY");
    const anthropic = present(environment, "ANTHROPIC_API_KEY");
    if (openai && anthropic) {
      throw new LocalReviewSetupError(
        "Both OPENAI_API_KEY and ANTHROPIC_API_KEY are set; choose the provider explicitly with " +
          "--engine codex|claude.",
      );
    }
    if (!openai && !anthropic) {
      throw new LocalReviewSetupError(
        "No provider credential found: set OPENAI_API_KEY (Codex) or ANTHROPIC_API_KEY (Claude), " +
          "or use --engine codex|claude with --credential subscription.",
      );
    }
    provider = openai ? "codex" : "claude";
  }
  assertLocalReviewCredential(provider, credential, environment, input.runtime ?? "agent_sdk");
  return Object.freeze({ provider, credential });
}

// Local reviews and the stand use the standard auth headers by default. Hosted deployments also
// protect custom gateway credentials carried by arbitrary header names.
const credentialHeaderNamePattern = /(?:auth|key|token|secret|password|cookie|session)/iu;

export function anthropicGatewayHeaderSecrets(
  environment: NodeJS.ProcessEnv,
  scope: "authentication" | "credential_headers" = "authentication",
): string[] {
  let headers: Record<string, string>;
  try {
    headers = parseAnthropicCustomHeaders(environment.ANTHROPIC_CUSTOM_HEADERS);
  } catch {
    return [];
  }
  return Object.entries(headers).flatMap(([name, value]) => {
    const lower = name.toLowerCase();
    const isAuthHeader = lower === "x-api-key" || lower === "authorization";
    const included =
      isAuthHeader || (scope === "credential_headers" && credentialHeaderNamePattern.test(lower));
    if (value.length === 0 || !included) {
      return [];
    }
    // Protect the bare authorization credential even when the scheme is absent from the output.
    const credential = lower === "authorization" ? /^\S+\s+(\S.*)$/u.exec(value)?.[1] : undefined;
    return credential === undefined ? [value] : [value, credential];
  });
}

export function localReviewSecrets(environment: NodeJS.ProcessEnv = process.env): {
  readonly controlPlaneForbiddenCredentials: readonly string[];
  readonly computeForbiddenCredentials: readonly string[];
} {
  const values = (names: readonly string[]): string[] =>
    names.flatMap((name) => {
      const raw = environment[name];
      if (raw === undefined || raw.trim().length === 0) return [];
      const trimmed = raw.trim();
      return trimmed === raw ? [raw] : [raw, trimmed];
    });
  // Provider keys are handed to the networked provider control plane on purpose, and the container
  // layer rejects a value that is both allowed and forbidden, so only the offline compute side and
  // tool arguments forbid them.
  const controlPlane = values(["GITHUB_TOKEN", "GH_TOKEN"]);
  const compute = [
    ...controlPlane,
    ...values([
      "OPENAI_API_KEY",
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "CLAUDE_CODE_OAUTH_TOKEN",
    ]),
    ...anthropicGatewayHeaderSecrets(environment),
  ];
  return Object.freeze({
    controlPlaneForbiddenCredentials: Object.freeze(controlPlane),
    computeForbiddenCredentials: Object.freeze(compute),
  });
}

export function defaultLocalReviewImage(
  provider: LocalReviewProvider,
  runtime: ClaudeRuntimeMode = "agent_sdk",
): string {
  if (provider === "codex") return `ghcr.io/onecraft-ai/grom-codex:${GROM_VERSION}`;
  // Only the messages_api image is published; the agent_sdk image bundles a proprietary SDK and
  // is never published, so its default is a locally built tag.
  return runtime === "messages_api"
    ? `ghcr.io/onecraft-ai/grom-claude-messages:${GROM_VERSION}`
    : `grom-claude:${GROM_VERSION}`;
}

export const claudeRuntimeImageLabel = "org.onecraft-ai.grom.claude-runtime";

// The published messages_api image carries the runtime label; a locally built agent_sdk image has
// none, so an unlabelled image counts as agent_sdk.
export function claudeImageRuntimeMismatch(
  runtime: ClaudeRuntimeMode,
  label: string | null,
): string | undefined {
  if (runtime === "messages_api") {
    return label === "messages_api"
      ? undefined
      : `The Claude messages_api runtime requires an image labelled ${claudeRuntimeImageLabel}=` +
          `messages_api, such as ghcr.io/onecraft-ai/grom-claude-messages, but the image is ` +
          `${label === null ? "unlabelled" : `labelled ${JSON.stringify(label)}`}.`;
  }
  return label === "messages_api"
    ? `The Claude agent_sdk runtime cannot run an image labelled ${claudeRuntimeImageLabel}=` +
        "messages_api; build grom-claude from docker/claude.Dockerfile, or set " +
        "engine.providers.claude.runtime to messages_api."
    : undefined;
}

export interface LocalDockerResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function assertImageReference(ref: string): void {
  const hasControlOrSpace = [...ref].some((character) => {
    const code = character.codePointAt(0) ?? 0;
    return code <= 0x20 || code === 0x7f;
  });
  if (ref.length === 0 || ref.startsWith("-") || hasControlOrSpace) {
    throw new LocalReviewSetupError(
      "Image reference must be a non-empty tag, <repo>@sha256:<digest>, or sha256:<image id> " +
        "without whitespace, control characters, or a leading dash.",
    );
  }
}

function trustedDocker(): string {
  try {
    return trustedDockerExecutable();
  } catch (error) {
    const reason =
      error instanceof AnalysisContainerNotStartedError
        ? error.message
        : `Docker CLI is unavailable (${error instanceof Error ? error.message : "unknown error"})`;
    throw new LocalReviewSetupError(`${reason}. ${portableDockerHint}`);
  }
}

// The lookup must see the same daemon the review containers will use, so it inherits exactly the
// Docker client variables the container layer passes and nothing else.
function runLocalDocker(args: readonly string[]): LocalDockerResult {
  const result = spawnSync(trustedDocker(), [...args], {
    encoding: "utf8",
    env: createAnalysisEnvironment(process.env, dockerClientEnvironmentNames, []),
    shell: false,
    timeout: args[0] === "pull" ? dockerPullTimeoutMs : dockerInspectTimeoutMs,
    maxBuffer: 16 * 1024 * 1024,
  });
  const stderr = [result.stderr ?? "", result.error?.message ?? ""]
    .filter((text) => text.length > 0)
    .join("\n");
  return { status: result.status, stdout: result.stdout ?? "", stderr };
}

function dockerFailure(action: string, ref: string, result: LocalDockerResult): never {
  const detail = result.stderr.trim();
  throw new LocalReviewSetupError(
    `Docker failed to ${action} image ${ref}${detail.length > 0 ? `: ${detail}` : ""}. ` +
      "The Docker daemon must be reachable from this process.",
  );
}

export function resolveDigestPinnedImage(input: {
  readonly image?: string;
  readonly defaultTag: string;
  readonly pull: boolean;
  readonly runtime?: ClaudeRuntimeMode;
  readonly docker?: (args: readonly string[]) => LocalDockerResult;
}): string {
  const ref = input.image ?? input.defaultTag;
  assertImageReference(ref);
  const docker = input.docker ?? runLocalDocker;
  const inspect = (): LocalDockerResult => docker(["image", "inspect", "--format", "{{.Id}}", ref]);
  let inspected = inspect();
  if (inspected.status !== 0) {
    if (inspected.status === null || !absentImage.test(inspected.stderr)) {
      dockerFailure("inspect", ref, inspected);
    }
    if (localImageId.test(ref)) {
      throw new LocalReviewSetupError(
        `Image ${ref} is not present locally, and a bare image ID cannot be pulled; build or load ` +
          "the image, or pass a tag or <repo>@sha256:<digest> reference.",
      );
    }
    if (!input.pull) {
      // Only the agent_sdk Claude image is unpublishable; the hint would mislead a Codex or
      // messages_api operator, whose images can be pulled.
      const claudeHint =
        input.runtime !== "messages_api" && /claude/iu.test(ref)
          ? " The Claude provider image is never published and must be built from docker/claude.Dockerfile."
          : "";
      throw new LocalReviewSetupError(
        `Image ${ref} is not present locally; build it or rerun with --pull.${claudeHint}`,
      );
    }
    const pulled = docker(["pull", ref]);
    if (pulled.status !== 0) dockerFailure("pull", ref, pulled);
    inspected = inspect();
    if (inspected.status !== 0) dockerFailure("inspect", ref, inspected);
  }
  const id = inspected.stdout.trim();
  if (!localImageId.test(id)) {
    throw new LocalReviewSetupError(
      `Docker returned an unexpected image ID for ${ref}; expected sha256:<64 hex>.`,
    );
  }
  return id;
}

// Returns the runtime label of a present image, or null when the image has none.
export function claudeImageRuntimeLabel(
  image: string,
  docker: (args: readonly string[]) => LocalDockerResult = runLocalDocker,
): string | null {
  assertImageReference(image);
  const inspected = docker(["image", "inspect", "--format", "{{json .Config.Labels}}", image]);
  if (inspected.status !== 0) dockerFailure("inspect the labels of", image, inspected);
  let labels: unknown;
  try {
    labels = JSON.parse(inspected.stdout);
  } catch {
    labels = undefined;
  }
  if (labels === null) return null;
  if (labels === undefined || typeof labels !== "object" || Array.isArray(labels)) {
    throw new LocalReviewSetupError(`Docker returned unreadable labels for image ${image}.`);
  }
  const value = (labels as Record<string, unknown>)[claudeRuntimeImageLabel];
  if (value === undefined) return null;
  if (typeof value !== "string") {
    throw new LocalReviewSetupError(`Docker returned unreadable labels for image ${image}.`);
  }
  return value;
}

export function assertClaudeImageRuntime(input: {
  readonly image: string;
  readonly runtime: ClaudeRuntimeMode;
  readonly docker?: (args: readonly string[]) => LocalDockerResult;
}): void {
  const mismatch = claudeImageRuntimeMismatch(
    input.runtime,
    claudeImageRuntimeLabel(input.image, input.docker),
  );
  if (mismatch !== undefined) throw new LocalReviewSetupError(`Image ${input.image}: ${mismatch}`);
}

export function createLocalReviewAdapter(input: {
  readonly provider: LocalReviewProvider;
  readonly credential: LocalReviewCredential;
  readonly runtime?: ClaudeRuntimeMode;
  readonly providerImage: string;
  readonly computeImage: string;
  readonly model: string;
  readonly effort: "medium" | "high" | "xhigh";
  readonly environment?: NodeJS.ProcessEnv;
  readonly stateRoot: string;
}): {
  readonly adapter: EngineAdapter;
  readonly toolCallCounts: () => Readonly<Record<string, number>>;
  readonly cleanup: () => void;
} {
  // The engines read provider variables from process.env themselves when they start containers;
  // `environment` drives validation, secret lists, and credential paths only, so passing a custom
  // object does not isolate the engines from the process environment.
  const environment = input.environment ?? process.env;
  const runtime = input.runtime ?? "agent_sdk";
  assertLocalReviewCredential(input.provider, input.credential, environment, runtime);
  for (const [name, image] of [
    ["provider", input.providerImage],
    ["compute", input.computeImage],
  ] as const) {
    if (!pinnedImage.test(image)) {
      throw new LocalReviewSetupError(`The ${name} image must be pinned as sha256:<image id>.`);
    }
  }
  const secrets = localReviewSecrets(environment);
  const counts = new Map<string, number>();
  const onToolEvent = async (event: AgenticToolEventV1): Promise<void> => {
    counts.set(event.tool, (counts.get(event.tool) ?? 0) + 1);
  };
  const toolCallCounts = (): Readonly<Record<string, number>> =>
    Object.freeze(
      Object.fromEntries(
        [...counts.entries()].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
      ),
    );
  let isolatedCodexHome: string | null = null;
  let sourceCodexAuthPath: string | null = null;
  let initialCodexAuthBytes: Buffer | null = null;
  const syncRotatedCodexAuth = (): Error | null => {
    if (
      isolatedCodexHome === null ||
      sourceCodexAuthPath === null ||
      initialCodexAuthBytes === null
    ) {
      return null;
    }
    let current: Buffer;
    try {
      current = readFileSync(join(isolatedCodexHome, "auth.json"));
      if (Buffer.compare(current, initialCodexAuthBytes) === 0) return null;
      const parsed: unknown = JSON.parse(current.toString("utf8"));
      if (parsed === null || Array.isArray(parsed) || typeof parsed !== "object") return null;
    } catch {
      return null;
    }
    try {
      writeFileSync(sourceCodexAuthPath, current, { mode: 0o600 });
      return null;
    } catch (error) {
      return error instanceof Error ? error : new Error(String(error));
    }
  };
  const cleanup = (): void => {
    if (isolatedCodexHome === null) return;
    const sourcePath = sourceCodexAuthPath;
    const writeError = syncRotatedCodexAuth();
    rmSync(isolatedCodexHome, { recursive: true, force: true });
    isolatedCodexHome = null;
    sourceCodexAuthPath = null;
    initialCodexAuthBytes = null;
    if (writeError !== null) {
      throw new LocalReviewSetupError(
        `Codex rotated auth.json during the run, but writing the updated token back to ${sourcePath ?? "auth.json"} failed (${writeError.message}); the host refresh token is now stale — run \`codex login\` and keep auth.json mounted read-write`,
      );
    }
  };
  const shared = {
    image: input.providerImage,
    computeImage: input.computeImage,
    model: input.model,
    effort: input.effort,
    forbiddenCredentialValues: secrets.controlPlaneForbiddenCredentials,
    computeForbiddenCredentialValues: secrets.computeForbiddenCredentials,
    onToolEvent,
  };
  try {
    let adapter: EngineAdapter;
    if (input.provider === "codex") {
      if (input.credential === "subscription") {
        // Only auth.json is copied: the operator's Codex home may hold config, history, and other
        // sessions that the provider container must never see. Codex ChatGPT refresh tokens are
        // single-use, so any rotated token written to the isolated copy is persisted back on exit.
        sourceCodexAuthPath = join(codexHomeDirectory(environment), "auth.json");
        initialCodexAuthBytes = readFileSync(sourceCodexAuthPath);
        isolatedCodexHome = mkdtempSync(join(input.stateRoot, "codex-home-"));
        chmodSync(isolatedCodexHome, 0o700);
        const target = join(isolatedCodexHome, "auth.json");
        writeFileSync(target, initialCodexAuthBytes, { mode: 0o600 });
        chmodSync(target, 0o600);
        adapter = new CodexSubscriptionEngine({
          ...shared,
          credential: "subscription",
          codexHomePath: isolatedCodexHome,
        });
      } else {
        adapter = new CodexSubscriptionEngine({ ...shared, credential: "api_key" });
      }
    } else if (input.credential === "subscription") {
      adapter = new ClaudeSubscriptionEngine({
        ...shared,
        runtime,
        credential: "subscription",
        claudeHomePath: environment.GROM_CLAUDE_HOME ?? "",
      });
    } else if (input.credential === "gateway") {
      const gatewayCaPath = environment.GROM_CLAUDE_GATEWAY_CA ?? "";
      adapter = new ClaudeSubscriptionEngine({
        ...shared,
        runtime,
        credential: "gateway",
        ...(gatewayCaPath.length === 0 ? {} : { gatewayCaPath }),
      });
    } else {
      adapter = new ClaudeSubscriptionEngine({ ...shared, runtime, credential: "api_key" });
    }
    return Object.freeze({ adapter, toolCallCounts, cleanup });
  } catch (error) {
    cleanup();
    throw error;
  }
}
