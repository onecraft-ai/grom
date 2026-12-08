import { readFileSync, rmSync, statSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  claudeMessagesGatewayReady,
  isValidAnthropicBaseUrl,
  parseAnthropicCustomHeaders,
} from "./engines/claude-auth-status.js";
import {
  ClaudeSubscriptionEngine,
  observeClaudeSubscriptionAuth,
} from "./engines/claude-subscription-engine.js";
import { CodexSubscriptionEngine } from "./engines/codex-subscription-engine.js";
import { QueueDiagnosisEngine } from "./engines/queue-diagnosis-engine.js";
import { cacheHitRatio, EngineExecutionError } from "./engines/contract.js";
import { anthropicGatewayHeaderSecrets } from "./engines/local-review-engine.js";
import { ProviderRoutingEngine } from "./engines/provider-routing-engine.js";
import {
  createGitHubGitReviewSourceFactory,
  createGitHubGitSnapshotSourceFactory,
} from "./git-review-source.js";
import {
  loadGitHubAppPrivateKey,
  observeGitHubAppIdentity,
  RepositoryScopedGitHubInstallationTokenProvider,
} from "./github-app.js";
import { InstallationGitHubRestApi } from "./github-publication.js";
import {
  GitHubRunStatusCommentPublisher,
  runFailureReasonCode,
  webhookRepositoryCoordinates,
} from "./github-run-status-comment.js";
import {
  createGitHubWebhookServer,
  loadGitHubWebhookMaxBodyBytes,
} from "./github-webhook-server.js";
import { type ClaudeRuntimeMode, loadInstanceConfig, resolveGromConfig } from "./grom-config.js";
import { LiveIssueTriageProcessor } from "./live-issue-triage-processor.js";
import { LiveReviewCommandProcessor } from "./live-review-command-processor.js";
import { LiveReviewProcessor } from "./live-review-processor.js";
import { ModelConcurrencyGate, modelSlotScopeRepositoryId } from "./model-concurrency.js";
import {
  composeLogSinks,
  createRotatingFileSink,
  loadLogFileOptions,
  type LogFileOptions,
  type RotatingFileSink,
} from "./log-sink.js";
import {
  createLogger,
  loadLogLevel,
  logWorkflowFailure,
  type Logger,
  type LogLevel,
  terminalRunLogLevel,
  writeLog,
} from "./logger.js";
import { openHostedQueueRuntime } from "./queue-runtime.js";
import { QuotaAwareEngine } from "./quota-aware-engine.js";
import {
  loadRepositoryRegistry,
  type RepositoryRegistration,
  type RepositoryRegistry,
} from "./repository-registry.js";
import {
  assertHostVisiblePath,
  createAnalysisSnapshotDirectory,
  resolveHostStatePath,
  sweepAbandonedSnapshots,
} from "./runtime-paths.js";
import { type RunState, terminalRunStates } from "./state-machines.js";
import type { InterruptedRunRecovery, RunStateSnapshot } from "./storage/repository.js";
import { openCoordinatorRepository } from "./storage/sqlite-repository.js";

export function workflowFailureState(
  error: unknown,
  run: RunStateSnapshot | null,
): {
  readonly state?: RunState;
  readonly reasonCode?: string;
  readonly terminal: boolean;
} {
  if (run === null) return { reasonCode: runFailureReasonCode(error), terminal: false };
  if (terminalRunStates.has(run.state)) {
    return {
      state: run.state,
      ...(run.reasonCode === null ? {} : { reasonCode: run.reasonCode }),
      terminal: true,
    };
  }
  return { state: run.state, reasonCode: runFailureReasonCode(error), terminal: false };
}

function webhookCommandCommentId(payload: Record<string, unknown>): string | null {
  const comment = payload.comment;
  if (typeof comment !== "object" || comment === null || Array.isArray(comment)) return null;
  const id = (comment as Record<string, unknown>).id;
  if (typeof id === "number" && Number.isSafeInteger(id) && id > 0) return String(id);
  return typeof id === "string" && /^[1-9][0-9]*$/u.test(id) ? id : null;
}

export async function drainReviewProcessorPool(
  processors: readonly Pick<LiveReviewProcessor, "processPending">[],
): Promise<void> {
  await Promise.all(processors.map((processor) => processor.processPending()));
}

export interface ServeConfiguration {
  readonly instanceId?: string;
  readonly databasePath: string;
  readonly listenHost: "127.0.0.1" | "0.0.0.0";
  readonly listenPort: number;
  readonly githubAppId: string;
  readonly githubAppPrivateKeyPath: string;
  readonly githubWebhookSecretPath: string;
  readonly githubInstallationId: string;
  readonly githubRepositoryId: string;
  readonly githubRepositories?: readonly RepositoryRegistration[];
  readonly githubRepositoryRegistry?: RepositoryRegistry;
  readonly codexImage?: string;
  readonly codexHomePath?: string;
  readonly claudeImage?: string;
  readonly claudeHomePath?: string;
  readonly claudeGatewayCaPath?: string;
  readonly logLevel?: LogLevel;
  readonly logFile?: LogFileOptions;
  readonly maxWebhookBodyBytes?: number;
}

export interface RunningGromServe {
  readonly url: string;
  close(): Promise<void>;
}

export function codexProvisioningFailure(
  configuration: Pick<ServeConfiguration, "codexImage" | "codexHomePath">,
  credential: "subscription" | "api_key",
  environment: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (configuration.codexImage === undefined)
    return "enabled Codex provider requires GROM_CODEX_IMAGE";
  if (credential === "subscription" && configuration.codexHomePath === undefined) {
    return "enabled Codex provider requires GROM_CODEX_HOME";
  }
  if (credential === "api_key" && (environment.OPENAI_API_KEY ?? "").trim().length === 0) {
    return "Codex api_key credential requires OPENAI_API_KEY";
  }
  return undefined;
}

export function claudeProvisioningFailure(
  configuration: Pick<ServeConfiguration, "claudeImage" | "claudeHomePath">,
  credential: "subscription" | "gateway" | "api_key",
  environment: NodeJS.ProcessEnv = process.env,
  runtime: ClaudeRuntimeMode = "agent_sdk",
): string | undefined {
  if (configuration.claudeImage === undefined)
    return "enabled Claude provider requires GROM_CLAUDE_IMAGE";
  const baseUrl = environment.ANTHROPIC_BASE_URL;
  if (credential === "gateway" && baseUrl && !isValidAnthropicBaseUrl(baseUrl)) {
    return (
      "ANTHROPIC_BASE_URL must be a valid HTTPS URL or an HTTP URL on 127.0.0.1, localhost, or [::1], " +
      "without credentials, a query, or a fragment"
    );
  }
  if (runtime === "messages_api") {
    if (credential === "subscription") {
      return "Claude messages_api runtime does not support the subscription credential";
    }
    if (credential === "gateway" && !claudeMessagesGatewayReady(environment)) {
      return (
        "Claude messages_api gateway credential requires ANTHROPIC_BASE_URL plus " +
        "ANTHROPIC_AUTH_TOKEN or an x-api-key or authorization header in ANTHROPIC_CUSTOM_HEADERS"
      );
    }
  } else {
    if (credential === "subscription" && configuration.claudeHomePath === undefined) {
      return "Claude subscription credential requires GROM_CLAUDE_HOME";
    }
    if (credential === "gateway") {
      if (!baseUrl) return "Claude gateway credential requires ANTHROPIC_BASE_URL";
      try {
        parseAnthropicCustomHeaders(environment.ANTHROPIC_CUSTOM_HEADERS);
      } catch {
        return "ANTHROPIC_CUSTOM_HEADERS must hold one valid `Name: Value` HTTP header per line with non-empty authentication values";
      }
    }
  }
  if (credential === "api_key" && (environment.ANTHROPIC_API_KEY ?? "").trim().length === 0) {
    return "Claude api_key credential requires ANTHROPIC_API_KEY";
  }
  return undefined;
}

// A credential home is mounted only for an enabled subscription provider. In any other mode a
// path left in the environment is unused, so it is never validated.
export function subscriptionHomePath(
  provider: { readonly enabled: boolean; readonly credential: string },
  homePath: string | undefined,
): string | undefined {
  return provider.enabled && provider.credential === "subscription" ? homePath : undefined;
}

export interface StartGromServeDependencies {
  readonly fetch?: typeof globalThis.fetch;
  readonly onWebhookError?: (error: unknown) => void;
  readonly logger?: Logger;
}

function required(environment: NodeJS.ProcessEnv, name: string): string {
  const value = environment[name];
  if (value === undefined || value.length === 0) throw new Error(`${name} is required`);
  return value;
}

function decimalId(environment: NodeJS.ProcessEnv, name: string): string {
  const value = required(environment, name);
  if (!/^[1-9][0-9]*$/.test(value)) throw new Error(`${name} must be a positive decimal ID`);
  return value;
}

function listenAddress(environment: NodeJS.ProcessEnv): {
  readonly host: "127.0.0.1" | "0.0.0.0";
  readonly port: number;
} {
  const value = environment.GROM_LISTEN_ADDRESS ?? "127.0.0.1:8787";
  const match = /^(127\.0\.0\.1|0\.0\.0\.0):([0-9]{1,5})$/.exec(value);
  if (match === null)
    throw new Error("GROM_LISTEN_ADDRESS must use 127.0.0.1:<port> or 0.0.0.0:<port>");
  const port = Number(match[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error("GROM_LISTEN_ADDRESS port must be from 1 to 65535");
  }
  return { host: match[1] as "127.0.0.1" | "0.0.0.0", port };
}

function pinnedImage(environment: NodeJS.ProcessEnv, name: string): string {
  const value = required(environment, name);
  if (!/^(?:[a-z0-9][a-z0-9./:_-]*@)?sha256:[a-f0-9]{64}$/.test(value)) {
    throw new Error(`${name} must be pinned by sha256 digest`);
  }
  return value;
}

// Config, registry, and credentials are mounted outside state, so they can only be held by a second
// boundary: under the snapshot parent, the coordinator's first startup would remove them.
function assertConfiguredPathsOutsideSnapshots(environment: NodeJS.ProcessEnv): void {
  const hostStatePath = resolveHostStatePath(environment);
  for (const name of [
    "GROM_CONFIG_PATH",
    "GROM_GITHUB_REPOSITORIES_PATH",
    "GROM_GITHUB_APP_PRIVATE_KEY_PATH",
    "GROM_GITHUB_WEBHOOK_SECRET_PATH",
    "GROM_CLAUDE_GATEWAY_CA",
  ]) {
    const value = environment[name];
    if (value === undefined || value.length === 0) continue;
    assertHostVisiblePath(value, hostStatePath, name, "outside-snapshots");
  }
}

export function loadServeConfiguration(
  environment: NodeJS.ProcessEnv = process.env,
): ServeConfiguration {
  const databasePath = required(environment, "GROM_DATABASE_PATH");
  const listen = listenAddress(environment);
  const registryPath = environment.GROM_GITHUB_REPOSITORIES_PATH;
  assertConfiguredPathsOutsideSnapshots(environment);
  const githubRepositoryRegistry: RepositoryRegistry =
    registryPath === undefined
      ? Object.freeze({
          version: 1,
          projects: Object.freeze([]),
          repositories: Object.freeze([
            {
              installationId: decimalId(environment, "GROM_GITHUB_INSTALLATION_ID"),
              repositoryId: decimalId(environment, "GROM_GITHUB_REPOSITORY_ID"),
              owner: "*",
              name: "*",
            },
          ]),
        })
      : loadRepositoryRegistry(registryPath);
  const githubRepositories = githubRepositoryRegistry.repositories;
  const [firstRepository] = githubRepositories;
  if (firstRepository === undefined) throw new Error("repository registry is empty");
  const logFile = loadLogFileOptions(environment);
  const codexImageValue = environment.GROM_CODEX_IMAGE;
  const codexHomeValue = environment.GROM_CODEX_HOME;
  const claudeImageValue = environment.GROM_CLAUDE_IMAGE;
  const claudeHomeValue = environment.GROM_CLAUDE_HOME;
  return {
    instanceId: (() => {
      const value = environment.GROM_INSTANCE_ID ?? "default";
      if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(value)) {
        throw new Error("GROM_INSTANCE_ID must be a lowercase identifier");
      }
      return value;
    })(),
    databasePath,
    listenHost: listen.host,
    listenPort: listen.port,
    githubAppId: decimalId(environment, "GROM_GITHUB_APP_ID"),
    githubAppPrivateKeyPath: required(environment, "GROM_GITHUB_APP_PRIVATE_KEY_PATH"),
    githubWebhookSecretPath: required(environment, "GROM_GITHUB_WEBHOOK_SECRET_PATH"),
    githubInstallationId: firstRepository.installationId,
    githubRepositoryId: firstRepository.repositoryId,
    ...(registryPath === undefined ? {} : { githubRepositories, githubRepositoryRegistry }),
    ...(codexImageValue === undefined || codexImageValue.length === 0
      ? {}
      : {
          codexImage: pinnedImage(environment, "GROM_CODEX_IMAGE"),
          ...(codexHomeValue === undefined || codexHomeValue.length === 0
            ? {}
            : { codexHomePath: codexHomeValue }),
        }),
    ...(claudeImageValue === undefined || claudeImageValue.length === 0
      ? {}
      : {
          claudeImage: pinnedImage(environment, "GROM_CLAUDE_IMAGE"),
          ...(claudeHomeValue === undefined || claudeHomeValue.length === 0
            ? {}
            : { claudeHomePath: claudeHomeValue }),
          ...(environment.GROM_CLAUDE_GATEWAY_CA === undefined ||
          environment.GROM_CLAUDE_GATEWAY_CA.length === 0
            ? {}
            : { claudeGatewayCaPath: environment.GROM_CLAUDE_GATEWAY_CA }),
        }),
    logLevel: loadLogLevel(environment),
    ...(logFile === undefined ? {} : { logFile }),
    ...(environment.GROM_WEBHOOK_MAX_BODY_BYTES === undefined
      ? {}
      : { maxWebhookBodyBytes: loadGitHubWebhookMaxBodyBytes(environment) }),
  };
}

function readProtectedFile(filePath: string, label: string): string {
  const metadata = statSync(filePath);
  if (!metadata.isFile()) throw new Error(`${label} must be a regular file`);
  if ((metadata.mode & 0o777) !== 0o600) throw new Error(`${label} must have mode 0600`);
  const value = readFileSync(filePath, "utf8");
  if (value.length === 0) throw new Error(`${label} must not be empty`);
  return value;
}

function assertProtectedDirectory(directoryPath: string, label: string): void {
  const metadata = statSync(directoryPath);
  if (!metadata.isDirectory()) throw new Error(`${label} must be a directory`);
  if ((metadata.mode & 0o777) !== 0o700) throw new Error(`${label} must have mode 0700`);
}

function listen(server: Server, host: string, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error): void => reject(error);
    server.once("error", onError);
    server.listen(port, host, () => {
      server.off("error", onError);
      resolve();
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.closeAllConnections();
    server.close((error) => (error === undefined ? resolve() : reject(error)));
  });
}

export function collectServeOutputSecrets(
  privateKeyPem: string,
  webhookSecret: string,
  environment: NodeJS.ProcessEnv,
): string[] {
  const providerOutputSecrets = [
    environment.ANTHROPIC_AUTH_TOKEN,
    environment.CLAUDE_CODE_OAUTH_TOKEN,
    environment.ANTHROPIC_API_KEY,
    environment.OPENAI_API_KEY,
    ...anthropicGatewayHeaderSecrets(environment, "credential_headers"),
  ]
    .map((value) => value?.trim() ?? "")
    .filter((value) => value.length > 0);
  return [privateKeyPem, webhookSecret, ...providerOutputSecrets];
}

export async function startGromServe(
  configuration: ServeConfiguration,
  dependencies: StartGromServeDependencies = {},
): Promise<RunningGromServe> {
  const privateKeyPem = readProtectedFile(
    configuration.githubAppPrivateKeyPath,
    "GitHub App private key",
  );
  const webhookSecret = readProtectedFile(
    configuration.githubWebhookSecretPath,
    "GitHub webhook secret",
  ).replace(/\r?\n$/, "");
  if (webhookSecret.length === 0) throw new Error("GitHub webhook secret must not be empty");
  const privateKey = loadGitHubAppPrivateKey(privateKeyPem);
  let logFileSink: RotatingFileSink | undefined;
  let reportLogSinkFailure: ((error: unknown) => void) | undefined;
  if (dependencies.logger === undefined && configuration.logFile !== undefined) {
    logFileSink = createRotatingFileSink({
      ...configuration.logFile,
      onFailure: (error) => reportLogSinkFailure?.(error),
    });
  }
  const outputKnownSecrets = collectServeOutputSecrets(privateKeyPem, webhookSecret, process.env);
  const logger =
    dependencies.logger ??
    createLogger({
      level: configuration.logLevel ?? "info",
      knownSecrets: outputKnownSecrets,
      instanceId: configuration.instanceId ?? "default",
      ...(logFileSink === undefined
        ? {}
        : {
            sink: composeLogSinks([
              logFileSink.write.bind(logFileSink),
              (line: string) => process.stdout.write(`${line}\n`),
            ]),
          }),
    });
  reportLogSinkFailure = (error: unknown) =>
    logger.error("runtime.error", { error, reasonCode: "log_sink_unavailable" });
  const reportError = (error: unknown): void => {
    logger.error("runtime.error", { error });
    dependencies.onWebhookError?.(error);
  };
  const instanceConfig = loadInstanceConfig();
  const instanceDefaults = resolveGromConfig(instanceConfig, undefined).config;
  const codexCredential = instanceDefaults.engine.providers.codex.credential;
  const codexProvisioning = codexProvisioningFailure(configuration, codexCredential);
  let codexRoutable = instanceDefaults.engine.providers.codex.enabled;
  if (codexRoutable && codexProvisioning !== undefined) {
    // An unprovisioned provider degrades its own runs; it must not restart-loop the coordinator.
    codexRoutable = false;
    logger.warn("runtime.error", {
      error: new Error(codexProvisioning),
      reasonCode: "provider_unavailable",
    });
  }
  const claudeCredential = instanceDefaults.engine.providers.claude.credential;
  const claudeRuntime = instanceDefaults.engine.providers.claude.runtime;
  const claudeProvisioning = claudeProvisioningFailure(
    configuration,
    claudeCredential,
    process.env,
    claudeRuntime,
  );
  let claudeRoutable = instanceDefaults.engine.providers.claude.enabled;
  if (claudeRoutable && claudeProvisioning !== undefined) {
    // An unprovisioned provider degrades its own runs; it must not restart-loop the coordinator.
    claudeRoutable = false;
    logger.warn("runtime.error", {
      error: new Error(claudeProvisioning),
      reasonCode: "provider_unavailable",
    });
  }
  const codexSubscriptionHome = subscriptionHomePath(
    instanceDefaults.engine.providers.codex,
    configuration.codexHomePath,
  );
  const claudeSubscriptionHome = subscriptionHomePath(
    instanceDefaults.engine.providers.claude,
    configuration.claudeHomePath,
  );
  if (codexSubscriptionHome !== undefined) {
    assertProtectedDirectory(codexSubscriptionHome, "Codex home");
  }
  if (claudeSubscriptionHome !== undefined) {
    assertProtectedDirectory(claudeSubscriptionHome, "Claude home");
  }
  const hostStatePath = resolveHostStatePath();
  if (codexSubscriptionHome !== undefined) {
    assertHostVisiblePath(codexSubscriptionHome, hostStatePath, "Codex home");
  }
  if (claudeSubscriptionHome !== undefined) {
    assertHostVisiblePath(claudeSubscriptionHome, hostStatePath, "Claude home");
  }
  assertHostVisiblePath(configuration.databasePath, hostStatePath, "GROM database");
  const registeredRepositories = configuration.githubRepositories ?? [
    {
      repositoryId: configuration.githubRepositoryId,
      owner: "*",
      name: "*",
      installationId: configuration.githubInstallationId,
    },
  ];
  const registeredRepositoryIds = registeredRepositories.map(({ repositoryId }) => repositoryId);
  const repositoryIdByFullName = new Map<string, string>();
  for (const entry of registeredRepositories) {
    if (entry.owner !== "*" && entry.name !== "*") {
      repositoryIdByFullName.set(
        `${entry.owner.toLocaleLowerCase("en-US")}/${entry.name.toLocaleLowerCase("en-US")}`,
        entry.repositoryId,
      );
    }
  }
  const resolveRepositoryId = (owner: string, name: string): string | undefined =>
    repositoryIdByFullName.get(
      `${owner.toLocaleLowerCase("en-US")}/${name.toLocaleLowerCase("en-US")}`,
    );
  const ordinaryTokenPermissions: Readonly<Record<string, "read" | "write">> = {
    metadata: "read",
    contents: "read",
    issues: "write",
    pull_requests: "write",
    checks: "write",
  };
  const tokenProvider = new RepositoryScopedGitHubInstallationTokenProvider({
    appId: configuration.githubAppId,
    installationId: configuration.githubInstallationId,
    privateKey,
    repositoryIds: registeredRepositoryIds,
    permissions: ordinaryTokenPermissions,
    ...(dependencies.fetch === undefined ? {} : { fetch: dependencies.fetch }),
  });
  const reviewSourceTokenProvider = new RepositoryScopedGitHubInstallationTokenProvider({
    appId: configuration.githubAppId,
    installationId: configuration.githubInstallationId,
    privateKey,
    repositoryIds: registeredRepositoryIds,
    permissions: { metadata: "read", contents: "read" },
    ...(dependencies.fetch === undefined ? {} : { fetch: dependencies.fetch }),
  });
  const threadResolveTokenProvider = new RepositoryScopedGitHubInstallationTokenProvider({
    appId: configuration.githubAppId,
    installationId: configuration.githubInstallationId,
    privateKey,
    repositoryIds: registeredRepositoryIds,
    permissions: { metadata: "read", contents: "write", pull_requests: "write" },
    ...(dependencies.fetch === undefined ? {} : { fetch: dependencies.fetch }),
  });
  const projectSizeTokenProvider = new RepositoryScopedGitHubInstallationTokenProvider({
    appId: configuration.githubAppId,
    installationId: configuration.githubInstallationId,
    privateKey,
    repositoryIds: registeredRepositoryIds,
    permissions: {
      metadata: "read",
      issues: "read",
      organization_projects: "write",
    },
    ...(dependencies.fetch === undefined ? {} : { fetch: dependencies.fetch }),
  });
  await tokenProvider.getToken();
  const appIdentity = await observeGitHubAppIdentity({
    appId: configuration.githubAppId,
    privateKey,
    nowMs: Date.now(),
    ...(dependencies.fetch === undefined ? {} : { fetch: dependencies.fetch }),
  });

  const repository = await openCoordinatorRepository(configuration.databasePath);
  // The snapshot parent is shared between processes of one state, and is unowned only for an
  // incarnation that has proven exclusivity with the writer lock.
  const snapshotSweep = sweepAbandonedSnapshots();
  if (snapshotSweep.removed.length > 0) {
    logger.info("snapshots.swept", { itemCount: snapshotSweep.removed.length });
  }
  for (const error of snapshotSweep.failures) {
    logger.warn("runtime.error", { error, reasonCode: "snapshot_sweep_failed" });
  }
  if (claudeRoutable && configuration.claudeImage !== undefined) {
    let authSnapshot: string | undefined;
    try {
      authSnapshot = createAnalysisSnapshotDirectory("grom-claude-auth-");
    } catch (error) {
      // The snapshot parent is shared by both providers: its failure is not a Claude failure.
      claudeRoutable = false;
      logger.warn("runtime.error", { error, reasonCode: "snapshot_directory_unavailable" });
    }
    if (authSnapshot !== undefined) {
      try {
        await observeClaudeSubscriptionAuth({
          image: configuration.claudeImage,
          credential: claudeCredential,
          runtime: claudeRuntime,
          ...(configuration.claudeHomePath === undefined
            ? {}
            : { claudeHomePath: configuration.claudeHomePath }),
          ...(configuration.claudeGatewayCaPath === undefined
            ? {}
            : { gatewayCaPath: configuration.claudeGatewayCaPath }),
          snapshotPath: authSnapshot,
          forbiddenCredentialValues: [privateKeyPem, webhookSecret],
        });
      } catch (error) {
        // An unusable provider degrades its own runs; it must not restart-loop the coordinator.
        claudeRoutable = false;
        logger.warn("runtime.error", { error, reasonCode: "provider_unavailable" });
      } finally {
        rmSync(authSnapshot, { recursive: true, force: true });
      }
    }
  }
  const reclaimedMutationLeases = repository.reclaimInterruptedMutationLeases(Date.now());
  if (
    reclaimedMutationLeases.publicationOutbox > 0 ||
    reclaimedMutationLeases.runStatusComments > 0
  ) {
    logger.info("state.transition", {
      phase: "restart_recovery",
      reasonCode: "interrupted_mutation_lease_reclaimed",
      itemCount:
        reclaimedMutationLeases.publicationOutbox + reclaimedMutationLeases.runStatusComments,
    });
  }
  const reconciledInvocations = repository.reconcileOrphanModelInvocations(Date.now());
  if (reconciledInvocations > 0) {
    logger.info("state.transition", {
      phase: "restart_recovery",
      reasonCode: "interrupted_model_invocation_reconciled",
      itemCount: reconciledInvocations,
    });
  }
  const api = new InstallationGitHubRestApi(tokenProvider, dependencies.fetch ?? globalThis.fetch, {
    resolveRepositoryId,
  });
  const threadResolveApi = new InstallationGitHubRestApi(
    threadResolveTokenProvider,
    dependencies.fetch ?? globalThis.fetch,
    { resolveRepositoryId },
  );
  const projectSizeApi = new InstallationGitHubRestApi(
    projectSizeTokenProvider,
    dependencies.fetch ?? globalThis.fetch,
    { resolveRepositoryId },
  );
  const runStatusPublisher = new GitHubRunStatusCommentPublisher({
    api,
    repository,
    appSlug: appIdentity.slug,
  });
  const planFailureStatus = (run: InterruptedRunRecovery, atMs: number) =>
    runStatusPublisher.planTerminalStatus(run, atMs);
  // The shutdown status is scheduled in the same transaction that cancels the run; recovery below delivers it.
  const interruptedRuns = repository.reconcileInterruptedModelRuns(Date.now(), planFailureStatus);
  for (const interrupted of interruptedRuns) {
    const knownRegistration = configuration.githubRepositories?.find(
      ({ repositoryId }) => repositoryId === interrupted.repositoryId,
    );
    const fields = {
      repository:
        knownRegistration === undefined
          ? interrupted.repositoryId
          : `${knownRegistration.owner}/${knownRegistration.name}`,
      workflow: interrupted.workflow,
      subject: `${interrupted.subjectType}#${String(interrupted.subjectNumber)}`,
      runId: interrupted.runId,
    };
    logger.info("state.transition", {
      phase: "restart_recovery",
      reasonCode: "interrupted_run_terminated",
      ...fields,
    });
    logger.info("run.terminal", {
      ...fields,
      state: "cancelled",
      reasonCode: "shutdown",
      usageStatus: "unavailable_after_cancel",
    });
  }
  const recoveredRunStatusComments = await runStatusPublisher.recoverInterrupted();
  if (recoveredRunStatusComments > 0) {
    logger.info("state.transition", {
      phase: "restart_recovery",
      reasonCode: "run_status_reconciled",
      itemCount: recoveredRunStatusComments,
    });
  }
  // Control-plane forbiddenCredentialValues covers only controller/GitHub secrets: provider tokens
  // and API keys are deliberately passed into the provider container through its environment
  // allowlist. The offline compute containers must never see them, so engines guard compute with
  // outputKnownSecrets, which also scrubs coordinator outputs.
  const forbiddenCredentialValues = [privateKeyPem, webhookSecret];
  const quotaPolicy = {
    windowMs: instanceDefaults.quota.unreadable.windowMs,
    repositoryLimit: instanceDefaults.quota.unreadable.maxInvocationsPerRepository,
    instanceLimit: instanceDefaults.quota.unreadable.maxInvocationsPerInstance,
  };
  const observeQuota = (result: {
    readonly repositoryId: string;
    readonly workflow: "pull_request_review" | "issue_triage" | "issue_specification";
    readonly runId: string;
    readonly invocationId: string;
    readonly visibility: "readable" | "unreadable" | "not_applicable";
    readonly usedPercent: number | null;
    readonly limitReached: boolean | null;
    readonly reasonCode: string | null;
  }) =>
    logger.info("authority.checked", {
      repository: result.repositoryId,
      workflow: result.workflow,
      runId: result.runId,
      invocationId: result.invocationId,
      phase: "quota",
      quotaVisibility: result.visibility,
      ...(result.usedPercent === null ? {} : { usedPercent: result.usedPercent }),
      ...(result.limitReached === null ? {} : { limitReached: result.limitReached }),
      ...(result.reasonCode === null ? {} : { reasonCode: result.reasonCode }),
    });
  const logUsage = (result: {
    readonly runId: string;
    readonly invocationId: string;
    readonly repositoryId: string;
    readonly workflow: "pull_request_review" | "issue_triage" | "issue_specification";
    readonly provider: "codex" | "claude";
    readonly model: string;
    readonly effort: "medium" | "high" | "xhigh";
    readonly fallback: boolean;
    readonly usage: import("./engines/contract.js").EngineUsage;
  }) => {
    const cacheReadInputTokens = result.usage.cacheReadInputTokens;
    const cacheRatio = cacheHitRatio(
      result.provider,
      result.usage.uncachedInputTokens,
      cacheReadInputTokens,
      result.usage.cacheWriteInputTokens,
    );
    logger.info("inference.usage", {
      repository: result.repositoryId,
      workflow: result.workflow,
      runId: result.runId,
      invocationId: result.invocationId,
      provider: result.provider,
      model: result.model,
      effort: result.effort,
      fallback: result.fallback,
      weightedTokens: result.usage.weightedTokens,
      toolCalls: result.usage.toolCalls,
      ...(result.usage.uncachedInputTokens === undefined
        ? {}
        : { uncachedInputTokens: result.usage.uncachedInputTokens }),
      ...(cacheReadInputTokens === undefined ? {} : { cacheReadInputTokens }),
      ...(result.usage.cacheWriteInputTokens === undefined
        ? {}
        : { cacheWriteInputTokens: result.usage.cacheWriteInputTokens }),
      ...(result.usage.outputTokens === undefined
        ? {}
        : { outputTokens: result.usage.outputTokens }),
      ...(result.usage.reasoningTokens === undefined
        ? {}
        : { reasoningTokens: result.usage.reasoningTokens }),
      ...(result.usage.ttftMs === undefined ? {} : { ttftMs: result.usage.ttftMs }),
      ...(result.usage.providerDurationMs === undefined
        ? {}
        : { providerDurationMs: result.usage.providerDurationMs }),
      ...(result.usage.wallDurationMs === undefined
        ? {}
        : { wallDurationMs: result.usage.wallDurationMs }),
      ...(result.usage.promptChars === undefined ? {} : { promptChars: result.usage.promptChars }),
      ...(result.usage.stablePrefixChars === undefined
        ? {}
        : { stablePrefixChars: result.usage.stablePrefixChars }),
      ...(cacheRatio === null ? {} : { cacheRatio }),
    });
  };
  const engine = new ProviderRoutingEngine({
    defaultPolicy: instanceDefaults.engine,
    factories: {
      ...(!codexRoutable ||
      configuration.codexImage === undefined ||
      (codexCredential === "subscription" && configuration.codexHomePath === undefined)
        ? {}
        : {
            codex: (model: string, effort: "medium" | "high" | "xhigh") =>
              new QuotaAwareEngine({
                repository,
                delegate: new CodexSubscriptionEngine({
                  image: configuration.codexImage as string,
                  computeImage: configuration.codexImage as string,
                  credential: codexCredential,
                  ...(configuration.codexHomePath === undefined
                    ? {}
                    : { codexHomePath: configuration.codexHomePath }),
                  model,
                  effort,
                  forbiddenCredentialValues,
                  computeForbiddenCredentialValues: outputKnownSecrets,
                  sandboxResources: instanceDefaults.sandbox,
                  onToolEvent: async (event) => repository.appendModelInvocationToolEvent(event),
                }),
                policy: quotaPolicy,
                onQuotaObservation: observeQuota,
                onTerminalUsage: logUsage,
              }),
          }),
      ...(!claudeRoutable || configuration.claudeImage === undefined
        ? {}
        : {
            claude: (model: string, effort: "medium" | "high" | "xhigh") =>
              new QuotaAwareEngine({
                repository,
                delegate: new ClaudeSubscriptionEngine({
                  image: configuration.claudeImage as string,
                  credential: claudeCredential,
                  runtime: claudeRuntime,
                  ...(configuration.claudeHomePath === undefined
                    ? {}
                    : { claudeHomePath: configuration.claudeHomePath }),
                  ...(configuration.claudeGatewayCaPath === undefined
                    ? {}
                    : { gatewayCaPath: configuration.claudeGatewayCaPath }),
                  model,
                  effort,
                  forbiddenCredentialValues,
                  computeForbiddenCredentialValues: outputKnownSecrets,
                  sandboxResources: instanceDefaults.sandbox,
                  onToolEvent: async (event) => repository.appendModelInvocationToolEvent(event),
                }),
                policy: quotaPolicy,
                onQuotaObservation: observeQuota,
                onTerminalUsage: logUsage,
              }),
          }),
    },
    onAssignment: (assignment) =>
      logger.info("inference.routing", {
        runId: assignment.runId,
        invocationId: assignment.invocationId,
        provider: assignment.provider,
        model: assignment.model,
        effort: assignment.effort,
        fallback: assignment.fallback,
        ...(assignment.fallbackReason === undefined
          ? {}
          : { reasonCode: assignment.fallbackReason }),
      }),
    resolveAssignment: (assignment) => repository.getOrCreateProviderAssignment(assignment),
    claimFallback: (claim) => repository.claimRunFallbackProvider(claim),
  });
  const repositoryNames = new Map(
    (configuration.githubRepositories ?? []).map((item) => [
      item.repositoryId,
      `${item.owner}/${item.name}`,
    ]),
  );
  const repositoryName = (repositoryId: string): string =>
    repositoryNames.get(repositoryId) ?? repositoryId;
  const modelConcurrencyGate = new ModelConcurrencyGate({
    onWaited: (wait) =>
      logger.info("admission.slot_waited", {
        repository: repositoryName(modelSlotScopeRepositoryId(wait.scope)),
        workflow: wait.workflow,
        queueWaitMs: wait.waitedMs,
        status: wait.outcome,
      }),
  });
  const reviewProcessorOptions: ConstructorParameters<typeof LiveReviewProcessor>[0] = {
    repository,
    api,
    threadResolveApi,
    appSlug: appIdentity.slug,
    engine,
    gitReviewSourceFactory: createGitHubGitReviewSourceFactory({
      tokenProvider: reviewSourceTokenProvider,
      resolveRepositoryId,
    }),
    knownSecrets: outputKnownSecrets,
    // Hosted admission debouncing runs before reading `.grom/grom.yaml` from the exact-base
    // checkout, so it uses the resolved instance admission timing (`instanceDefaults`).
    debounceMs: instanceDefaults.admission.reviewDebounceMs,
    maxDebounceMs: instanceDefaults.admission.maxDebounceMs,
    manualSettleMs: instanceDefaults.admission.manualSettleMs,
    instanceConfig,
    modelConcurrencyGate,
    onError: reportError,
    onAcknowledgementError: reportError,
    onAdmission: (result) =>
      logger.info(result.event, {
        repository: repositoryName(result.delivery.repositoryId),
        workflow: "pull_request_review",
        subject: `pull_request#${String(result.delivery.subjectNumber)}`,
        deliveryId: result.delivery.id,
        ...(result.batchId === undefined ? {} : { batchId: result.batchId }),
        ...(result.batchSize === undefined ? {} : { batchSize: result.batchSize }),
        ...(result.triggerKind === undefined ? {} : { triggerKind: result.triggerKind }),
        ...(result.debounceMs === undefined ? {} : { debounceMs: result.debounceMs }),
        ...(result.queueWaitMs === undefined ? {} : { queueWaitMs: result.queueWaitMs }),
        ...(result.runId === undefined ? {} : { runId: result.runId }),
        ...(result.reasonCode === undefined ? {} : { reasonCode: result.reasonCode }),
        ...(result.exactHead === undefined ? {} : { exactHead: result.exactHead }),
        ...(result.phase === undefined ? {} : { phase: result.phase }),
      }),
    onStarted: (result) =>
      logger.info("run.start", {
        repository: repositoryName(result.repositoryId),
        workflow: "pull_request_review",
        subject: `pull_request#${String(result.subjectNumber)}`,
        deliveryId: result.deliveryId,
        runId: result.runId,
        exactHead: result.headSha,
        state: "running",
      }),
    onPhase: (result) =>
      logger.debug("state.transition", {
        repository: repositoryName(result.repositoryId),
        workflow: "pull_request_review",
        subject: `pull_request#${String(result.subjectNumber)}`,
        deliveryId: result.deliveryId,
        runId: result.runId,
        phase: result.phase,
        durationMs: result.durationMs,
      }),
    onFeedback: (result) =>
      logger.info("state.transition", {
        repository: repositoryName(result.repositoryId),
        workflow: "pull_request_review",
        subject: `pull_request#${String(result.subjectNumber)}`,
        deliveryId: result.deliveryId,
        runId: result.runId,
        phase: "feedback",
        itemCount: result.itemCount,
      }),
    onConversationSelection: (result) =>
      logger.info("state.transition", {
        repository: repositoryName(result.repositoryId),
        workflow: "pull_request_review",
        subject: `pull_request#${String(result.subjectNumber)}`,
        deliveryId: result.deliveryId,
        runId: result.runId,
        phase: "conversation",
        candidateCount: result.candidates,
        itemCount: result.candidates,
        omittedCount: result.lostObligations,
        suppressedCount: result.lostObligations,
      }),
    onStatusPublication: (result) =>
      writeLog(
        logger,
        result.state === "publish_failed" ? "error" : "info",
        result.state === "publish_failed" ? "publication.failure" : "publication.success",
        {
          repository: repositoryName(result.repositoryId),
          workflow: "pull_request_review",
          subject: `pull_request#${String(result.subjectNumber)}`,
          deliveryId: result.deliveryId,
          runId: result.runId,
          ...(result.publicationId === null ? {} : { publicationId: result.publicationId }),
          state: result.state,
          reasonCode: result.reasonCode,
          phase: "run_status_comment",
          publicationAttempts: 1,
        },
      ),
    onFailed: (result) => {
      const failure = workflowFailureState(result.error, result.runState);
      const fields = {
        repository: repositoryName(result.repositoryId),
        workflow: "pull_request_review" as const,
        subject: `pull_request#${String(result.subjectNumber)}`,
        deliveryId: result.deliveryId,
        runId: result.runId,
        ...(failure.state === undefined ? {} : { state: failure.state }),
        ...(failure.reasonCode === undefined ? {} : { reasonCode: failure.reasonCode }),
        ...(result.error instanceof EngineExecutionError && result.error.measuredUsage !== null
          ? {
              usageStatus: "measured",
              weightedTokens: result.error.measuredUsage.weightedTokens,
              toolCalls: result.error.measuredUsage.toolCalls,
            }
          : {}),
        error: result.error,
      };
      logWorkflowFailure(logger, fields, failure.terminal);
    },
    onUnreportedTerminal: (result) =>
      writeLog(logger, terminalRunLogLevel(result.state), "run.terminal", {
        repository: repositoryName(result.repositoryId),
        workflow: "pull_request_review",
        subject: `pull_request#${String(result.subjectNumber)}`,
        ...(result.deliveryId === undefined ? {} : { deliveryId: result.deliveryId }),
        runId: result.runId,
        state: result.state,
        ...(result.reasonCode === undefined ? {} : { reasonCode: result.reasonCode }),
      }),
    onTerminal: (result) => {
      const fields = {
        repository: repositoryName(result.repositoryId),
        workflow: "pull_request_review" as const,
        subject: `pull_request#${String(result.subjectNumber)}`,
        deliveryId: result.deliveryId,
        runId: result.runId,
        invocationId: result.invocationId,
        exactHead: result.headSha,
        state: "completed",
        verdict: result.verdict,
        durationMs: result.durationMs,
        weightedTokens: result.weightedTokens,
        toolCalls: result.toolCalls,
      };
      logger.info("inference.terminal", fields);
      logger.info("publication.success", {
        ...fields,
        publicationId: `${result.runId}:publication:review`,
      });
      logger.info("publication.success", {
        ...fields,
        publicationId: `${result.runId}:publication:check`,
      });
      logger.info("run.terminal", fields);
    },
  };
  const reviewSubjectReservations = new Set<string>();
  const reviewReportedTerminals = new Set<string>();
  const reviewProcessors = Array.from(
    { length: instanceDefaults.admission.maxConcurrentRuns },
    () =>
      new LiveReviewProcessor({
        ...reviewProcessorOptions,
        subjectReservations: reviewSubjectReservations,
        reportedTerminals: reviewReportedTerminals,
      }),
  );
  const processPendingReviews = async (): Promise<void> => {
    await drainReviewProcessorPool(reviewProcessors);
  };
  const triageProcessor = new LiveIssueTriageProcessor({
    repository,
    api,
    projectSizeApi: () => projectSizeApi,
    appSlug: appIdentity.slug,
    engine,
    gitSnapshotSourceFactory: createGitHubGitSnapshotSourceFactory({
      tokenProvider: reviewSourceTokenProvider,
      resolveRepositoryId,
    }),
    knownSecrets: outputKnownSecrets,
    // Hosted admission debouncing runs before reading `.grom/grom.yaml` from the exact-base
    // checkout, so it uses the resolved instance admission timing (`instanceDefaults`).
    debounceMs: instanceDefaults.admission.triageDebounceMs,
    maxDebounceMs: instanceDefaults.admission.maxDebounceMs,
    manualSettleMs: instanceDefaults.admission.manualSettleMs,
    instanceConfig,
    modelConcurrencyGate,
    onAdmission: (result) =>
      writeLog(
        logger,
        result.event === "inference.validation_failed" ? "error" : "info",
        result.event,
        {
          repository: repositoryName(result.delivery.repositoryId),
          workflow: result.workflow ?? "issue_triage",
          subject: `issue#${String(result.delivery.subjectNumber)}`,
          deliveryId: result.delivery.id,
          ...(result.batchId === undefined ? {} : { batchId: result.batchId }),
          ...(result.batchSize === undefined ? {} : { batchSize: result.batchSize }),
          ...(result.triggerKind === undefined ? {} : { triggerKind: result.triggerKind }),
          ...(result.debounceMs === undefined ? {} : { debounceMs: result.debounceMs }),
          ...(result.runId === undefined ? {} : { runId: result.runId }),
          ...(result.reasonCode === undefined ? {} : { reasonCode: result.reasonCode }),
          ...(result.exactHead === undefined ? {} : { exactHead: result.exactHead }),
          ...(result.phase === undefined ? {} : { phase: result.phase }),
          ...(result.timeoutMs === undefined ? {} : { timeoutMs: result.timeoutMs }),
          ...(result.maxWeightedTokens === undefined
            ? {}
            : { maxWeightedTokens: result.maxWeightedTokens }),
          ...(result.maxOutputBytes === undefined ? {} : { maxOutputBytes: result.maxOutputBytes }),
          ...(result.projectKey === undefined ? {} : { projectKey: result.projectKey }),
          ...(result.ownershipReason === undefined
            ? {}
            : { ownershipReason: result.ownershipReason }),
          ...(result.sourceSha === undefined ? {} : { sourceSha: result.sourceSha }),
          ...(result.schemaDigest === undefined ? {} : { schemaDigest: result.schemaDigest }),
          ...(result.manifestDigest === undefined ? {} : { manifestDigest: result.manifestDigest }),
          ...(result.resolutionDigest === undefined
            ? {}
            : { resolutionDigest: result.resolutionDigest }),
          ...(result.intendedActionCount === undefined
            ? {}
            : { intendedActionCount: result.intendedActionCount }),
          ...(result.unresolvedRecommendationCount === undefined
            ? {}
            : { unresolvedRecommendationCount: result.unresolvedRecommendationCount }),
          ...(result.metadataMutationCount === undefined
            ? {}
            : { metadataMutationCount: result.metadataMutationCount }),
        },
      ),
    onError: reportError,
    onStarted: (result) =>
      logger.info("run.start", {
        repository: repositoryName(result.repositoryId),
        workflow: "issue_triage",
        subject: `issue#${String(result.subjectNumber)}`,
        deliveryId: result.deliveryId,
        runId: result.runId,
        exactHead: result.baseSha,
        state: "running",
      }),
    onPhase: (result) =>
      logger.debug("state.transition", {
        repository: repositoryName(result.repositoryId),
        workflow: "issue_triage",
        subject: `issue#${String(result.subjectNumber)}`,
        deliveryId: result.deliveryId,
        runId: result.runId,
        phase: result.phase,
        durationMs: result.durationMs,
      }),
    onStatusPublication: (result) =>
      writeLog(
        logger,
        result.state === "publish_failed" ? "error" : "info",
        result.state === "publish_failed" ? "publication.failure" : "publication.success",
        {
          repository: repositoryName(result.repositoryId),
          workflow: "issue_triage",
          subject: `issue#${String(result.subjectNumber)}`,
          deliveryId: result.deliveryId,
          runId: result.runId,
          ...(result.publicationId === null ? {} : { publicationId: result.publicationId }),
          state: result.state,
          reasonCode: result.reasonCode,
          phase: "run_status_comment",
          publicationAttempts: 1,
        },
      ),
    onFailed: (result) => {
      const failure = workflowFailureState(result.error, result.runState);
      const fields = {
        repository: repositoryName(result.repositoryId),
        workflow: "issue_triage" as const,
        subject: `issue#${String(result.subjectNumber)}`,
        deliveryId: result.deliveryId,
        runId: result.runId,
        ...(failure.state === undefined ? {} : { state: failure.state }),
        ...(failure.reasonCode === undefined ? {} : { reasonCode: failure.reasonCode }),
        ...(result.error instanceof EngineExecutionError && result.error.measuredUsage !== null
          ? {
              usageStatus: "measured",
              weightedTokens: result.error.measuredUsage.weightedTokens,
              toolCalls: result.error.measuredUsage.toolCalls,
            }
          : {}),
        error: result.error,
      };
      logWorkflowFailure(logger, fields, failure.terminal);
    },
    onUnreportedTerminal: (result) =>
      writeLog(logger, terminalRunLogLevel(result.state), "run.terminal", {
        repository: repositoryName(result.repositoryId),
        workflow: "issue_triage",
        subject: `issue#${String(result.subjectNumber)}`,
        ...(result.deliveryId === undefined ? {} : { deliveryId: result.deliveryId }),
        runId: result.runId,
        state: result.state,
        ...(result.reasonCode === undefined ? {} : { reasonCode: result.reasonCode }),
      }),
    onTerminal: (result) => {
      const fields = {
        repository: repositoryName(result.repositoryId),
        workflow: "issue_triage" as const,
        subject: `issue#${String(result.subjectNumber)}`,
        deliveryId: result.deliveryId,
        runId: result.runId,
        invocationId: result.invocationId,
        exactHead: result.baseSha,
        state: "completed",
        analysisDisposition: result.outcome,
        durationMs: result.durationMs,
        weightedTokens: result.weightedTokens,
        toolCalls: result.toolCalls,
      };
      logger.info("inference.terminal", fields);
      logger.info("publication.success", {
        ...fields,
        publicationId: `${result.runId}:issue-comment`,
      });
      logger.info("run.terminal", fields);
    },
  });
  const commandProcessor = new LiveReviewCommandProcessor({
    repository,
    api,
    commandActors: instanceDefaults.admission.commandActors,
    onAuthorizedReview: processPendingReviews,
    onAuthorizedTriage: () => triageProcessor.processPending(),
    onRejected: async (delivery, reasonCode) => {
      const coordinates = webhookRepositoryCoordinates(delivery.payload);
      const commentId = webhookCommandCommentId(delivery.payload);
      if (coordinates === null || commentId === null) {
        logger.error("publication.failure", {
          repository: repositoryName(delivery.repositoryId),
          subject: `${delivery.subjectType}#${String(delivery.subjectNumber)}`,
          runId: `request-${delivery.id}`,
          state: "failed",
          reasonCode: "command_rejection_target_missing",
        });
        throw new Error("command_rejection_target_missing");
      }
      const identity = await api.request(
        "GET",
        `/repositories/${encodeURIComponent(delivery.repositoryId)}`,
      );
      if (
        typeof identity !== "object" ||
        identity === null ||
        Array.isArray(identity) ||
        String((identity as Record<string, unknown>).id) !== delivery.repositoryId ||
        typeof (identity as Record<string, unknown>).owner !== "object" ||
        (identity as Record<string, unknown>).owner === null ||
        (identity as { owner: Record<string, unknown> }).owner.login !== coordinates.owner ||
        (identity as Record<string, unknown>).name !== coordinates.name
      ) {
        throw new Error("command_repository_identity_changed");
      }
      await api.request(
        "POST",
        `/repos/${encodeURIComponent(coordinates.owner)}/${encodeURIComponent(coordinates.name)}/issues/comments/${commentId}/reactions`,
        { content: "confused" },
      );
      logger.info("publication.success", {
        repository: repositoryName(delivery.repositoryId),
        subject: `${delivery.subjectType}#${String(delivery.subjectNumber)}`,
        runId: `request-${delivery.id}`,
        state: "rejected",
        reasonCode,
        publicationId: `${delivery.id}:command-reaction`,
      });
    },
    isSubjectBusy: (delivery) =>
      reviewSubjectReservations.has(
        `${delivery.installationId}:${delivery.repositoryId}:${String(delivery.subjectNumber)}`,
      ) ||
      triageProcessor.isSubjectActive(
        delivery.installationId,
        delivery.repositoryId,
        delivery.subjectNumber,
      ),
    onExpired: (delivery) => {
      logger.info("webhook.ignored", {
        repository: repositoryName(delivery.repositoryId),
        subject: `${delivery.subjectType}#${String(delivery.subjectNumber)}`,
        deliveryId: delivery.id,
        reasonCode: "command_not_started",
      });
    },
    onError: reportError,
  });
  const claudeDiagnose =
    configuration.claudeImage !== undefined
      ? (() => {
          const engine = new QueueDiagnosisEngine({
            providerImage: configuration.claudeImage,
            ...(configuration.claudeHomePath === undefined
              ? {}
              : { claudeHomePath: configuration.claudeHomePath }),
            credential: instanceDefaults.engine.providers.claude.credential,
            runtime: instanceDefaults.engine.providers.claude.runtime,
            ...(configuration.claudeGatewayCaPath === undefined
              ? {}
              : { gatewayCaPath: configuration.claudeGatewayCaPath }),
            model: instanceDefaults.queue.advisor.model,
            forbiddenCredentialValues,
            outputKnownSecrets,
            sandboxResources: instanceDefaults.sandbox,
          });
          return (request: Parameters<QueueDiagnosisEngine["diagnose"]>[0]) =>
            engine.diagnose(request);
        })()
      : undefined;
  // An unusable queue ledger or configuration stops only the queue. Review and Triage keep serving.
  const queueRuntime = await openHostedQueueRuntime({
    appId: configuration.githubAppId,
    installationId: configuration.githubInstallationId,
    privateKeyPath: configuration.githubAppPrivateKeyPath,
    repositories: registeredRepositories,
    instanceConfig,
    logger,
    ...(claudeDiagnose === undefined ? {} : { diagnose: claudeDiagnose }),
  }).catch((error: unknown) => {
    logger.error("queue.runtime_stopped", { error, reasonCode: "queue_runtime_unavailable" });
    return undefined;
  });
  const server = createGitHubWebhookServer({
    repository,
    ...(queueRuntime === undefined
      ? {}
      : {
          queueRepository: queueRuntime.repository,
          servedRepositoryIds: queueRuntime.servedRepositoryIds,
          onQueueDelivery: queueRuntime.notify,
        }),
    webhookSecret,
    ...(configuration.maxWebhookBodyBytes === undefined
      ? {}
      : { maxBodyBytes: configuration.maxWebhookBodyBytes }),
    installationId: configuration.githubInstallationId,
    repositoryId: configuration.githubRepositoryId,
    appSlug: appIdentity.slug,
    commandActors: instanceDefaults.admission.commandActors,
    repositories: registeredRepositories,
    onError: reportError,
    onLifecycleEvent: (event) =>
      logger.info(event.event, {
        ...(event.repositoryId === undefined
          ? {}
          : { repository: repositoryName(event.repositoryId) }),
        ...(event.subject === undefined ? {} : { subject: event.subject }),
        ...(event.deliveryId === undefined ? {} : { deliveryId: event.deliveryId }),
        ...(event.reasonCode === undefined ? {} : { reasonCode: event.reasonCode }),
      }),
    onEligiblePullRequestDelivery: processPendingReviews,
    onEligibleIssueDelivery: () => triageProcessor.processPending(),
    onReviewCommandDelivery: () => commandProcessor.processPending(),
  });
  try {
    await listen(server, configuration.listenHost, configuration.listenPort);
  } catch (error) {
    try {
      await queueRuntime?.close();
    } finally {
      await repository.close();
    }
    throw error;
  }
  // A failed queue runtime stops only the queue; Review and Triage keep serving.
  queueRuntime?.start((error) =>
    logger.error("queue.runtime_stopped", { error, reasonCode: "queue_runtime_failed" }),
  );
  const address = server.address() as AddressInfo;
  logger.info("server.start", { state: "healthy" });
  void processPendingReviews();
  void triageProcessor.processPending();
  void commandProcessor.processPending();
  let recoveringRunStatuses = false;
  const recoverRunStatuses = async (): Promise<void> => {
    if (recoveringRunStatuses) return;
    recoveringRunStatuses = true;
    try {
      const recovered = await runStatusPublisher.recoverInterrupted();
      if (recovered > 0) {
        logger.info("state.transition", {
          phase: "periodic_recovery",
          reasonCode: "run_status_reconciled",
          itemCount: recovered,
        });
      }
    } catch (error) {
      reportError(error);
    } finally {
      recoveringRunStatuses = false;
    }
  };
  const runStatusRecoveryTimer = setInterval(() => {
    void recoverRunStatuses();
  }, 30_000);
  runStatusRecoveryTimer.unref();
  const commandRecoveryTimer = setInterval(() => {
    void commandProcessor.processPending();
  }, 30_000);
  commandRecoveryTimer.unref();
  let closing: Promise<void> | undefined;
  return {
    url: `http://${configuration.listenHost}:${address.port}`,
    close() {
      if (closing === undefined) {
        clearInterval(runStatusRecoveryTimer);
        clearInterval(commandRecoveryTimer);
        logger.info("server.stop", { state: "stopping" });
        closing = closeServer(server)
          .then(() =>
            Promise.all([
              ...reviewProcessors.map((processor) => processor.waitForIdle()),
              triageProcessor.waitForIdle(),
              commandProcessor.waitForIdle(),
            ]),
          )
          .then(() => undefined)
          .finally(() => queueRuntime?.close())
          .finally(() => repository.close())
          .finally(() => logFileSink?.close());
      }
      return closing;
    },
  };
}
