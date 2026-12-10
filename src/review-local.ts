import { randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync, readSync, rmSync } from "node:fs";
import { basename, resolve } from "node:path";
import { crc32 } from "node:zlib";
import { sweepAbandonedLocalContainers } from "./analysis-container.js";
import {
  type EngineEffort,
  engineEfforts,
  digestJson,
  EngineExecutionError,
  type EngineAdapterResult,
  engineAdapterProtocolVersion,
  executeEngine,
  type JsonValue,
  localArtifactMaxBytes,
  type LocalReviewArtifact,
  type ReviewEngineRequest,
  reviewContractVersion,
  reviewSchemaId,
} from "./engines/contract.js";
import {
  createLocalReviewAdapter,
  type LocalReviewCredential,
  type LocalReviewProvider,
  localReviewSecrets,
  resolveLocalReviewProvider,
} from "./engines/local-review-engine.js";
import {
  findingScopeKey,
  normalizedFindingFingerprint,
  reducedFindingLocation,
  reducedFindingPointKey,
} from "./finding-fingerprint.js";
import { createLocalGitReviewSource, createLocalSyntheticSnapshot } from "./git-review-source.js";
import { resolveRepositoryEnvironment } from "./github-repository-snapshot.js";
import { buildLocalReviewContext, type LocalReviewBrief } from "./github-review-context.js";
import {
  type GromConfig,
  parseGromConfig,
  resolveGromConfig,
  resolveOutputLanguage,
} from "./grom-config.js";
import {
  evaluateValidatedReview,
  ReviewWorkflowError,
  sanitizePriorFindingStatuses,
  subjectEvidence,
} from "./review-delivery.js";
import { createReviewPolicy, type ReviewDecisionReason } from "./review-policy.js";
import { createReviewPublicationPlan } from "./review-renderer.js";
import {
  hasMaterialContextGap,
  matchesFindingLocation,
  matchesLocalPriorReviewInput,
  type ReviewFindingV5,
  secretFreeReviewOutput,
  validateContextManifest,
  validateReviewOutput,
  withSanitizedPriorFindingStatuses,
} from "./review-validation.js";
import { visibleText } from "./repository-tool-broker.js";
import {
  defaultLocalReviewIo,
  failureCode,
  failureReason,
  parseLocalReviewFlags,
  parseLocalReviewLimits,
  readRegularTextFile,
  redactSecrets,
  repositoryTopLevel,
  resolveCommit,
  resolveEffectiveSandbox,
  resolveLocalReviewImages,
  type ReviewLocalDependencies,
  ReviewLocalFailure,
  type ReviewLocalIo,
} from "./local-review-helpers.js";
export type { ReviewLocalDependencies, ReviewLocalIo } from "./local-review-helpers.js";
import { createOperatorProbeDirectory, sweepAbandonedLocalDirectories } from "./runtime-paths.js";

const maxArtifacts = 20;
// Base64 expansion leaves room for other context in Bedrock's 25 MB request body.
const maxTotalArtifactBytes = 16 * 1024 * 1024;
const maxArtifactDimension = 8_000;
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

export const reviewLocalUsage = `Usage: grom review-local <base> (<head> | --head <rev> | --staged | --working-tree [--include-untracked])
    [--repo-root <path>] [--engine codex|claude]
    [--credential api_key|subscription|gateway] [--codex-profile <dir>] [--lock-wait <seconds>]
    [--model <id>] [--effort low|medium|high|xhigh] [--language en|ru] [--config <path>]
    [--task-file <path>] [--author-notes-file <path>] [--artifact <path>]...
    [--prior-review <path>]
    [--format markdown|json] [--memory-mb <int>] [--cpus <num>] [--pids-limit <int>]
    [--image <ref>] [--compute-image <ref>] [--pull] [--repository <owner/name>]
  grom review-local --help

Runs one exact-head agentic review of merge-base(<base>, <head>)..<head> in a local Git
checkout and prints it to stdout. GROM makes no GitHub API request and passes no GitHub
credential and keeps no database. Progress and diagnostics
go to stderr. Without --task-file the review declares the change intent as missing.

Options:
  --head <rev>               Committed head (alternative to positional <head>)
  --staged                   Review a synthetic snapshot of the staged Git index
  --working-tree             Review tracked working-tree changes relative to HEAD
  --include-untracked        Include non-ignored untracked files with --working-tree
  --repo-root <path>         Local Git checkout (default: the current directory)
  --engine codex|claude      Provider; with the default api_key credential it may be inferred
                             when exactly one of OPENAI_API_KEY / ANTHROPIC_API_KEY is set
  --credential <mode>        api_key (default; OPENAI_API_KEY or ANTHROPIC_API_KEY),
                             subscription (Codex dedicated auth-only profile via --codex-profile or
                             GROM_LOCAL_CODEX_PROFILE, mode 0700 with auth.json and no config.toml;
                             Claude GROM_CLAUDE_HOME, agent_sdk runtime only), gateway (Claude only; ANTHROPIC_BASE_URL plus
                             ANTHROPIC_AUTH_TOKEN, or with the agent_sdk runtime
                             CLAUDE_CODE_OAUTH_TOKEN, or with the messages_api runtime an x-api-key
                             or authorization header in ANTHROPIC_CUSTOM_HEADERS); with --engine
                             and --config, an omitted --credential inherits gateway or api_key from
                             the config, while subscription always requires explicit --credential
                             subscription
  --codex-profile <dir>      Dedicated auth-only Codex profile directory for --credential
                             subscription (overrides GROM_LOCAL_CODEX_PROFILE; locked exclusively)
  --lock-wait <seconds>      Seconds to wait if the Codex profile is locked (default: 0, fail fast)
  --model <id>               Model (default: engine.providers.<provider>.models.review)
  --effort <level>           low, medium, high, or xhigh (default: .effort.review)
  --language <lang>          en or ru (overrides output.language in config; with
                             output.language: auto and no --language, the language follows the
                             supplied task and author notes, defaulting to en)
  --task-file <path>         UTF-8 file with the task brief: what the change must achieve, its
                             scope boundaries, and pointers to specifications in the repository.
                             It becomes the stated intent as untrusted operator input and never
                             overrides exact-base instructions
  --author-notes-file <path> UTF-8 file with the author's notes and claims (what was done or
                             tested). They are untrusted claims to verify, never the intent and
                             never an override of exact-base policy
  --artifact <path>          PNG screenshot for artifact_view. Repeat up to ${String(maxArtifacts)} times.
                             Limits are ${String(localArtifactMaxBytes / 1_000_000)} MB per file, ${String(maxTotalArtifactBytes / (1024 * 1024))} MiB total, and ${String(maxArtifactDimension)} pixels per side
  --prior-review <path>      Previous successful --format json output for the same repository
                             and base revision. Starts the next round over the full merge-base diff
  --config <path>            Instance configuration YAML (default: built-in defaults); the
                             repository's exact-base .grom/grom.yaml always applies, and
                             engine.providers.claude.runtime selects agent_sdk (default) or
                             messages_api
  --format markdown|json     Output format (default: markdown)
  --memory-mb <int>          Container memory limit in MiB (overrides sandbox.memoryBytes)
  --cpus <num>               Container CPU limit (overrides sandbox.cpus)
  --pids-limit <int>         Container PID limit (overrides sandbox.pidsLimit)
  --image <ref>              Provider image (default: the release image of this version; for
                             the Claude agent_sdk runtime the locally built grom-claude tag)
  --compute-image <ref>      Offline repository-tool image (default: the provider image)
  --pull                     Pull an image that is absent locally
  --repository <owner/name>  Label for the review identity (default: local/repository)
  -h, --help                 Show this help

Exit codes: 0 a review was produced (any verdict), 1 technical failure, 2 usage error.
`;

type OutputLanguage = "en" | "ru";

export interface ReviewLocalOptions {
  readonly base: string;
  readonly head?: string;
  readonly staged?: boolean;
  readonly workingTree?: boolean;
  readonly includeUntracked?: boolean;
  readonly repoRoot?: string;
  readonly engine?: LocalReviewProvider;
  readonly credential?: LocalReviewCredential;
  readonly codexProfile?: string;
  readonly lockWaitSeconds?: number;
  readonly model?: string;
  readonly effort?: EngineEffort;
  readonly language?: OutputLanguage;
  readonly config?: string;
  readonly taskFile?: string;
  readonly authorNotesFile?: string;
  readonly artifactPaths?: readonly string[];
  readonly priorReview?: string;
  readonly format: "markdown" | "json";
  readonly memoryMb?: number;
  readonly cpus?: number;
  readonly pidsLimit?: number;
  readonly image?: string;
  readonly computeImage?: string;
  readonly pull: boolean;
  readonly repository: { readonly owner: string; readonly name: string };
}

const valueFlags: ReadonlySet<string> = new Set([
  "--head",
  "--repo-root",
  "--engine",
  "--credential",
  "--codex-profile",
  "--lock-wait",
  "--model",
  "--effort",
  "--language",
  "--config",
  "--task-file",
  "--author-notes-file",
  "--artifact",
  "--prior-review",
  "--format",
  "--memory-mb",
  "--cpus",
  "--pids-limit",
  "--image",
  "--compute-image",
  "--repository",
]);

const switchFlags: ReadonlySet<string> = new Set([
  "--pull",
  "--staged",
  "--working-tree",
  "--include-untracked",
]);

const enumFlags: Readonly<Record<string, readonly string[]>> = {
  "--engine": ["codex", "claude"],
  "--credential": ["api_key", "subscription", "gateway"],
  "--effort": engineEfforts,
  "--language": ["en", "ru"],
  "--format": ["markdown", "json"],
};

// Returns `null` for any usage error so the caller prints the usage and exits with code 2.
export function parseReviewLocalArguments(
  values: readonly string[],
): ReviewLocalOptions | "help" | null {
  if (values.some((value) => value === "--help" || value === "-h")) return "help";
  const parsed = parseLocalReviewFlags(
    values,
    valueFlags,
    enumFlags,
    [...switchFlags],
    ["--artifact"],
  );
  if (parsed === null) return null;
  const { flags, positionals, switches, repeatable } = parsed;
  const artifactPaths = repeatable.get("--artifact") ?? [];
  const [base, positionalHead] = positionals;
  const explicitHead = flags.get("--head");
  const head = explicitHead ?? positionalHead;
  if (positionals.length > 2 || base === undefined) return null;
  if (
    !switches.has("--staged") &&
    !switches.has("--working-tree") &&
    !switches.has("--include-untracked") &&
    (head === undefined || (positionalHead !== undefined && explicitHead !== undefined))
  ) {
    return null;
  }
  const repository = parseRepositoryLabel(flags.get("--repository") ?? "local/repository");
  if (repository === null) return null;
  const resources = parseLocalReviewLimits(flags);
  if (resources === null) return null;
  const optional = <K extends string>(key: K, flag: string) => {
    const value = flags.get(flag);
    return value === undefined ? {} : ({ [key]: value } as Record<K, string>);
  };
  return {
    base,
    ...(head === undefined ? {} : { head }),
    ...(switches.has("--staged") ? { staged: true } : {}),
    ...(switches.has("--working-tree") ? { workingTree: true } : {}),
    ...(switches.has("--include-untracked") ? { includeUntracked: true } : {}),
    ...optional("repoRoot", "--repo-root"),
    ...(optional("engine", "--engine") as { engine?: LocalReviewProvider }),
    ...(optional("credential", "--credential") as { credential?: LocalReviewCredential }),
    ...optional("codexProfile", "--codex-profile"),
    ...resources,
    ...optional("model", "--model"),
    ...(optional("effort", "--effort") as { effort?: EngineEffort }),
    ...(optional("language", "--language") as { language?: OutputLanguage }),
    ...optional("config", "--config"),
    ...optional("taskFile", "--task-file"),
    ...optional("authorNotesFile", "--author-notes-file"),
    ...(artifactPaths.length === 0 ? {} : { artifactPaths }),
    ...optional("priorReview", "--prior-review"),
    format: flags.get("--format") === "json" ? "json" : "markdown",
    ...optional("image", "--image"),
    ...optional("computeImage", "--compute-image"),
    pull: switches.has("--pull"),
    repository,
  };
}

function parseRepositoryLabel(
  value: string,
): { readonly owner: string; readonly name: string } | null {
  const parts = value.split("/");
  const [owner, name] = parts;
  if (parts.length !== 2 || !owner || !name) return null;
  if (!/^[A-Za-z0-9._-]+$/u.test(owner) || !/^[A-Za-z0-9._-]+$/u.test(name)) return null;
  return { owner, name };
}

const localFindingIdentity = { installationId: "1", repositoryId: "1", subjectNumber: 1 };

type LocalFindingPoint = {
  readonly category: ReviewFindingV5["category"];
  readonly location: unknown;
};

type LocalPublishedFinding = LocalFindingPoint & {
  readonly fingerprint?: string;
  readonly title: string;
} & ({ readonly body: string } | { readonly claim: string });

function readArtifact(
  path: string,
  index: number,
  knownSecrets: readonly string[],
  remainingBytes: number,
): LocalReviewArtifact {
  const fail = (reason: string): never => {
    const safePath = redactSecrets(visibleText(path, knownSecrets), knownSecrets);
    throw new ReviewLocalFailure(`--artifact ${JSON.stringify(safePath)} ${reason}`);
  };
  let fd: number | undefined;
  let bytes: Buffer;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile()) fail("is not a regular file");
    if (stat.size > localArtifactMaxBytes) fail("exceeds the PNG size limit");
    if (stat.size > remainingBytes) {
      fail(
        `would exceed the total PNG size limit of ${String(maxTotalArtifactBytes / (1024 * 1024))} MiB`,
      );
    }
    // Read one extra byte so a file that grows after fstat cannot bypass the limit.
    const buffer = Buffer.allocUnsafe(stat.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const count = readSync(fd, buffer, offset, buffer.length - offset, offset);
      if (count === 0) break;
      offset += count;
    }
    if (offset !== stat.size) fail("changed size while being read");
    bytes = buffer.subarray(0, offset);
  } catch (error) {
    if (error instanceof ReviewLocalFailure) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    return fail(`cannot be read${code === undefined ? "" : ` (${code})`}`);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  if (
    bytes.length < 33 ||
    !bytes.subarray(0, 8).equals(pngSignature) ||
    bytes.readUInt32BE(8) !== 13 ||
    bytes.toString("latin1", 12, 16) !== "IHDR"
  ) {
    fail("is not a PNG with a complete IHDR");
  }
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  if (width < 1 || height < 1 || width > maxArtifactDimension || height > maxArtifactDimension) {
    fail("has PNG dimensions outside the allowed range");
  }
  const bitDepth = bytes.readUInt8(24);
  const colorType = bytes.readUInt8(25);
  const bitDepths: Readonly<Record<number, readonly number[]>> = {
    0: [1, 2, 4, 8, 16],
    2: [8, 16],
    3: [1, 2, 4, 8],
    4: [8, 16],
    6: [8, 16],
  };
  if (
    !bitDepths[colorType]?.includes(bitDepth) ||
    bytes.readUInt8(26) !== 0 ||
    bytes.readUInt8(27) !== 0 ||
    bytes.readUInt8(28) > 1 ||
    !hasPngChunks(bytes)
  ) {
    fail("has invalid PNG chunks");
  }
  if (!secretFreeReviewOutput(bytes.toString("utf8"), knownSecrets)) {
    throw new ReviewLocalFailure(`--artifact #${String(index + 1)} contains a credential value`);
  }
  const data = bytes.toString("base64");
  const id = `artifact-${String(index + 1)}`;
  const name = redactSecrets(visibleText(basename(path), knownSecrets), knownSecrets);
  return Object.freeze({
    id,
    name: secretFreeReviewOutput(name, []) ? name : "[redacted]",
    width,
    height,
    byteLength: bytes.length,
    // Keep this identity distinct from repository evidence even if it reads the same bytes.
    contentDigest: digestJson({ provenance: "operator_artifact", id, data }),
    image: Object.freeze({ mimeType: "image/png", data }),
  });
}

// Validate the container without decompressing untrusted pixels or ancillary data.
function hasPngChunks(bytes: Buffer): boolean {
  let hasImageData = false;
  for (let offset = 8; offset + 12 <= bytes.length; ) {
    const length = bytes.readUInt32BE(offset);
    const checksum = offset + 8 + length;
    if (checksum + 4 > bytes.length) return false;
    const type = bytes.toString("latin1", offset + 4, offset + 8);
    if (crc32(bytes.subarray(offset + 4, checksum)) !== bytes.readUInt32BE(checksum)) return false;
    if (type === "IHDR" && offset !== 8) return false;
    if (type === "IDAT" && length > 0) hasImageData = true;
    if (type === "IEND") return hasImageData && length === 0 && checksum + 4 === bytes.length;
    offset = checksum + 4;
  }
  return false;
}

type LocalCarriedFinding = Omit<LocalFindingPoint, "location"> & {
  readonly fingerprint: string;
  readonly title: string;
  readonly claim: string;
  readonly location: ReviewFindingV5["location"];
};

interface PriorLocalReviewEnvelope {
  readonly repository: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly round: number;
  readonly findings: readonly LocalPublishedFinding[];
  readonly suppressedFindings?: readonly { readonly finding: LocalFindingPoint }[];
  readonly carriedPriorFindings?: readonly (Omit<LocalCarriedFinding, "location"> &
    Pick<LocalFindingPoint, "location">)[];
  readonly delta?: { readonly seenPoints?: readonly LocalFindingPoint[] } | null;
}

function readPriorReview(path: string, repository: string) {
  const raw = readRegularTextFile("--prior-review", path);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ReviewLocalFailure("--prior-review is not valid JSON");
  }
  if (!matchesLocalPriorReviewInput(parsed)) {
    throw new ReviewLocalFailure("--prior-review does not match local-review.v1");
  }
  const envelope = parsed as PriorLocalReviewEnvelope | { readonly status: "failed" };
  if ("status" in envelope) {
    throw new ReviewLocalFailure("--prior-review must be a successful review");
  }
  if (envelope.repository !== repository) {
    throw new ReviewLocalFailure(
      `--prior-review repository mismatch: expected ${repository}, got ${envelope.repository}`,
    );
  }
  const round = envelope.round + 1;
  if (!Number.isSafeInteger(round)) {
    throw new ReviewLocalFailure("--prior-review round cannot be incremented safely");
  }
  const locationOf = (location: unknown): ReviewFindingV5["location"] => {
    if (!matchesFindingLocation(location)) {
      throw new ReviewLocalFailure("--prior-review contains an invalid finding location");
    }
    return location;
  };
  const findings = new Map<string, LocalCarriedFinding>();
  for (const finding of envelope.findings) {
    const { category, title, fingerprint } = finding;
    const location = locationOf(finding.location);
    const body = "body" in finding ? finding.body : finding.claim;
    const id =
      fingerprint ??
      normalizedFindingFingerprint({
        ...localFindingIdentity,
        finding: { category, location, body },
      });
    if (findings.has(id)) {
      throw new ReviewLocalFailure("--prior-review contains duplicate finding fingerprints");
    }
    findings.set(id, { fingerprint: id, title, category, location, claim: body });
  }
  for (const finding of envelope.carriedPriorFindings ?? []) {
    const location = locationOf(finding.location);
    if (!findings.has(finding.fingerprint)) {
      findings.set(finding.fingerprint, { ...finding, location });
    }
  }
  const seenPoints = [
    ...(envelope.delta?.seenPoints ?? []),
    ...(envelope.suppressedFindings ?? []).map(({ finding }) => finding),
  ].map(({ category, location }) => ({ category, location: locationOf(location) }));
  return {
    baseSha: envelope.baseSha,
    headSha: envelope.headSha,
    round,
    findings: [...findings.values()],
    seenPoints,
  };
}

function withoutConfidence(finding: ReviewFindingV5): Record<string, unknown> {
  const { confidence: _confidence, ...published } = finding;
  return published;
}

function redactTraceValue(value: JsonValue, secrets: readonly string[]): JsonValue {
  if (typeof value === "string") return redactSecrets(value, secrets);
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => redactTraceValue(item, secrets));
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, redactTraceValue(item, secrets)]),
  );
}

function toolBreakdown(counts: Readonly<Record<string, number>>): {
  readonly total: number;
  readonly byTool: Readonly<Record<string, number>>;
  readonly text: string;
} {
  const entries = Object.entries(counts)
    .filter(([, count]) => count > 0)
    .sort(
      ([leftName, left], [rightName, right]) => right - left || (leftName < rightName ? -1 : 1),
    );
  const total = entries.reduce((sum, [, count]) => sum + count, 0);
  const text = entries.map(([name, count]) => `${name} ${String(count)}`).join(", ");
  return { total, byTool: Object.fromEntries(entries), text };
}

function durationText(durationMs: number): string {
  const seconds = Math.round(durationMs / 1000);
  const minutes = Math.floor(seconds / 60);
  const readable =
    minutes === 0 ? `${String(seconds)}s` : `${String(minutes)}m ${String(seconds % 60)}s`;
  return `${readable} (${String(durationMs)} ms)`;
}

function tokenSummary(usage: EngineAdapterResult["usage"]): string {
  const optional: readonly [string, number | undefined][] = [
    ["uncached input", usage.uncachedInputTokens],
    ["cache read input", usage.cacheReadInputTokens],
    ["cache write input", usage.cacheWriteInputTokens],
    ["output", usage.outputTokens],
    ["reasoning", usage.reasoningTokens],
  ];
  return [
    `weighted ${String(usage.weightedTokens)}`,
    ...optional.flatMap(([label, value]) =>
      value === undefined ? [] : [`${label} ${String(value)}`],
    ),
  ].join(", ");
}

export async function runReviewLocal(
  options: ReviewLocalOptions,
  io: ReviewLocalIo = defaultLocalReviewIo,
  dependencies: ReviewLocalDependencies = {},
): Promise<number> {
  const environment = dependencies.environment ?? process.env;
  const now = dependencies.now ?? Date.now;
  const createAdapter = dependencies.createAdapter ?? createLocalReviewAdapter;
  const startedAtMs = now();
  const progress = (line: string): void => io.stderr(`review-local: ${line}\n`);
  const controller = new AbortController();
  const interrupt = (): void =>
    controller.abort(new EngineExecutionError("review-local was interrupted", "cancelled"));
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  let knownSecrets: readonly string[] = [];
  const cleanups: (() => void)[] = [];
  let resolveMs = 0;
  let fetchAndSnapshotMs = 0;
  let contextMs = 0;
  let inferenceMs = 0;
  let validationMs = 0;
  const phaseTimings = () => ({
    resolveMs,
    fetchAndSnapshotMs,
    contextMs,
    inferenceMs,
    validationMs,
    totalMs: Math.max(0, now() - startedAtMs),
  });
  try {
    const { head, staged, workingTree, includeUntracked } = options;
    if (workingTree && (staged || head !== undefined)) {
      throw new ReviewLocalFailure(
        "--working-tree is mutually exclusive with --staged, --head and positional <head>",
      );
    }
    if (includeUntracked && !workingTree) {
      throw new ReviewLocalFailure("--include-untracked requires --working-tree");
    }
    if (staged && head !== undefined) {
      throw new ReviewLocalFailure(
        "--staged is mutually exclusive with --head and positional <head>",
      );
    }
    if (!staged && !workingTree && head === undefined) {
      throw new ReviewLocalFailure("specify a head revision, --staged or --working-tree");
    }
    const headKind = workingTree ? "working_tree" : staged ? "staged" : "commit";
    const snapshotFlag = workingTree ? "--working-tree" : "--staged";
    const snapshotLabel = workingTree ? "working tree" : "staged Git index";
    const resolveStartedMs = now();
    let provider!: LocalReviewProvider;
    let credential!: LocalReviewCredential;
    let runtime!: ReturnType<
      typeof resolveGromConfig
    >["config"]["engine"]["providers"]["claude"]["runtime"];
    let instanceConfig!: Partial<GromConfig>;
    let repositoryPath!: string;
    let baseSha!: string;
    let headSha!: string;
    let syntheticSourcePath: string | undefined;
    let syntheticSnapshot: { readonly parentSha: string; readonly treeSha: string } | undefined;
    let providerImage!: string;
    let computeImage!: string;
    let brief: LocalReviewBrief = {};
    let operatorArtifacts: readonly LocalReviewArtifact[] = [];
    let priorReview: ReturnType<typeof readPriorReview> | undefined;
    const repository = { id: localFindingIdentity.repositoryId, ...options.repository };
    const repositoryLabel = `${repository.owner}/${repository.name}`;
    try {
      sweepAbandonedLocalDirectories(environment);
      (dependencies.sweepLocalContainers ?? sweepAbandonedLocalContainers)(environment);
      const secrets = localReviewSecrets(environment);
      knownSecrets = secrets.computeForbiddenCredentials;
      const artifactPaths = options.artifactPaths ?? [];
      if (artifactPaths.length > maxArtifacts) {
        throw new ReviewLocalFailure(
          `--artifact accepts at most ${String(maxArtifacts)} PNG files`,
        );
      }
      let remainingArtifactBytes = maxTotalArtifactBytes;
      operatorArtifacts = artifactPaths.map((path, index) => {
        const artifact = readArtifact(
          resolve(dependencies.cwd ?? process.cwd(), path),
          index,
          knownSecrets,
          remainingArtifactBytes,
        );
        remainingArtifactBytes -= artifact.byteLength;
        return artifact;
      });
      knownSecrets = [...knownSecrets, ...operatorArtifacts.map(({ image }) => image.data)];
      repositoryPath = repositoryTopLevel(
        resolve(dependencies.cwd ?? process.cwd(), options.repoRoot ?? "."),
      );
      progress(
        `resolving ${options.base} and ${head ?? `the ${snapshotLabel}`} in ${repositoryPath}`,
      );
      baseSha = resolveCommit(repositoryPath, options.base);
      if (head !== undefined) {
        headSha = resolveCommit(repositoryPath, head);
      } else {
        let parentSha: string;
        try {
          parentSha = resolveCommit(repositoryPath, "HEAD");
        } catch {
          throw new ReviewLocalFailure(
            `${snapshotFlag} requires an existing HEAD commit in ${repositoryPath}`,
          );
        }
        const snapshot = await createLocalSyntheticSnapshot({
          repositoryPath,
          parentSha,
          ...(workingTree ? { workingTree: { includeUntracked: includeUntracked === true } } : {}),
          signal: controller.signal,
        });
        if (snapshot === null) {
          throw new ReviewLocalFailure(
            `${snapshotFlag} found no ${workingTree ? "working-tree" : "staged"} changes relative to HEAD`,
          );
        }
        cleanups.push(snapshot.dispose);
        syntheticSourcePath = snapshot.repositoryPath;
        syntheticSnapshot = { parentSha, treeSha: snapshot.treeSha };
        headSha = snapshot.headSha;
      }
      const briefPath = (path: string): string => resolve(dependencies.cwd ?? process.cwd(), path);
      if (options.priorReview !== undefined) {
        priorReview = readPriorReview(briefPath(options.priorReview), repositoryLabel);
      }
      brief = {
        ...(options.taskFile === undefined
          ? {}
          : { task: readRegularTextFile("--task-file", briefPath(options.taskFile)) }),
        ...(options.authorNotesFile === undefined
          ? {}
          : {
              authorNotes: readRegularTextFile(
                "--author-notes-file",
                briefPath(options.authorNotesFile),
              ),
            }),
      };
      instanceConfig =
        options.config === undefined
          ? { version: 1 }
          : parseGromConfig(
              readFileSync(resolve(dependencies.cwd ?? process.cwd(), options.config), "utf8"),
            );
      // Runtime and credential are instance-only settings, so the instance alone decides them.
      const instanceProviders = resolveGromConfig(instanceConfig, undefined).config.engine
        .providers;
      runtime = instanceProviders.claude.runtime;
      // An inferred provider keeps the API-key default, and subscription always requires an
      // explicit --credential subscription flag so server configs cannot accidentally consume
      // a personal subscription home.
      const configuredCredential =
        options.engine === undefined ? undefined : instanceProviders[options.engine].credential;
      const credentialOption =
        options.credential ??
        (configuredCredential === "subscription" ? undefined : configuredCredential);
      ({ provider, credential } = resolveLocalReviewProvider({
        ...(options.engine === undefined ? {} : { engine: options.engine }),
        ...(credentialOption === undefined ? {} : { credential: credentialOption }),
        ...(options.codexProfile === undefined ? {} : { codexProfile: options.codexProfile }),
        runtime,
        environment,
      }));
      progress("resolving images");
      ({ providerImage, computeImage } = resolveLocalReviewImages(
        provider,
        runtime,
        options,
        dependencies,
      ));
    } finally {
      resolveMs = Math.max(0, now() - resolveStartedMs);
    }

    progress("materializing the exact-head snapshot");
    const snapshotStartedMs = now();
    let source!: Awaited<ReturnType<typeof createLocalGitReviewSource>>;
    let changedPaths!: readonly string[];
    let repositoryEnvironment!: Awaited<ReturnType<typeof resolveRepositoryEnvironment>>;
    try {
      source = await createLocalGitReviewSource({
        repositoryPath: syntheticSourcePath ?? repositoryPath,
        baseSha,
        headSha,
        ...(priorReview === undefined ? {} : { priorHeadSha: priorReview.headSha }),
        knownSecrets,
        signal: controller.signal,
      });
      cleanups.push(() => source.dispose());
      changedPaths = source.diff.inventory.map(({ path }) => path);
      repositoryEnvironment = await resolveRepositoryEnvironment({
        snapshot: source.baseSnapshot,
        changedPaths,
        instanceConfig,
      });
    } finally {
      fetchAndSnapshotMs = Math.max(0, now() - snapshotStartedMs);
    }
    const config = repositoryEnvironment.config;
    const policy = createReviewPolicy(repositoryEnvironment.configurationDigest);
    progress(
      `merge base ${source.mergeBaseSha}, ${String(changedPaths.length)} changed files, ` +
        `${String(source.diff.byteLength)} diff bytes`,
    );

    const contextStartedMs = now();
    const runId = `review-local-${now().toString(36)}-${randomBytes(4).toString("hex")}`;
    const changedPathsSincePriorHead =
      source.changedPathsSincePriorHead === null
        ? null
        : new Set(source.changedPathsSincePriorHead);
    if (priorReview !== undefined && changedPathsSincePriorHead === null) {
      progress("delta.degraded (prior_head_unreachable): prior-head comparison unavailable");
    }
    const priorBaseChanged = priorReview !== undefined && priorReview.baseSha !== baseSha;
    if (priorReview !== undefined && priorBaseChanged) {
      progress(
        `prior base moved (${priorReview.baseSha} -> ${baseSha}); continuing full merge-base review`,
      );
    }
    const round = priorReview?.round ?? 1;
    const priorFindings = priorReview?.findings ?? [];
    const context = buildLocalReviewContext({
      repository,
      installationId: "1",
      pullRequestNumber: 1,
      title: `Local review of ${head === undefined ? `${snapshotLabel} snapshot ` : ""}${headSha}`,
      baseRef: options.base,
      headRef: head ?? `${snapshotLabel} snapshot`,
      baseSha,
      headSha,
      runId,
      policy,
      environment: repositoryEnvironment,
      retrievedAtMs: Date.now(),
      revision: {
        mergeBaseSha: source.mergeBaseSha,
        inventory: source.diff.inventory,
        inventoryDigest: source.diff.inventoryDigest,
        diffDigest: source.diff.digest,
        diffBytes: source.diff.byteLength,
        anchorRanges: source.diff.anchorRanges,
        snapshotFiles: source.snapshotFiles,
      },
      brief,
      ...(priorReview === undefined
        ? {}
        : {
            priorReview: {
              round,
              ...(priorBaseChanged ? { baseChanged: true } : {}),
              findings: priorFindings.map((finding) => {
                const { location } = finding;
                return {
                  ...finding,
                  comment_url: null,
                  point_unchanged_since_prior_head:
                    changedPathsSincePriorHead !== null &&
                    (location.type === "diff" || location.type === "file")
                      ? !changedPathsSincePriorHead.has(location.path)
                      : null,
                };
              }),
            },
          }),
    });
    // Exact-base instructions and deleted diff lines never pass the exact-head workspace scan, so a
    // credential removed in head (or held only by base) would otherwise reach the provider via the
    // prepared input or repo_diff content_base64. The operator brief travels inside the prompt, so
    // the same check covers it. Check all three before creating any state/adapter.
    const diffText = readFileSync(source.diff.descriptor().path, "utf8");
    if (
      !secretFreeReviewOutput(context.promptContent, knownSecrets) ||
      !secretFreeReviewOutput(diffText, knownSecrets) ||
      !secretFreeReviewOutput(
        {
          contextManifest: context.contextManifest,
          instructions: repositoryEnvironment.instructionManifest.entries,
        },
        knownSecrets,
      )
    ) {
      throw new ReviewLocalFailure("the prepared review input contains a known credential value");
    }

    const stateRoot = createOperatorProbeDirectory("grom-review-local-", environment);
    cleanups.push(() => rmSync(stateRoot, { recursive: true, force: true }));
    const model = options.model ?? config.engine.providers[provider].models.review;
    const effort = options.effort ?? config.engine.providers[provider].effort.review;
    const sandboxResources = resolveEffectiveSandbox(config.sandbox, options);
    const local = await createAdapter({
      provider,
      credential,
      runtime,
      providerImage,
      computeImage,
      operatorArtifacts,
      model,
      effort,
      sandboxResources,
      ...(options.codexProfile === undefined ? {} : { codexProfile: options.codexProfile }),
      ...(options.lockWaitSeconds === undefined
        ? {}
        : { lockWaitSeconds: options.lockWaitSeconds }),
      localOwnerPid: process.pid,
      signal: controller.signal,
      environment,
      stateRoot,
    });
    // Runs before the state directory removal, which was registered earlier.
    let adapterCleaned = false;
    const cleanupAdapter = (): void => {
      if (adapterCleaned) return;
      adapterCleaned = true;
      local.cleanup();
    };
    cleanups.push(cleanupAdapter);
    const adapter = local.adapter;

    const budgets = config.review.budgets;
    // `auto` follows the language of the subject text. A local run has no pull request text, so
    // the operator's own brief decides; without one, or on a tie, the result is English.
    const language =
      options.language ??
      resolveOutputLanguage(
        config.output.language,
        [brief.task, brief.authorNotes].filter((text) => text !== undefined).join("\n"),
      );
    const request: ReviewEngineRequest = {
      protocolVersion: engineAdapterProtocolVersion,
      workflow: "pull_request_review",
      outputContractVersion: reviewContractVersion,
      outputSchemaId: reviewSchemaId,
      invocationId: `${runId}:invocation:1`,
      runId,
      attemptId: `${runId}:attempt:1`,
      attemptNumber: 1,
      idempotencyKey: `review-local:${repository.owner}/${repository.name}:${headSha}:${runId}`,
      installationId: "1",
      repository,
      pullRequestNumber: 1,
      baseSha,
      headSha,
      mergeBaseSha: source.mergeBaseSha,
      policyHash: policy.policyHash,
      configurationHash: policy.configurationHash,
      outputLanguage: language,
      contextManifestDigest: digestJson(context.contextManifest),
      contextManifest: context.contextManifest,
      prompt: { content: context.promptContent, digest: digestJson(context.promptContent) },
      snapshot: {
        kind: "read_only_checkout",
        path: source.workspacePath,
        controllerRepositoryPath: source.controllerRepositoryPath,
        reviewArtifacts: source.diff.descriptor(),
      },
      requestedEngine: {
        adapterId: adapter.descriptor.adapterId,
        model: adapter.descriptor.model,
        credentialMode: adapter.descriptor.credentialMode,
      },
      budgets: {
        deadlineAtMs: Date.now() + budgets.timeoutMs,
        maxOutputBytes: budgets.maxOutputBytes,
        maxWeightedTokens: budgets.maxWeightedTokens,
        maxCostMicrounits: 0,
      },
    };
    const contextValidation = validateContextManifest({ request, diff: context.diff });
    if (!contextValidation.ok) {
      throw new ReviewLocalFailure(
        `context validation failed before inference at stage ${contextValidation.stage}: ${contextValidation.issues
          .map(({ code, path }) => `${code} ${path}`)
          .join("; ")}`,
      );
    }
    const manifest = contextValidation.value.value;
    contextMs = Math.max(0, now() - contextStartedMs);

    const configuredPasses = config.review.passes;
    if (configuredPasses > 1) {
      progress(
        `review.passes is ${String(configuredPasses)}; review-local executes exactly one pass`,
      );
    }
    progress(`running ${provider} ${model} (${effort}, ${credential})`);
    const inferenceStartedMs = now();
    let result!: EngineAdapterResult;
    try {
      result = await executeEngine(
        adapter,
        request,
        AbortSignal.any([controller.signal, AbortSignal.timeout(budgets.timeoutMs)]),
      );
    } finally {
      inferenceMs = Math.max(0, now() - inferenceStartedMs);
    }
    cleanupAdapter();

    progress("validating the review");
    const validationStartedMs = now();
    let validation!: ReturnType<typeof validateReviewOutput>;
    let structuralConflict = false;
    let instructionOmissionsCount = 0;
    let sourceOmissionsCount = 0;
    let materialContextGap = false;
    let materialCoverageComplete = false;
    let evaluated!: ReturnType<typeof evaluateValidatedReview>;
    let plan!: ReturnType<typeof createReviewPublicationPlan>;
    try {
      validation = validateReviewOutput({
        rawOutput: result.rawOutput,
        request,
        engine: result.engine,
        diff: context.diff,
        knownSecrets,
        evidenceObservations: result.evidenceObservations ?? [],
      });
      if (!validation.ok) {
        throw new ReviewWorkflowError(
          "invalid_model_output",
          `review validation failed at stage ${validation.stage}: ${validation.issues
            .map(({ code, path }) => `${code} ${path}`)
            .join("; ")}`,
        );
      }
      structuralConflict =
        repositoryEnvironment.instructionManifest.structural_conflicts.length > 0;
      instructionOmissionsCount = repositoryEnvironment.instructionManifest.omissions.length;
      sourceOmissionsCount = source.omissions.filter(
        ({ path }) =>
          context.diff.materialFiles.includes(path) || context.diff.changedFiles.includes(path),
      ).length;
      materialContextGap = hasMaterialContextGap(manifest.omissions, context.diff.changedFiles);
      materialCoverageComplete =
        !structuralConflict &&
        instructionOmissionsCount === 0 &&
        sourceOmissionsCount === 0 &&
        !materialContextGap;
      const observed = new Set(
        (result.evidenceObservations ?? [])
          .filter(
            ({ runId: observedRun, headSha: observedHead, provenanceClass, support }) =>
              observedRun === runId &&
              observedHead === headSha &&
              support !== "unavailable" &&
              (provenanceClass === "repository_observation" ||
                provenanceClass === "local_experiment"),
          )
          .map(({ contentDigest }) => contentDigest),
      );
      const subject = subjectEvidence(priorFindings, manifest.sources);
      const knownFingerprints = new Set(priorFindings.map(({ fingerprint }) => fingerprint));
      const sanitizedValidationValue =
        validation.value.review.prior_finding_statuses === undefined
          ? validation.value
          : withSanitizedPriorFindingStatuses(
              validation.value,
              sanitizePriorFindingStatuses({
                statuses: validation.value.review.prior_finding_statuses,
                knownFingerprints,
                observed,
                subject,
                onRefusal: ({ code, status, fingerprint }) => {
                  progress(`prior_finding_status.degraded (${code}): ${status} for ${fingerprint}`);
                },
              }),
            );
      evaluated = evaluateValidatedReview({
        validatedReview: sanitizedValidationValue,
        instructions: repositoryEnvironment.instructionManifest.entries.map((entry) => ({
          path: entry.path,
          contentDigest: entry.content_digest,
          content: entry.content,
        })),
        policy,
        installationId: "1",
        repositoryId: repository.id,
        pullRequestNumber: 1,
        runId,
        headSha,
        ...(result.analysisCondition === undefined
          ? {}
          : { analysisCondition: result.analysisCondition }),
        runCondition: structuralConflict ? "degraded" : "complete",
        materialCoverageComplete,
        ...(result.evidenceObservations === undefined
          ? {}
          : { evidenceObservations: result.evidenceObservations }),
        ...(context.obligationIds.length === 0 ? {} : { obligationIds: context.obligationIds }),
        knownSecrets,
      });
      plan = createReviewPublicationPlan({
        validatedReview: evaluated.citedReview,
        decision: evaluated.decision,
        policy,
        suppressedFindings: evaluated.suppressedForPublication,
        suppressionSource: sanitizedValidationValue,
        ...(result.toolTrace === undefined ? {} : { toolTrace: result.toolTrace }),
        ...(result.engine.effort === undefined ? {} : { engineEffort: result.engine.effort }),
        publicationMode: config.review.publicationMode,
        presentation: {
          language,
          local: true,
          iteration: round,
          ...(priorReview === undefined
            ? {}
            : {
                priorSubject: {
                  ...localFindingIdentity,
                  findings: priorFindings.map((finding) => ({ ...finding, remoteCommentId: null })),
                  seenPoints: priorReview.seenPoints,
                  changedPathsSincePriorHead: priorBaseChanged ? null : changedPathsSincePriorHead,
                },
              }),
          visualStyle: config.output.visualStyle,
          openedDocuments: context.openedDocuments,
          linkedIssue: null,
          sections: config.review.sections,
          ...(repositoryEnvironment.templateOverrides.review === undefined
            ? {}
            : { template: repositoryEnvironment.templateOverrides.review }),
        },
      });
      if (!plan.ok) {
        throw new ReviewLocalFailure(
          `review rendering failed: ${plan.issues.map(({ code }) => code).join(", ")}`,
        );
      }
    } finally {
      validationMs = Math.max(0, now() - validationStartedMs);
    }

    const tools = toolBreakdown(local.toolCallCounts());
    const timings = phaseTimings();
    const durationMs = timings.totalMs;
    const engine = {
      provider,
      adapterId: result.engine.adapterId,
      model: result.engine.model,
      effort: result.engine.effort ?? effort,
      credentialMode: result.engine.credentialMode,
      providerImage,
      computeImage,
    };
    const contextSummary = {
      intent: manifest.intent,
      omissions: manifest.omissions,
    };
    const intentText =
      manifest.intent.status === "missing"
        ? `intent missing (${manifest.intent.reason})`
        : `intent ${manifest.intent.status}`;
    const authorNotesText = brief.authorNotes === undefined ? [] : ["author notes supplied"];
    const omissionText = manifest.omissions.map(
      ({ subject: omitted, reason, material }) =>
        `omission ${omitted}${material ? " (material)" : ""} (${reason})`,
    );
    const inlineComments = plan.value.review.inlineComments.map(({ path, line, side, body }) => ({
      path,
      line,
      side,
      body,
    }));
    const footer = [
      `- Verdict: ${plan.value.verdict}`,
      `- Reasons: ${plan.value.reasonCodes.length === 0 ? "none" : plan.value.reasonCodes.join(", ")}`,
      `- Revision: ${baseSha}..${headSha} (merge base ${source.mergeBaseSha})`,
      ...(syntheticSnapshot === undefined
        ? []
        : [
            `- Reviewed head: synthetic snapshot of the ${snapshotLabel} (parent ${syntheticSnapshot.parentSha}). This snapshot is outside repository history.`,
          ]),
      `- Engine: ${provider}, ${engine.model}, ${engine.effort}, ${engine.credentialMode}`,
      `- Images: provider ${providerImage}, compute ${computeImage}`,
      `- Tool calls: ${String(tools.total)}${tools.text.length === 0 ? "" : ` (${tools.text})`}`,
      `- Duration: ${durationText(durationMs)}`,
      `- Tokens: ${tokenSummary(result.usage)}`,
      "- Cost: unmeasured (per-token provider billing)",
      `- Context: ${[intentText, ...authorNotesText, ...omissionText].join("; ")}`,
      ...(configuredPasses > 1
        ? [`- Passes: configured ${String(configuredPasses)}, executed 1`]
        : []),
    ];
    // The provider reports no cost, and the adapter's zero would read as a measured free run.
    const { costMicrounits: _unmeasuredCost, ...tokenUsage } = result.usage;
    // Mirrors the Markdown body: a finding the coordinator rejected sits in quarantine, not among
    // the findings that decided the verdict.
    const rejectedCandidate: ReviewDecisionReason = "rejected_candidate";
    const markdown = [
      plan.value.review.body,
      ...(inlineComments.length === 0
        ? []
        : [
            "## Inline findings",
            ...inlineComments.map(
              ({ path, line, side, body }) =>
                `### \`${path}:${String(line)}\` (${side})\n\n${body}`,
            ),
          ]),
      "---",
      `## Local run\n\n${footer.join("\n")}`,
    ].join("\n\n");
    const findings = evaluated.decision.findings.flatMap(({ candidate, status }) =>
      status === "rejected"
        ? []
        : [
            {
              candidate,
              fingerprint: normalizedFindingFingerprint({
                ...localFindingIdentity,
                finding: candidate,
              }),
            },
          ],
    );
    const currentScopes = new Set(
      findings.map(({ candidate }) => findingScopeKey(candidate.category, candidate.location)),
    );
    const effectiveStatuses = new Map(
      plan.priorFindingStatuses?.map(({ fingerprint, status }) => [fingerprint, status]),
    );
    const carriedPriorFindings = priorFindings.filter(({ category, location, fingerprint }) => {
      const status = effectiveStatuses.get(fingerprint);
      return (
        (status === "still_open" || status === "not_examined") &&
        !currentScopes.has(findingScopeKey(category, location))
      );
    });
    // Retain earlier visible points when the next invocation only has this round's envelope.
    const seenPoints = new Map(
      [...(priorReview?.seenPoints ?? []), ...priorFindings].map(({ category, location }) => {
        const point = reducedFindingLocation(location);
        return [reducedFindingPointKey(category, point), { category, location: point }] as const;
      }),
    );
    const delta = plan.delta;
    const output =
      options.format === "markdown"
        ? `${markdown}\n`
        : `${JSON.stringify(
            {
              schemaVersion: "local-review.v1",
              round,
              headKind,
              ...(syntheticSnapshot === undefined ? {} : { syntheticSnapshot }),
              verdict: plan.value.verdict,
              reasonCodes: plan.value.reasonCodes,
              repository: repositoryLabel,
              baseSha,
              headSha,
              mergeBaseSha: source.mergeBaseSha,
              policyHash: policy.policyHash,
              configurationHash: policy.configurationHash,
              engine,
              usage: { ...tokenUsage, costMicrounits: null, costMeasured: false },
              toolCalls: { total: tools.total, byTool: tools.byTool },
              durationMs,
              passes: { configured: configuredPasses, executed: 1 },
              context: contextSummary,
              findings: findings.map(({ candidate, fingerprint }) => ({
                ...withoutConfidence(candidate),
                fingerprint,
              })),
              suppressedFindings: [
                ...evaluated.suppressedForPublication.map(({ reason, candidate }) => ({
                  reason,
                  finding: withoutConfidence(candidate),
                })),
                ...evaluated.decision.findings.flatMap(({ candidate, status }) =>
                  status === "rejected"
                    ? [{ reason: rejectedCandidate, finding: withoutConfidence(candidate) }]
                    : [],
                ),
              ],
              carriedPriorFindings,
              delta:
                delta === undefined || priorReview === undefined
                  ? null
                  : {
                      priorBaseSha: priorReview.baseSha,
                      ...(priorBaseChanged ? { baseChanged: true } : {}),
                      priorHeadSha: priorReview.headSha,
                      closed:
                        delta.fixed.length + delta.withdrawn.length + delta.notExamined.length,
                      open: delta.open.length + delta.openNew.length,
                      previouslyMissed: delta.previouslyMissed.length,
                      ...(changedPathsSincePriorHead === null
                        ? { degradedReason: "prior_head_unreachable" }
                        : {}),
                      priorFindingStatuses: plan.priorFindingStatuses?.map(
                        ({ fingerprint, status, reason }) => ({
                          fingerprint,
                          status,
                          ...(reason === undefined ? {} : { reason }),
                        }),
                      ),
                      seenPoints: [...seenPoints.values()],
                    },
              inlineComments,
              markdown,
              diagnostics: {
                analysisCondition: result.analysisCondition ?? null,
                materialCoverage: {
                  complete: materialCoverageComplete,
                  structuralConflict,
                  instructionOmissions: instructionOmissionsCount,
                  sourceOmissions: sourceOmissionsCount,
                  materialContextGap,
                },
                toolTrace: (result.toolTrace ?? []).map((entry) =>
                  redactTraceValue(entry, knownSecrets),
                ),
                phaseTimingsMs: timings,
              },
            },
            null,
            2,
          )}\n`;
    if (!secretFreeReviewOutput(output as JsonValue, knownSecrets)) {
      throw new ReviewLocalFailure("the rendered review contains a known credential value");
    }
    io.stdout(output);
    return 0;
  } catch (error) {
    const rawMessage = redactSecrets(failureReason(error), knownSecrets).trim();
    const redactedMessage = rawMessage.length > 0 ? rawMessage : "unknown error";
    const rawCode = failureCode(error).trim();
    const code = rawCode.length > 0 ? rawCode : "local_review_failed";
    io.stderr(`review-local failed: ${redactedMessage}\n`);
    if (options.format === "json") {
      io.stdout(
        `${JSON.stringify(
          {
            schemaVersion: "local-review.v1",
            status: "failed",
            code,
            message: redactedMessage,
            phaseTimingsMs: phaseTimings(),
          },
          null,
          2,
        )}\n`,
      );
    }
    return 1;
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
    for (const cleanup of cleanups.reverse()) {
      try {
        cleanup();
      } catch (error) {
        io.stderr(
          `review-local: cleanup failed: ${redactSecrets(failureReason(error), knownSecrets)}\n`,
        );
      }
    }
  }
}
