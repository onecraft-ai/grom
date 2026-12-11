import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { digestJson } from "./engines/contract.js";
import {
  GitHubInstallationTokenProvider,
  RepositoryScopedGitHubInstallationTokenProvider,
} from "./github-app.js";
import {
  GitHubPublicationAuthority,
  type GitHubRestApi,
  GitHubRestError,
  InstallationGitHubRestApi,
  LiveGitHubPublicationTransport,
  observeGitHubPullRequest,
} from "./github-publication.js";
import { PublicationTransportError } from "./publication.js";
import { repositoryPermissionDigest } from "./github-repository-permission.js";
import type {
  ClaimedPublicationOutbox,
  PublicationAuthorityObservation,
} from "./storage/repository.js";

const baseSha = "1".repeat(40);
const headSha = "2".repeat(40);
const mergeBaseSha = "3".repeat(40);
const policyHash = `sha256:${"4".repeat(64)}`;
const configurationHash = `sha256:${"5".repeat(64)}`;
const targetRevisionDigest = digestJson({
  baseSha,
  headSha,
  mergeBaseSha,
});
const trunkTipShaFixture = "6".repeat(40);
const stackPolicyBaseShaFixture = "7".repeat(40);

test("discussion publication rechecks immutable actors and comment versions while allowing new replies", async () => {
  const original = {
    id: 999,
    body: "The caller validates this already.",
    submitted_at: "2026-09-06T00:00:00Z",
    user: { id: 30, type: "User" },
  };
  const api = new MemoryGitHubApi();
  api.reviews.push(original);
  const publication = claim("review");
  const payload = {
    ...publication.payload,
    reviewDiscussion: [
      {
        locator: "maintainer/grom#1:review_summary:999",
        actorId: "30",
        body: original.body,
        createdAt: original.submitted_at,
      },
    ],
  };
  const bound = { ...publication, payload, payloadDigest: digestJson(payload) };
  const authority = new GitHubPublicationAuthority({ api, policyHash, configurationHash });
  assert.equal((await authority.observe(bound)).targetEligible, true);
  api.reviews.push({ id: 1000, body: "A later reply is for the next command." });
  assert.equal((await authority.observe(bound)).targetEligible, true);
  const transport = new LiveGitHubPublicationTransport({ api, appSlug: "grom-app" });
  const first = await transport.execute(
    bound,
    () => authority.observe(bound),
    () => true,
  );
  original.body = "I withdraw this argument.";
  assert.equal((await authority.observe(bound)).targetEligible, true);
  assert.equal((await authority.observe(bound)).discussionFresh, false);
  const mutations = api.calls.filter(({ method }) => method !== "GET").length;
  const acknowledged = await transport.execute(
    bound,
    () => authority.observe(bound),
    () => true,
  );
  assert.equal(acknowledged.remoteArtifactId, first.remoteArtifactId);
  assert.equal(acknowledged.observation.discussionFresh, false);
  assert.equal(api.calls.filter(({ method }) => method !== "GET").length, mutations);
  api.reviews.splice(
    api.reviews.findIndex(({ id }) => String(id) === first.remoteArtifactId),
    1,
  );
  await assert.rejects(
    transport.execute(
      bound,
      () => authority.observe(bound),
      () => true,
    ),
    { message: "transport_precondition_failed" },
  );
  assert.equal(api.calls.filter(({ method }) => method !== "GET").length, mutations);
});

test("publication freshness covers linked admin decisions and current permission", async () => {
  const api = new MemoryGitHubApi();
  const decision = {
    id: 7001,
    body: "This task no longer includes the rejected alternative.",
    created_at: "2026-09-06T00:00:00Z",
    author_association: "OWNER",
    user: { id: 30, login: "owner", type: "User" },
  };
  api.issueComments.set(7, [decision]);
  api.permissions.set("owner", { id: 30, permission: "admin" });
  const permissionDigest = repositoryPermissionDigest({
    repository: { id: "200000001", owner: "maintainer", name: "grom" },
    actor: { id: "30", login: "owner" },
    permission: "admin",
  });
  const publication = claim("review");
  const payload = {
    ...publication.payload,
    reviewDiscussion: [
      {
        locator: "maintainer/grom#7:linked_issue_comment:7001",
        actorId: "30",
        createdAt: decision.created_at,
        body: decision.body,
        authoritySourceDigest: permissionDigest,
      },
    ],
  };
  const bound = { ...publication, payload, payloadDigest: digestJson(payload) };
  const authority = new GitHubPublicationAuthority({ api, policyHash, configurationHash });

  assert.notEqual((await authority.observe(bound)).discussionFresh, false);
  api.permissions.set("owner", { id: 30, permission: "maintain" });
  assert.equal((await authority.observe(bound)).discussionFresh, false);
  api.permissions.set("owner", { id: 30, permission: "admin" });
  api.issueComments.set(7, []);
  assert.equal((await authority.observe(bound)).discussionFresh, false);
});

function pageItems<T>(items: readonly T[], path: string): T[] {
  const pageValue = /[?&]page=(\d+)/u.exec(path)?.[1];
  const page = pageValue === undefined ? 1 : Number(pageValue);
  const start = (page - 1) * 100;
  return structuredClone(items.slice(start, start + 100));
}

class MemoryGitHubApi implements GitHubRestApi {
  readonly calls: Array<{ method: string; path: string; body: unknown }> = [];
  readonly reviews: Record<string, unknown>[] = [];
  readonly reviewComments: Record<string, unknown>[] = [];
  readonly checkRuns: Record<string, unknown>[] = [];
  readonly issueComments = new Map<number, Record<string, unknown>[]>();
  readonly permissions = new Map<string, { readonly id: number; readonly permission: string }>();
  nextReviewId = 501;
  nextCheckId = 601;
  nextCommentId = 701;
  state = "open";
  draft = false;
  baseRef = "main";
  stack: unknown;
  trunkTipSha = trunkTipShaFixture;
  stackPolicyBaseSha: string | undefined = stackPolicyBaseShaFixture;
  trunkRefFailure: Error | undefined;
  trunkRefBody: unknown;
  stackCompareFailure: Error | undefined;

  async request(
    method: "GET" | "POST" | "PATCH" | "PUT",
    path: string,
    body?: unknown,
  ): Promise<unknown> {
    this.calls.push({ method, path, body });
    if (method === "GET" && path === "/repositories/200000001") {
      return { id: 200000001, name: "grom", owner: { login: "maintainer" } };
    }
    const permission = /^\/repos\/maintainer\/grom\/collaborators\/([^/]+)\/permission$/u.exec(
      path,
    );
    if (method === "GET" && permission?.[1] !== undefined) {
      const login = decodeURIComponent(permission[1]);
      const value = this.permissions.get(login);
      return {
        permission: value?.permission ?? "read",
        user: { id: value?.id ?? 1, login },
      };
    }
    const issueComments =
      /^\/repos\/maintainer\/grom\/issues\/([1-9][0-9]*)\/comments\?per_page=100&page=(\d+)$/u.exec(
        path,
      );
    if (method === "GET" && issueComments?.[1] !== undefined) {
      return pageItems(this.issueComments.get(Number(issueComments[1])) ?? [], path);
    }
    if (method === "GET" && path === "/repos/maintainer/grom/issues/1/comments?per_page=100&page=1")
      return [];
    if (method === "GET" && path === "/repos/maintainer/grom/pulls/1") {
      return {
        number: 1,
        state: this.state,
        draft: this.draft,
        base: { sha: baseSha, ref: this.baseRef },
        head: { sha: headSha, ref: "review-v2" },
        ...(this.stack === undefined ? {} : { stack: structuredClone(this.stack) }),
      };
    }
    if (method === "GET" && path === `/repos/maintainer/grom/compare/${baseSha}...${headSha}`) {
      return { merge_base_commit: { sha: mergeBaseSha } };
    }
    if (method === "GET" && path === "/repos/maintainer/grom/git/ref/heads/main") {
      if (this.trunkRefFailure !== undefined) throw this.trunkRefFailure;
      return (
        this.trunkRefBody ?? {
          ref: "refs/heads/main",
          object: { type: "commit", sha: this.trunkTipSha },
        }
      );
    }
    if (
      method === "GET" &&
      path === `/repos/maintainer/grom/compare/${this.trunkTipSha}...${headSha}`
    ) {
      if (this.stackCompareFailure !== undefined) throw this.stackCompareFailure;
      if (this.stackPolicyBaseSha === undefined) throw new GitHubRestError(404);
      return { merge_base_commit: { sha: this.stackPolicyBaseSha } };
    }
    if (method === "GET" && path.startsWith("/repos/maintainer/grom/git/ref/heads/")) {
      throw new GitHubRestError(404);
    }
    if (
      method === "GET" &&
      /^\/repos\/maintainer\/grom\/pulls\/1\/reviews\?per_page=100(?:&page=\d+)?$/u.test(path)
    ) {
      return pageItems(this.reviews, path);
    }
    const reviewMatch = /^\/repos\/maintainer\/grom\/pulls\/1\/reviews\/(\d+)$/.exec(path);
    if (method === "GET" && reviewMatch !== null) {
      const review = this.reviews.find(({ id }) => String(id) === reviewMatch[1]);
      if (review === undefined) throw new Error("review fixture not found");
      return structuredClone(review);
    }
    if (
      method === "GET" &&
      /^\/repos\/maintainer\/grom\/pulls\/1\/comments\?per_page=100(?:&page=\d+)?$/u.test(path)
    ) {
      return pageItems(this.reviewComments, path);
    }
    if (method === "POST" && path === "/repos/maintainer/grom/pulls/1/reviews") {
      const input = body as {
        commit_id: string;
        event?: string;
        body: string;
        comments?: readonly unknown[];
      };
      const state =
        input.event === "APPROVE"
          ? "APPROVED"
          : input.event === "REQUEST_CHANGES"
            ? "CHANGES_REQUESTED"
            : "COMMENTED";
      const review = {
        id: this.nextReviewId,
        commit_id: input.commit_id,
        body: input.body,
        comments: structuredClone(input.comments ?? []),
        state,
        user: { login: "grom-app[bot]" },
      };
      this.nextReviewId += 1;
      this.reviews.push(review);
      for (const comment of input.comments ?? []) {
        this.reviewComments.push({
          ...(structuredClone(comment) as Record<string, unknown>),
          id: this.nextCommentId,
          pull_request_review_id: review.id,
          user: { login: "grom-app[bot]" },
        });
        this.nextCommentId += 1;
      }
      return structuredClone(review);
    }
    if (method === "PUT" && reviewMatch !== null) {
      const index = this.reviews.findIndex(({ id }) => String(id) === reviewMatch[1]);
      if (index < 0) throw new Error("review fixture not found");
      const changed = { ...this.reviews[index], ...(body as Record<string, unknown>) };
      this.reviews[index] = changed;
      return structuredClone(changed);
    }
    if (method === "POST" && path === "/repos/maintainer/grom/pulls/1/comments") {
      const comment = {
        ...(structuredClone(body) as Record<string, unknown>),
        id: this.nextCommentId,
        pull_request_review_id: 501,
        user: { login: "grom-app[bot]" },
      };
      this.nextCommentId += 1;
      this.reviewComments.push(comment);
      return structuredClone(comment);
    }
    const commentMatch = /^\/repos\/maintainer\/grom\/pulls\/comments\/(\d+)$/.exec(path);
    if (method === "PATCH" && commentMatch !== null) {
      const index = this.reviewComments.findIndex(({ id }) => String(id) === commentMatch[1]);
      if (index < 0) throw new Error("review comment fixture not found");
      const changed = { ...this.reviewComments[index], ...(body as Record<string, unknown>) };
      this.reviewComments[index] = changed;
      return structuredClone(changed);
    }
    if (
      method === "GET" &&
      new RegExp(
        `^/repos/maintainer/grom/commits/${headSha}/check-runs\\?check_name=grom%2Freview&filter=all&per_page=100(?:&page=\\d+)?$`,
        "u",
      ).test(path)
    ) {
      return { check_runs: pageItems(this.checkRuns, path) };
    }
    const checkMatch = /^\/repos\/maintainer\/grom\/check-runs\/(\d+)$/.exec(path);
    if (method === "GET" && checkMatch !== null) {
      const check = this.checkRuns.find(({ id }) => String(id) === checkMatch[1]);
      if (check === undefined) throw new Error("check fixture not found");
      return structuredClone(check);
    }
    if (method === "POST" && path === "/repos/maintainer/grom/check-runs") {
      const input = body as Record<string, unknown>;
      const check = {
        ...structuredClone(input),
        id: this.nextCheckId,
        app: { slug: "grom-app" },
      };
      this.nextCheckId += 1;
      this.checkRuns.push(check);
      return structuredClone(check);
    }
    if (method === "PATCH" && checkMatch !== null) {
      const index = this.checkRuns.findIndex(({ id }) => String(id) === checkMatch[1]);
      if (index < 0) throw new Error("check fixture not found");
      const changed = { ...this.checkRuns[index], ...(body as Record<string, unknown>) };
      this.checkRuns[index] = changed;
      return structuredClone(changed);
    }
    throw new Error(`unexpected GitHub request: ${method} ${path}`);
  }
}

function claim(
  kind: "review" | "check_run",
  options: {
    readonly operation?: ClaimedPublicationOutbox["operation"];
    readonly predecessorRemoteId?: string | null;
    readonly predecessorReviewEvent?: ClaimedPublicationOutbox["predecessorReviewEvent"];
    readonly idempotencyKey?: string;
    readonly reviewEvent?: ClaimedPublicationOutbox["reviewEvent"];
    readonly body?: string;
    readonly inlineComments?: readonly unknown[];
  } = {},
): ClaimedPublicationOutbox {
  const idempotencyKey = options.idempotencyKey ?? `grom:run-1:${kind}:fixture`;
  const identity = {
    installationId: "100000001",
    repositoryId: "200000001",
    pullRequestNumber: 1,
    runId: "run-1",
    headSha,
    policyHash,
    configurationHash,
  };
  const payload =
    kind === "review"
      ? {
          version: "review-publication-plan.v1",
          identity,
          verdict: "NO_BLOCKERS",
          reasonCodes: ["verified_no_blockers"],
          review: {
            event: options.reviewEvent ?? "COMMENT",
            body: options.body ?? "# GROM review\n\nFixture result",
            inlineComments: options.inlineComments ?? [],
          },
        }
      : {
          version: "review-publication-plan.v1",
          identity,
          verdict: "NO_BLOCKERS",
          reasonCodes: ["verified_no_blockers"],
          checkRun: {
            name: "grom/review",
            conclusion: "success",
            title: "GROM review: NO_BLOCKERS",
            summary: "Fixture result",
          },
        };
  return {
    outboxId: `${idempotencyKey}:outbox`,
    leaseToken: "lease-token",
    leaseExpiresAtMs: 10_000,
    publicationId: `${idempotencyKey}:publication`,
    runId: "run-1",
    kind,
    reviewEvent: kind === "review" ? (options.reviewEvent ?? "COMMENT") : null,
    operation: options.operation ?? "create",
    installationId: "100000001",
    repositoryId: "200000001",
    subjectNumber: 1,
    baseSha,
    headSha,
    mergeBaseSha,
    policyHash,
    configurationHash,
    targetRevisionDigest: null,
    payload,
    payloadDigest: digestJson(payload),
    idempotencyKey,
    predecessorRemoteId: options.predecessorRemoteId ?? null,
    predecessorReviewEvent: options.predecessorReviewEvent ?? null,
    activeSibling: null,
    attemptCount: 1,
    authorityFailureCount: 0,
    recoveryOnly: false,
    maxAttempts: 3,
    maxRetryBackoffMs: 1_000,
  };
}

function observation(
  overrides: Partial<PublicationAuthorityObservation> = {},
): PublicationAuthorityObservation {
  return {
    installationId: "100000001",
    repositoryId: "200000001",
    subjectNumber: 1,
    baseSha,
    headSha,
    mergeBaseSha,
    policyHash,
    configurationHash,
    targetEligible: true,
    canDismissOwnReview: false,
    targetRevisionDigest,
    ...overrides,
  };
}

function historicalReviewComment(index: number): Record<string, unknown> {
  const user = index % 2 === 0 ? "grom-app[bot]" : "human";
  const marker = Buffer.from(
    JSON.stringify({
      version: "github-inline-marker.v1",
      kind: "finding",
      installationId: "100000001",
      repositoryId: "200000001",
      subjectNumber: 1,
      headSha,
      findingId: `grom-${index.toString(16).padStart(32, "0")}`,
      runId: `historical-run-${String(index)}`,
    }),
  ).toString("base64url");
  return {
    id: 10_000 + index,
    body:
      user === "human"
        ? "human comment"
        : `historical finding\n\n<!-- grom:finding:v1 ${marker} -->`,
    user: { login: user },
  };
}

function inlineComment(index = 1) {
  return {
    findingLocalId: `candidate-${String(index)}`,
    findingId: `grom-${index.toString(16).padStart(32, "0")}`,
    path: "src/example.ts",
    side: "RIGHT" as const,
    line: 42,
    body: "Actionable finding",
    evidenceIds: [],
  };
}

test("installation REST client uses a cached installation token without exposing App credentials", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const provider = new GitHubInstallationTokenProvider({
    appId: "4000001",
    installationId: "100000001",
    privateKey,
    fetch: async () =>
      new Response(
        JSON.stringify({
          token: "installation-token",
          expires_at: new Date(Date.now() + 60 * 60_000).toISOString(),
        }),
        { status: 201 },
      ),
  });
  let authorization = "";
  const api = new InstallationGitHubRestApi(provider, async (input, init) => {
    authorization = new Headers(init?.headers).get("authorization") ?? "";
    assert.equal(String(input), "https://api.github.com/repositories/200000001");
    return new Response(JSON.stringify({ id: 200000001 }), { status: 200 });
  });
  assert.deepEqual(await api.request("GET", "/repositories/200000001"), { id: 200000001 });
  assert.equal(authorization, "Bearer installation-token");
});

test("installation REST client selects per-repository scoped tokens across REST and GraphQL", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const repositoryIds = Array.from({ length: 505 }, (_, i) => String(200000001 + i));
  const mintedIds: number[][] = [];
  const provider = new RepositoryScopedGitHubInstallationTokenProvider({
    appId: "4000001",
    installationId: "100000001",
    privateKey,
    repositoryIds,
    fetch: async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { repository_ids: number[] };
      mintedIds.push(body.repository_ids);
      return new Response(
        JSON.stringify({
          token: `token-${String(body.repository_ids[0])}`,
          expires_at: new Date(Date.now() + 60 * 60_000).toISOString(),
        }),
        { status: 201 },
      );
    },
  });
  const seenAuths: string[] = [];
  const api = new InstallationGitHubRestApi(
    provider,
    async (_input, init) => {
      seenAuths.push(new Headers(init?.headers).get("authorization") ?? "");
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
    {
      resolveRepositoryId: (owner, name) =>
        owner === "acme" && name === "repo-504" ? "200000505" : undefined,
    },
  );
  await api.request("GET", "/repositories/200000502");
  await api.request("GET", "/repos/acme/repo-504/pulls/1");
  await api.requestGraphql("query { viewer { login } }", { owner: "acme", name: "repo-504" });
  await api.requestGraphql(
    "mutation { resolveReviewThread { thread { id } } }",
    { threadId: "t1" },
    { owner: "acme", name: "repo-504" },
  );
  assert.deepEqual(mintedIds, [[200000502], [200000505]]);
  assert.deepEqual(seenAuths, [
    "Bearer token-200000502",
    "Bearer token-200000505",
    "Bearer token-200000505",
    "Bearer token-200000505",
  ]);
});

test("live authority observes exact repository, PR head, base, and merge-base", async () => {
  const api = new MemoryGitHubApi();
  const authority = new GitHubPublicationAuthority({ api, policyHash, configurationHash });
  assert.deepEqual(await authority.observe(claim("review")), observation());
  assert.deepEqual(
    api.calls.map(({ method, path }) => `${method} ${path}`),
    [
      "GET /repositories/200000001",
      "GET /repos/maintainer/grom/pulls/1",
      `GET /repos/maintainer/grom/compare/${baseSha}...${headSha}`,
    ],
  );
});

test("live authority keeps the same Git revision eligible after a draft transition", async () => {
  const api = new MemoryGitHubApi();
  api.draft = true;
  const authority = new GitHubPublicationAuthority({ api, policyHash, configurationHash });
  const observed = await authority.observe(claim("review"));
  assert.equal(observed.targetEligible, true);
  assert.equal(observed.targetRevisionDigest, targetRevisionDigest);
});

test("live authority fences a closed pull request", async () => {
  const api = new MemoryGitHubApi();
  api.state = "closed";
  const authority = new GitHubPublicationAuthority({ api, policyHash, configurationHash });
  assert.equal((await authority.observe(claim("review"))).targetEligible, false);
});

test("live authority binds publication only to the observed Git revision", async () => {
  const api = new MemoryGitHubApi();
  const authority = new GitHubPublicationAuthority({
    api,
    policyHash,
    configurationHash,
  });
  assert.equal(
    (await authority.observe(claim("review"))).targetRevisionDigest,
    targetRevisionDigest,
  );
});

test("target revision drift is represented as a durable stale-policy observation", async () => {
  const authority = new GitHubPublicationAuthority({
    api: new MemoryGitHubApi(),
    policyHash,
    configurationHash,
  });
  const result = await authority.observe({
    ...claim("review"),
    targetRevisionDigest: digestJson({ stale: true }),
  });
  assert.equal(result.targetRevisionDigest, targetRevisionDigest);
  assert.notEqual(result.policyHash, policyHash);
});

test("the bottom pull request of a stack observes exactly like an ordinary pull request", async () => {
  const input = {
    installationId: "100000001",
    repositoryId: "200000001",
    subjectNumber: 1,
    policyHash,
    configurationHash,
  };
  const ordinaryApi = new MemoryGitHubApi();
  const ordinary = await observeGitHubPullRequest(ordinaryApi, input);
  const bottomApi = new MemoryGitHubApi();
  bottomApi.stack = { number: 4, position: 1, size: 3, base: { ref: "main", sha: null } };
  const bottom = await observeGitHubPullRequest(bottomApi, input);
  assert.deepEqual(bottom, ordinary);
  assert.equal("stackLayer" in bottom, false);
  assert.equal(bottom.observation.targetRevisionDigest, targetRevisionDigest);
  assert.deepEqual(
    bottomApi.calls.map(({ path }) => path),
    ordinaryApi.calls.map(({ path }) => path),
  );
});

test("a stacked layer takes its policy revision from the live trunk merge base", async () => {
  const input = {
    installationId: "100000001",
    repositoryId: "200000001",
    subjectNumber: 1,
    policyHash,
    configurationHash,
  };
  const api = new MemoryGitHubApi();
  api.baseRef = "layer-1";
  api.stack = { number: 4, position: 2, size: 3, base: { ref: "main", sha: "8".repeat(40) } };
  const observed = await observeGitHubPullRequest(api, input);
  assert.deepEqual(observed.stackLayer, {
    position: 2,
    size: 3,
    trunkRef: "main",
    policyBaseSha: stackPolicyBaseShaFixture,
  });
  // The diff identity stays the layer's own base, head, and merge base.
  assert.equal(observed.observation.baseSha, baseSha);
  assert.equal(observed.observation.mergeBaseSha, mergeBaseSha);
  assert.equal(
    observed.observation.targetRevisionDigest,
    digestJson({ baseSha, headSha, mergeBaseSha, policyBaseSha: stackPolicyBaseShaFixture }),
  );
  // The SHA inside the stack object is never the policy source: the trunk tip is read live.
  assert.deepEqual(
    api.calls.map(({ path }) => path),
    [
      "/repositories/200000001",
      "/repos/maintainer/grom/pulls/1",
      `/repos/maintainer/grom/compare/${baseSha}...${headSha}`,
      "/repos/maintainer/grom/git/ref/heads/main",
      `/repos/maintainer/grom/compare/${trunkTipShaFixture}...${headSha}`,
    ],
  );

  // A trunk advance that moves the policy merge base fences a publication planned before it.
  const moved = new MemoryGitHubApi();
  moved.baseRef = "layer-1";
  moved.stack = api.stack;
  moved.stackPolicyBaseSha = "9".repeat(40);
  const authority = new GitHubPublicationAuthority({ api: moved, policyHash, configurationHash });
  const fenced = await authority.observe({
    ...claim("review"),
    targetRevisionDigest: observed.observation.targetRevisionDigest,
  });
  assert.notEqual(fenced.policyHash, policyHash);
  const unchanged = await new GitHubPublicationAuthority({
    api,
    policyHash,
    configurationHash,
  }).observe({
    ...claim("review"),
    targetRevisionDigest: observed.observation.targetRevisionDigest,
  });
  assert.equal(unchanged.policyHash, policyHash);
});

test("a stacked layer whose trunk merge base cannot be resolved fails closed", async () => {
  const input = {
    installationId: "100000001",
    repositoryId: "200000001",
    subjectNumber: 1,
    policyHash,
    configurationHash,
  };
  const withoutMergeBase = new MemoryGitHubApi();
  withoutMergeBase.baseRef = "layer-1";
  withoutMergeBase.stack = { number: 4, position: 2, size: 3, base: { ref: "main", sha: null } };
  withoutMergeBase.stackPolicyBaseSha = undefined;
  await assert.rejects(observeGitHubPullRequest(withoutMergeBase, input), {
    code: "stack_policy_base_unresolved",
  });
  const missingTrunk = new MemoryGitHubApi();
  missingTrunk.baseRef = "layer-1";
  missingTrunk.stack = { number: 4, position: 2, size: 3, base: { ref: "gone", sha: null } };
  await assert.rejects(observeGitHubPullRequest(missingTrunk, input), {
    code: "stack_policy_base_unresolved",
  });
});

function stackedLayerApi(): MemoryGitHubApi {
  const api = new MemoryGitHubApi();
  api.baseRef = "layer-1";
  api.stack = { number: 4, position: 2, size: 3, base: { ref: "main", sha: null } };
  return api;
}

test("deterministic GitHub answers prove a stacked policy revision unresolvable", async () => {
  const input = {
    installationId: "100000001",
    repositoryId: "200000001",
    subjectNumber: 1,
    policyHash,
    configurationHash,
  };
  for (const status of [404, 409, 422]) {
    const compare = stackedLayerApi();
    compare.stackCompareFailure = new GitHubRestError(status);
    await assert.rejects(observeGitHubPullRequest(compare, input), (error: unknown) => {
      assert.equal((error as { code?: unknown }).code, "stack_policy_base_unresolved");
      assert.equal(((error as { cause?: unknown }).cause as GitHubRestError).status, status);
      return true;
    });
  }
  for (const body of [
    { ref: "refs/heads/main-old", object: { type: "commit", sha: trunkTipShaFixture } },
    { ref: "refs/heads/main", object: { type: "tag", sha: trunkTipShaFixture } },
    { ref: "refs/heads/main", object: { type: "commit", sha: "not-a-sha" } },
    { ref: "refs/heads/main" },
    [],
  ]) {
    const malformed = stackedLayerApi();
    malformed.trunkRefBody = body;
    await assert.rejects(observeGitHubPullRequest(malformed, input), {
      code: "stack_policy_base_unresolved",
    });
  }
  const noMergeBase = stackedLayerApi();
  noMergeBase.stackPolicyBaseSha = "not-a-sha";
  await assert.rejects(observeGitHubPullRequest(noMergeBase, input), {
    code: "stack_policy_base_unresolved",
  });
});

test("transient GitHub failures while resolving a stacked policy revision keep their status", async () => {
  const input = {
    installationId: "100000001",
    repositoryId: "200000001",
    subjectNumber: 1,
    policyHash,
    configurationHash,
  };
  // 403 is how a secondary rate limit arrives; it is not proof that the revision is missing.
  for (const status of [408, 429, 500, 502, 503, 403]) {
    for (const stage of ["trunk_ref", "compare"] as const) {
      const api = stackedLayerApi();
      const failure = new GitHubRestError(status);
      if (stage === "trunk_ref") api.trunkRefFailure = failure;
      else api.stackCompareFailure = failure;
      await assert.rejects(observeGitHubPullRequest(api, input), (error: unknown) => {
        assert.equal(error, failure);
        return true;
      });
    }
  }
  const network = stackedLayerApi();
  const offline = new TypeError("fetch failed");
  network.trunkRefFailure = offline;
  await assert.rejects(observeGitHubPullRequest(network, input), (error: unknown) => {
    assert.equal(error, offline);
    return true;
  });
});

test("recorded GitHub stack responses drive the observation", async () => {
  const input = {
    installationId: "100000001",
    repositoryId: "200000001",
    subjectNumber: 1,
    policyHash,
    configurationHash,
  };
  // Live REST bodies from 2026-12-11; see fixtures/github-pull-request-stack.
  const recorded = (name: string) =>
    JSON.parse(
      readFileSync(join("fixtures", "github-pull-request-stack", `${name}.json`), "utf8"),
    ) as { base: { ref: string }; stack: unknown };
  for (const [name, expected] of [
    ["rest-layer-2-of-2", { position: 2, size: 2 }],
    ["rest-open-layer-2-of-3", { position: 2, size: 3 }],
  ] as const) {
    const pullRequest = recorded(name);
    const api = new MemoryGitHubApi();
    api.baseRef = pullRequest.base.ref;
    api.stack = pullRequest.stack;
    const observed = await observeGitHubPullRequest(api, input);
    assert.deepEqual(observed.stackLayer, {
      ...expected,
      trunkRef: "main",
      policyBaseSha: stackPolicyBaseShaFixture,
    });
  }
  const bottom = recorded("rest-bottom-1-of-2");
  const bottomApi = new MemoryGitHubApi();
  bottomApi.baseRef = bottom.base.ref;
  bottomApi.stack = bottom.stack;
  assert.deepEqual(
    await observeGitHubPullRequest(bottomApi, input),
    await observeGitHubPullRequest(new MemoryGitHubApi(), input),
  );
});

test("same-head result creates a new submitted COMMENT Review instead of updating the old body", async () => {
  const api = new MemoryGitHubApi();
  const transport = new LiveGitHubPublicationTransport({ api, appSlug: "grom-app" });
  const first = claim("review");
  const created = await transport.execute(
    first,
    async () => observation(),
    () => true,
  );
  assert.equal(created.remoteArtifactId, "501");
  assert.equal(api.reviews.length, 1);
  assert.match(String(api.reviews[0]?.body), /<!-- grom:review:v1 [A-Za-z0-9_-]+ -->/);

  const recovered = await transport.recover(
    first,
    async () => observation(),
    () => true,
  );
  assert.equal(recovered.remoteArtifactId, "501");
  assert.equal(api.reviews.length, 1);

  const replacement = claim("review", {
    operation: "create",
    predecessorRemoteId: "501",
    idempotencyKey: "grom:run-2:review:fixture",
    body: "# GROM review\n\nReplacement",
  });
  const updated = await transport.execute(
    replacement,
    async () => observation(),
    () => true,
  );
  assert.equal(updated.remoteArtifactId, "502");
  assert.equal(api.reviews.length, 2);
  assert.match(String(api.reviews[1]?.body), /Replacement/u);
  assert.equal(
    api.calls.some(
      ({ method, path }) =>
        method === "PUT" && path === "/repos/maintainer/grom/pulls/1/reviews/501",
    ),
    false,
  );
});

test("COMMENT Review sends strictly validated persisted inline comments in one atomic request", async () => {
  const api = new MemoryGitHubApi();
  const transport = new LiveGitHubPublicationTransport({ api, appSlug: "grom-app" });
  const inlineComment = {
    findingLocalId: "candidate-1",
    findingId: `grom-${"a".repeat(32)}`,
    path: "src/example.ts",
    side: "RIGHT",
    line: 42,
    body: "**🟠 Unsafe fallback**\n\nModel candidate, not independently verified",
    evidenceIds: [],
  } as const;

  await transport.execute(
    claim("review", { inlineComments: [inlineComment] }),
    async () => observation(),
    () => true,
  );

  const request = api.calls.find(
    ({ method, path }) => method === "POST" && path === "/repos/maintainer/grom/pulls/1/reviews",
  );
  assert.ok(request);
  const requestBody = request.body as Record<string, unknown>;
  assert.equal(requestBody.commit_id, headSha);
  assert.equal(requestBody.event, "COMMENT");
  assert.match(String(requestBody.body), /grom:review:v1/);
  const sentComments = requestBody.comments as Record<string, unknown>[];
  assert.equal(sentComments.length, 1);
  assert.deepEqual(
    { ...sentComments[0], body: inlineComment.body },
    { path: "src/example.ts", side: "RIGHT", line: 42, body: inlineComment.body },
  );
  assert.match(String(sentComments[0]?.body), /grom:finding:v1/);
});

test("review creation and recovery scan every inline-comment page at GitHub boundaries", async (t) => {
  for (const historicalCount of [99, 100, 101, 128]) {
    await t.test(String(historicalCount), async () => {
      const api = new MemoryGitHubApi();
      api.reviewComments.push(
        ...Array.from({ length: historicalCount }, (_, index) => historicalReviewComment(index)),
      );
      const transport = new LiveGitHubPublicationTransport({
        api,
        appSlug: "grom-app",
      });
      const publication = claim("review", { inlineComments: [inlineComment()] });

      const created = await transport.execute(
        publication,
        async () => observation(),
        () => true,
      );
      const recovered = await transport.recover(
        publication,
        async () => observation(),
        () => true,
      );

      assert.equal(created.remoteArtifactId, "501");
      assert.deepEqual(recovered.inlineArtifacts, created.inlineArtifacts);
      assert.equal(api.reviews.length, 1);
      assert.equal(api.reviewComments.length, historicalCount + 1);
      assert.equal(
        api.calls.some(
          ({ method, path }) =>
            method === "GET" &&
            path === "/repos/maintainer/grom/pulls/1/comments?per_page=100&page=2",
        ),
        true,
      );
    });
  }
});

test("clean Review recovery finds its marker after multiple review and comment pages", async () => {
  const api = new MemoryGitHubApi();
  api.reviews.push(
    ...Array.from({ length: 128 }, (_, index) => ({
      id: 10_000 + index,
      commit_id: headSha,
      body: "foreign review",
      state: "COMMENTED",
      user: { login: "human" },
    })),
  );
  api.reviewComments.push(
    ...Array.from({ length: 128 }, (_, index) => historicalReviewComment(index)),
  );
  const deletedUserReview = api.reviews[100];
  const deletedUserComment = api.reviewComments[100];
  assert.notEqual(deletedUserReview, undefined);
  assert.notEqual(deletedUserComment, undefined);
  if (deletedUserReview !== undefined) deletedUserReview.user = null;
  if (deletedUserComment !== undefined) deletedUserComment.user = null;
  const transport = new LiveGitHubPublicationTransport({ api, appSlug: "grom-app" });
  const publication = claim("review");

  const created = await transport.execute(
    publication,
    async () => observation(),
    () => true,
  );
  const recovered = await transport.recover(
    publication,
    async () => observation(),
    () => true,
  );

  assert.equal(created.remoteArtifactId, "501");
  assert.equal(recovered.remoteArtifactId, "501");
  assert.equal(api.reviews.length, 129);
  assert.equal(api.reviewComments.length, 128);
  assert.equal(
    api.calls.some(
      ({ method, path }) =>
        method === "GET" && path === "/repos/maintainer/grom/pulls/1/reviews?per_page=100&page=2",
    ),
    true,
  );
  assert.equal(
    api.calls.some(
      ({ method, path }) =>
        method === "GET" && path === "/repos/maintainer/grom/pulls/1/comments?per_page=100&page=2",
    ),
    true,
  );
});

test("same-head inline update and recovery reconcile only GROM-owned findings", async () => {
  const api = new MemoryGitHubApi();
  const transport = new LiveGitHubPublicationTransport({ api, appSlug: "grom-app" });
  const inlineComment = {
    findingLocalId: "candidate-1",
    findingId: `grom-${"a".repeat(32)}`,
    path: "src/example.ts",
    side: "RIGHT",
    line: 42,
    body: "**🟠 Unsafe fallback**\n\nModel candidate, not independently verified",
    evidenceIds: [],
  } as const;
  await transport.execute(
    claim("review", { inlineComments: [inlineComment] }),
    async () => observation(),
    () => true,
  );
  api.reviewComments.push({
    id: 999,
    pull_request_review_id: 501,
    body: "human comment",
    user: { login: "human" },
  });
  const updateClaim = claim("review", {
    operation: "update",
    predecessorRemoteId: "501",
    idempotencyKey: "grom:run-2:review:inline-update",
    inlineComments: [{ ...inlineComment, body: "Updated finding" }],
  });
  const updated = await transport.execute(
    updateClaim,
    async () => observation(),
    () => true,
  );
  assert.equal(updated.remoteArtifactId, "501");
  assert.deepEqual(updated.inlineArtifacts, [
    { findingId: inlineComment.findingId, remoteCommentId: "701" },
  ]);
  assert.equal(api.reviewComments.find(({ id }) => id === 999)?.body, "human comment");
  const recovered = await transport.recover(
    updateClaim,
    async () => observation(),
    () => true,
  );
  assert.deepEqual(recovered.inlineArtifacts, updated.inlineArtifacts);
});

test("invalid persisted inline comments reject the entire Review before observation or mutation", async () => {
  const valid = {
    findingLocalId: "candidate-1",
    findingId: `grom-${"a".repeat(32)}`,
    path: "src/example.ts",
    side: "RIGHT",
    line: 42,
    body: "Actionable candidate",
    evidenceIds: [],
  };
  const invalidComments: readonly unknown[] = [
    { ...valid, path: "../secret.ts" },
    { ...valid, side: "MIDDLE" },
    { ...valid, line: 0 },
    { ...valid, body: "" },
    { ...valid, unexpected: true },
    { ...valid, evidenceIds: ["evidence-b", "evidence-a"] },
    { ...valid, evidenceIds: ["a\0a", "a"] },
  ];

  for (const inlineComment of invalidComments) {
    const api = new MemoryGitHubApi();
    const transport = new LiveGitHubPublicationTransport({ api, appSlug: "grom-app" });
    let observations = 0;
    await assert.rejects(
      transport.execute(
        claim("review", { inlineComments: [inlineComment] }),
        async () => {
          observations += 1;
          return observation();
        },
        () => true,
      ),
      (error: unknown) =>
        error instanceof PublicationTransportError && error.code === "unsupported_review_mutation",
    );
    assert.equal(observations, 0);
    assert.equal(
      api.calls.some(({ method }) => method === "POST" || method === "PATCH"),
      false,
    );
  }
});

test("large valid Review wire payloads above 2 MiB are delivered without an arbitrary local cap", async () => {
  const inlineComments = Array.from({ length: 100 }, (_, index) => ({
    findingLocalId: `candidate-${String(index)}`,
    findingId: `grom-${index.toString(16).padStart(32, "0")}`,
    path: "src/example.ts",
    side: "RIGHT",
    line: index + 1,
    body: "x".repeat(21_000),
    evidenceIds: [],
  }));
  const api = new MemoryGitHubApi();
  const transport = new LiveGitHubPublicationTransport({ api, appSlug: "grom-app" });

  await transport.execute(
    claim("review", { inlineComments }),
    async () => observation(),
    () => true,
  );
  const postedReview = api.calls.find(
    ({ method, path }) => method === "POST" && path === "/repos/maintainer/grom/pulls/1/reviews",
  );
  assert.ok(postedReview);
  assert.equal((postedReview.body as { comments: unknown[] }).comments.length, 100);
});

test("transport rejects stale heads and foreign check predecessors before mutation", async () => {
  const api = new MemoryGitHubApi();
  const transport = new LiveGitHubPublicationTransport({ api, appSlug: "grom-app" });
  await assert.rejects(
    transport.execute(
      claim("review"),
      async () => observation({ headSha: "9".repeat(40) }),
      () => true,
    ),
    (error: unknown) =>
      error instanceof PublicationTransportError && error.code === "transport_precondition_failed",
  );
  api.checkRuns.push({
    id: 700,
    name: "grom/review",
    head_sha: headSha,
    external_id: "grom:foreign",
    app: { slug: "another-app" },
  });
  await assert.rejects(
    transport.execute(
      claim("check_run", { operation: "update", predecessorRemoteId: "700" }),
      async () => observation(),
      () => true,
    ),
    (error: unknown) =>
      error instanceof PublicationTransportError && error.code === "predecessor_not_owned",
  );
  assert.equal(
    api.calls.some(({ method }) => method === "POST" || method === "PATCH"),
    false,
  );
});

test("non-gating Check Run is created and updated in place by the configured App", async () => {
  const api = new MemoryGitHubApi();
  const transport = new LiveGitHubPublicationTransport({ api, appSlug: "grom-app" });
  const first = claim("check_run");
  const created = await transport.execute(
    first,
    async () => observation(),
    () => true,
  );
  assert.equal(created.remoteArtifactId, "601");
  assert.equal(api.checkRuns.length, 1);

  const update = claim("check_run", {
    operation: "update",
    predecessorRemoteId: "601",
    idempotencyKey: "grom:run-2:check_run:fixture",
  });
  const changed = await transport.execute(
    update,
    async () => observation(),
    () => true,
  );
  assert.equal(changed.remoteArtifactId, "601");
  assert.equal(api.checkRuns.length, 1);
  assert.equal(
    api.calls.some(({ method }) => method === "PATCH"),
    true,
  );
});

test("Check Run recovery scans every page without creating a duplicate", async () => {
  const api = new MemoryGitHubApi();
  api.checkRuns.push(
    ...Array.from({ length: 128 }, (_, index) => ({
      id: 10_000 + index,
      name: "grom/review",
      head_sha: headSha,
      external_id: `foreign-${String(index)}`,
      app: { slug: "another-app" },
    })),
  );
  const transport = new LiveGitHubPublicationTransport({ api, appSlug: "grom-app" });
  const publication = claim("check_run");

  const created = await transport.execute(
    publication,
    async () => observation(),
    () => true,
  );
  const recovered = await transport.recover(
    publication,
    async () => observation(),
    () => true,
  );

  assert.equal(created.remoteArtifactId, "601");
  assert.equal(recovered.remoteArtifactId, "601");
  assert.equal(api.checkRuns.length, 129);
  assert.equal(
    api.calls.some(({ method, path }) => method === "GET" && path.endsWith("&per_page=100&page=2")),
    true,
  );
});

test("enforce review events APPROVE and REQUEST_CHANGES publish, recover, and verify cross-event predecessors", async () => {
  const api = new MemoryGitHubApi();
  const transport = new LiveGitHubPublicationTransport({ api, appSlug: "grom-app" });
  const reqClaim = claim("review", {
    reviewEvent: "REQUEST_CHANGES",
    idempotencyKey: "grom:run-req:review:1",
  });
  const first = await transport.execute(
    reqClaim,
    async () => observation(),
    () => true,
  );
  assert.equal(api.reviews[0]?.state, "CHANGES_REQUESTED");
  const recoveredReq = await transport.recover(
    reqClaim,
    async () => observation(),
    () => true,
  );
  assert.equal(recoveredReq.remoteArtifactId, first.remoteArtifactId);

  const approveClaim = claim("review", {
    reviewEvent: "APPROVE",
    idempotencyKey: "grom:run-approve:review:2",
    predecessorRemoteId: first.remoteArtifactId,
    predecessorReviewEvent: "REQUEST_CHANGES",
  });
  const second = await transport.execute(
    approveClaim,
    async () => observation(),
    () => true,
  );
  assert.equal(api.reviews[1]?.state, "APPROVED");
  const recoveredApprove = await transport.recover(
    approveClaim,
    async () => observation(),
    () => true,
  );
  assert.equal(recoveredApprove.remoteArtifactId, second.remoteArtifactId);

  const dismissedClaim = claim("review", {
    reviewEvent: "REQUEST_CHANGES",
    idempotencyKey: "grom:run-dismissed:review:3",
  });
  const createdDismissed = await transport.execute(
    dismissedClaim,
    async () => observation(),
    () => true,
  );
  const posted = api.reviews.find((item) => String(item.id) === createdDismissed.remoteArtifactId);
  assert.ok(posted !== undefined);
  posted.state = "DISMISSED";
  const retriedDismissed = await transport.execute(
    dismissedClaim,
    async () => observation(),
    () => true,
  );
  assert.equal(retriedDismissed.remoteArtifactId, createdDismissed.remoteArtifactId);
  assert.equal(api.reviews.length, 3);
});
