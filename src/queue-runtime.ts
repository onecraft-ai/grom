import { createPrivateKey } from "node:crypto";
import { mkdir, open } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { GitHubInstallationTokenProvider } from "./github-app.js";
import { InstallationGitHubRestApi } from "./github-publication.js";
import { defaultGromConfig, loadInstanceConfig, resolveGromConfig } from "./grom-config.js";
import { createLogger } from "./logger.js";
import { ActiveQueueRunner } from "./queue-active-runner.js";
import { CanaryQueueRunner } from "./queue-canary-runner.js";
import { publishQueueCheckRun, queueCheckRunPermissions } from "./queue-check-run.js";
import { loadQueueConfig, type QueueConfig } from "./queue-config.js";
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
import { QueueGitMirror } from "./queue-git-mirror.js";
import { id, object, read, string } from "./queue-github-observations.js";
import { QueueGitHubFatal, QueueGitHubPoller } from "./queue-github-poller.js";
import {
  createGitHubQueueLandingObserver,
  createGitHubQueueRefReader,
  createGitQueueRefPush,
  GitHubQueueRefTransport,
  QueueEphemeralRefPublisher,
  QueueLander,
  QueueLandingTokenProvider,
} from "./queue-landing.js";
import { QueueRunner } from "./queue-runner.js";
import {
  QueueCheckRunSync,
  QueueCommandLedger,
  QueueExactBasePolicy,
  queueReadOnlyApi,
} from "./queue-runtime-policy.js";
import { ShadowQueueRunner } from "./queue-shadow-runner.js";
import { QueueSpeculation } from "./queue-speculation.js";
import { assertHostVisiblePath, resolveHostStatePath } from "./runtime-paths.js";
import type { QueueRepository } from "./storage/queue-repository.js";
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
  readonly target: string;
  readonly repository: QueueRepository;
  /** Called by the webhook receiver after it records a pending queue delivery. */
  notify(): void;
  start(onStopped: (error: unknown) => void): void;
  close(): Promise<void>;
}

/** The GitHub App identity `grom serve` already runs as. */
export interface QueueHostApp {
  readonly appId: string;
  readonly installationId: string;
  readonly privateKeyPath: string;
}

/**
 * Opens the queue ledger for `grom serve` when either repository variable is set.
 * A hosted queue shares serve's GitHub App, which is also the recipient of its webhooks.
 */
export async function openHostedQueueRuntime(
  app: QueueHostApp,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<HostedQueueRuntime | undefined> {
  if (
    environment.GROM_QUEUE_REPO_OWNER === undefined &&
    environment.GROM_QUEUE_REPO_NAME === undefined
  )
    return undefined;
  const config = loadQueueConfig({
    ...environment,
    GROM_QUEUE_GITHUB_APP_ID: app.appId,
    GROM_QUEUE_GITHUB_INSTALLATION_ID: app.installationId,
    GROM_QUEUE_GITHUB_APP_PRIVATE_KEY_PATH: app.privateKeyPath,
  });
  const repository = await openQueueRepository(await prepareQueueDatabase(config));
  const wake = new QueueWakeSignal();
  const controller = new AbortController();
  let running: Promise<void> | undefined;
  return {
    target: `${config.owner}/${config.name}`,
    repository,
    notify: () => wake.notify(),
    start(onStopped) {
      const host = { repository, wake };
      running ??= serveQueue(config, controller.signal, host).catch(onStopped);
    },
    async close() {
      controller.abort();
      try {
        await running;
      } finally {
        await repository.close();
      }
    },
  };
}

/** Hosts the queue runtime inside a process that already owns the ledger and receives webhooks. */
export interface QueueRuntimeHost {
  /** The ledger owned by the host process; the runtime neither opens nor closes it. */
  readonly repository: QueueRepository;
  /** Notified by the webhook receiver whenever a pending queue delivery is recorded. */
  readonly wake: QueueWakeSignal;
}

export async function serveQueue(
  config: QueueConfig,
  signal: AbortSignal,
  host?: QueueRuntimeHost,
): Promise<void> {
  const logger = createLogger();
  const instanceConfig = loadInstanceConfig();
  const { commandActors } = resolveGromConfig(instanceConfig, undefined).config.admission;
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
  const database = await prepareQueueDatabase(config);
  const statePath = resolveHostStatePath({ GROM_HOST_STATE_PATH: config.statePath });
  const directory = queueFlightLogDirectory(config.statePath);
  assertHostVisiblePath(directory, statePath, "Queue flight recorder");
  assertHostVisiblePath(
    config.mirrorDirectory,
    statePath,
    "Queue mirror directory",
    "outside-snapshots",
  );
  const repository = host?.repository ?? (await openQueueRepository(database));
  let flight: QueueFlightRecorder | undefined;
  try {
    let counts = { http200: 0, http304: 0, httpErr: 0 };
    const api = new QueueGitHubPoller({
      initialRepositoryLookup: true,
      appId: config.appId,
      installationId: config.installationId,
      privateKey,
      signal,
      pauseUntilMs: repository.loadGitHubPause(config.installationId),
      onPause: (untilMs) => repository.recordGitHubPause(config.installationId, untilMs),
      onNetworkError: () => {
        counts.httpErr++;
      },
      onResponse: (status) => {
        if (status === 200) counts.http200++;
        else if (status === 304) counts.http304++;
        else if (status >= 300) counts.httpErr++;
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
          if (
            string(value.full_name).toLowerCase() !== `${config.owner}/${config.name}`.toLowerCase()
          ) {
            throw new Error("Queue repository identity mismatch");
          }
          return {
            repositoryId: id(value.id),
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
    assertHostVisiblePath(mirror.credentialDirectory, statePath, "Queue Git credentials");
    await mirror.sweepCredentials();
    flight = createQueueFlightRecorder({
      directory,
      maxFileBytes: 32 * 1024 ** 2,
      maxFiles: 16,
      maxTotalBytes: 512 * 1024 ** 2,
      onFailure: () => logger.warn("queue.flight_recorder_failed"),
    });
    const repositoryId = String(identity.repositoryId);
    // The standalone pilot never writes to GitHub, so it has no write-capable client at all. A
    // hosted runtime mints its `checks: write` token lazily, only once a policy allows a write.
    let checkRuns: QueueCheckRunSync | undefined;
    if (host !== undefined) {
      const checkRunApi = new InstallationGitHubRestApi(
        new GitHubInstallationTokenProvider({
          appId: config.appId,
          installationId: config.installationId,
          privateKey,
          repositoryIds: [repositoryId],
          permissions: queueCheckRunPermissions,
        }),
      );
      checkRuns = new QueueCheckRunSync(({ policy, ...content }) =>
        publishQueueCheckRun(checkRunApi, {
          ...content,
          config: { queue: policy },
          repository: { owner: config.owner, name: config.name },
          appId: Number(config.appId),
        }),
      );
    }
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
    const logLanding = (status: string) =>
      logger.info("queue.landing", { repository: `${config.owner}/${config.name}`, status });
    let runner: QueueRunner;
    let lander: QueueLander | undefined;
    let speculation: QueueSpeculation | undefined;
    if (host !== undefined) {
      if (!identity.repositoryNodeId) {
        logger.warn("queue.landing_degraded", { reasonCode: "repository_node_id_missing" });
      } else {
        const tokens = new QueueLandingTokenProvider({
          appId: config.appId,
          installationId: config.installationId,
          privateKey,
          repositoryId,
        });
        const transport = new GitHubQueueRefTransport({
          tokens,
          reader: createGitHubQueueRefReader(api, root),
          owner: config.owner,
          name: config.name,
          repositoryNodeId: identity.repositoryNodeId,
        });
        lander = new QueueLander({
          repositoryId,
          ledger: repository,
          transport,
          observer: createGitHubQueueLandingObserver(api, root),
          verifyAuthority: (request) => runner.verifyLandingAuthority(request),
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
        speculation = new QueueSpeculation({ ...resources, refPublisher });
        modes.canary = new CanaryQueueRunner(speculation, repository);
        modes.active = new ActiveQueueRunner({
          ...resources,
          lander,
          speculation,
          onLanding: ({ status }) => logLanding(status),
        });
      }
    }
    const commands = new QueueCommandLedger();
    const { commandAuthorized } = queueDeliveryReasonCodes;
    commands.restore(repository.listDeliveriesWithReason(repositoryId, commandAuthorized));
    runner = new QueueRunner({
      ...resources,
      modes,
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
      queuePolicy:
        host === undefined
          ? { resolve: async () => ({ ...defaultGromConfig.queue, enabled: true, mode: "shadow" }) }
          : new QueueExactBasePolicy({
              api: queueReadOnlyApi(api),
              owner: config.owner,
              name: config.name,
              instanceConfig,
            }),
      commands,
      commandActors,
      ...(checkRuns === undefined ? {} : { checkRuns }),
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
    // Only a host that receives webhooks has a delivery stream whose silence means anything.
    let consumer: QueueDeliveryConsumer | undefined;
    if (host !== undefined) {
      consumer = new QueueDeliveryConsumer({
        repository,
        repositoryIds: [repositoryId],
        debounceMs: config.webhookDebounceMs,
        maxDebounceMs: config.webhookMaxDebounceMs,
        webhookGapMs: config.webhookGapMs,
      });
    }
    const wake = host?.wake ?? new QueueWakeSignal();
    let nextReconcile = 0;
    let nextPoll = 0;
    let lastStartMs = Number.NEGATIVE_INFINITY;
    while (!signal.aborted) {
      const pause = api.pauseUntilMs - Date.now();
      if (pause > 0) {
        await wait(pause);
        continue;
      }
      consumer?.poll();
      const start = Date.now();
      // Webhooks only bring the next read forward; X-Poll-Interval still spaces cycle starts.
      const spaced = start >= lastStartMs + api.pollIntervalMs;
      const wakes: QueueWake[] = spaced ? (consumer?.takeDue() ?? []) : [];
      if (start >= nextPoll || wakes.length > 0) {
        const reconcile = start >= nextReconcile || wakes.some((item) => item.reconcile);
        for (const item of wakes) {
          if (item.trigger === "webhook_gap") {
            logger.warn("queue.webhook_gap", {
              repository: `${config.owner}/${config.name}`,
              reasonCode: "webhook_gap",
            });
          }
        }
        try {
          const settlements = new Map<string, QueueDeliverySettlement>();
          const deferred = new Set<string>();
          let paused = false;
          for (const item of wakes) {
            const applied = await runner.applyCommands(item.commands);
            for (const [deliveryId, settlement] of applied.settlements) {
              settlements.set(deliveryId, settlement);
            }
            for (const deliveryId of applied.deferred) deferred.add(deliveryId);
            paused = applied.paused;
            if (paused) break;
          }
          // Commit command decisions before they can authorize a landing.
          consumer?.settleSome(settlements);
          if (paused) {
            for (const item of wakes) consumer?.release(item);
            continue;
          }
          counts = { http200: 0, http304: 0, httpErr: 0 };
          api.resetPollInterval();
          await runner.cycle(reconcile, counts);
          for (const item of wakes) consumer?.settle(item, settlements, deferred);
        } catch (error) {
          for (const item of wakes) consumer?.release(item);
          throw error;
        }
        lastStartMs = start;
        if (reconcile) nextReconcile = start + config.reconcileIntervalMs;
        const interval = Math.max(config.pollIntervalMs, api.pollIntervalMs);
        // Space cycle starts even when GitHub gives many identical installations the same interval.
        nextPoll = start + interval + Math.floor(Math.random() * interval * 0.1);
      }
      const due = consumer?.nextDeadlineMs() ?? null;
      let wakeAt = nextPoll;
      if (due !== null) wakeAt = Math.min(wakeAt, Math.max(due, lastStartMs + api.pollIntervalMs));
      await wake.wait(Math.max(0, wakeAt - Date.now()), signal);
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    try {
      flight?.close();
    } finally {
      if (host === undefined) await repository.close();
    }
  }
}
