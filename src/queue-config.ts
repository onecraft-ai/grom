import { isAbsolute, join } from "node:path";
import type { RepositoryRegistration } from "./repository-registry.js";

export interface QueueConfig {
  readonly owner: string;
  readonly name: string;
  readonly appId: string;
  readonly installationId: string;
  readonly privateKeyPath: string;
  readonly pollIntervalMs: number;
  readonly reconcileIntervalMs: number;
  /** Quiet period after the latest queue webhook before the runtime reads GitHub. */
  readonly webhookDebounceMs: number;
  readonly webhookMaxDebounceMs: number;
  /** Webhook silence after which a hosted runtime runs a reconciliation crawl. */
  readonly webhookGapMs: number;
  readonly statePath: string;
  readonly mirrorDirectory: string;
}

export function loadQueueConfig(env: NodeJS.ProcessEnv = process.env): QueueConfig {
  function requireValue(key: string, pattern: RegExp): string {
    const value = env[key];
    if (value === undefined || !pattern.test(value)) throw new Error(`Invalid or missing ${key}`);
    return value;
  }

  function absolutePath(key: string, fallback?: string): string {
    const value = env[key] ?? fallback;
    if (value === undefined || !isAbsolute(value) || value.includes("\0")) {
      throw new Error(`${key} must be an absolute path`);
    }
    return value;
  }

  function interval(key: string, seconds: number): number {
    const value = env[key] === undefined ? seconds : Number(requireValue(key, /^[1-9][0-9]*$/u));
    if (value * 1000 > 2_147_483_647) throw new Error(`${key} exceeds the timer range`);
    return value * 1000;
  }

  const name = requireValue("GROM_QUEUE_REPO_NAME", /^[\w.-]+$/u);
  if (name === "." || name === "..") throw new Error("Invalid GROM_QUEUE_REPO_NAME");
  const statePath = absolutePath("GROM_HOST_STATE_PATH");
  const webhookDebounceMs = interval("GROM_QUEUE_WEBHOOK_DEBOUNCE_SECONDS", 5);
  const webhookMaxDebounceMs = interval("GROM_QUEUE_WEBHOOK_MAX_DEBOUNCE_SECONDS", 30);
  if (webhookMaxDebounceMs < webhookDebounceMs) {
    throw new Error("GROM_QUEUE_WEBHOOK_MAX_DEBOUNCE_SECONDS must not be below the debounce");
  }
  return {
    owner: requireValue("GROM_QUEUE_REPO_OWNER", /^[a-z\d][a-z\d-]*$/iu),
    name,
    appId: requireValue("GROM_GITHUB_APP_ID", /^[1-9][0-9]*$/u),
    installationId: requireValue("GROM_GITHUB_INSTALLATION_ID", /^[1-9][0-9]*$/u),
    privateKeyPath: absolutePath("GROM_GITHUB_APP_PRIVATE_KEY_PATH"),
    pollIntervalMs: interval("GROM_QUEUE_POLL_INTERVAL_SECONDS", 60),
    reconcileIntervalMs: interval("GROM_QUEUE_RECONCILE_INTERVAL_SECONDS", 600),
    webhookDebounceMs,
    webhookMaxDebounceMs,
    webhookGapMs: interval("GROM_QUEUE_WEBHOOK_GAP_SECONDS", 900),
    statePath,
    mirrorDirectory: absolutePath("GROM_QUEUE_MIRROR_DIR", join(statePath, "queue", "mirrors")),
  };
}

export type HostedQueueConfig = QueueConfig & Pick<RepositoryRegistration, "repositoryId">;

export function loadHostedQueueConfigs(
  env: NodeJS.ProcessEnv,
  repositories: readonly RepositoryRegistration[],
): HostedQueueConfig[] {
  const {
    GROM_QUEUE_REPOSITORIES: selection,
    GROM_QUEUE_REPO_OWNER: owner,
    GROM_QUEUE_REPO_NAME: name,
  } = env;
  if (selection === undefined && owner === undefined && name === undefined) return [];
  if (selection !== undefined) {
    if (selection !== "registered" || owner !== undefined || name !== undefined) {
      throw new Error(
        "GROM_QUEUE_REPOSITORIES must be registered and used without GROM_QUEUE_REPO_OWNER or GROM_QUEUE_REPO_NAME",
      );
    }
    if (repositories.length === 0 || repositories.some((entry) => entry.owner === "*")) {
      throw new Error(
        "GROM_QUEUE_REPOSITORIES=registered requires named repositories in repositories.json",
      );
    }
    return repositories.map((entry) => {
      const config = loadQueueConfig({
        ...env,
        GROM_QUEUE_REPO_OWNER: entry.owner,
        GROM_QUEUE_REPO_NAME: entry.name,
      });
      if (entry.installationId !== config.installationId) {
        throw new Error("Queue repository is outside the configured installation");
      }
      return { ...config, repositoryId: entry.repositoryId };
    });
  }
  const config = loadQueueConfig(env);
  const target = `${config.owner}/${config.name}`;
  const registration = repositories.find(
    (entry) =>
      entry.installationId === config.installationId &&
      (entry.owner === "*" ||
        `${entry.owner}/${entry.name}`.toLowerCase() === target.toLowerCase()),
  );
  if (!registration)
    throw new Error(`Queue repository ${target} must be listed in repositories.json`);
  return [{ ...config, repositoryId: registration.repositoryId }];
}
