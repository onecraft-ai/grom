import { randomUUID } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { sweepAbandonedLocalContainers } from "./analysis-container.js";
import {
  digestJson,
  type EngineEffort,
  engineEfforts,
  EngineExecutionError,
  engineAdapterProtocolVersion,
  executeEngine,
  planReviewContractVersion,
  type PlanReviewEngineRequest,
  planReviewSchemaId,
} from "./engines/contract.js";
import {
  createLocalReviewAdapter,
  type LocalReviewProvider,
  localReviewSecrets,
  resolveLocalReviewProvider,
} from "./engines/local-review-engine.js";
import { createLocalGitSnapshot } from "./git-review-source.js";
import { resolveRepositoryEnvironment } from "./github-repository-snapshot.js";
import { parseGromConfig, resolveGromConfig, resolveOutputLanguage } from "./grom-config.js";
import {
  defaultLocalReviewIo,
  failureCode,
  failureReason,
  type LocalReviewLimits,
  parseLocalReviewFlags,
  parseLocalReviewLimits,
  readRegularTextFile,
  redactSecrets,
  repositoryTopLevel,
  resolveCommit,
  resolveDefaultBase,
  resolveEffectiveSandbox,
  resolveLocalReviewImages,
  type ReviewLocalDependencies,
  type ReviewLocalIo,
} from "./local-review-helpers.js";
import { createReviewPolicy } from "./review-policy.js";
import {
  type PlanReviewFailure,
  renderPlanReview,
  validatePlanReviewResult,
} from "./review-plan-output.js";
import { secretFreeReviewOutput } from "./review-validation.js";
import { createOperatorProbeDirectory, sweepAbandonedLocalDirectories } from "./runtime-paths.js";

export const reviewPlanUsage = `Usage: grom review-plan --plan-file <path> [--repo <path>] [--base <ref>]
    [--task-file <path>] [--engine codex|claude] [--credential api_key|subscription|gateway]
    [--codex-profile <dir>] [--lock-wait <sec>] [--model <name>]
    [--effort low|medium|high|xhigh] [--language en|ru|auto] [--config <path>]
    [--image <ref>] [--compute-image <ref>] [--pull] [--json]
    [--memory-mb <int>] [--cpus <num>] [--pids-limit <int>] [--timeout-seconds <int>]

Reviews a proposed plan against a single committed base using read-only repository tools.
The default repository is the current directory. The base defaults to the locally stored
origin/HEAD, main, master, or HEAD, in that order. Plan and task paths are relative to the
invocation directory. Markdown is the default output. GROM makes zero GitHub API requests.

Exit codes: 0 an assessment was produced, 1 technical failure, 2 usage error.
`;

interface ReviewPlanOptions extends LocalReviewLimits {
  readonly planFile: string;
  readonly taskFile: string | undefined;
  readonly repo: string;
  readonly base: string | undefined;
  readonly engine: LocalReviewProvider | undefined;
  readonly credential: "api_key" | "subscription" | "gateway" | undefined;
  readonly codexProfile: string | undefined;
  readonly model: string | undefined;
  readonly effort: EngineEffort | undefined;
  readonly language: "en" | "ru" | "auto" | undefined;
  readonly config?: string | undefined;
  readonly image?: string | undefined;
  readonly computeImage?: string | undefined;
  readonly pull: boolean;
  readonly json: boolean;
  readonly timeoutMs: number | undefined;
}

const enumFlags = {
  "--engine": ["codex", "claude"],
  "--credential": ["api_key", "subscription", "gateway"],
  "--effort": engineEfforts,
  "--language": ["en", "ru", "auto"],
} as const;
const valueFlags = new Set([
  ...Object.keys(enumFlags),
  "--plan-file",
  "--task-file",
  "--repo",
  "--base",
  "--codex-profile",
  "--model",
  "--config",
  "--image",
  "--compute-image",
  "--lock-wait",
  "--memory-mb",
  "--cpus",
  "--pids-limit",
  "--timeout-seconds",
]);

export function parseReviewPlanArguments(
  values: readonly string[],
): ReviewPlanOptions | "help" | null {
  if (values.some((value) => value === "--help" || value === "-h")) return "help";
  const parsed = parseLocalReviewFlags(values, valueFlags, enumFlags, ["--json", "--pull"]);
  if (parsed === null || parsed.positionals.length !== 0) return null;
  const { flags, switches } = parsed;
  const planFile = flags.get("--plan-file");
  const limits = parseLocalReviewLimits(flags);
  if (planFile === undefined || limits === null) return null;
  const timeoutSeconds = flags.get("--timeout-seconds");
  const timeoutMs = timeoutSeconds === undefined ? undefined : Number(timeoutSeconds) * 1000;
  if (
    timeoutSeconds !== undefined &&
    (!/^[1-9][0-9]*$/u.test(timeoutSeconds) ||
      timeoutMs === undefined ||
      !Number.isSafeInteger(timeoutMs) ||
      timeoutMs > 2_147_483_647)
  )
    return null;
  return {
    ...limits,
    planFile,
    taskFile: flags.get("--task-file"),
    repo: flags.get("--repo") ?? ".",
    base: flags.get("--base"),
    engine: flags.get("--engine") as ReviewPlanOptions["engine"],
    credential: flags.get("--credential") as ReviewPlanOptions["credential"],
    codexProfile: flags.get("--codex-profile"),
    model: flags.get("--model"),
    effort: flags.get("--effort") as ReviewPlanOptions["effort"],
    language: flags.get("--language") as ReviewPlanOptions["language"],
    ...(flags.get("--config") === undefined ? {} : { config: flags.get("--config") }),
    ...(flags.get("--image") === undefined ? {} : { image: flags.get("--image") }),
    ...(flags.get("--compute-image") === undefined
      ? {}
      : { computeImage: flags.get("--compute-image") }),
    pull: switches.has("--pull"),
    json: switches.has("--json"),
    timeoutMs,
  };
}

export async function runReviewPlan(
  options: ReviewPlanOptions,
  io: ReviewLocalIo = defaultLocalReviewIo,
  dependencies: ReviewLocalDependencies = {},
): Promise<number> {
  const environment = dependencies.environment ?? process.env;
  const cwd = dependencies.cwd ?? process.cwd();
  const now = dependencies.now ?? Date.now;
  const started = now();
  const duration = () => Math.max(0, now() - started);
  const knownSecrets = localReviewSecrets(environment).computeForbiddenCredentials;
  const controller = new AbortController();
  const interrupt = () =>
    controller.abort(new EngineExecutionError("review-plan was interrupted", "cancelled"));
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  const cleanups: (() => void)[] = [];
  const progress = (line: string) =>
    io.stderr(`review-plan: ${redactSecrets(line, knownSecrets)}\n`);
  let baseSha: string | null = null;
  let language: "en" | "ru" = options.language === "ru" ? "ru" : "en";
  try {
    const plan = readRegularTextFile("--plan-file", resolve(cwd, options.planFile));
    const task =
      options.taskFile === undefined
        ? undefined
        : readRegularTextFile("--task-file", resolve(cwd, options.taskFile));
    const repositoryPath = repositoryTopLevel(resolve(cwd, options.repo));
    baseSha =
      options.base === undefined
        ? resolveDefaultBase(repositoryPath)
        : resolveCommit(repositoryPath, options.base);
    sweepAbandonedLocalDirectories(environment);
    (dependencies.sweepLocalContainers ?? sweepAbandonedLocalContainers)(environment);
    progress(`inspecting base ${baseSha}`);
    const source = await createLocalGitSnapshot({
      repositoryPath,
      sha: baseSha,
      knownSecrets,
      signal: controller.signal,
    });
    cleanups.push(source.dispose);
    const snapshot = await source.instructionSnapshot();
    const instanceConfig =
      options.config === undefined
        ? { version: 1 as const }
        : parseGromConfig(readFileSync(resolve(cwd, options.config), "utf8"));
    const repo = await resolveRepositoryEnvironment({
      snapshot,
      instanceConfig,
      // Without a diff, any directory referenced by the proposed plan may contribute policy.
      changedPaths: snapshot.tree
        .filter(({ path }) => path.endsWith("/AGENTS.md"))
        .map(({ path }) => path),
    });
    const { config, instructionManifest } = repo;
    language = resolveOutputLanguage(options.language ?? config.output.language, task ?? plan);
    const contextManifest = {
      base_sha: baseSha,
      intent: task === undefined ? "missing" : "operator_task",
      instruction_manifest_digest: repo.instructionManifestDigest,
      source_omissions: source.omissions,
    };
    const numberLines = (text: string): string =>
      text
        .split("\n")
        .map((line, index) => `${String(index + 1)}:${line}`)
        .join("\n");
    const prompt = {
      authoritative_instructions: instructionManifest,
      authoritative_configuration: snapshot.tree.some(({ path }) => path === ".grom/grom.yaml")
        ? (await snapshot.read(".grom/grom.yaml")).content
        : null,
      operator_input: {
        plan: numberLines(plan),
        task: task === undefined ? null : numberLines(task),
      },
    };
    if (!secretFreeReviewOutput({ contextManifest, prompt }, knownSecrets)) {
      throw new EngineExecutionError(
        "the prepared plan review contains a known credential value",
        "invalid_output",
      );
    }
    const instanceProviders = resolveGromConfig(instanceConfig, undefined).config.engine.providers;
    const runtime = instanceProviders.claude.runtime;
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
    const images = resolveLocalReviewImages(
      provider,
      runtime,
      {
        ...(options.image === undefined ? {} : { image: options.image }),
        ...(options.computeImage === undefined ? {} : { computeImage: options.computeImage }),
        pull: options.pull,
      },
      dependencies,
    );
    const stateRoot = createOperatorProbeDirectory("grom-review-plan-", environment);
    cleanups.push(() => rmSync(stateRoot, { recursive: true, force: true }));
    const local = await (dependencies.createAdapter ?? createLocalReviewAdapter)({
      provider,
      credential,
      runtime,
      ...images,
      environment,
      stateRoot,
      model: options.model ?? config.engine.providers[provider].models.review,
      effort: options.effort ?? config.engine.providers[provider].effort.review,
      sandboxResources: resolveEffectiveSandbox(config.sandbox, options),
      ...(options.codexProfile === undefined ? {} : { codexProfile: options.codexProfile }),
      ...(options.lockWaitSeconds === undefined
        ? {}
        : { lockWaitSeconds: options.lockWaitSeconds }),
      localOwnerPid: process.pid,
      signal: controller.signal,
    });
    cleanups.push(local.cleanup);
    const { adapter } = local;
    const { adapterId, model, credentialMode } = adapter.descriptor;
    const runId = `review-plan-${randomUUID()}`;
    const {
      timeoutMs: configuredTimeout,
      maxOutputBytes,
      maxWeightedTokens,
    } = config.review.budgets;
    const timeoutMs = options.timeoutMs ?? configuredTimeout;
    const policy = createReviewPolicy(repo.configurationDigest);
    const promptContent = JSON.stringify(prompt);
    const request: PlanReviewEngineRequest = {
      protocolVersion: engineAdapterProtocolVersion,
      workflow: "plan_review",
      outputContractVersion: planReviewContractVersion,
      outputSchemaId: planReviewSchemaId,
      invocationId: `${runId}:invocation:1`,
      runId,
      attemptId: `${runId}:attempt:1`,
      attemptNumber: 1,
      idempotencyKey: runId,
      baseSha,
      policyHash: policy.policyHash,
      configurationHash: policy.configurationHash,
      outputLanguage: language,
      contextManifestDigest: digestJson(contextManifest),
      contextManifest,
      prompt: { content: promptContent, digest: digestJson(promptContent) },
      snapshot: { kind: "read_only_checkout", path: source.workspacePath },
      requestedEngine: { adapterId, model, credentialMode },
      budgets: {
        deadlineAtMs: Date.now() + timeoutMs,
        maxOutputBytes,
        maxWeightedTokens,
        maxCostMicrounits: 0,
      },
    };
    progress(`running ${provider} ${model}`);
    const result = await executeEngine(adapter, request, controller.signal);
    cleanups.pop();
    local.cleanup();
    const report = await validatePlanReviewResult({
      request,
      result,
      snapshot,
      instructionManifest,
      sourceOmissions: source.omissions,
      plan,
      task,
      knownSecrets,
      durationMs: duration(),
      engine: provider,
      model,
      effort: options.effort ?? config.engine.providers[provider].effort.review,
    });
    io.stdout(
      options.json ? `${JSON.stringify(report, null, 2)}\n` : renderPlanReview(report, language),
    );
    return 0;
  } catch (error) {
    const failure: PlanReviewFailure = {
      schema_version: planReviewContractVersion,
      status: "failure",
      base_sha: baseSha,
      diagnostics: {
        duration_ms: duration(),
        code: failureCode(error, "plan_review_failed"),
        message: redactSecrets(failureReason(error), knownSecrets),
      },
    };
    io.stdout(
      options.json ? `${JSON.stringify(failure, null, 2)}\n` : renderPlanReview(failure, language),
    );
    return 1;
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
    for (const cleanup of cleanups.reverse()) {
      try {
        cleanup();
      } catch (error) {
        io.stderr(
          `review-plan: cleanup failed: ${redactSecrets(failureReason(error), knownSecrets)}\n`,
        );
      }
    }
  }
}
