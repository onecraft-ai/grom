import { accessSync, constants, lstatSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { analysisImagePresence, type openAnalysisContainerSession } from "./analysis-container.js";
import { EngineExecutionError } from "./engines/contract.js";
import { observeCodexApiKeyAuth } from "./engines/codex-agentic-review.js";
import { CodexQuotaObserver } from "./engines/codex-quota-observer.js";
import type { AnalysisContainerRunner } from "./engines/codex-subscription-engine.js";
import { observeClaudeSubscriptionAuth } from "./engines/claude-subscription-engine.js";
import {
  claudeImageRuntimeLabel,
  claudeImageRuntimeMismatch,
} from "./engines/local-review-engine.js";
import {
  GitHubInstallationTokenProvider,
  loadGitHubAppPrivateKey,
  observeGitHubAppIdentity,
} from "./github-app.js";
import { InstallationGitHubRestApi } from "./github-publication.js";
import { loadInstanceConfig, resolveGromConfig } from "./grom-config.js";
import { loadQueueConfig, type QueueConfig } from "./queue-config.js";
import { requireQueueGitVersion } from "./queue-git-mirror.js";
import {
  claudeProvisioningFailure,
  codexProvisioningFailure,
  loadServeConfiguration,
  type ServeConfiguration,
  subscriptionHomePath,
} from "./serve.js";
import {
  assertHostVisiblePath,
  createOperatorProbeDirectory,
  resolveHostStatePath,
} from "./runtime-paths.js";
import {
  backupDatabasePath,
  readSupportBundle,
  restoreDatabasePath,
  verifyDatabasePath,
} from "./storage/operator-storage.js";
import { validateReportContract } from "./report-contract.js";
import { buildReport, renderReportMarkdown } from "./report.js";

function protectedFile(path: string, label: string): string {
  const metadata = statSync(path);
  if (!metadata.isFile() || (metadata.mode & 0o777) !== 0o600) {
    throw new Error(`${label} must be a mode 0600 regular file`);
  }
  return readFileSync(path, "utf8");
}

class AbsentEngineImageError extends Error {}
class ClaudeImageInspectionError extends Error {}
class ClaudeRuntimeMismatchError extends Error {}

function validateQueueConfiguration(
  environment: NodeJS.ProcessEnv,
  configuration: ServeConfiguration,
): QueueConfig | undefined {
  if (
    environment.GROM_QUEUE_REPO_OWNER === undefined &&
    environment.GROM_QUEUE_REPO_NAME === undefined
  ) {
    return undefined;
  }
  const queue = loadQueueConfig({
    ...environment,
    // The deployment registry supplies the installation ID when the environment omits it.
    GROM_GITHUB_INSTALLATION_ID:
      environment.GROM_GITHUB_INSTALLATION_ID ?? configuration.githubInstallationId,
  });
  const repository = `${queue.owner}/${queue.name}`;
  if (
    !configuration.githubRepositories?.some(
      ({ owner, name }) => `${owner}/${name}`.toLowerCase() === repository.toLowerCase(),
    )
  ) {
    throw new Error(`Queue repository ${repository} must be listed in repositories.json`);
  }
  return queue;
}

function checkQueueMirrorDirectory(path: string, hostStatePath: string | null): string {
  let directory = path;
  while (lstatSync(directory, { throwIfNoEntry: false }) === undefined) {
    directory = dirname(directory);
  }
  const exists = directory === path;
  assertHostVisiblePath(
    path,
    hostStatePath,
    "Queue mirror directory",
    exists ? "outside-snapshots" : "inside-state",
  );
  try {
    if (!statSync(directory).isDirectory()) throw new Error("Path must be a directory");
    accessSync(directory, constants.W_OK | constants.X_OK);
  } catch (cause) {
    throw new Error("Queue mirror directory must be writable or creatable", { cause });
  }
  return exists ? "writable" : "creatable";
}

export function validateConfiguration(environment: NodeJS.ProcessEnv = process.env): unknown {
  const configuration = loadServeConfiguration(environment);
  const resolved = resolveGromConfig(loadInstanceConfig(environment), undefined);
  validateQueueConfiguration(environment, configuration);
  if (resolved.config.engine.providers.codex.enabled) {
    const failure = codexProvisioningFailure(
      configuration,
      resolved.config.engine.providers.codex.credential,
      environment,
    );
    if (failure !== undefined) throw new Error(failure);
  }
  if (resolved.config.engine.providers.claude.enabled) {
    const failure = claudeProvisioningFailure(
      configuration,
      resolved.config.engine.providers.claude.credential,
      environment,
      resolved.config.engine.providers.claude.runtime,
    );
    if (failure !== undefined) throw new Error(failure);
  }
  return {
    valid: true,
    configurationDigest: resolved.digest,
    repositories: configuration.githubRepositories ?? [],
    listenAddress: `${configuration.listenHost}:${String(configuration.listenPort)}`,
    publicationMode: resolved.config.review.publicationMode,
  };
}

export function explainConfiguration(environment: NodeJS.ProcessEnv = process.env): unknown {
  const instance = loadInstanceConfig(environment);
  const resolved = resolveGromConfig(instance, undefined);
  return {
    configurationDigest: resolved.digest,
    effective: resolved.config,
    provenance: {
      safety: "grom-v1",
      instance: environment.GROM_CONFIG_PATH ?? "built-in defaults",
      repository: "resolved from the exact base SHA at workflow time",
    },
  };
}

// The API-key probes only show that the provider CLI inside the image loaded the key from the
// environment, and the Claude messages_api probe only checks the credential variables of either
// mode. None calls the provider API, so the report states a local configuration check and leaves
// `authenticated` unknown instead of claiming a verified credential.
const locallyConfiguredCredential = {
  authenticated: null,
  credentialConfigured: true,
  verification: "local_configuration",
} as const;

export interface DoctorDependencies {
  readonly imagePresence?: typeof analysisImagePresence;
  readonly openSession?: typeof openAnalysisContainerSession;
  readonly claudeRunner?: AnalysisContainerRunner;
  // Returns the Claude runtime label of a present image, or null when it has none; throws when
  // the image cannot be inspected.
  readonly claudeImageRuntimeLabel?: (image: string) => string | null;
  readonly observeClaudeAuth?: typeof observeClaudeSubscriptionAuth;
}

export async function runDoctor(
  environment: NodeJS.ProcessEnv = process.env,
  dependencies: DoctorDependencies = {},
): Promise<unknown> {
  const imagePresence = dependencies.imagePresence ?? analysisImagePresence;
  const imageRuntimeLabel =
    dependencies.claudeImageRuntimeLabel ?? ((image: string) => claudeImageRuntimeLabel(image));
  const observeClaudeAuth = dependencies.observeClaudeAuth ?? observeClaudeSubscriptionAuth;
  const configuration = loadServeConfiguration(environment);
  const instanceConfig = loadInstanceConfig(environment);
  const resolvedInstance = resolveGromConfig(instanceConfig, undefined).config;
  const hostStatePath = resolveHostStatePath(environment);
  assertHostVisiblePath(configuration.databasePath, hostStatePath, "GROM database");
  const queueConfig = validateQueueConfiguration(environment, configuration);
  const queue =
    queueConfig === undefined
      ? undefined
      : {
          configurationValid: true,
          repository: `${queueConfig.owner}/${queueConfig.name}`,
          repositoryRegistered: true,
          mirrorDirectory: queueConfig.mirrorDirectory,
          mirrorStatus: checkQueueMirrorDirectory(queueConfig.mirrorDirectory, hostStatePath),
          gitVersion: await requireQueueGitVersion(queueConfig.mirrorDirectory),
        };
  const codexSubscriptionHome = subscriptionHomePath(
    resolvedInstance.engine.providers.codex,
    configuration.codexHomePath,
  );
  if (codexSubscriptionHome !== undefined) {
    assertHostVisiblePath(codexSubscriptionHome, hostStatePath, "Codex home");
  }
  const claudeSubscriptionHome = subscriptionHomePath(
    resolvedInstance.engine.providers.claude,
    configuration.claudeHomePath,
  );
  if (claudeSubscriptionHome !== undefined) {
    assertHostVisiblePath(claudeSubscriptionHome, hostStatePath, "Claude home");
  }
  const repositories = configuration.githubRepositories ?? [];
  const privateKeyPem = protectedFile(
    configuration.githubAppPrivateKeyPath,
    "GitHub App private key",
  );
  const privateKey = loadGitHubAppPrivateKey(privateKeyPem);
  const identity = await observeGitHubAppIdentity({
    appId: configuration.githubAppId,
    privateKey,
    nowMs: Date.now(),
  });
  const provider = new GitHubInstallationTokenProvider({
    appId: configuration.githubAppId,
    installationId: configuration.githubInstallationId,
    privateKey,
  });
  const token = await provider.getToken();
  const requiredPermissions: Readonly<Record<string, string>> = {
    issues: "write",
    pull_requests: "write",
    checks: "write",
    contents: "write",
    metadata: "read",
    statuses: "read",
    actions: "read",
  };
  for (const [permission, level] of Object.entries(requiredPermissions)) {
    const observed = token.permissions[permission];
    if (observed !== level && !(level === "read" && observed === "write"))
      throw new Error(`GitHub App permission ${permission}:${level} is required`);
  }
  const api = new InstallationGitHubRestApi(provider);
  const repositoryResults: Array<{
    owner: string;
    name: string;
    repositoryId: string;
  }> = [];
  for (const repository of repositories) {
    const observed = (await api.request(
      "GET",
      `/repositories/${repository.repositoryId}`,
    )) as Record<string, unknown>;
    const owner = observed.owner as Record<string, unknown> | undefined;
    if (
      String(observed.id) !== repository.repositoryId ||
      owner?.login !== repository.owner ||
      observed.name !== repository.name
    ) {
      throw new Error(
        `GitHub repository authority mismatch for ${repository.owner}/${repository.name}`,
      );
    }
    const defaultBranch = observed.default_branch;
    if (typeof defaultBranch !== "string" || defaultBranch.length === 0) {
      throw new Error(
        `GitHub default branch is invalid for ${repository.owner}/${repository.name}`,
      );
    }
    const branch = (await api.request(
      "GET",
      `/repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.name)}/branches/${encodeURIComponent(defaultBranch)}`,
    )) as Record<string, unknown>;
    const commit = branch.commit as Record<string, unknown> | undefined;
    if (typeof commit?.sha !== "string") {
      throw new Error(`GitHub base SHA is invalid for ${repository.owner}/${repository.name}`);
    }
    repositoryResults.push({
      owner: repository.owner,
      name: repository.name,
      repositoryId: repository.repositoryId,
    });
  }
  const quotaSnapshot = createOperatorProbeDirectory("grom-doctor-quota-", environment);
  let quota:
    | Awaited<ReturnType<CodexQuotaObserver["observe"]>>
    | { readonly visibility: "unreadable"; readonly reasonCode: string }
    | null = null;
  let codexStatus:
    | { readonly enabled: false }
    | {
        readonly enabled: true;
        readonly authenticated: boolean | null;
        readonly credentialConfigured?: true;
        readonly verification?: "local_configuration";
        readonly quotaVisibility: string;
        readonly quota: unknown;
      } = { enabled: false };
  // Container forbiddenCredentialValues must contain only GitHub/controller secrets: provider
  // tokens and API keys pass through to the provider control-plane containers.
  const operatorForbiddenCredentials = [privateKeyPem];
  let claudeAuth:
    | { readonly authenticated: true }
    | typeof locallyConfiguredCredential
    | { readonly authenticated: false; readonly reasonCode: string }
    | null = null;
  try {
    if (resolvedInstance.engine.providers.claude.enabled) {
      try {
        const claudeCredential = resolvedInstance.engine.providers.claude.credential;
        const claudeRuntime = resolvedInstance.engine.providers.claude.runtime;
        const failure = claudeProvisioningFailure(
          configuration,
          claudeCredential,
          environment,
          claudeRuntime,
        );
        if (failure !== undefined) throw new Error(failure);
        if (imagePresence(configuration.claudeImage as string) === "absent") {
          throw new AbsentEngineImageError();
        }
        let label: string | null;
        try {
          label = imageRuntimeLabel(configuration.claudeImage as string);
        } catch {
          throw new ClaudeImageInspectionError();
        }
        if (claudeImageRuntimeMismatch(claudeRuntime, label) !== undefined) {
          throw new ClaudeRuntimeMismatchError();
        }
        const observed = await observeClaudeAuth({
          image: configuration.claudeImage as string,
          credential: claudeCredential,
          runtime: claudeRuntime,
          ...(configuration.claudeHomePath === undefined
            ? {}
            : { claudeHomePath: configuration.claudeHomePath }),
          ...(configuration.claudeGatewayCaPath === undefined
            ? {}
            : { gatewayCaPath: configuration.claudeGatewayCaPath }),
          snapshotPath: quotaSnapshot,
          forbiddenCredentialValues: operatorForbiddenCredentials,
          ...(dependencies.claudeRunner === undefined ? {} : { runner: dependencies.claudeRunner }),
        });
        claudeAuth =
          claudeRuntime === "messages_api" || claudeCredential === "api_key"
            ? locallyConfiguredCredential
            : observed;
      } catch (error) {
        // Diagnostics must survive the very failure they exist to report.
        claudeAuth = {
          authenticated: false,
          reasonCode:
            error instanceof AbsentEngineImageError
              ? "claude_image_missing"
              : error instanceof ClaudeImageInspectionError
                ? "claude_image_inspect_failed"
                : error instanceof ClaudeRuntimeMismatchError
                  ? "claude_runtime_mismatch"
                  : "claude_auth_unavailable",
        };
      }
    }
    if (
      resolvedInstance.engine.providers.codex.enabled &&
      resolvedInstance.engine.providers.codex.credential === "api_key"
    ) {
      // An API key exposes no readable quota, so the credential is probed without a quota read.
      let codexApiKeyFailure: {
        readonly visibility: "unreadable";
        readonly reasonCode: string;
      } | null = null;
      try {
        const failure = codexProvisioningFailure(
          configuration,
          resolvedInstance.engine.providers.codex.credential,
          environment,
        );
        if (failure !== undefined) throw new Error(failure);
        if (imagePresence(configuration.codexImage as string) === "absent") {
          throw new AbsentEngineImageError();
        }
        await observeCodexApiKeyAuth({
          image: configuration.codexImage as string,
          snapshotPath: quotaSnapshot,
          forbiddenCredentialValues: operatorForbiddenCredentials,
          ...(dependencies.openSession === undefined
            ? {}
            : { openSession: dependencies.openSession }),
        });
      } catch (error) {
        codexApiKeyFailure = {
          visibility: "unreadable",
          reasonCode:
            error instanceof AbsentEngineImageError
              ? "codex_image_missing"
              : error instanceof EngineExecutionError
                ? error.code
                : "codex_auth_unavailable",
        };
      }
      quota = codexApiKeyFailure;
      codexStatus =
        codexApiKeyFailure === null
          ? {
              enabled: true,
              ...locallyConfiguredCredential,
              quotaVisibility: "unreadable",
              quota: null,
            }
          : {
              enabled: true,
              authenticated: false,
              quotaVisibility: "unreadable",
              quota: codexApiKeyFailure,
            };
    } else if (resolvedInstance.engine.providers.codex.enabled) {
      let codexAuthenticated: boolean | null = null;
      try {
        const failure = codexProvisioningFailure(
          configuration,
          resolvedInstance.engine.providers.codex.credential,
          environment,
        );
        if (failure !== undefined) throw new Error(failure);
        if (imagePresence(configuration.codexImage as string) === "absent") {
          throw new AbsentEngineImageError();
        }
        quota = await new CodexQuotaObserver({
          image: configuration.codexImage as string,
          codexHomePath: configuration.codexHomePath as string,
          forbiddenCredentialValues: operatorForbiddenCredentials,
        }).observe(quotaSnapshot, new AbortController().signal);
        codexAuthenticated = quota.visibility === "readable" ? true : null;
      } catch (error) {
        quota = {
          visibility: "unreadable",
          reasonCode:
            error instanceof AbsentEngineImageError
              ? "codex_image_missing"
              : error instanceof EngineExecutionError
                ? error.code
                : "quota_observation_failed",
        };
      }
      codexStatus = {
        enabled: true,
        authenticated: codexAuthenticated,
        quotaVisibility: quota.visibility,
        quota,
      };
    }
  } finally {
    rmSync(quotaSnapshot, { recursive: true, force: true });
  }
  return {
    ready: true,
    app: identity,
    permissions: requiredPermissions,
    repositories: repositoryResults,
    ...(queue === undefined ? {} : { queue }),
    storage: verifyDatabasePath(configuration.databasePath),
    providers: {
      codex: codexStatus,
      claude: claudeAuth === null ? { enabled: false } : { enabled: true, ...claudeAuth },
    },
    quotaVisibility: codexStatus.enabled ? codexStatus.quotaVisibility : "not_applicable",
    quota,
    publicationMode: resolvedInstance.review.publicationMode,
  };
}

export function createSupportBundle(
  runId: string,
  environment: NodeJS.ProcessEnv = process.env,
): unknown {
  if (!/^[A-Za-z0-9:_-]{1,200}$/.test(runId)) throw new Error("run ID is invalid");
  const configuration = loadServeConfiguration(environment);
  return readSupportBundle(configuration.databasePath, runId);
}

export async function backupDatabase(
  output: string,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<unknown> {
  const sourcePath = loadServeConfiguration(environment).databasePath;
  assertHostVisiblePath(
    output,
    resolveHostStatePath(environment),
    "backup output",
    "outside-snapshots",
  );
  const target = await backupDatabasePath(sourcePath, output);
  return { output: target, ...verifyDatabasePath(target) };
}

export async function restoreDatabase(
  input: string,
  output: string,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<unknown> {
  assertHostVisiblePath(
    output,
    resolveHostStatePath(environment),
    "restore database",
    "outside-snapshots",
  );
  const target = await restoreDatabasePath(input, output);
  return { database: target, ...verifyDatabasePath(target) };
}

// Feedback refresh only reads review-comment reactions on registered repositories, so the report
// token is narrowed to those repositories and read access; doctor keeps the full installation
// token because it verifies the installation's granted permissions.
const reportFeedbackTokenPermissions = { metadata: "read", pull_requests: "read" } as const;

export async function createReport(
  options: {
    readonly sinceMs: number;
    readonly format: "markdown" | "json";
    readonly refreshFeedback: boolean;
    readonly nowMs?: number;
  },
  environment: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const databasePath = environment.GROM_DATABASE_PATH;
  if (databasePath === undefined || databasePath.length === 0) {
    throw new Error("GROM_DATABASE_PATH is required");
  }
  let api: InstallationGitHubRestApi | undefined;
  let repositories: ReturnType<typeof loadServeConfiguration>["githubRepositories"];
  if (options.refreshFeedback) {
    const configuration = loadServeConfiguration(environment);
    const privateKey = loadGitHubAppPrivateKey(
      protectedFile(configuration.githubAppPrivateKeyPath, "GitHub App private key"),
    );
    repositories = configuration.githubRepositories ?? [];
    api = new InstallationGitHubRestApi(
      new GitHubInstallationTokenProvider({
        appId: configuration.githubAppId,
        installationId: configuration.githubInstallationId,
        privateKey,
        repositoryIds:
          repositories.length === 0
            ? [configuration.githubRepositoryId]
            : repositories.map(({ repositoryId }) => repositoryId),
        permissions: reportFeedbackTokenPermissions,
      }),
    );
  }
  const nowMs = options.nowMs ?? Date.now();
  const built = await buildReport({
    databasePath,
    sinceMs: nowMs - options.sinceMs,
    nowMs,
    instanceId: environment.GROM_INSTANCE_ID ?? "default",
    ...(api === undefined ? {} : { feedbackApi: api }),
    ...(repositories === undefined ? {} : { repositories }),
  });
  const violations = validateReportContract(built);
  // A contract drift must not remove diagnostics from the operator: warn, never fail the report.
  const report =
    violations.length === 0
      ? built
      : {
          ...built,
          warnings: [
            ...built.warnings,
            { code: "report_schema_invalid", count: violations.length },
          ],
        };
  for (const violation of violations) process.stderr.write(`report_schema_invalid ${violation}\n`);
  return options.format === "json" ? JSON.stringify(report) : renderReportMarkdown(report);
}
