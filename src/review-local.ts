import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { sweepAbandonedLocalContainers } from "./analysis-container.js";
import {
  digestJson,
  EngineExecutionError,
  type EngineAdapterResult,
  engineAdapterProtocolVersion,
  executeEngine,
  type JsonValue,
  type ReviewEngineRequest,
  reviewContractVersion,
  reviewSchemaId,
} from "./engines/contract.js";
import {
  assertClaudeImageRuntime,
  createLocalReviewAdapter,
  defaultLocalReviewImage,
  type LocalReviewCredential,
  type LocalReviewProvider,
  localReviewSecrets,
  resolveDigestPinnedImage,
  resolveLocalReviewProvider,
} from "./engines/local-review-engine.js";
import { createLocalGitReviewSource, localGitEnvironment } from "./git-review-source.js";
import { resolveRepositoryEnvironment } from "./github-repository-snapshot.js";
import { buildLocalReviewContext } from "./github-review-context.js";
import { type GromConfig, parseGromConfig, resolveGromConfig } from "./grom-config.js";
import {
  evaluateValidatedReview,
  priorStatusRefusal,
  ReviewWorkflowError,
  subjectEvidence,
} from "./review-delivery.js";
import { createReviewPolicy, type ReviewDecisionReason } from "./review-policy.js";
import { createReviewPublicationPlan } from "./review-renderer.js";
import {
  hasMaterialContextGap,
  type ReviewFindingV5,
  secretFreeReviewOutput,
  validateContextManifest,
  validateReviewOutput,
} from "./review-validation.js";
import { createOperatorProbeDirectory, sweepAbandonedLocalDirectories } from "./runtime-paths.js";

export const reviewLocalUsage = `Usage: grom review-local <base> <head> [--repo-root <path>] [--engine codex|claude]
    [--credential api_key|subscription|gateway] [--codex-profile <dir>] [--lock-wait <seconds>]
    [--model <id>] [--effort medium|high|xhigh] [--config <path>] [--format markdown|json]
    [--image <ref>] [--compute-image <ref>] [--pull] [--repository <owner/name>]
  grom review-local --help

Runs one exact-head agentic review of merge-base(<base>, <head>)..<head> in a local Git
checkout and prints it to stdout. GROM makes no GitHub API request and passes no GitHub
credential, keeps no database, and reviews committed revisions only. Progress and diagnostics
go to stderr.

Options:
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
  --effort <level>           medium, high, or xhigh (default: .effort.review)
  --config <path>            Instance configuration YAML (default: built-in defaults); the
                             repository's exact-base .grom/grom.yaml always applies, and
                             engine.providers.claude.runtime selects agent_sdk (default) or
                             messages_api
  --format markdown|json     Output format (default: markdown)
  --image <ref>              Provider image (default: the release image of this version; for
                             the Claude agent_sdk runtime the locally built grom-claude tag)
  --compute-image <ref>      Offline repository-tool image (default: the provider image)
  --pull                     Pull an image that is absent locally
  --repository <owner/name>  Label for the review identity (default: local/repository)
  -h, --help                 Show this help

Exit codes: 0 a review was produced (any verdict), 1 technical failure, 2 usage error.
`;

type Effort = "medium" | "high" | "xhigh";

export interface ReviewLocalOptions {
  readonly base: string;
  readonly head: string;
  readonly repoRoot?: string;
  readonly engine?: LocalReviewProvider;
  readonly credential?: LocalReviewCredential;
  readonly codexProfile?: string;
  readonly lockWaitSeconds?: number;
  readonly model?: string;
  readonly effort?: Effort;
  readonly config?: string;
  readonly format: "markdown" | "json";
  readonly image?: string;
  readonly computeImage?: string;
  readonly pull: boolean;
  readonly repository: { readonly owner: string; readonly name: string };
}

const valueFlags: ReadonlySet<string> = new Set([
  "--repo-root",
  "--engine",
  "--credential",
  "--codex-profile",
  "--lock-wait",
  "--model",
  "--effort",
  "--config",
  "--format",
  "--image",
  "--compute-image",
  "--repository",
]);

const enumFlags: Readonly<Record<string, readonly string[]>> = {
  "--engine": ["codex", "claude"],
  "--credential": ["api_key", "subscription", "gateway"],
  "--effort": ["medium", "high", "xhigh"],
  "--format": ["markdown", "json"],
};

// Returns `null` for any usage error so the caller prints the usage and exits with code 2.
export function parseReviewLocalArguments(
  values: readonly string[],
): ReviewLocalOptions | "help" | null {
  if (values.some((value) => value === "--help" || value === "-h")) return "help";
  const flags = new Map<string, string>();
  const positionals: string[] = [];
  let pull = false;
  for (let index = 0; index < values.length; index += 1) {
    const token = values[index] ?? "";
    if (!token.startsWith("-")) {
      if (token.length === 0) return null;
      positionals.push(token);
      continue;
    }
    if (token === "--pull") {
      if (pull) return null;
      pull = true;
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
    const allowed = enumFlags[name];
    if (allowed !== undefined && !allowed.includes(value)) return null;
    flags.set(name, value);
  }
  const [base, head] = positionals;
  if (positionals.length !== 2 || base === undefined || head === undefined) return null;
  const repository = parseRepositoryLabel(flags.get("--repository") ?? "local/repository");
  if (repository === null) return null;
  const rawLockWait = flags.get("--lock-wait");
  let lockWaitSeconds: number | undefined;
  if (rawLockWait !== undefined) {
    if (!/^(?:0|[1-9][0-9]*)$/u.test(rawLockWait)) return null;
    const parsed = Number(rawLockWait);
    if (!Number.isSafeInteger(parsed)) return null;
    lockWaitSeconds = parsed;
  }
  const optional = <K extends string>(key: K, flag: string) => {
    const value = flags.get(flag);
    return value === undefined ? {} : ({ [key]: value } as Record<K, string>);
  };
  return {
    base,
    head,
    ...optional("repoRoot", "--repo-root"),
    ...(optional("engine", "--engine") as { engine?: LocalReviewProvider }),
    ...(optional("credential", "--credential") as { credential?: LocalReviewCredential }),
    ...optional("codexProfile", "--codex-profile"),
    ...(lockWaitSeconds === undefined ? {} : { lockWaitSeconds }),
    ...optional("model", "--model"),
    ...(optional("effort", "--effort") as { effort?: Effort }),
    ...optional("config", "--config"),
    format: flags.get("--format") === "json" ? "json" : "markdown",
    ...optional("image", "--image"),
    ...optional("computeImage", "--compute-image"),
    pull,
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

export interface ReviewLocalIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

export interface ReviewLocalDependencies {
  readonly environment?: NodeJS.ProcessEnv;
  readonly cwd?: string;
  readonly now?: () => number;
  readonly resolveImage?: typeof resolveDigestPinnedImage;
  readonly assertImageRuntime?: typeof assertClaudeImageRuntime;
  readonly createAdapter?: typeof createLocalReviewAdapter;
  readonly sweepLocalContainers?: typeof sweepAbandonedLocalContainers;
}

const defaultIo: ReviewLocalIo = {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
};

class ReviewLocalFailure extends Error {}

function resolveCommit(repositoryPath: string, revision: string): string {
  const result = spawnSync(
    "git",
    ["rev-parse", "--verify", "--quiet", "--end-of-options", `${revision}^{commit}`],
    { cwd: repositoryPath, encoding: "utf8", shell: false, env: localGitEnvironment(process.env) },
  );
  const sha = result.status === 0 ? result.stdout.trim() : "";
  if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u.test(sha)) {
    throw new ReviewLocalFailure(
      `revision ${JSON.stringify(revision)} does not resolve to a commit in ${repositoryPath}`,
    );
  }
  return sha;
}

function repositoryTopLevel(path: string): string {
  const result = spawnSync("git", ["rev-parse", "--show-toplevel"], {
    cwd: path,
    encoding: "utf8",
    shell: false,
    env: localGitEnvironment(process.env),
  });
  const topLevel = result.status === 0 ? result.stdout.trim() : "";
  if (result.error !== undefined || topLevel.length === 0) {
    // Git's own reason matters: "dubious ownership" needs a different fix than a wrong path.
    const reason = (result.error?.message ?? result.stderr ?? "").trim();
    throw new ReviewLocalFailure(
      `${path} is not a usable Git checkout${reason.length === 0 ? "" : `: ${reason}`}`,
    );
  }
  return topLevel;
}

function withoutConfidence(finding: ReviewFindingV5): Record<string, unknown> {
  const { confidence: _confidence, ...published } = finding;
  return published;
}

function failureReason(error: unknown): string {
  if (error instanceof EngineExecutionError) {
    return `engine failure ${error.code}: ${error.message}${
      error.operatorDiagnostic === null ? "" : ` (${error.operatorDiagnostic})`
    }`;
  }
  if (error instanceof ReviewWorkflowError) return `${error.code}: ${error.message}`;
  // Operator-fixable setup problems (LocalReviewSetupError) carry the full actionable text.
  if (error instanceof Error) return error.message;
  return "unknown error";
}

function redactSecrets(text: string, secrets: readonly string[]): string {
  return secrets.reduce((current, secret) => current.split(secret).join("[redacted]"), text);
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
  io: ReviewLocalIo = defaultIo,
  dependencies: ReviewLocalDependencies = {},
): Promise<number> {
  const environment = dependencies.environment ?? process.env;
  const now = dependencies.now ?? Date.now;
  const resolveImage = dependencies.resolveImage ?? resolveDigestPinnedImage;
  const assertImageRuntime = dependencies.assertImageRuntime ?? assertClaudeImageRuntime;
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
  try {
    sweepAbandonedLocalDirectories(environment);
    (dependencies.sweepLocalContainers ?? sweepAbandonedLocalContainers)(environment);
    const secrets = localReviewSecrets(environment);
    knownSecrets = secrets.computeForbiddenCredentials;
    const repositoryPath = repositoryTopLevel(
      resolve(dependencies.cwd ?? process.cwd(), options.repoRoot ?? "."),
    );
    progress(`resolving ${options.base} and ${options.head} in ${repositoryPath}`);
    const baseSha = resolveCommit(repositoryPath, options.base);
    const headSha = resolveCommit(repositoryPath, options.head);
    const instanceConfig: Partial<GromConfig> =
      options.config === undefined
        ? { version: 1 }
        : parseGromConfig(
            readFileSync(resolve(dependencies.cwd ?? process.cwd(), options.config), "utf8"),
          );
    // Runtime and credential are instance-only settings, so the instance alone decides them.
    const instanceProviders = resolveGromConfig(instanceConfig, undefined).config.engine.providers;
    const runtime = instanceProviders.claude.runtime;
    // An inferred provider keeps the API-key default, and subscription always requires an
    // explicit --credential subscription flag so server configs cannot accidentally consume
    // a personal subscription home.
    const configuredCredential =
      options.engine === undefined ? undefined : instanceProviders[options.engine].credential;
    const credentialOption =
      options.credential ??
      (configuredCredential === "subscription" ? undefined : configuredCredential);
    const { provider, credential } = resolveLocalReviewProvider({
      ...(options.engine === undefined ? {} : { engine: options.engine }),
      ...(credentialOption === undefined ? {} : { credential: credentialOption }),
      ...(options.codexProfile === undefined ? {} : { codexProfile: options.codexProfile }),
      runtime,
      environment,
    });
    const imageRuntime = provider === "claude" ? { runtime } : {};
    progress("resolving images");
    const providerImage = resolveImage({
      ...(options.image === undefined ? {} : { image: options.image }),
      defaultTag: defaultLocalReviewImage(provider, runtime),
      pull: options.pull,
      ...imageRuntime,
    });
    if (provider === "claude") assertImageRuntime({ image: providerImage, runtime });
    const computeImage =
      options.computeImage === undefined
        ? providerImage
        : resolveImage({
            image: options.computeImage,
            defaultTag: defaultLocalReviewImage(provider, runtime),
            pull: options.pull,
            ...imageRuntime,
          });

    progress("materializing the exact-head snapshot");
    const source = await createLocalGitReviewSource({
      repositoryPath,
      baseSha,
      headSha,
      knownSecrets,
      signal: controller.signal,
    });
    cleanups.push(() => source.dispose());
    const changedPaths = source.diff.inventory.map(({ path }) => path);
    const repositoryEnvironment = await resolveRepositoryEnvironment({
      snapshot: source.baseSnapshot,
      changedPaths,
      instanceConfig,
    });
    const config = repositoryEnvironment.config;
    const policy = createReviewPolicy(repositoryEnvironment.configurationDigest);
    progress(
      `merge base ${source.mergeBaseSha}, ${String(changedPaths.length)} changed files, ` +
        `${String(source.diff.byteLength)} diff bytes`,
    );

    const runId = `review-local-${now().toString(36)}-${randomBytes(4).toString("hex")}`;
    const repository = { id: "1", ...options.repository };
    const context = buildLocalReviewContext({
      repository,
      installationId: "1",
      pullRequestNumber: 1,
      title: `Local review of ${headSha}`,
      baseRef: options.base,
      headRef: options.head,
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
    });
    // Exact-base instructions and deleted diff lines never pass the exact-head workspace scan, so a
    // credential removed in head (or held only by base) would otherwise reach the provider via the
    // prepared input or repo_diff content_base64. Check all three before creating any state/adapter.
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
    const local = await createAdapter({
      provider,
      credential,
      runtime,
      providerImage,
      computeImage,
      model,
      effort,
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
    // `auto` follows the language of pull request text; a local run has none to detect from.
    const language = config.output.language === "auto" ? "en" : config.output.language;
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

    const configuredPasses = config.review.passes;
    if (configuredPasses > 1) {
      progress(
        `review.passes is ${String(configuredPasses)}; review-local executes exactly one pass`,
      );
    }
    progress(`running ${provider} ${model} (${effort}, ${credential})`);
    const result = await executeEngine(
      adapter,
      request,
      AbortSignal.any([controller.signal, AbortSignal.timeout(budgets.timeoutMs)]),
    );
    cleanupAdapter();

    progress("validating the review");
    const validation = validateReviewOutput({
      rawOutput: result.rawOutput,
      request,
      engine: result.engine,
      diff: context.diff,
      knownSecrets,
    });
    if (!validation.ok) {
      throw new ReviewWorkflowError(
        "invalid_model_output",
        `review validation failed at stage ${validation.stage}: ${validation.issues
          .map(({ code, path }) => `${code} ${path}`)
          .join("; ")}`,
      );
    }
    const structuralConflict =
      repositoryEnvironment.instructionManifest.structural_conflicts.length > 0;
    const materialCoverageComplete =
      !structuralConflict &&
      repositoryEnvironment.instructionManifest.omissions.length === 0 &&
      !source.omissions.some(
        ({ path }) =>
          context.diff.materialFiles.includes(path) || context.diff.changedFiles.includes(path),
      ) &&
      !hasMaterialContextGap(manifest.omissions, context.diff.changedFiles);
    const evaluated = evaluateValidatedReview({
      validatedReview: validation.value,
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
    // A local run has no prior findings, so any prior status claim is refused exactly as in
    // production rather than silently dropped.
    const observed = new Set(
      (result.evidenceObservations ?? []).map(({ contentDigest }) => contentDigest),
    );
    const subject = subjectEvidence([], manifest.sources);
    for (const entry of evaluated.citedReview.review.prior_finding_statuses ?? []) {
      const code = priorStatusRefusal(entry, new Set(), observed, subject);
      if (code !== undefined) {
        throw new ReviewWorkflowError(
          "invalid_model_output",
          `prior finding status ${entry.status} for ${entry.fingerprint} is not supported: ${code}`,
        );
      }
    }
    const plan = createReviewPublicationPlan({
      validatedReview: evaluated.citedReview,
      decision: evaluated.decision,
      policy,
      suppressedFindings: evaluated.suppressedForPublication,
      suppressionSource: validation.value,
      ...(result.toolTrace === undefined ? {} : { toolTrace: result.toolTrace }),
      ...(result.engine.effort === undefined ? {} : { engineEffort: result.engine.effort }),
      publicationMode: config.review.publicationMode,
      presentation: {
        language,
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

    const tools = toolBreakdown(local.toolCallCounts());
    const durationMs = Math.max(0, now() - startedAtMs);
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
      `- Engine: ${provider}, ${engine.model}, ${engine.effort}, ${engine.credentialMode}`,
      `- Images: provider ${providerImage}, compute ${computeImage}`,
      `- Tool calls: ${String(tools.total)}${tools.text.length === 0 ? "" : ` (${tools.text})`}`,
      `- Duration: ${durationText(durationMs)}`,
      `- Tokens: ${tokenSummary(result.usage)}`,
      "- Cost: unmeasured (per-token provider billing)",
      `- Context: ${[intentText, ...omissionText].join("; ")}`,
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
    const output =
      options.format === "markdown"
        ? `${markdown}\n`
        : `${JSON.stringify(
            {
              verdict: plan.value.verdict,
              reasonCodes: plan.value.reasonCodes,
              repository: `${repository.owner}/${repository.name}`,
              baseSha,
              headSha,
              mergeBaseSha: source.mergeBaseSha,
              engine,
              usage: { ...tokenUsage, costMicrounits: null, costMeasured: false },
              toolCalls: { total: tools.total, byTool: tools.byTool },
              durationMs,
              passes: { configured: configuredPasses, executed: 1 },
              context: contextSummary,
              findings: evaluated.decision.findings.flatMap(({ candidate, status }) =>
                status === "rejected" ? [] : [withoutConfidence(candidate)],
              ),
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
              inlineComments,
              markdown,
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
    io.stderr(`review-local failed: ${redactSecrets(failureReason(error), knownSecrets)}\n`);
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
