import { createPrivateKey } from "node:crypto";
import { mkdir, open } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { GitHubInstallationTokenProvider } from "./github-app.js";
import { GitHubRestError, InstallationGitHubRestApi } from "./github-publication.js";
import { type GromConfig, resolveGromConfig } from "./grom-config.js";
import { loadLogRotationOptions } from "./log-sink.js";
import { createLogger } from "./logger.js";
import { ActiveQueueRunner } from "./queue-active-runner.js";
import { cancelSupersededActionRuns, createQueueActionsCancelApi } from "./queue-actions-cancel.js";
import { CanaryQueueRunner } from "./queue-canary-runner.js";
import {
  QueueAdvisor,
  type QueueDiagnosisRequest,
  type QueueDiagnosisResult,
} from "./queue-advisor.js";
import { createQueueJobLogFetcher } from "./queue-job-logs.js";
import {
  publishQueueCheckRun,
  publishQueueCheckRunRejectionNote,
  queueCheckRunPermissions,
} from "./queue-check-run.js";
import {
  hasLegacyQueueFilter,
  type HostedQueueConfig,
  loadHostedQueueConfigs,
  type QueueConfig,
} from "./queue-config.js";
import {
  QueueDeliveryConsumer,
  type QueueDeliverySettlement,
  type QueueWake,
  QueueWakeSignal,
  queueDeliveryReasonCodes,
} from "./queue-delivery-consumer.js";
import {
  createQueueFlightRecorder,
  type QueueFlightRecorder,
  queueFlightLogDirectory,
} from "./queue-flight-recorder.js";
import { queueGitCredentialDirectory, QueueGitMirror } from "./queue-git-mirror.js";
import { id, object, observeQueueCommitChecks, read, string } from "./queue-github-observations.js";
import {
  QueueGitHubFatal,
  QueueGitHubInstallationGate,
  QueueGitHubPoller,
} from "./queue-github-poller.js";
import {
  createGitHubQueueLandingObserver,
  createGitHubQueueRefReader,
  createGitQueueRefPush,
  GitHubQueueRefTransport,
  QueueEphemeralRefPublisher,
  QueueLander,
  QueueLandingTokenProvider,
  QueueWorkflowLandingTokenProvider,
} from "./queue-landing.js";
import { QueueRunner } from "./queue-runner.js";
import {
  formatQueueCommandRejectionComment,
  QueueCheckRunSync,
  QueueCommandLedger,
  QueueExactBasePolicy,
  queueReadOnlyApi,
} from "./queue-runtime-policy.js";
import { ShadowQueueRunner } from "./queue-shadow-runner.js";
import { QueueSpeculation } from "./queue-speculation.js";
import type { RepositoryRegistration } from "./repository-registry.js";
import { assertHostVisiblePath, resolveHostStatePath } from "./runtime-paths.js";
import { queueDeliveryDispositions, type QueueRepository } from "./storage/queue-repository.js";
import { SqliteQueueAdvisorStorage } from "./storage/queue-advisor-storage.js";
import { openQueueRepository } from "./storage/queue-sqlite-repository.js";

async function prepareQueueDatabase(config: Pick<QueueConfig, "statePath">): Promise<string> {
  await mkdir(config.statePath, { recursive: true, mode: 0o700 });
  const statePath = resolveHostStatePath({ GROM_HOST_STATE_PATH: config.statePath });
  const database = join(config.statePath, "queue", "grom-queue.sqlite");
  assertHostVisiblePath(database, statePath, "Queue database");
  await mkdir(dirname(database), { mode: 0o700, recursive: true });
  return database;
}

/** A queue runtime hosted by `grom serve`, which owns the ledger and feeds it webhooks. */
export interface HostedQueueRuntime {
  readonly servedRepositoryIds: ReadonlySet<string>;
  readonly repository: QueueRepository;
  /** Called by the webhook receiver after it records a pending queue delivery. */
  notify(repositoryId: string): void;
  start(onStopped: (error: unknown) => void): void;
  close(): Promise<void>;
}

/** The GitHub App identity `grom serve` already runs as. */
export interface QueueHostApp {
  readonly appId: string;
  readonly installationId: string;
  readonly privateKeyPath: string;
  readonly repositories: readonly RepositoryRegistration[];
  readonly instanceConfig: Partial<GromConfig>;
  readonly logger?: ReturnType<typeof createLogger>;
  readonly diagnose?: (request: QueueDiagnosisRequest) => Promise<QueueDiagnosisResult>;
}

/**
 * Opens the queue ledger for `grom serve` when the instance enables queues and has registered targets.
 * A hosted queue shares serve's GitHub App, which is also the recipient of its webhooks.
 */
export async function openHostedQueueRuntime(
  app: QueueHostApp,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<HostedQueueRuntime | undefined> {
  if (app.instanceConfig.queue?.enabled !== true) return undefined;
  const logger = app.logger ?? createLogger();
  if (hasLegacyQueueFilter(environment)) {
    logger.warn("queue.config_deprecated", { reasonCode: "legacy_repository_filter" });
  }
  const configs = loadHostedQueueConfigs(
    {
      ...environment,
      GROM_GITHUB_APP_ID: app.appId,
      GROM_GITHUB_INSTALLATION_ID: app.installationId,
      GROM_GITHUB_APP_PRIVATE_KEY_PATH: app.privateKeyPath,
    },
    app.repositories,
  );
  const [config] = configs;
  if (config === undefined) return undefined;
  const repository = await openQueueRepository(await prepareQueueDatabase(config));
  let advisorStorage: SqliteQueueAdvisorStorage | undefined;
  if (app.diagnose !== undefined && app.instanceConfig.queue?.advisor?.enabled === true) {
    try {
      advisorStorage = new SqliteQueueAdvisorStorage(
        join(config.statePath, "queue", "grom-queue-advisor.sqlite"),
      );
    } catch (error) {
      logger.warn("queue.storage_maintenance_failed", {
        error,
        reasonCode: "advisor_storage_unavailable",
      });
    }
  }
  const sharedInFlight = { count: 0 };
  const servedRepositoryIds = new Set(configs.map(({ repositoryId }) => repositoryId));
  const delivery: DeliverySignal = { signal: new QueueWakeSignal(), pollRequested: true };
  const controller = new AbortController();
  let running: Promise<void> | undefined;
  return {
    servedRepositoryIds,
    repository,
    notify(repositoryId) {
      if (servedRepositoryIds.has(repositoryId)) requestDeliveryPoll(delivery);
    },
    start(onStopped) {
      if (controller.signal.aborted) return;
      running ??= runQueueHost(
        config,
        configs,
        controller,
        repository,
        delivery,
        app.instanceConfig,
        logger,
        advisorStorage,
        sharedInFlight,
        app.diagnose,
      ).catch(onStopped);
    },
    async close() {
      controller.abort();
      try {
        await running;
      } finally {
        advisorStorage?.close();
        await repository.close();
      }
    },
  };
}

interface RepositoryWakes {
  readonly signal: QueueWakeSignal;
  readonly pending: QueueWake[];
  dormantTargetRef?: string;
  readyAt: number;
}

interface DeliverySignal {
  readonly signal: QueueWakeSignal;
  pollRequested: boolean;
}

const storageMaintenanceIntervalMs = 60 * 60_000;

interface QueuePollHttpError {
  readonly endpoint: string;
  readonly status: number | null;
  readonly code?: string;
}

function requestDeliveryPoll(delivery: DeliverySignal): void {
  delivery.pollRequested = true;
  delivery.signal.notify();
}

async function runQueueHost(
  config: HostedQueueConfig,
  configs: readonly HostedQueueConfig[],
  controller: AbortController,
  repository: QueueRepository,
  delivery: DeliverySignal,
  instanceConfig: Partial<GromConfig>,
  logger: ReturnType<typeof createLogger>,
  advisorStorage: SqliteQueueAdvisorStorage | undefined,
  sharedInFlight: { count: number },
  diagnose: ((request: QueueDiagnosisRequest) => Promise<QueueDiagnosisResult>) | undefined,
): Promise<void> {
  const { signal } = controller;
  let privateKey: ReturnType<typeof createPrivateKey>;
  {
    await using keyFile = await open(config.privateKeyPath, "r");
    const metadata = await keyFile.stat();
    if (!metadata.isFile() || (metadata.mode & 0o077) !== 0) {
      throw new Error("Queue App private key must be a private regular file");
    }
    privateKey = createPrivateKey(await keyFile.readFile());
  }
  if (privateKey.asymmetricKeyType !== "rsa")
    throw new Error("Queue requires an RSA App private key");
  const statePath = resolveHostStatePath({ GROM_HOST_STATE_PATH: config.statePath });
  const directory = queueFlightLogDirectory(config.statePath);
  assertHostVisiblePath(directory, statePath, "Queue flight recorder");
  assertHostVisiblePath(
    config.mirrorDirectory,
    statePath,
    "Queue mirror directory",
    "outside-snapshots",
  );
  const targets = new Map(
    configs.map((target) => {
      const wakes: RepositoryWakes = {
        signal: new QueueWakeSignal(),
        pending: [],
        readyAt: Infinity,
      };
      return [target.repositoryId, { target, wakes }] as const;
    }),
  );
  const consumer = new QueueDeliveryConsumer({
    repository,
    repositoryIds: [...targets.keys()],
    debounceMs: config.webhookDebounceMs,
    maxDebounceMs: config.webhookMaxDebounceMs,
    webhookGapMs: config.webhookGapMs,
    isUrgent: ({ repositoryId, eventName, payloadJson }) => {
      if (eventName !== "push") return false;
      const targetRef = targets.get(repositoryId)?.wakes.dormantTargetRef;
      if (targetRef === undefined) return false;
      const payload: unknown = JSON.parse(payloadJson);
      return (
        payload !== null &&
        typeof payload === "object" &&
        "ref" in payload &&
        payload.ref === `refs/heads/${targetRef}`
      );
    },
  });
  const gates = new Map<string, QueueGitHubInstallationGate>();
  const gateFor = (installationId: string): QueueGitHubInstallationGate => {
    let gate = gates.get(installationId);
    if (gate === undefined) {
      gate = new QueueGitHubInstallationGate(installationId, repository);
      gates.set(installationId, gate);
    }
    return gate;
  };
  const stopped = (
    { target, wakes }: { target: HostedQueueConfig; wakes: RepositoryWakes },
    reasonCode: string,
    error: unknown,
  ): void => {
    wakes.readyAt = Infinity;
    for (const wake of wakes.pending.splice(0)) consumer.release(wake);
    consumer.suspendRepository(target.repositoryId);
    delivery.signal.notify();
    if (!signal.aborted) {
      logger.error("queue.repository_stopped", {
        repository: `${target.owner}/${target.name}`,
        reasonCode,
        error,
      });
    }
  };
  // Sweep before any runner can create fetch or push scratch credentials under this writer lock.
  const registrations = [...targets.values()];
  const swept = await Promise.all(
    registrations.map(async (route) => {
      try {
        const { repositoryId } = route.target;
        const numericId = Number(repositoryId);
        if (String(numericId) !== repositoryId) throw new Error("Invalid Queue repository ID");
        const credentials = queueGitCredentialDirectory(config.statePath, numericId);
        assertHostVisiblePath(credentials, statePath, "Queue Git credentials");
        await QueueGitMirror.sweepCredentials(credentials);
        return route;
      } catch (error) {
        stopped(route, "queue_credential_sweep_failed", error);
        return null;
      }
    }),
  );
  if (signal.aborted) return;
  const rotation = loadLogRotationOptions();
  const flight = createQueueFlightRecorder({
    directory,
    ...rotation,
    onFailure: () => logger.warn("queue.flight_recorder_failed"),
  });
  const readyAt = (repositoryId: string): number => {
    const route = targets.get(repositoryId);
    return route === undefined
      ? Infinity
      : Math.max(route.wakes.readyAt, gates.get(route.target.installationId)?.pauseUntilMs ?? 0);
  };
  const dispatchDue = (): void => {
    if (delivery.pollRequested) {
      delivery.pollRequested = false;
      consumer.poll();
    }
    for (const due of consumer.takeDue(readyAt)) {
      const route = targets.get(due.repositoryId);
      if (route === undefined) throw new Error("Queue wake is outside the configured repositories");
      route.wakes.readyAt = Infinity;
      route.wakes.pending.push(due);
      route.wakes.signal.notify();
    }
  };
  const runners = swept
    .filter((route) => route !== null)
    .map(async (route) => {
      const { target, wakes } = route;
      try {
        // Stagger the first poll, including its initial GitHub identity lookup.
        if (registrations.length > 1) {
          await wakes.signal.wait(pollJitterMs(target.pollIntervalMs), signal);
          signal.throwIfAborted();
        }
        await startRepositoryQueue(target, {
          repository,
          flight,
          signal,
          consumer,
          installationGate: gateFor(target.installationId),
          privateKey,
          instanceConfig,
          logger,
          wakes,
          delivery,
          dispatchDue,
          advisorStorage,
          sharedInFlight,
          diagnose,
        });
      } catch (error) {
        stopped(route, "queue_repository_failed", error);
      }
    });
  const dispatch = async () => {
    while (!signal.aborted) {
      dispatchDue();
      const deadline = consumer.nextDeadlineMs(readyAt);
      await delivery.signal.wait(deadline === null ? 2_147_483_647 : deadline - Date.now(), signal);
    }
  };
  const maintainStorage = async () => {
    while (!signal.aborted) {
      try {
        await sleep(storageMaintenanceIntervalMs, undefined, { signal });
      } catch {
        return;
      }
      if (signal.aborted) return;
      try {
        const result = repository.maintain?.();
        if (
          result !== undefined &&
          (result.freelistBefore > result.freelistAfter || result.walCheckpointedPages > 0)
        ) {
          logger.info("queue.storage_maintained", {
            status: `autoVacuum=${String(result.autoVacuumMode)} freelist=${String(result.freelistBefore)}->${String(result.freelistAfter)} wal=${String(result.walCheckpointedPages)}/${String(result.walLogPages)} busy=${String(result.walBusy)}`,
          });
        }
      } catch (error) {
        if (!signal.aborted) {
          logger.warn("queue.storage_maintenance_failed", { error });
        }
      }
    }
  };
  const tasks = [...runners, dispatch(), maintainStorage()];
  try {
    await Promise.all(tasks);
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    controller.abort();
    await Promise.allSettled(tasks);
    flight.close();
  }
}

/**
 * A cycle can ask to run again before the regular poll, as a batch waiting below its minimum
 * size does at its deadline. The earlier start still keeps GitHub's X-Poll-Interval spacing.
 */
export function nextQueuePollMs(input: {
  readonly startMs: number;
  readonly scheduledMs: number;
  readonly wakeAtMs: number | null;
  readonly minSpacingMs: number;
}): number {
  const { startMs, scheduledMs, wakeAtMs, minSpacingMs } = input;
  return wakeAtMs === null
    ? scheduledMs
    : Math.min(scheduledMs, Math.max(wakeAtMs, startMs + minSpacingMs));
}

function pollJitterMs(intervalMs: number): number {
  return Math.floor(Math.random() * intervalMs * 0.1);
}

async function startRepositoryQueue(
  config: HostedQueueConfig,
  {
    repository,
    flight,
    signal,
    consumer,
    installationGate,
    privateKey,
    instanceConfig,
    logger,
    wakes,
    delivery,
    dispatchDue,
    advisorStorage,
    sharedInFlight,
    diagnose,
  }: {
    readonly repository: QueueRepository;
    readonly flight: QueueFlightRecorder;
    readonly signal: AbortSignal;
    readonly consumer: QueueDeliveryConsumer;
    readonly installationGate: QueueGitHubInstallationGate;
    readonly privateKey: ReturnType<typeof createPrivateKey>;
    readonly instanceConfig: Partial<GromConfig>;
    readonly logger: ReturnType<typeof createLogger>;
    readonly wakes: RepositoryWakes;
    readonly delivery: DeliverySignal;
    readonly dispatchDue: () => void;
    readonly advisorStorage: SqliteQueueAdvisorStorage | undefined;
    readonly sharedInFlight: { count: number };
    readonly diagnose:
      | ((request: QueueDiagnosisRequest) => Promise<QueueDiagnosisResult>)
      | undefined;
  },
): Promise<void> {
  const resolvedInstance = resolveGromConfig(instanceConfig, undefined).config;
  const { commandActors } = resolvedInstance.admission;
  let counts: {
    http200: number;
    http304: number;
    httpErr: number;
    httpErrors: QueuePollHttpError[];
  } = { http200: 0, http304: 0, httpErr: 0, httpErrors: [] };
  const api = new QueueGitHubPoller({
    initialRepositoryLookup: config.repositoryId,
    appId: config.appId,
    installationId: config.installationId,
    privateKey,
    signal,
    installationGate,
    maxPages: resolvedInstance.queue.poller.maxPages,
    onNetworkError: (endpoint, code) => {
      counts.httpErr++;
      counts.httpErrors.push({ endpoint, status: null, code });
    },
    onResponse: (status, endpoint) => {
      if (status === 200) counts.http200++;
      else if (status === 304) counts.http304++;
      else if (status >= 300) {
        counts.httpErr++;
        counts.httpErrors.push({ endpoint, status });
      }
    },
  });
  const root = `/repos/${config.owner}/${config.name}`;
  const wait = (ms: number) => sleep(Math.min(ms, 2_147_483_647), undefined, { signal });
  let identity:
    | { repositoryId: number; targetRef: string; repositoryNodeId: string | null }
    | undefined;
  while (!identity) {
    try {
      identity = await read(api, root, (body) => {
        const value = object(body);
        const repositoryId = id(value.id);
        if (
          String(repositoryId) !== config.repositoryId ||
          string(value.full_name).toLowerCase() !== `${config.owner}/${config.name}`.toLowerCase()
        ) {
          throw new Error("Queue repository identity mismatch");
        }
        return {
          repositoryId,
          targetRef: string(value.default_branch),
          repositoryNodeId: typeof value.node_id === "string" ? value.node_id : null,
        };
      });
    } catch (error) {
      const delay = api.pauseUntilMs - Date.now();
      if (error instanceof QueueGitHubFatal || delay <= 0) throw error;
      await wait(delay);
    }
  }
  api.scopeToRepository(identity.repositoryId);
  const mirror = await QueueGitMirror.open(
    config.statePath,
    identity.repositoryId,
    config.mirrorDirectory,
  );
  const repositoryId = String(identity.repositoryId);
  // The check-run client mints its write token only when policy permits publication.
  const checkRunApi = new InstallationGitHubRestApi(
    new GitHubInstallationTokenProvider({
      appId: config.appId,
      installationId: config.installationId,
      privateKey,
      repositoryIds: [repositoryId],
      permissions: queueCheckRunPermissions,
    }),
  );
  // Bounded timeout + abort signal so a hung issue write never stalls the queue cycle or shutdown.
  const boundedIssueWriteFetch: typeof globalThis.fetch = (input, init) => {
    const timeout = AbortSignal.timeout(10_000);
    const requestSignal = init?.signal
      ? AbortSignal.any([signal, timeout, init.signal])
      : AbortSignal.any([signal, timeout]);
    return globalThis.fetch(input, { ...init, signal: requestSignal });
  };
  // The issue write client mints its write token lazily only when canary/active rejects a command.
  const issueWriteApi = new InstallationGitHubRestApi(
    new GitHubInstallationTokenProvider({
      appId: config.appId,
      installationId: config.installationId,
      privateKey,
      repositoryIds: [repositoryId],
      permissions: { issues: "write" },
      fetch: boundedIssueWriteFetch,
    }),
    boundedIssueWriteFetch,
  );
  const checkRuns = new QueueCheckRunSync(({ policy, ...content }) =>
    publishQueueCheckRun(checkRunApi, {
      ...content,
      config: { queue: policy },
      repository: { owner: config.owner, name: config.name },
      appId: Number(config.appId),
    }),
  );
  const resources = {
    owner: config.owner,
    name: config.name,
    repositoryId: identity.repositoryId,
    targetRef: identity.targetRef,
    repository,
    mirror,
    flight,
    api,
    signal,
  };
  const modes: {
    shadow: ShadowQueueRunner;
    canary?: CanaryQueueRunner;
    active?: ActiveQueueRunner;
  } = { shadow: new ShadowQueueRunner(resources) };
  const logLanding = (
    status: string,
    detail: { readonly landingPath?: string; readonly exactHead?: string } = {},
  ) =>
    logger.info("queue.landing", {
      repository: `${config.owner}/${config.name}`,
      status,
      ...detail,
    });
  const actionsCancelApi = createQueueActionsCancelApi({
    appId: config.appId,
    installationId: config.installationId,
    privateKey,
    repositoryId,
    signal,
  });
  let currentPolicy: GromConfig["queue"] | undefined;
  let runner: QueueRunner;
  let lander: QueueLander | undefined;
  let speculation: QueueSpeculation | undefined;
  if (!identity.repositoryNodeId) {
    logger.warn("queue.landing_degraded", { reasonCode: "repository_node_id_missing" });
  } else {
    const tokens = new QueueLandingTokenProvider({
      appId: config.appId,
      installationId: config.installationId,
      privateKey,
      repositoryId,
    });
    const reader = createGitHubQueueRefReader(api, root);
    const repositoryNodeId = identity.repositoryNodeId;
    const transport = new GitHubQueueRefTransport({
      tokens,
      reader,
      owner: config.owner,
      name: config.name,
      repositoryNodeId,
    });
    const workflowTokens = new QueueWorkflowLandingTokenProvider({
      appId: config.appId,
      installationId: config.installationId,
      privateKey,
      repositoryId,
    });
    lander = new QueueLander({
      repositoryId,
      ledger: repository,
      transport,
      observer: createGitHubQueueLandingObserver(api, root),
      verifyAuthority: (request) => runner.verifyLandingAuthority(request),
      // Each isolated workflow landing mints its own token for its one ref update.
      openWorkflowLanding: async () => {
        const token = await workflowTokens.token();
        return new GitHubQueueRefTransport({
          tokens: { token: async () => token },
          reader,
          owner: config.owner,
          name: config.name,
          repositoryNodeId,
        });
      },
    });
    const refPublisher = new QueueEphemeralRefPublisher(transport, {
      push: createGitQueueRefPush({
        repositoryPath: mirror.path,
        credentialDirectory: mirror.credentialDirectory,
        owner: config.owner,
        name: config.name,
        tokens,
      }),
    });
    speculation = new QueueSpeculation({
      ...resources,
      refPublisher,
      jobLogFetcher: createQueueJobLogFetcher({
        appId: config.appId,
        installationId: config.installationId,
        privateKey,
        repositoryId,
        owner: config.owner,
        name: config.name,
        signal,
      }),
      onCleanBeforeFinish: async ({ batchId, batchSha, branch }) => {
        if (currentPolicy?.speculation.cancelSupersededRuns !== true) return;
        await cancelSupersededActionRuns({
          enabled: true,
          api: actionsCancelApi,
          repositoryId,
          owner: config.owner,
          name: config.name,
          ephemeralBranchName: branch,
          batchSha,
          signal,
          onFailure: (error, context) => {
            logger.warn("runtime.error", {
              repository: `${config.owner}/${config.name}`,
              reasonCode: "actions_cancel_failed",
              batchId,
              ...(context.runId === undefined ? {} : { runId: String(context.runId) }),
              error,
            });
          },
        });
      },
    });
    modes.canary = new CanaryQueueRunner(speculation, repository);
    modes.active = new ActiveQueueRunner({
      ...resources,
      lander,
      speculation,
      onLanding: (outcome, path) =>
        logLanding(
          outcome.status,
          path === undefined
            ? {}
            : {
                landingPath: path,
                ...(outcome.status === "landed" ? { exactHead: outcome.landedSha } : {}),
              },
        ),
    });
  }
  const commands = new QueueCommandLedger();
  const advisor =
    advisorStorage !== undefined && diagnose !== undefined
      ? new QueueAdvisor({
          storage: advisorStorage,
          listFailingJobs: async (headSha) => {
            const observed = await observeQueueCommitChecks(api, root, headSha);
            return observed.latestCheckRunFacts
              .filter(
                (c): c is typeof c & { readonly checkRunId: number } =>
                  c.conclusion === "failure" && c.checkRunId !== null,
              )
              .map((c) => ({ id: c.checkRunId, name: c.name }));
          },
          fetchJobLog: createQueueJobLogFetcher({
            appId: config.appId,
            installationId: config.installationId,
            privateKey,
            repositoryId,
            owner: config.owner,
            name: config.name,
            signal,
          }),
          diagnose,
          onDiagnosisReady: () => wakes.signal.notify(),
          ownsStorage: false,
          sharedInFlight,
        })
      : undefined;
  const { commandAuthorized } = queueDeliveryReasonCodes;
  commands.restore(repository.listDeliveriesWithReason(repositoryId, commandAuthorized));
  runner = new QueueRunner({
    ...resources,
    modes,
    ...(advisor === undefined ? {} : { advisor }),
    ...(speculation === undefined ? {} : { speculation }),
    ...(lander === undefined
      ? {}
      : {
          landingReconciler: lander,
          onLandingReconciled: (outcomes: readonly unknown[]) => {
            for (const outcome of outcomes) {
              if (
                typeof outcome === "object" &&
                outcome !== null &&
                "status" in outcome &&
                typeof outcome.status === "string"
              ) {
                logLanding(outcome.status);
              }
            }
          },
        }),
    queuePolicy: new QueueExactBasePolicy({
      api: queueReadOnlyApi(api),
      owner: config.owner,
      name: config.name,
      instanceConfig,
    }),
    commands,
    commandActors,
    appId: Number(config.appId),
    checkRuns,
    recentClosedMs: config.reconcileIntervalMs,
    onIncomplete: (outcome) => logger.warn("queue.poll_incomplete", { status: outcome }),
    reconciledFromMs: repository.lastCompleteReconcile(
      String(identity.repositoryId),
      identity.targetRef,
    ),
    mirrorTransport: async () => ({
      remote: `https://github.com/${config.owner}/${config.name}.git`,
      credentials: { owner: config.owner, name: config.name, token: await api.tokenForMirror() },
    }),
  });
  await runner.finishInterruptedAttempts();
  let nextReconcile = 0;
  let nextPoll = 0;
  let nextFullPoll = 0;
  let lastStartMs = Number.NEGATIVE_INFINITY;
  signal.addEventListener("abort", () => void advisor?.close(), { once: true });
  while (!signal.aborted) {
    const pause = api.pauseUntilMs - Date.now();
    if (pause > 0) {
      await wait(pause);
      continue;
    }
    const start = Date.now();
    const pollDue = start >= nextPoll || start >= nextFullPoll;
    if (pollDue) {
      // Claim due deliveries synchronously before starting a scheduled cycle; otherwise a cycle
      // slower than pollIntervalMs starves dispatch() and leaves pending deliveries undrained.
      wakes.readyAt = lastStartMs + api.pollIntervalMs;
      delivery.pollRequested = true;
      dispatchDue();
    }
    const due = wakes.pending.splice(0);
    if (pollDue || due.length > 0) {
      wakes.readyAt = Infinity;
      const reconcile = start >= nextReconcile || due.some((item) => item.reconcile);
      const fullPoll = pollDue;
      const subjectNumbers = [...new Set(due.flatMap((item) => item.subjectNumbers))];
      const hasAmbiguousEvent = due.some((item) => item.hasAmbiguousEvent);
      for (const item of due) {
        if (item.trigger === "webhook_gap") {
          logger.warn("queue.webhook_gap", {
            repository: `${config.owner}/${config.name}`,
            reasonCode: "webhook_gap",
          });
        }
      }
      try {
        const commands = due.flatMap((item) => item.commands);
        const settlements = new Map<string, QueueDeliverySettlement>();
        const deferred = new Set(commands.map(({ deliveryId }) => deliveryId));
        let paused = false;
        counts = { http200: 0, http304: 0, httpErr: 0, httpErrors: [] };
        api.resetPollInterval();
        await runner.cycle(
          reconcile,
          counts,
          async (policy) => {
            currentPolicy = policy;
            if (policy.enabled) delete wakes.dormantTargetRef;
            else wakes.dormantTargetRef = identity.targetRef;
            if (commands.length === 0) return true;
            const applied = await runner.applyCommands(
              commands,
              policy.enabled,
              policy.optIn.commands,
            );
            for (const [deliveryId, settlement] of applied.settlements) {
              settlements.set(deliveryId, settlement);
              deferred.delete(deliveryId);
            }
            // Commit command decisions before they can authorize a landing.
            consumer.settleSome(settlements);
            for (const command of commands) {
              const settlement = applied.settlements.get(command.deliveryId);
              if (settlement?.disposition === queueDeliveryDispositions.processed) {
                checkRuns.clearRejectionNote(command.prNumber, settlement.headSha);
                continue;
              }
              if (settlement?.disposition !== queueDeliveryDispositions.ignored) {
                continue;
              }
              const repositoryName = `${config.owner}/${config.name}`;
              const subject = `pull_request#${command.prNumber}`;
              logger.info("queue.command_rejected", {
                repository: repositoryName,
                subject,
                deliveryId: command.deliveryId,
                reasonCode: settlement.reasonCode,
              });
              if (!policy.enabled || policy.mode === "shadow" || signal.aborted) continue;
              const notifyErrors: unknown[] = [];
              if (command.commentId !== undefined) {
                try {
                  await issueWriteApi.request(
                    "POST",
                    `${root}/issues/comments/${encodeURIComponent(command.commentId)}/reactions`,
                    { content: "confused" },
                  );
                } catch (error) {
                  if (!signal.aborted) notifyErrors.push(error);
                }
              }
              if (!signal.aborted) {
                try {
                  await issueWriteApi.request(
                    "POST",
                    `${root}/issues/${command.prNumber}/comments`,
                    {
                      body: formatQueueCommandRejectionComment(
                        command.command,
                        settlement.reasonCode,
                      ),
                    },
                  );
                } catch (error) {
                  if (!signal.aborted) notifyErrors.push(error);
                }
              }
              if (notifyErrors.length > 0 && !signal.aborted) {
                const firstError = notifyErrors[0];
                logger.warn("queue.command_rejection_notify_failed", {
                  repository: repositoryName,
                  subject,
                  deliveryId: command.deliveryId,
                  reasonCode: "command_rejection_notify_failed",
                  ...(firstError instanceof GitHubRestError
                    ? { status: String(firstError.status) }
                    : {}),
                  error: firstError,
                });
                const rejectionNote = formatQueueCommandRejectionComment(
                  command.command,
                  settlement.reasonCode,
                );
                let headSha: string | undefined =
                  command.source === "check_run"
                    ? command.checkRunHeadSha
                    : (repository.listPrHeadObservations(repositoryId, command.prNumber).at(-1)
                        ?.headSha ??
                      command.headBeforeCommand ??
                      undefined);
                if (headSha === undefined) {
                  try {
                    const prResponse = await api.get(`${root}/pulls/${command.prNumber}`, (body) =>
                      string(object(object(body).head).sha),
                    );
                    if (
                      prResponse.status === 200 ||
                      (prResponse.status === 304 && prResponse.body !== null)
                    ) {
                      headSha = string(object(object(prResponse.body).head).sha);
                    }
                  } catch {
                    headSha = undefined;
                  }
                }
                if (headSha === undefined) {
                  logger.warn("queue.command_rejection_fallback_skipped", {
                    repository: repositoryName,
                    subject,
                    deliveryId: command.deliveryId,
                    reasonCode: "check_run_head_unavailable",
                  });
                } else {
                  if (policy.checkRun.enabled) {
                    checkRuns.recordRejectionNote(command.prNumber, headSha, rejectionNote);
                  }
                  try {
                    const fallbackResult = await publishQueueCheckRunRejectionNote(checkRunApi, {
                      config: { queue: policy },
                      repository: { owner: config.owner, name: config.name },
                      repositoryId,
                      prNumber: command.prNumber,
                      headSha,
                      appId: Number(config.appId),
                      rejectionNote,
                    });
                    if (fallbackResult.status === "skipped") {
                      logger.warn("queue.command_rejection_fallback_skipped", {
                        repository: repositoryName,
                        subject,
                        deliveryId: command.deliveryId,
                        reasonCode: fallbackResult.reason,
                      });
                    } else {
                      logger.info("queue.command_rejection_fallback_published", {
                        repository: repositoryName,
                        subject,
                        deliveryId: command.deliveryId,
                        status: fallbackResult.status,
                      });
                    }
                  } catch (error) {
                    if (!signal.aborted) {
                      logger.warn("queue.command_rejection_fallback_failed", {
                        repository: repositoryName,
                        subject,
                        deliveryId: command.deliveryId,
                        reasonCode: "command_rejection_fallback_failed",
                        ...(error instanceof GitHubRestError
                          ? { status: String(error.status) }
                          : {}),
                        error,
                      });
                    }
                  }
                }
              }
            }
            paused = applied.paused;
            return !paused;
          },
          { subjectNumbers, hasAmbiguousEvent, fullPoll },
        );
        if (paused) {
          for (const item of due) consumer.release(item);
          wakes.readyAt = lastStartMs + api.pollIntervalMs;
          requestDeliveryPoll(delivery);
          continue;
        }
        for (const item of due) consumer.settle(item, settlements, deferred);
      } catch (error) {
        for (const item of due) consumer.release(item);
        throw error;
      } finally {
        currentPolicy = undefined;
      }
      lastStartMs = start;
      if (reconcile) nextReconcile = start + config.reconcileIntervalMs;
      const interval = Math.max(config.pollIntervalMs, api.pollIntervalMs);
      const scheduledMs = start + interval + pollJitterMs(interval);
      if (fullPoll || reconcile || hasAmbiguousEvent) nextFullPoll = scheduledMs;
      // Space cycle starts even when GitHub gives many identical installations the same interval.
      nextPoll = nextQueuePollMs({
        startMs: start,
        scheduledMs,
        wakeAtMs: runner.wakeAtMs,
        minSpacingMs: api.pollIntervalMs,
      });
    }
    // Webhooks bring the next read forward within GitHub's X-Poll-Interval spacing.
    wakes.readyAt = lastStartMs + api.pollIntervalMs;
    delivery.signal.notify();
    await wakes.signal.wait(Math.min(nextPoll, nextFullPoll) - Date.now(), signal);
  }
  await advisor?.close();
}
