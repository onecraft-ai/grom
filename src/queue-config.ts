import { isAbsolute, join } from "node:path";

export interface QueueConfig {
  readonly mode: "shadow";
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
  // The product shares GROM's GitHub App; GROM_QUEUE_* overrides serve the standalone pilot.
  function shared(key: string, sharedKey: string): string {
    return env[key] === undefined ? sharedKey : key;
  }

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

  if (env.GROM_QUEUE_MODE !== "shadow") throw new Error("GROM_QUEUE_MODE must be shadow");
  const appId = requireValue(
    shared("GROM_QUEUE_GITHUB_APP_ID", "GROM_GITHUB_APP_ID"),
    /^[1-9][0-9]*$/u,
  );
  const name = requireValue("GROM_QUEUE_REPO_NAME", /^[\w.-]+$/u);
  if (name === "." || name === "..") throw new Error("Invalid GROM_QUEUE_REPO_NAME");
  const statePath = absolutePath("GROM_HOST_STATE_PATH");
  const webhookDebounceMs = interval("GROM_QUEUE_WEBHOOK_DEBOUNCE_SECONDS", 5);
  const webhookMaxDebounceMs = interval("GROM_QUEUE_WEBHOOK_MAX_DEBOUNCE_SECONDS", 30);
  if (webhookMaxDebounceMs < webhookDebounceMs) {
    throw new Error("GROM_QUEUE_WEBHOOK_MAX_DEBOUNCE_SECONDS must not be below the debounce");
  }
  return {
    mode: "shadow",
    owner: requireValue("GROM_QUEUE_REPO_OWNER", /^[a-z\d][a-z\d-]*$/iu),
    name,
    appId,
    installationId: requireValue(
      shared("GROM_QUEUE_GITHUB_INSTALLATION_ID", "GROM_GITHUB_INSTALLATION_ID"),
      /^[1-9][0-9]*$/u,
    ),
    privateKeyPath: absolutePath(
      shared("GROM_QUEUE_GITHUB_APP_PRIVATE_KEY_PATH", "GROM_GITHUB_APP_PRIVATE_KEY_PATH"),
    ),
    pollIntervalMs: interval("GROM_QUEUE_POLL_INTERVAL_SECONDS", 60),
    reconcileIntervalMs: interval("GROM_QUEUE_RECONCILE_INTERVAL_SECONDS", 600),
    webhookDebounceMs,
    webhookMaxDebounceMs,
    webhookGapMs: interval("GROM_QUEUE_WEBHOOK_GAP_SECONDS", 900),
    statePath,
    mirrorDirectory: absolutePath("GROM_QUEUE_MIRROR_DIR", join(statePath, "queue", "mirrors")),
  };
}
