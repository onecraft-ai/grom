import { posix } from "node:path";
import { digestJson } from "./engines/contract.js";
import type { GitHubInstallationTokenSource } from "./github-app.js";
import { loadHumanReviewDiscussion } from "./github-review-context.js";
import { isDeepStrictEqual } from "node:util";
import {
  assertPublicationAcknowledgementAllowed,
  assertPublicationMutationAllowed,
  type GitHubPublicationTransport,
  type PublicationAuthority,
  PublicationLeaseExpiredError,
  PublicationTransportError,
} from "./publication.js";
import type {
  ClaimedPublicationOutbox,
  PublicationAuthorityObservation,
} from "./storage/repository.js";
import {
  gitObjectIdPattern,
  type PullRequestStackLayer,
  parsePullRequestStack,
  stackLayerTrunk,
} from "./pull-request-stack.js";
import { GROM_VERSION } from "./version.js";

export class GitHubRestError extends Error {
  readonly status: number;
  readonly retryable: boolean;

  constructor(status: number) {
    super(`GitHub API request failed: ${String(status)}`);
    this.name = "GitHubRestError";
    this.status = status;
    this.retryable = status === 408 || status === 429 || status >= 500;
  }
}

export interface GitHubRestApi {
  request(
    method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
    path: string,
    body?: unknown,
  ): Promise<unknown>;
}

export interface GitHubReviewContextApi extends GitHubRestApi {
  requestText(path: string, accept: string, maxBytes: number): Promise<string>;
  requestGraphql(
    query: string,
    variables: Readonly<Record<string, unknown>>,
    repository?: { readonly owner: string; readonly name: string },
  ): Promise<unknown>;
}

class GitHubTextResponseTooLargeError extends Error {
  constructor() {
    super("GitHub text response exceeded its byte limit");
    this.name = "GitHubTextResponseTooLargeError";
  }
}

export class InstallationGitHubRestApi implements GitHubReviewContextApi {
  readonly #tokenProvider: GitHubInstallationTokenSource;
  readonly #fetch: typeof globalThis.fetch;
  readonly #resolveRepositoryId: ((owner: string, name: string) => string | undefined) | undefined;

  constructor(
    tokenProvider: GitHubInstallationTokenSource,
    fetchImplementation: typeof globalThis.fetch = globalThis.fetch,
    options?: {
      readonly resolveRepositoryId?: (owner: string, name: string) => string | undefined;
    },
  ) {
    this.#tokenProvider = tokenProvider;
    this.#fetch = fetchImplementation;
    this.#resolveRepositoryId = options?.resolveRepositoryId;
  }

  #targetRepositoryId(
    path: string,
    body?: unknown,
    repository?: { readonly owner: string; readonly name: string },
  ): string | undefined {
    if (repository !== undefined) {
      return this.#resolveRepositoryId?.(repository.owner, repository.name);
    }
    const repositoryIdMatch = /^\/repositories\/([1-9][0-9]*)(?:\/|\?|$)/.exec(path);
    if (repositoryIdMatch !== null) {
      return repositoryIdMatch[1];
    }
    const repoSlugMatch = /^\/repos\/([^/?#]+)\/([^/?#]+)(?:\/|\?|$)/.exec(path);
    if (repoSlugMatch !== null && this.#resolveRepositoryId !== undefined) {
      try {
        return this.#resolveRepositoryId(
          decodeURIComponent(repoSlugMatch[1] as string),
          decodeURIComponent(repoSlugMatch[2] as string),
        );
      } catch {
        return undefined;
      }
    }
    if (
      path === "/graphql" &&
      this.#resolveRepositoryId !== undefined &&
      body !== null &&
      typeof body === "object" &&
      !Array.isArray(body)
    ) {
      const variables = Reflect.get(body, "variables");
      if (variables !== null && typeof variables === "object" && !Array.isArray(variables)) {
        const owner = Reflect.get(variables, "owner");
        const name = Reflect.get(variables, "name") ?? Reflect.get(variables, "repository");
        if (typeof owner === "string" && typeof name === "string") {
          return this.#resolveRepositoryId(owner, name);
        }
      }
    }
    return undefined;
  }

  async request(
    method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
    path: string,
    body?: unknown,
  ): Promise<unknown> {
    return this.#requestWithRepository(method, path, body);
  }

  async #requestWithRepository(
    method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
    path: string,
    body?: unknown,
    repository?: { readonly owner: string; readonly name: string },
  ): Promise<unknown> {
    if (!path.startsWith("/") || path.startsWith("//")) throw new Error("invalid GitHub API path");
    const { token } = await this.#tokenProvider.getToken(
      this.#targetRepositoryId(path, body, repository),
    );
    const response = await this.#fetch(`https://api.github.com${path}`, {
      method,
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "user-agent": `grom/${GROM_VERSION}`,
        "x-github-api-version": "2022-11-28",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) throw new GitHubRestError(response.status);
    if (response.status === 204) return null;
    try {
      return await response.json();
    } catch (error) {
      throw new Error("GitHub API returned invalid JSON", { cause: error });
    }
  }

  async requestText(path: string, accept: string, maxBytes: number): Promise<string> {
    return (await this.#requestBytes(path, accept, maxBytes)).toString("utf8");
  }

  async #requestBytes(path: string, accept: string, maxBytes: number): Promise<Buffer> {
    if (!path.startsWith("/") || path.startsWith("//")) throw new Error("invalid GitHub API path");
    if (!/^application\/vnd\.github(?:\.[a-z]+|\+json)$/.test(accept)) {
      throw new Error("invalid GitHub text media type");
    }
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
      throw new Error("invalid GitHub text response limit");
    }
    const { token } = await this.#tokenProvider.getToken(this.#targetRepositoryId(path));
    const response = await this.#fetch(`https://api.github.com${path}`, {
      method: "GET",
      headers: {
        accept,
        authorization: `Bearer ${token}`,
        "user-agent": `grom/${GROM_VERSION}`,
        "x-github-api-version": "2022-11-28",
      },
    });
    if (!response.ok) throw new GitHubRestError(response.status);
    const contentLength = response.headers.get("content-length");
    if (contentLength !== null && Number(contentLength) > maxBytes) {
      await response.body?.cancel();
      throw new GitHubTextResponseTooLargeError();
    }
    if (response.body === null) return Buffer.alloc(0);
    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new GitHubTextResponseTooLargeError();
      }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks, total);
  }

  async requestGraphql(
    query: string,
    variables: Readonly<Record<string, unknown>>,
    repository?: { readonly owner: string; readonly name: string },
  ): Promise<unknown> {
    return this.#requestWithRepository("POST", "/graphql", { query, variables }, repository);
  }
}

function object(value: unknown, name: string): Record<string, unknown> {
  if (value === null || Array.isArray(value) || typeof value !== "object") {
    throw new Error(`GitHub ${name} is invalid`);
  }
  return value as Record<string, unknown>;
}

function string(value: unknown, name: string): string {
  if (typeof value !== "string" || value.length === 0) throw new Error(`GitHub ${name} is invalid`);
  return value;
}

function decimal(value: unknown, name: string): string {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  if (typeof value === "string" && /^[1-9][0-9]*$/.test(value)) return value;
  throw new Error(`GitHub ${name} is invalid`);
}

function pathSegment(value: string): string {
  return encodeURIComponent(value);
}

interface RepositoryCoordinates {
  readonly owner: string;
  readonly name: string;
  readonly eligible: boolean;
}

async function repositoryCoordinates(
  api: GitHubRestApi,
  repositoryId: string,
): Promise<RepositoryCoordinates> {
  const repository = object(
    await api.request("GET", `/repositories/${pathSegment(repositoryId)}`),
    "repository",
  );
  if (decimal(repository.id, "repository ID") !== repositoryId) {
    throw new Error("GitHub repository identity changed");
  }
  const owner = object(repository.owner, "repository owner");
  return {
    owner: string(owner.login, "repository owner login"),
    name: string(repository.name, "repository name"),
    eligible: repository.archived !== true && repository.disabled !== true,
  };
}

interface GitHubPublicationAuthorityOptions {
  readonly api: GitHubRestApi;
  readonly policyHash?: string;
  readonly configurationHash?: string;
}

function stackPolicyUnresolved(cause?: unknown): Error & { readonly code: string } {
  return Object.assign(
    new Error("the policy revision of the stacked pull request could not be resolved"),
    { code: "stack_policy_base_unresolved" },
    cause === undefined ? {} : { cause },
  );
}

function fieldsOf(value: unknown): Record<string, unknown> {
  if (value === null || Array.isArray(value) || typeof value !== "object") {
    throw stackPolicyUnresolved();
  }
  return value as Record<string, unknown>;
}

// Only GitHub's deterministic answers (the ref or a common history does not exist, or the
// comparison is refused) prove the policy revision unresolvable. Transient and authority failures
// (408, 429, 5xx, a 403 secondary rate limit, a network error) surface unchanged, exactly as they
// would for an ordinary pull request.
async function stackRequest(api: GitHubRestApi, path: string): Promise<Record<string, unknown>> {
  try {
    return fieldsOf(await api.request("GET", path));
  } catch (error) {
    if (error instanceof GitHubRestError && [404, 409, 422].includes(error.status)) {
      throw stackPolicyUnresolved(error);
    }
    throw error;
  }
}

// The branch below a stacked layer holds unmerged code, so the policy revision is the layer's fork
// point on the trunk: the merge base of the live trunk tip and the head. The SHA inside the stack
// object is a snapshot that may be null, so the trunk tip is read live instead. Stack fields:
// docs.github.com/en/pull-requests/reference/stacked-pull-requests-apis-and-webhooks
async function resolveStackPolicyBaseSha(
  api: GitHubRestApi,
  repositoryPath: string,
  trunkRef: string,
  headSha: string,
): Promise<string> {
  const ref = await stackRequest(
    api,
    `${repositoryPath}/git/ref/heads/${trunkRef.split("/").map(pathSegment).join("/")}`,
  );
  const target = fieldsOf(ref.object);
  const trunkSha = target.sha;
  if (
    ref.ref !== `refs/heads/${trunkRef}` ||
    target.type !== "commit" ||
    typeof trunkSha !== "string" ||
    !gitObjectIdPattern.test(trunkSha)
  ) {
    throw stackPolicyUnresolved();
  }
  const comparison = await stackRequest(
    api,
    `${repositoryPath}/compare/${pathSegment(trunkSha)}...${pathSegment(headSha)}`,
  );
  const policyBaseSha = fieldsOf(comparison.merge_base_commit).sha;
  if (typeof policyBaseSha !== "string" || !gitObjectIdPattern.test(policyBaseSha)) {
    throw stackPolicyUnresolved();
  }
  return policyBaseSha;
}

export interface ObservedGitHubPullRequest {
  readonly repository: { readonly id: string; readonly owner: string; readonly name: string };
  readonly baseRef: string;
  readonly headRef: string;
  readonly admissionEligible: boolean;
  // Present only for a stacked layer whose base branch is not the stack trunk.
  readonly stackLayer?: PullRequestStackLayer;
  readonly observation: PublicationAuthorityObservation & {
    readonly headSha: string;
    readonly mergeBaseSha: string;
    readonly targetRevisionDigest: string;
  };
}

// The revision whose configuration and instructions are authoritative for the review.
export function policyBaseSha(observed: ObservedGitHubPullRequest): string {
  return observed.stackLayer?.policyBaseSha ?? observed.observation.baseSha;
}

export async function observeGitHubPullRequest(
  api: GitHubRestApi,
  input: {
    readonly installationId: string;
    readonly repositoryId: string;
    readonly subjectNumber: number;
    readonly policyHash: string;
    readonly configurationHash: string;
  },
): Promise<ObservedGitHubPullRequest> {
  const coordinates = await repositoryCoordinates(api, input.repositoryId);
  const repositoryPath = `/repos/${pathSegment(coordinates.owner)}/${pathSegment(coordinates.name)}`;
  const pullRequest = object(
    await api.request("GET", `${repositoryPath}/pulls/${pathSegment(String(input.subjectNumber))}`),
    "pull request",
  );
  const number = pullRequest.number;
  if (!Number.isSafeInteger(number) || number !== input.subjectNumber) {
    throw new Error("GitHub pull request identity changed");
  }
  const baseSha = string(object(pullRequest.base, "pull request base").sha, "base SHA");
  const headSha = string(object(pullRequest.head, "pull request head").sha, "head SHA");
  const comparison = object(
    await api.request(
      "GET",
      `${repositoryPath}/compare/${pathSegment(baseSha)}...${pathSegment(headSha)}`,
    ),
    "comparison",
  );
  const mergeBaseSha = string(
    object(comparison.merge_base_commit, "merge-base commit").sha,
    "merge-base SHA",
  );
  const base = object(pullRequest.base, "pull request base");
  const head = object(pullRequest.head, "pull request head");
  const baseRef = string(base.ref, "base ref");
  const stack = parsePullRequestStack(pullRequest);
  const trunkRef = stackLayerTrunk(stack, baseRef);
  const stackLayer: PullRequestStackLayer | undefined =
    stack === null || trunkRef === null
      ? undefined
      : {
          position: stack.position,
          size: stack.size,
          trunkRef,
          policyBaseSha: await resolveStackPolicyBaseSha(api, repositoryPath, trunkRef, headSha),
        };
  // Every staleness fence binds to this digest, so a moved policy revision invalidates a stacked
  // layer's work exactly like a moved base does; ordinary pull requests keep their digest.
  const targetRevisionDigest = digestJson(
    stackLayer === undefined
      ? { baseSha, headSha, mergeBaseSha }
      : { baseSha, headSha, mergeBaseSha, policyBaseSha: stackLayer.policyBaseSha },
  );
  const targetOpen = pullRequest.state === "open";
  return {
    repository: { id: input.repositoryId, owner: coordinates.owner, name: coordinates.name },
    baseRef,
    headRef: string(head.ref, "head ref"),
    ...(stackLayer === undefined ? {} : { stackLayer }),
    admissionEligible: coordinates.eligible && targetOpen && pullRequest.draft === false,
    observation: {
      installationId: input.installationId,
      repositoryId: input.repositoryId,
      subjectNumber: input.subjectNumber,
      baseSha,
      headSha,
      mergeBaseSha,
      policyHash: input.policyHash,
      configurationHash: input.configurationHash,
      targetEligible: coordinates.eligible && targetOpen,
      canDismissOwnReview: false,
      targetRevisionDigest,
    },
  };
}

export class GitHubPublicationAuthority implements PublicationAuthority {
  readonly #api: GitHubRestApi;
  readonly #policyHash: string | undefined;
  readonly #configurationHash: string | undefined;

  constructor(options: GitHubPublicationAuthorityOptions) {
    this.#api = options.api;
    this.#policyHash = options.policyHash;
    this.#configurationHash = options.configurationHash;
  }

  async observe(claim: ClaimedPublicationOutbox): Promise<PublicationAuthorityObservation> {
    const observed = await observeGitHubPullRequest(this.#api, {
      installationId: claim.installationId,
      repositoryId: claim.repositoryId,
      subjectNumber: claim.subjectNumber,
      policyHash: this.#policyHash ?? claim.policyHash,
      configurationHash: this.#configurationHash ?? claim.configurationHash,
    });
    if (claim.payload.reviewDiscussion !== undefined) {
      const entries = claim.payload.reviewDiscussion;
      if (!Array.isArray(entries))
        throw new PublicationTransportError("invalid_review_discussion", false);
      const stored = entries.map((value) => {
        const entry = object(value, "review discussion entry");
        if (typeof entry.locator !== "string") {
          throw new PublicationTransportError("invalid_review_discussion", false);
        }
        return entry;
      });
      const current = new Map(
        (
          await loadHumanReviewDiscussion(
            this.#api,
            observed,
            stored.map(({ locator }) => String(locator)),
          )
        ).map((entry) => [entry.locator, entry]),
      );
      for (const entry of stored) {
        if (!isDeepStrictEqual(entry, current.get(String(entry.locator))))
          return {
            ...this.#fenceTargetRevision(claim, observed.observation),
            discussionFresh: false,
          };
      }
    }
    return this.#fenceTargetRevision(claim, observed.observation);
  }

  #fenceTargetRevision(
    claim: ClaimedPublicationOutbox,
    observation: PublicationAuthorityObservation,
  ): PublicationAuthorityObservation {
    if (
      claim.targetRevisionDigest === null ||
      observation.targetRevisionDigest === claim.targetRevisionDigest
    ) {
      return observation;
    }
    return {
      ...observation,
      policyHash: digestJson({
        policy_hash: observation.policyHash,
        stale_target_revision_digest: observation.targetRevisionDigest,
      }),
    };
  }
}

interface ArtifactMarker {
  readonly version: "github-artifact-marker.v1";
  readonly kind: "review";
  readonly installationId: string;
  readonly repositoryId: string;
  readonly subjectNumber: number;
  readonly headSha: string;
  readonly idempotencyKey: string;
}

interface InlineArtifactMarker {
  readonly version: "github-inline-marker.v1";
  readonly kind: "finding";
  readonly installationId: string;
  readonly repositoryId: string;
  readonly subjectNumber: number;
  readonly headSha: string;
  readonly findingId: string;
  readonly runId?: string;
}

const markerPattern = /<!-- grom:review:v1 ([A-Za-z0-9_-]+) -->/g;
const inlineMarkerPattern = /<!-- grom:finding:v1 ([A-Za-z0-9_-]+) -->/g;

function markerFor(claim: ClaimedPublicationOutbox): string {
  const marker: ArtifactMarker = {
    version: "github-artifact-marker.v1",
    kind: "review",
    installationId: claim.installationId,
    repositoryId: claim.repositoryId,
    subjectNumber: claim.subjectNumber,
    headSha: claim.headSha,
    idempotencyKey: claim.idempotencyKey,
  };
  return `<!-- grom:review:v1 ${Buffer.from(JSON.stringify(marker)).toString("base64url")} -->`;
}

function inlineMarkerFor(claim: ClaimedPublicationOutbox, findingId: string): string {
  const marker: InlineArtifactMarker = {
    version: "github-inline-marker.v1",
    kind: "finding",
    installationId: claim.installationId,
    repositoryId: claim.repositoryId,
    subjectNumber: claim.subjectNumber,
    headSha: claim.headSha,
    findingId,
    runId: claim.runId,
  };
  return `<!-- grom:finding:v1 ${Buffer.from(JSON.stringify(marker)).toString("base64url")} -->`;
}

function parseInlineMarkers(body: string): InlineArtifactMarker[] {
  const markers: InlineArtifactMarker[] = [];
  inlineMarkerPattern.lastIndex = 0;
  for (const match of body.matchAll(inlineMarkerPattern)) {
    try {
      const value = JSON.parse(Buffer.from(match[1] ?? "", "base64url").toString("utf8")) as
        | Partial<InlineArtifactMarker>
        | undefined;
      if (
        value?.version === "github-inline-marker.v1" &&
        value.kind === "finding" &&
        typeof value.installationId === "string" &&
        typeof value.repositoryId === "string" &&
        typeof value.subjectNumber === "number" &&
        typeof value.headSha === "string" &&
        typeof value.findingId === "string"
      ) {
        markers.push(value as InlineArtifactMarker);
      }
    } catch {}
  }
  return markers;
}

function exactInlineScope(marker: InlineArtifactMarker, claim: ClaimedPublicationOutbox): boolean {
  return (
    marker.installationId === claim.installationId &&
    marker.repositoryId === claim.repositoryId &&
    marker.subjectNumber === claim.subjectNumber &&
    marker.headSha === claim.headSha &&
    (marker.runId === undefined || marker.runId === claim.runId)
  );
}

function parseMarkers(body: string): readonly ArtifactMarker[] {
  const markers: ArtifactMarker[] = [];
  for (const match of body.matchAll(markerPattern)) {
    try {
      const value = object(
        JSON.parse(Buffer.from(match[1] ?? "", "base64url").toString("utf8")),
        "review marker",
      );
      if (
        value.version === "github-artifact-marker.v1" &&
        value.kind === "review" &&
        typeof value.installationId === "string" &&
        typeof value.repositoryId === "string" &&
        typeof value.subjectNumber === "number" &&
        typeof value.headSha === "string" &&
        typeof value.idempotencyKey === "string"
      ) {
        markers.push(value as unknown as ArtifactMarker);
      }
    } catch {}
  }
  return markers;
}

function exactScope(marker: ArtifactMarker, claim: ClaimedPublicationOutbox): boolean {
  return (
    marker.installationId === claim.installationId &&
    marker.repositoryId === claim.repositoryId &&
    marker.subjectNumber === claim.subjectNumber &&
    marker.headSha === claim.headSha
  );
}

function validatePayloadIdentity(claim: ClaimedPublicationOutbox): Record<string, unknown> {
  if (digestJson(claim.payload) !== claim.payloadDigest) {
    throw new PublicationTransportError("payload_digest_mismatch", false);
  }
  const identity = object(claim.payload.identity, "publication identity");
  if (
    identity.installationId !== claim.installationId ||
    identity.repositoryId !== claim.repositoryId ||
    identity.pullRequestNumber !== claim.subjectNumber ||
    identity.headSha !== claim.headSha
  ) {
    throw new PublicationTransportError("publication_identity_mismatch", false);
  }
  return identity;
}

interface GitHubInlineComment {
  readonly findingId: string;
  readonly path: string;
  readonly side: "LEFT" | "RIGHT";
  readonly line: number;
  readonly body: string;
}

type GitHubReviewEvent = "COMMENT" | "APPROVE" | "REQUEST_CHANGES";
type GitHubReviewState = "COMMENTED" | "APPROVED" | "CHANGES_REQUESTED";

function isGitHubReviewEvent(value: unknown): value is GitHubReviewEvent {
  return value === "COMMENT" || value === "APPROVE" || value === "REQUEST_CHANGES";
}

function expectedGitHubReviewState(event: GitHubReviewEvent): GitHubReviewState {
  switch (event) {
    case "COMMENT":
      return "COMMENTED";
    case "APPROVE":
      return "APPROVED";
    case "REQUEST_CHANGES":
      return "CHANGES_REQUESTED";
  }
}

interface ValidatedReviewMutation {
  readonly event: GitHubReviewEvent;
  readonly body: string;
  readonly comments: readonly GitHubInlineComment[];
}

function reviewWireComments(comments: readonly GitHubInlineComment[]) {
  return comments.map(({ path, side, line, body }) => ({ path, side, line, body }));
}

const persistedInlineKeys = [
  "body",
  "evidenceIds",
  "findingId",
  "findingLocalId",
  "line",
  "path",
  "side",
] as const;

function validCanonicalRepositoryPath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 4096 &&
    !value.startsWith("/") &&
    value !== "." &&
    posix.normalize(value) === value &&
    !value.split("/").includes("..") &&
    ![...value].some((character) => {
      const code = character.codePointAt(0) ?? 0;
      return code <= 0x1f || code === 0x7f;
    })
  );
}

function validMarkdown(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    ![...value].some((character) => {
      const code = character.codePointAt(0) ?? 0;
      return (
        code <= 0x09 ||
        (code >= 0x0b && code <= 0x1f) ||
        code === 0x7f ||
        (code >= 0x202a && code <= 0x202e) ||
        (code >= 0x2066 && code <= 0x2069)
      );
    })
  );
}

function validCanonicalIds(value: unknown): value is readonly string[] {
  if (
    !Array.isArray(value) ||
    value.some((id) => typeof id !== "string" || id.length < 1 || id.length > 200)
  ) {
    return false;
  }
  const canonical = [...new Set(value as string[])].sort();
  return canonical.length === value.length && canonical.every((id, index) => id === value[index]);
}

function validateReviewMutation(claim: ClaimedPublicationOutbox): ValidatedReviewMutation {
  const review = object(claim.payload.review, "review payload");
  if (
    !isGitHubReviewEvent(claim.reviewEvent) ||
    review.event !== claim.reviewEvent ||
    !validMarkdown(review.body) ||
    !Array.isArray(review.inlineComments)
  ) {
    throw new PublicationTransportError("unsupported_review_mutation", false);
  }
  const comments = review.inlineComments.map((value): GitHubInlineComment => {
    if (value === null || Array.isArray(value) || typeof value !== "object") {
      throw new PublicationTransportError("unsupported_review_mutation", false);
    }
    const comment = value as Record<string, unknown>;
    if (
      Object.keys(comment).sort().join("\0") !== persistedInlineKeys.join("\0") ||
      typeof comment.findingId !== "string" ||
      !/^grom-[0-9a-f]{32}$/.test(comment.findingId) ||
      typeof comment.findingLocalId !== "string" ||
      comment.findingLocalId.length < 1 ||
      comment.findingLocalId.length > 200 ||
      !validCanonicalRepositoryPath(comment.path) ||
      (comment.side !== "LEFT" && comment.side !== "RIGHT") ||
      !Number.isSafeInteger(comment.line) ||
      Number(comment.line) < 1 ||
      !validMarkdown(comment.body) ||
      !validCanonicalIds(comment.evidenceIds)
    ) {
      throw new PublicationTransportError("unsupported_review_mutation", false);
    }
    return {
      findingId: comment.findingId,
      path: comment.path,
      side: comment.side,
      line: Number(comment.line),
      body: `${comment.body}\n\n${inlineMarkerFor(claim, comment.findingId)}`,
    };
  });
  const body = `${review.body}\n\n${markerFor(claim)}`;
  // Do not impose an arbitrary local aggregate wire-size cap (Constitution §10); the persisted
  // outbox draft remains preserved if GitHub's API rejects an oversized payload at transport time.
  return { event: claim.reviewEvent, body, comments };
}

interface LiveGitHubPublicationTransportOptions {
  readonly api: GitHubRestApi;
  readonly appSlug: string;
}

export class LiveGitHubPublicationTransport implements GitHubPublicationTransport {
  readonly #api: GitHubRestApi;
  readonly #appSlug: string;
  readonly #botLogin: string;

  constructor(options: LiveGitHubPublicationTransportOptions) {
    this.#api = options.api;
    this.#appSlug = options.appSlug;
    this.#botLogin = `${options.appSlug}[bot]`;
  }

  async #request(
    method: "GET" | "POST" | "PATCH" | "PUT",
    path: string,
    body?: unknown,
  ): Promise<unknown> {
    try {
      return await this.#api.request(method, path, body);
    } catch (error) {
      if (error instanceof GitHubRestError) {
        throw new PublicationTransportError(`github_http_${String(error.status)}`, error.retryable);
      }
      throw error;
    }
  }

  async #requestAllPages(
    firstPagePath: string,
    readItems: (response: unknown) => readonly unknown[],
  ): Promise<readonly unknown[]> {
    const allItems: unknown[] = [];
    for (let page = 1; ; page += 1) {
      const response = await this.#request(
        "GET",
        page === 1 ? firstPagePath : `${firstPagePath}&page=${String(page)}`,
      );
      const items = readItems(response);
      allItems.push(...items);
      if (items.length < 100) return allItems;
    }
  }

  async #repositoryPath(claim: ClaimedPublicationOutbox): Promise<string> {
    let coordinates: RepositoryCoordinates;
    try {
      coordinates = await repositoryCoordinates(this.#api, claim.repositoryId);
    } catch (error) {
      if (error instanceof GitHubRestError) {
        throw new PublicationTransportError(`github_http_${String(error.status)}`, error.retryable);
      }
      throw error;
    }
    return `/repos/${pathSegment(coordinates.owner)}/${pathSegment(coordinates.name)}`;
  }

  #ownedReview(
    value: unknown,
    claim: ClaimedPublicationOutbox,
    expectedEvent: GitHubReviewEvent | null,
    allowDismissed = false,
  ): ArtifactMarker | null {
    const review = object(value, "review");
    const user = review.user;
    const expectedState = expectedEvent === null ? null : expectedGitHubReviewState(expectedEvent);
    const stateMatches =
      expectedState !== null &&
      (review.state === expectedState || (allowDismissed && review.state === "DISMISSED"));
    if (
      user === null ||
      Array.isArray(user) ||
      typeof user !== "object" ||
      (user as Record<string, unknown>).login !== this.#botLogin ||
      review.commit_id !== claim.headSha ||
      !stateMatches ||
      typeof review.body !== "string"
    ) {
      return null;
    }
    return parseMarkers(review.body).find((marker) => exactScope(marker, claim)) ?? null;
  }

  async #findReview(
    claim: ClaimedPublicationOutbox,
    repositoryPath: string,
  ): Promise<string | null> {
    const reviews = await this.#requestAllPages(
      `${repositoryPath}/pulls/${String(claim.subjectNumber)}/reviews?per_page=100`,
      (response) => {
        if (!Array.isArray(response)) throw new Error("GitHub review list is invalid");
        return response;
      },
    );
    const matches = reviews.filter((review) => {
      const marker = this.#ownedReview(review, claim, claim.reviewEvent, true);
      return marker?.idempotencyKey === claim.idempotencyKey;
    });
    if (matches.length > 1) throw new PublicationTransportError("duplicate_remote_artifact", false);
    return matches.length === 0 ? null : decimal(object(matches[0], "review").id, "review ID");
  }

  async #verifyReviewPredecessor(
    claim: ClaimedPublicationOutbox,
    repositoryPath: string,
  ): Promise<void> {
    if (claim.predecessorRemoteId === null) {
      throw new PublicationTransportError("predecessor_missing", false);
    }
    const review = await this.#request(
      "GET",
      `${repositoryPath}/pulls/${String(claim.subjectNumber)}/reviews/${pathSegment(claim.predecessorRemoteId)}`,
    );
    const expectedEvent = claim.predecessorReviewEvent ?? claim.reviewEvent;
    if (this.#ownedReview(review, claim, expectedEvent, true) === null) {
      throw new PublicationTransportError("predecessor_not_owned", false);
    }
  }

  async #listOwnedInlineComments(
    claim: ClaimedPublicationOutbox,
    repositoryPath: string,
  ): Promise<ReadonlyMap<string, { readonly id: string; readonly body: string }>> {
    const comments = await this.#requestAllPages(
      `${repositoryPath}/pulls/${String(claim.subjectNumber)}/comments?per_page=100`,
      (response) => {
        if (!Array.isArray(response)) throw new Error("GitHub review comment list is invalid");
        return response;
      },
    );
    const byFinding = new Map<string, { readonly id: string; readonly body: string }>();
    for (const value of comments) {
      const comment = object(value, "review comment");
      const user = comment.user;
      if (
        user === null ||
        Array.isArray(user) ||
        typeof user !== "object" ||
        (user as Record<string, unknown>).login !== this.#botLogin ||
        typeof comment.body !== "string"
      ) {
        continue;
      }
      const marker = parseInlineMarkers(comment.body).find((candidate) =>
        exactInlineScope(candidate, claim),
      );
      if (marker === undefined) continue;
      if (byFinding.has(marker.findingId)) {
        throw new PublicationTransportError("duplicate_remote_inline_artifact", false);
      }
      byFinding.set(marker.findingId, {
        id: decimal(comment.id, "review comment ID"),
        body: comment.body,
      });
    }
    return byFinding;
  }

  async #reconcileInlineComments(
    claim: ClaimedPublicationOutbox,
    repositoryPath: string,
    expected: readonly GitHubInlineComment[],
    observe: () => Promise<PublicationAuthorityObservation>,
    leaseIsValid: () => boolean,
  ): Promise<{
    readonly observation: PublicationAuthorityObservation;
    readonly inlineArtifacts: readonly {
      readonly findingId: string;
      readonly remoteCommentId: string;
    }[];
  }> {
    const existing = await this.#listOwnedInlineComments(claim, repositoryPath);
    const expectedIds = new Set(expected.map(({ findingId }) => findingId));
    const artifacts: { findingId: string; remoteCommentId: string }[] = [];
    let lastObservation: PublicationAuthorityObservation | null = null;
    for (const comment of expected) {
      const prior = existing.get(comment.findingId);
      if (prior === undefined) {
        lastObservation = await observe();
        assertPublicationMutationAllowed(claim, lastObservation, leaseIsValid);
        const created = object(
          await this.#request(
            "POST",
            `${repositoryPath}/pulls/${String(claim.subjectNumber)}/comments`,
            {
              commit_id: claim.headSha,
              path: comment.path,
              side: comment.side,
              line: comment.line,
              body: comment.body,
            },
          ),
          "created review comment",
        );
        artifacts.push({
          findingId: comment.findingId,
          remoteCommentId: decimal(created.id, "review comment ID"),
        });
      } else {
        if (prior.body !== comment.body) {
          lastObservation = await observe();
          assertPublicationMutationAllowed(claim, lastObservation, leaseIsValid);
          await this.#request(
            "PATCH",
            `${repositoryPath}/pulls/comments/${pathSegment(prior.id)}`,
            { body: comment.body },
          );
        }
        artifacts.push({ findingId: comment.findingId, remoteCommentId: prior.id });
      }
    }
    for (const [findingId, prior] of existing) {
      if (expectedIds.has(findingId)) continue;
      const marker = inlineMarkerFor(claim, findingId);
      const supersededBody = `~~This comment was superseded by a newer GROM result.~~\n\n${marker}`;
      if (prior.body === supersededBody) continue;
      lastObservation = await observe();
      assertPublicationMutationAllowed(claim, lastObservation, leaseIsValid);
      await this.#request("PATCH", `${repositoryPath}/pulls/comments/${pathSegment(prior.id)}`, {
        body: supersededBody,
      });
    }
    if (lastObservation === null) {
      lastObservation = await observe();
      assertPublicationAcknowledgementAllowed(claim, lastObservation, leaseIsValid);
    }
    return { observation: lastObservation, inlineArtifacts: artifacts };
  }

  #ownedCheck(value: unknown, claim: ClaimedPublicationOutbox): boolean {
    const check = object(value, "check run");
    const app = check.app;
    return (
      app !== null &&
      !Array.isArray(app) &&
      typeof app === "object" &&
      (app as Record<string, unknown>).slug === this.#appSlug &&
      check.name === "grom/review" &&
      check.head_sha === claim.headSha &&
      typeof check.external_id === "string" &&
      check.external_id.startsWith("grom:")
    );
  }

  async #findCheck(
    claim: ClaimedPublicationOutbox,
    repositoryPath: string,
  ): Promise<string | null> {
    const checkRuns = await this.#requestAllPages(
      `${repositoryPath}/commits/${pathSegment(claim.headSha)}/check-runs?check_name=grom%2Freview&filter=all&per_page=100`,
      (value) => {
        const response = object(value, "check-run list");
        if (!Array.isArray(response.check_runs)) {
          throw new Error("GitHub check-run list is invalid");
        }
        return response.check_runs;
      },
    );
    const matches = checkRuns.filter(
      (check) =>
        this.#ownedCheck(check, claim) &&
        object(check, "check run").external_id === claim.idempotencyKey,
    );
    if (matches.length > 1) throw new PublicationTransportError("duplicate_remote_artifact", false);
    return matches.length === 0
      ? null
      : decimal(object(matches[0], "check run").id, "check-run ID");
  }

  async #verifyCheckPredecessor(
    claim: ClaimedPublicationOutbox,
    repositoryPath: string,
  ): Promise<void> {
    if (claim.predecessorRemoteId === null) {
      throw new PublicationTransportError("predecessor_missing", false);
    }
    const check = await this.#request(
      "GET",
      `${repositoryPath}/check-runs/${pathSegment(claim.predecessorRemoteId)}`,
    );
    if (!this.#ownedCheck(check, claim)) {
      throw new PublicationTransportError("predecessor_not_owned", false);
    }
  }

  async #findExisting(
    claim: ClaimedPublicationOutbox,
    repositoryPath: string,
  ): Promise<string | null> {
    return claim.kind === "review"
      ? this.#findReview(claim, repositoryPath)
      : this.#findCheck(claim, repositoryPath);
  }

  async execute(
    claim: ClaimedPublicationOutbox,
    observe: () => Promise<PublicationAuthorityObservation>,
    leaseIsValid: () => boolean,
  ): Promise<{
    readonly remoteArtifactId: string;
    readonly observation: PublicationAuthorityObservation;
    readonly inlineArtifacts?: readonly {
      readonly findingId: string;
      readonly remoteCommentId: string;
    }[];
  }> {
    validatePayloadIdentity(claim);
    const reviewMutation = claim.kind === "review" ? validateReviewMutation(claim) : undefined;
    const repositoryPath = await this.#repositoryPath(claim);
    const existing = await this.#findExisting(claim, repositoryPath);
    if (existing !== null) {
      if (claim.kind === "review" && reviewMutation !== undefined) {
        const reconciled = await this.#reconcileInlineComments(
          claim,
          repositoryPath,
          reviewMutation.comments,
          observe,
          leaseIsValid,
        );
        return { remoteArtifactId: existing, ...reconciled };
      }
      const observation = await observe();
      assertPublicationMutationAllowed(claim, observation, leaseIsValid);
      return { remoteArtifactId: existing, observation };
    }

    if (claim.operation === "create" && claim.predecessorRemoteId !== null) {
      if (claim.kind === "review") {
        await this.#verifyReviewPredecessor(claim, repositoryPath);
      } else {
        await this.#verifyCheckPredecessor(claim, repositoryPath);
      }
    }

    if (claim.kind === "review") {
      if (reviewMutation === undefined) throw new Error("review mutation validation was skipped");
      if (claim.operation === "update") {
        await this.#verifyReviewPredecessor(claim, repositoryPath);
        const observation = await observe();
        assertPublicationMutationAllowed(claim, observation, leaseIsValid);
        const changed = object(
          await this.#request(
            "PUT",
            `${repositoryPath}/pulls/${String(claim.subjectNumber)}/reviews/${pathSegment(claim.predecessorRemoteId ?? "")}`,
            { body: reviewMutation.body },
          ),
          "changed review",
        );
        const reviewId = decimal(changed.id, "review ID");
        const reconciled = await this.#reconcileInlineComments(
          claim,
          repositoryPath,
          reviewMutation.comments,
          observe,
          leaseIsValid,
        );
        return { remoteArtifactId: reviewId, ...reconciled };
      } else if (claim.operation !== "create") {
        throw new PublicationTransportError("unsupported_review_operation", false);
      }
      const observation = await observe();
      assertPublicationMutationAllowed(claim, observation, leaseIsValid);
      const created = object(
        await this.#request(
          "POST",
          `${repositoryPath}/pulls/${String(claim.subjectNumber)}/reviews`,
          {
            commit_id: claim.headSha,
            event: reviewMutation.event,
            body: reviewMutation.body,
            comments: reviewWireComments(reviewMutation.comments),
          },
        ),
        "created review",
      );
      const reviewId = decimal(created.id, "review ID");
      const inlineArtifacts = await this.#listOwnedInlineComments(claim, repositoryPath);
      if (inlineArtifacts.size !== reviewMutation.comments.length) {
        throw new PublicationTransportError("inline_artifact_count_mismatch", false);
      }
      return {
        remoteArtifactId: reviewId,
        observation,
        inlineArtifacts: reviewMutation.comments.map(({ findingId }) => {
          const artifact = inlineArtifacts.get(findingId);
          if (artifact === undefined) {
            throw new PublicationTransportError("inline_artifact_missing", false);
          }
          return { findingId, remoteCommentId: artifact.id };
        }),
      };
    }

    const checkRun = object(claim.payload.checkRun, "check-run payload");
    if (
      checkRun.name !== "grom/review" ||
      typeof checkRun.title !== "string" ||
      typeof checkRun.summary !== "string" ||
      !["success", "neutral", "failure", "action_required"].includes(String(checkRun.conclusion))
    ) {
      throw new PublicationTransportError("unsupported_check_mutation", false);
    }
    const checkBody = {
      name: "grom/review",
      external_id: claim.idempotencyKey,
      status: "completed",
      conclusion: checkRun.conclusion,
      output: { title: checkRun.title, summary: checkRun.summary },
    };
    let method: "POST" | "PATCH";
    let path: string;
    if (claim.operation === "create") {
      method = "POST";
      path = `${repositoryPath}/check-runs`;
    } else if (claim.operation === "update") {
      await this.#verifyCheckPredecessor(claim, repositoryPath);
      method = "PATCH";
      path = `${repositoryPath}/check-runs/${pathSegment(claim.predecessorRemoteId ?? "")}`;
    } else {
      throw new PublicationTransportError("unsupported_check_operation", false);
    }
    const observation = await observe();
    assertPublicationMutationAllowed(claim, observation, leaseIsValid);
    const changed = object(
      await this.#request(
        method,
        path,
        method === "POST" ? { ...checkBody, head_sha: claim.headSha } : checkBody,
      ),
      "changed check run",
    );
    return { remoteArtifactId: decimal(changed.id, "check-run ID"), observation };
  }

  async recover(
    claim: ClaimedPublicationOutbox,
    observe: () => Promise<PublicationAuthorityObservation>,
    leaseIsValid: () => boolean,
  ): Promise<{
    readonly remoteArtifactId: string;
    readonly observation: PublicationAuthorityObservation;
    readonly inlineArtifacts?: readonly {
      readonly findingId: string;
      readonly remoteCommentId: string;
    }[];
  }> {
    validatePayloadIdentity(claim);
    const reviewMutation = claim.kind === "review" ? validateReviewMutation(claim) : undefined;
    const repositoryPath = await this.#repositoryPath(claim);
    const existing = await this.#findExisting(claim, repositoryPath);
    if (existing === null) throw new PublicationTransportError("recovery_miss", false);
    if (claim.kind === "review" && reviewMutation !== undefined) {
      if (claim.recoveryOnly) {
        const existingInline = await this.#listOwnedInlineComments(claim, repositoryPath);
        if (existingInline.size !== reviewMutation.comments.length) {
          throw new PublicationTransportError("recovery_miss", false);
        }
        const inlineArtifacts = reviewMutation.comments.map((comment) => {
          const artifact = existingInline.get(comment.findingId);
          if (artifact === undefined || artifact.body !== comment.body) {
            throw new PublicationTransportError("recovery_miss", false);
          }
          return { findingId: comment.findingId, remoteCommentId: artifact.id };
        });
        const observation = await observe();
        if (!leaseIsValid()) throw new PublicationLeaseExpiredError();
        return { remoteArtifactId: existing, observation, inlineArtifacts };
      }
      const reconciled = await this.#reconcileInlineComments(
        claim,
        repositoryPath,
        reviewMutation.comments,
        observe,
        leaseIsValid,
      );
      return { remoteArtifactId: existing, ...reconciled };
    }
    const observation = await observe();
    if (claim.recoveryOnly) {
      if (!leaseIsValid()) throw new PublicationLeaseExpiredError();
    } else {
      assertPublicationMutationAllowed(claim, observation, leaseIsValid);
    }
    return { remoteArtifactId: existing, observation };
  }
}
