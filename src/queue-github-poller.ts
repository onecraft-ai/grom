import { createHash, type KeyLike } from "node:crypto";
import { GitHubInstallationTokenProvider } from "./github-app.js";
import { GROM_VERSION } from "./version.js";

const origin = "https://api.github.com";
const permissions = {
  metadata: "read",
  contents: "read",
  pull_requests: "read",
  checks: "read",
  statuses: "read",
  actions: "read",
} as const;

export interface QueueGitHubResponse {
  readonly status: number;
  readonly headers: Headers;
  readonly body: unknown;
}

export class QueueGitHubPaused extends Error {
  constructor() {
    super("Queue GitHub requests are paused");
  }
}

export class QueueGitHubFatal extends Error {}

export class QueueTokenRejected extends QueueGitHubFatal {
  constructor() {
    super("GitHub did not grant a verifiable read-only Queue token");
  }
}

interface CachedPage {
  readonly etag: string;
  readonly link: string | null;
  readonly body: unknown;
  readonly seenAtMs: number;
}

function allowedUrl(path: string): URL {
  const url = new URL(path, origin);
  if (
    url.protocol !== "https:" ||
    url.origin !== origin ||
    url.username ||
    url.password ||
    url.hash
  ) {
    throw new Error("Queue GitHub URL is outside the API origin");
  }
  return url;
}

function seconds(value: string | null): number | undefined {
  if (value === null || !/^\d+$/u.test(value)) return undefined;
  const ms = Number(value) * 1000;
  return Number.isSafeInteger(ms) ? ms : undefined;
}

export class QueueGitHubPoller {
  readonly #provider: GitHubInstallationTokenProvider;
  readonly #cache = new Map<string, CachedPage>();
  readonly #now: () => number;
  #tail: Promise<unknown> = Promise.resolve();
  #pauseUntilMs: number;
  #pollIntervalMs = 0;

  constructor(
    private readonly options: {
      readonly appId: string;
      readonly installationId: string;
      readonly privateKey: KeyLike;
      readonly fetch?: typeof globalThis.fetch;
      readonly now?: () => number;
      readonly signal?: AbortSignal;
      readonly pauseUntilMs?: number;
      readonly onPause?: (untilMs: number) => void;
      readonly onResponse?: (status: number) => void;
      readonly onNetworkError?: () => void;
    },
  ) {
    this.#now = options.now ?? Date.now;
    this.#pauseUntilMs = options.pauseUntilMs ?? 0;
    this.#provider = new GitHubInstallationTokenProvider({
      ...options,
      nowMs: this.#now,
      permissions,
      fetch: async (url, init) => {
        const response = await this.#request(url, init);
        if (!response.ok && this.pauseUntilMs > this.#now()) throw new QueueGitHubPaused();
        return response;
      },
    });
  }

  pruneCache(): void {
    // PR heads and page URLs churn while the daemon stays up. Keep recent conditional reads hot.
    const cutoff = this.#now() - 3_600_000;
    for (const [key, page] of this.#cache) if (page.seenAtMs < cutoff) this.#cache.delete(key);
  }

  get pauseUntilMs(): number {
    return this.#pauseUntilMs;
  }

  get pollIntervalMs(): number {
    return this.#pollIntervalMs;
  }

  // X-Poll-Interval applies to the responses that carried it, so each cycle starts fresh
  // instead of latching the largest interval any endpoint has ever returned.
  resetPollInterval(): void {
    this.#pollIntervalMs = 0;
  }

  async #request(url: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    this.options.signal?.throwIfAborted();
    if (this.#now() < this.pauseUntilMs) throw new QueueGitHubPaused();
    const timeout = AbortSignal.timeout(30_000);
    const signal = this.options.signal ? AbortSignal.any([timeout, this.options.signal]) : timeout;
    const response = await (this.options.fetch ?? globalThis.fetch)(url, {
      ...init,
      signal,
      redirect: "error",
    }).catch((error: unknown) => {
      if (!this.options.signal?.aborted) this.options.onNetworkError?.();
      throw error;
    });
    this.options.onResponse?.(response.status);
    const interval = seconds(response.headers.get("x-poll-interval"));
    if (interval !== undefined) this.#pollIntervalMs = Math.max(this.#pollIntervalMs, interval);
    const now = this.#now();
    const primary = response.headers.get("x-ratelimit-remaining") === "0";
    const reset = seconds(response.headers.get("x-ratelimit-reset"));
    const retry = response.headers.get("retry-after");
    const isLimit = response.status === 429 || (response.status === 403 && retry !== null);
    let deadline = primary ? (reset !== undefined && reset > now ? reset : now + 60_000) : 0;
    if (retry !== null) {
      const delay = seconds(retry);
      const date = Date.parse(retry);
      const retryAt = delay !== undefined ? now + delay : date;
      deadline = Math.max(deadline, retryAt > now ? retryAt : now + 60_000);
    } else if (isLimit) {
      deadline = Math.max(deadline, now + 60_000);
    } else if (response.status === 403 && !primary) {
      const body: unknown = await response
        .clone()
        .json()
        .catch(() => null);
      const message =
        body !== null && typeof body === "object" ? Reflect.get(body, "message") : null;
      if (typeof message === "string" && /secondary rate limit|abuse detection/iu.test(message)) {
        deadline = now + 60_000;
      }
    }
    if (deadline > this.#pauseUntilMs) {
      this.#pauseUntilMs = deadline;
      try {
        this.options.onPause?.(deadline);
      } catch {
        throw new QueueGitHubFatal("Could not persist the Queue GitHub pause");
      }
    }
    return response;
  }

  #serial<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#tail.then(operation, operation);
    this.#tail = result;
    return result;
  }

  async #token() {
    const token = await this.#provider.getToken();
    if (
      token.permissions.metadata !== "read" ||
      Object.values(token.permissions).some((level) => level === "write")
    ) {
      throw new QueueTokenRejected();
    }
    return token;
  }

  tokenForMirror(): Promise<string> {
    return this.#serial(async () => (await this.#token()).token);
  }

  get(
    path: string,
    validate: (body: unknown) => unknown = (body) => body,
  ): Promise<QueueGitHubResponse> {
    return this.#serial(async () => {
      const url = allowedUrl(path);
      const token = await this.#token();
      const scope = createHash("sha256")
        .update(JSON.stringify(Object.entries(token.permissions).sort()))
        .digest("hex");
      const key = JSON.stringify([this.options.installationId, scope, "GET", url.href]);
      const cached = this.#cache.get(key);
      const headers = new Headers({
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token.token}`,
        "user-agent": `grom/${GROM_VERSION}`,
        "x-github-api-version": "2022-11-28",
      });
      if (cached) headers.set("if-none-match", cached.etag);
      let response = await this.#request(url, { method: "GET", headers });
      if (response.status === 304 && !cached) {
        response = await this.#request(url, { method: "GET", headers });
      }
      const resultHeaders = new Headers(response.headers);
      if (response.status === 304 && cached) {
        if (!resultHeaders.has("link") && cached.link) resultHeaders.set("link", cached.link);
        this.#cache.set(key, {
          ...cached,
          etag: resultHeaders.get("etag") ?? cached.etag,
          link: resultHeaders.get("link"),
          seenAtMs: this.#now(),
        });
        return { status: 304, headers: resultHeaders, body: structuredClone(cached.body) };
      }
      if (response.status === 200) this.#cache.delete(key);
      const body: unknown = response.ok
        ? await response.json()
        : await response.json().catch(() => null);
      if (response.status === 200) {
        validate(body);
        const etag = response.headers.get("etag");
        if (etag && body !== null && body !== undefined) {
          this.#cache.set(key, {
            etag,
            link: resultHeaders.get("link"),
            body: structuredClone(body),
            seenAtMs: this.#now(),
          });
        }
      }
      return { status: response.status, headers: resultHeaders, body };
    });
  }

  async pages<T>(
    path: string,
    parse: (body: unknown) => T[],
    updatedWindow?: {
      readonly cutoffMs: number;
      readonly number: (item: T) => number;
      readonly updatedAtMs: (item: T) => number;
    },
  ): Promise<{ items: T[]; complete: boolean }> {
    const first = allowedUrl(path);
    first.searchParams.set("per_page", "100");
    const resource = first.pathname.match(/^\/repos\/[^/]+\/[^/]+(\/.+)$/u)?.[1];
    let repositoryPath: string | undefined;
    let url: URL | null = first;
    const visited = new Set<string>();
    const items: T[] = [];
    const seenNumbers = new Set<number>();
    let lastUpdatedAtMs = Infinity;
    while (url !== null) {
      if (visited.has(url.href)) return { items, complete: false };
      visited.add(url.href);
      try {
        const response = await this.get(url.href, parse);
        if (response.status !== 200 && !(response.status === 304 && response.body !== null)) {
          return { items, complete: false };
        }
        const page = parse(response.body);
        items.push(...page);
        if (updatedWindow) {
          for (const item of page) {
            const number = updatedWindow.number(item);
            const updatedAtMs = updatedWindow.updatedAtMs(item);
            if (seenNumbers.has(number) || updatedAtMs > lastUpdatedAtMs) {
              return { items, complete: false };
            }
            seenNumbers.add(number);
            lastUpdatedAtMs = updatedAtMs;
          }
          if (lastUpdatedAtMs < updatedWindow.cutoffMs) return { items, complete: true };
        }
        const link = response.headers.get("link");
        const next = link?.match(/<([^>]+)>\s*;\s*rel="next"/iu)?.[1];
        url = next ? allowedUrl(new URL(next, url).href) : null;
        if (url !== null && url.pathname !== first.pathname) {
          const suffix = url.pathname.match(/^\/repositories\/\d+(\/.+)$/u)?.[1];
          if (
            suffix === undefined ||
            suffix !== resource ||
            (repositoryPath && url.pathname !== repositoryPath)
          ) {
            return { items, complete: false };
          }
          repositoryPath = url.pathname;
        }
      } catch (error) {
        if (error instanceof QueueGitHubFatal || this.options.signal?.aborted) throw error;
        return { items, complete: false };
      }
    }
    // Reconcile accepts an ordered, duplicate-free window through the cutoff or list end.
    // Other reads still lack snapshot isolation across offset pages.
    return { items, complete: updatedWindow !== undefined || visited.size === 1 };
  }
}
