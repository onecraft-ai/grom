import { createHash, type KeyLike } from "node:crypto";
import { GitHubInstallationTokenProvider } from "./github-app.js";
import type { QueueRepository } from "./storage/queue-repository.js";
import { GROM_VERSION } from "./version.js";

const pageSize = 100;
const defaultMaxPages = 100;
// GitHub orders `sort=updated` listings by an index that can lag the returned `updated_at`: a
// closed pull request was observed listed 93 seconds after an older one. A listing is treated as
// unsorted only past this tolerance, and a cutoff ends the crawl only once it is older by as much.
const updatedOrderToleranceMs = 10 * 60_000;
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

function endpointPath(url: RequestInfo | URL): string {
  if (url instanceof URL) return url.pathname;
  if (typeof url === "string") {
    try {
      return new URL(url, origin).pathname;
    } catch {
      return url.split("?")[0] ?? url;
    }
  }
  try {
    return new URL(url.url, origin).pathname;
  } catch {
    return url.url.split("?")[0] ?? url.url;
  }
}

function networkErrorCode(error: unknown, timedOut: boolean): string {
  if (timedOut) return "timeout";
  if (error !== null && typeof error === "object") {
    const code = Reflect.get(error, "code");
    if (typeof code === "string" && code.length > 0) return code;
    const cause = Reflect.get(error, "cause");
    if (cause !== null && typeof cause === "object") {
      const causeCode = Reflect.get(cause, "code");
      if (typeof causeCode === "string" && causeCode.length > 0) return causeCode;
    }
  }
  return "network_error";
}

/** Queue pollers for one installation share a single request slot and pause deadline. */
export class QueueGitHubInstallationGate {
  #tail: Promise<unknown> = Promise.resolve();
  #pauseUntilMs: number;

  constructor(
    readonly installationId: string,
    private readonly repository?: Pick<QueueRepository, "loadGitHubPause" | "recordGitHubPause">,
  ) {
    this.#pauseUntilMs = repository?.loadGitHubPause(installationId) ?? 0;
  }

  get pauseUntilMs(): number {
    return this.#pauseUntilMs;
  }

  pauseUntil(deadline: number): void {
    if (deadline <= this.#pauseUntilMs) return;
    this.#pauseUntilMs = deadline;
    try {
      this.repository?.recordGitHubPause(this.installationId, deadline);
    } catch {
      throw new QueueGitHubFatal("Could not persist the Queue GitHub pause");
    }
  }

  run<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#tail.then(operation, operation);
    this.#tail = result;
    return result;
  }
}

export class QueueGitHubPoller {
  #provider: GitHubInstallationTokenProvider;
  #repositoryId: string | undefined;
  readonly #cache = new Map<string, CachedPage>();
  readonly #now: () => number;
  readonly #gate: QueueGitHubInstallationGate;
  #maxPages: number;
  #pollIntervalMs = 0;

  constructor(
    private readonly options: {
      readonly appId: string;
      readonly initialRepositoryLookup?: string;
      readonly installationId: string;
      readonly privateKey: KeyLike;
      readonly fetch?: typeof globalThis.fetch;
      readonly now?: () => number;
      readonly signal?: AbortSignal;
      readonly installationGate?: QueueGitHubInstallationGate;
      readonly maxPages?: number;
      readonly onResponse?: (status: number, endpoint: string) => void;
      readonly onNetworkError?: (endpoint: string, code: string) => void;
    },
  ) {
    if (
      options.maxPages !== undefined &&
      (!Number.isSafeInteger(options.maxPages) || options.maxPages < 0)
    ) {
      throw new RangeError("Invalid Queue GitHub maxPages");
    }
    this.#maxPages = options.maxPages ?? defaultMaxPages;
    this.#now = options.now ?? Date.now;
    this.#gate =
      options.installationGate ?? new QueueGitHubInstallationGate(options.installationId);
    if (this.#gate.installationId !== options.installationId) {
      throw new Error("Queue request gate belongs to another installation");
    }
    this.#provider = this.#createProvider();
  }

  setMaxPages(maxPages: number): void {
    if (!Number.isSafeInteger(maxPages) || maxPages < 0) {
      throw new RangeError("Invalid Queue GitHub maxPages");
    }
    this.#maxPages = maxPages;
  }

  scopeToRepository(repositoryId: number): void {
    if (this.#repositoryId !== undefined) throw new Error("Queue read token is already scoped");
    if (!Number.isSafeInteger(repositoryId) || repositoryId < 1) {
      throw new Error("Invalid Queue repository ID");
    }
    this.#repositoryId = String(repositoryId);
    this.#provider = this.#createProvider();
    this.#cache.clear();
  }

  #createProvider(): GitHubInstallationTokenProvider {
    const lookup =
      this.#repositoryId === undefined && this.options.initialRepositoryLookup !== undefined;
    const repositoryId = this.#repositoryId ?? this.options.initialRepositoryLookup;
    return new GitHubInstallationTokenProvider({
      ...this.options,
      nowMs: this.#now,
      permissions: lookup ? { metadata: "read" } : permissions,
      ...(repositoryId === undefined ? {} : { repositoryIds: [repositoryId] }),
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
    return this.#gate.pauseUntilMs;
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
    const endpoint = endpointPath(url);
    const response = await (this.options.fetch ?? globalThis.fetch)(url, {
      ...init,
      signal,
      redirect: "error",
    }).catch((error: unknown) => {
      if (!this.options.signal?.aborted) {
        this.options.onNetworkError?.(endpoint, networkErrorCode(error, timeout.aborted));
      }
      throw error;
    });
    this.options.onResponse?.(response.status, endpoint);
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
    this.#gate.pauseUntil(deadline);
    return response;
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
    return this.#gate.run(async () => {
      this.options.signal?.throwIfAborted();
      if (this.#now() < this.pauseUntilMs) throw new QueueGitHubPaused();
      const token = await this.#token();
      if (this.#now() < this.pauseUntilMs) throw new QueueGitHubPaused();
      return token.token;
    });
  }

  get(
    path: string,
    validate: (body: unknown) => unknown = (body) => body,
  ): Promise<QueueGitHubResponse> {
    return this.#gate.run(async () => {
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
    consistency?: {
      readonly number?: (item: T) => number | undefined;
      readonly cutoffMs?: number;
      readonly updatedAtMs?: (item: T) => number;
      readonly totalCount?: (body: unknown) => number | undefined;
    },
  ): Promise<{ items: T[]; complete: boolean }> {
    const first = allowedUrl(path);
    first.searchParams.set("per_page", String(pageSize));
    const resource = first.pathname.match(/^\/repos\/[^/]+\/[^/]+(\/.+)$/u)?.[1];
    const numericPath =
      resource && this.#repositoryId ? `/repositories/${this.#repositoryId}${resource}` : null;
    let url: URL | null = first;
    const visited = new Set<string>();
    const items: T[] = [];
    const seenNumbers = new Set<number>();
    let oldestUpdatedAtMs = Infinity;
    let totalCount: number | undefined;
    const maxPages = this.#maxPages;
    while (url !== null) {
      if ((maxPages > 0 && visited.size >= maxPages) || visited.has(url.href)) {
        return { items, complete: false };
      }
      visited.add(url.href);
      try {
        const response = await this.get(url.href, parse);
        if (response.status !== 200 && !(response.status === 304 && response.body !== null)) {
          return { items, complete: false };
        }
        const page = parse(response.body);
        items.push(...page);
        const total = consistency?.totalCount?.(response.body);
        if (visited.size === 1) totalCount = total;
        if (total !== totalCount || (total !== undefined && items.length > total)) {
          return { items, complete: false };
        }
        for (const item of page) {
          const number = consistency?.number?.(item);
          const updatedAtMs = consistency?.updatedAtMs?.(item);
          if (
            (number !== undefined && seenNumbers.has(number)) ||
            (updatedAtMs !== undefined && updatedAtMs > oldestUpdatedAtMs + updatedOrderToleranceMs)
          ) {
            return { items, complete: false };
          }
          if (number !== undefined) seenNumbers.add(number);
          if (updatedAtMs !== undefined) {
            oldestUpdatedAtMs = Math.min(oldestUpdatedAtMs, updatedAtMs);
          }
        }
        const link = response.headers.get("link");
        const links = new Map<string, URL>();
        for (const entry of link?.split(/,\s*(?=<)/u) ?? []) {
          const match = /^<([^>]+)>\s*;\s*rel="([^"]+)"$/iu.exec(entry.trim());
          if (!match?.[1] || !match[2]) return { items, complete: false };
          const relation = match[2].toLowerCase();
          if (links.has(relation)) return { items, complete: false };
          const destination = allowedUrl(new URL(match[1], url).href);
          if (destination.pathname !== first.pathname && destination.pathname !== numericPath) {
            return { items, complete: false };
          }
          links.set(relation, destination);
        }
        const following: URL | undefined = links.get("next");
        if (following !== undefined) {
          for (const [key, value] of first.searchParams) {
            if (key !== "page" && following.searchParams.get(key) !== value) {
              return { items, complete: false };
            }
          }
          const pageNumber = following.searchParams.get("page");
          if (
            pageNumber !== null &&
            Number(pageNumber) !== Number(url.searchParams.get("page") ?? 1) + 1
          ) {
            return { items, complete: false };
          }
        }
        if (
          consistency?.cutoffMs !== undefined &&
          oldestUpdatedAtMs < consistency.cutoffMs - updatedOrderToleranceMs
        ) {
          return { items, complete: true };
        }
        if (following === undefined) {
          const last = links.get("last");
          const missingNext = last !== undefined && last.search !== url.search;
          const truncated =
            totalCount !== undefined
              ? items.length !== totalCount
              : link === null && page.length >= pageSize;
          return { items, complete: !missingNext && !truncated };
        }
        if (page.length === 0) return { items, complete: false };
        url = following;
      } catch (error) {
        if (error instanceof QueueGitHubFatal || this.options.signal?.aborted) throw error;
        return { items, complete: false };
      }
    }
    return { items, complete: false };
  }
}
