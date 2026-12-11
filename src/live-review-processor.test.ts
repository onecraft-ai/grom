import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import Database from "better-sqlite3";
import {
  digestJson,
  type EngineAdapter,
  engineAdapterProtocolVersion,
} from "./engines/contract.js";
import { normalizedFindingFingerprint } from "./finding-fingerprint.js";
import { GitDiffStore, type GitReviewSourceFactory } from "./git-review-source.js";
import { GitHubRestError, type GitHubReviewContextApi } from "./github-publication.js";
import { defaultGromConfig } from "./grom-config.js";
import {
  LiveReviewProcessor,
  reserveOldestReviewSubject,
  selectReviewBatchDelivery,
} from "./live-review-processor.js";
import type { ClaimedPublicationOutbox, CoordinatorRepository } from "./storage/repository.js";
import { openCoordinatorRepository } from "./storage/sqlite-repository.js";

const baseSha = "a".repeat(40);
const headSha = "b".repeat(40);
const mergeBaseSha = "c".repeat(40);

test("authorized manual review remains the batch trigger when a newer automatic event exists", () => {
  const base = {
    installationId: "100000001",
    repositoryId: "200000001",
    subjectNumber: 1,
    action: "created",
    payload: {},
    payloadDigest: digestJson({}),
  } as const;
  const manual = {
    ...base,
    id: "manual",
    githubDeliveryId: "github-manual",
    eventName: "issue_comment" as const,
    receivedAtMs: 1,
  };
  const automatic = {
    ...base,
    id: "automatic",
    githubDeliveryId: "github-automatic",
    eventName: "pull_request" as const,
    action: "synchronize",
    receivedAtMs: 2,
  };

  assert.equal(selectReviewBatchDelivery([manual, automatic]).id, "manual");
});

test("review-significant automatic delivery survives a later title edit in the same batch", () => {
  const base = {
    installationId: "100000001",
    repositoryId: "200000001",
    subjectNumber: 1,
    eventName: "pull_request" as const,
    payloadDigest: digestJson({}),
  };
  const delivery = (id: string, action: string, receivedAtMs: number) => ({
    ...base,
    id,
    githubDeliveryId: `github-${id}`,
    action,
    receivedAtMs,
    payload: { action },
  });

  assert.equal(
    selectReviewBatchDelivery([
      delivery("synchronize", "synchronize", 1),
      delivery("title", "edited", 2),
    ]).id,
    "synchronize",
  );
  assert.equal(selectReviewBatchDelivery([delivery("title", "edited", 2)]).id, "title");
  assert.equal(
    selectReviewBatchDelivery([
      delivery("opened", "opened", 1),
      delivery("ready", "ready_for_review", 2),
      delivery("title", "edited", 3),
    ]).id,
    "ready",
  );
  assert.equal(
    selectReviewBatchDelivery([
      delivery("synchronize", "synchronize", 1),
      delivery("closed", "closed", 2),
      delivery("reopened", "reopened", 3),
    ]).id,
    "closed",
  );
});

test("parallel review workers reserve distinct subjects", () => {
  const delivery = (id: string, subjectNumber: number, receivedAtMs: number) => ({
    id,
    installationId: "100000001",
    repositoryId: "200000001",
    subjectNumber,
    receivedAtMs,
  });
  const pending = [delivery("older", 60, 1), delivery("newer", 61, 2)];
  const reservations = new Set<string>();

  const first = reserveOldestReviewSubject(pending, reservations);
  const second = reserveOldestReviewSubject(pending, reservations);

  assert.equal(first?.delivery.id, "older");
  assert.equal(second?.delivery.id, "newer");
  assert.equal(reserveOldestReviewSubject(pending, reservations), undefined);
  if (first !== undefined) reservations.delete(first.key);
  assert.equal(reserveOldestReviewSubject(pending, reservations)?.delivery.id, "older");
});

class LiveFixtureGitHubApi implements GitHubReviewContextApi {
  readonly reviews: Record<string, unknown>[] = [];
  readonly checkRuns: Record<string, unknown>[] = [];
  readonly reactions: Record<string, unknown>[] = [];
  readonly commentReactions: Record<string, unknown>[] = [];
  readonly reviewComments: Record<string, unknown>[] = [];
  readonly statusComments: Record<string, unknown>[] = [];
  readonly permissions = new Map<string, { readonly id: number; readonly permission: string }>();
  failReactions = false;
  failMaterialReads = false;
  failStatusPosts = false;
  failPullRequestReads = false;
  statusPostGate: Promise<void> | undefined;
  statusPostStarted = false;
  checkPostGate: Promise<void> | undefined;
  checkPostStarted = false;
  pullRequestBody = "Review the changed document.";
  pullRequestUpdatedAt = "2026-08-17T00:00:00.000Z";
  pullRequestBaseSha = baseSha;
  pullRequestHeadSha = headSha;
  pullRequestMergeBaseSha = mergeBaseSha;
  pullRequestState = "open";
  draft = false;
  mutationCount = 0;
  afterReviewMutation: (() => Promise<void> | void) | undefined;

  async requestGraphql(query: string): Promise<unknown> {
    return query.includes("reviewThreads")
      ? { data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } }
      : {
          data: {
            repository: {
              pullRequest: {
                closingIssuesReferences: { pageInfo: { hasNextPage: false }, nodes: [] },
                commits: { nodes: [] },
              },
            },
          },
        };
  }
  snapshotFiles = new Map<string, string>([
    ["docs/context.md", "Changed document at the base revision."],
    ["docs/related-context.md", "Unchanged neighbour that the diff cannot show."],
  ]);

  async request(
    method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
    path: string,
    body?: unknown,
  ): Promise<unknown> {
    const humanComment = this.statusComments.find(
      (comment) => path === `/repos/maintainer/grom/issues/comments/${String(comment.id)}`,
    );
    if (method === "GET" && humanComment !== undefined) return structuredClone(humanComment);
    if (method === "GET" && path === "/repositories/200000001") {
      return { id: 200000001, name: "grom", owner: { login: "maintainer" } };
    }
    const permissionMatch =
      method === "GET"
        ? /^\/repos\/maintainer\/grom\/collaborators\/([^/]+)\/permission$/u.exec(path)
        : null;
    if (permissionMatch?.[1] !== undefined) {
      const login = decodeURIComponent(permissionMatch[1]);
      const permission = this.permissions.get(login);
      return {
        permission: permission?.permission ?? "read",
        user: { id: permission?.id ?? 1, login },
      };
    }
    if (method === "GET" && path === "/repos/maintainer/grom/pulls/1") {
      if (this.failPullRequestReads) throw new Error("pull request authority unavailable");
      return {
        number: 1,
        state: this.pullRequestState,
        title: "Review exact context",
        body: this.pullRequestBody,
        updated_at: this.pullRequestUpdatedAt,
        draft: this.draft,
        changed_files: 1,
        base: { sha: this.pullRequestBaseSha, ref: "main" },
        head: { sha: this.pullRequestHeadSha, ref: "review-context" },
      };
    }
    if (method === "GET" && path === `/repos/maintainer/grom/git/trees/${baseSha}?recursive=1`) {
      return {
        truncated: false,
        tree: [...this.snapshotFiles.keys()].map((filePath, index) => ({
          path: filePath,
          type: "blob",
          mode: "100644",
          sha: String(index + 1).repeat(40),
        })),
      };
    }
    if (method === "GET" && path.includes("/contents/")) {
      const filePath = (path.split("/contents/")[1]?.split("?", 1)[0] ?? "")
        .split("/")
        .map(decodeURIComponent)
        .join("/");
      const content = this.snapshotFiles.get(filePath);
      if (content === undefined && filePath === ".grom/grom.yaml") throw new GitHubRestError(404);
      if (content === undefined) throw new Error(`unexpected content request ${path}`);
      return {
        type: "file",
        encoding: "base64",
        content: Buffer.from(content).toString("base64"),
        sha: String([...this.snapshotFiles.keys()].indexOf(filePath) + 1).repeat(40),
      };
    }
    if (
      method === "GET" &&
      path === "/repos/maintainer/grom/issues/1/reactions?content=eyes&per_page=100"
    ) {
      if (this.failReactions) throw new Error("reaction endpoint unavailable");
      return structuredClone(this.reactions);
    }
    if (method === "POST" && path === "/repos/maintainer/grom/issues/1/reactions") {
      const reaction = {
        id: 401,
        content: (body as { content: string }).content,
        user: { login: "grom-app[bot]" },
      };
      this.reactions.push(reaction);
      this.pullRequestUpdatedAt = "2026-08-17T00:01:00.000Z";
      return structuredClone(reaction);
    }
    if (
      method === "GET" &&
      path === "/repos/maintainer/grom/issues/comments/900/reactions?content=eyes&per_page=100"
    ) {
      return structuredClone(this.commentReactions);
    }
    if (method === "POST" && path === "/repos/maintainer/grom/issues/comments/900/reactions") {
      const reaction = {
        id: 402,
        content: (body as { content: string }).content,
        user: { login: "grom-app[bot]" },
      };
      this.commentReactions.push(reaction);
      this.pullRequestUpdatedAt = "2026-08-17T00:01:00.000Z";
      return structuredClone(reaction);
    }
    if (
      method === "GET" &&
      path ===
        `/repos/maintainer/grom/compare/${this.pullRequestBaseSha}...${this.pullRequestHeadSha}`
    ) {
      return { merge_base_commit: { sha: this.pullRequestMergeBaseSha } };
    }
    if (
      method === "GET" &&
      [
        "/repos/maintainer/grom/issues/1/comments?per_page=100&page=1",
        "/repos/maintainer/grom/pulls/1/reviews?per_page=100&page=1",
        "/repos/maintainer/grom/pulls/1/comments?per_page=100&page=1",
      ].includes(path)
    ) {
      if (this.failMaterialReads) throw new Error("material context endpoint unavailable");
      return path.startsWith("/repos/maintainer/grom/issues/1/comments")
        ? structuredClone(this.statusComments)
        : [];
    }
    if (method === "POST" && path === "/repos/maintainer/grom/issues/1/comments") {
      if (this.failMaterialReads || this.failStatusPosts) {
        throw new Error("status publication unavailable");
      }
      this.statusPostStarted = true;
      await this.statusPostGate;
      const comment = {
        id: 801 + this.statusComments.length,
        body: (body as { body: string }).body,
        user: { id: 41, login: "grom-app[bot]" },
        created_at: "2026-08-17T00:02:00.000Z",
      };
      this.statusComments.push(comment);
      this.pullRequestUpdatedAt = "2026-08-17T00:02:00.000Z";
      return structuredClone(comment);
    }
    const statusPatch = /^\/repos\/maintainer\/grom\/issues\/comments\/(\d+)$/u.exec(path);
    if (method === "PATCH" && statusPatch !== null) {
      const comment = this.statusComments.find(({ id }) => String(id) === statusPatch[1]);
      assert.ok(comment);
      comment.body = (body as { body: string }).body;
      return structuredClone(comment);
    }
    if (method === "GET" && path === "/repos/maintainer/grom/pulls/1/reviews?per_page=100") {
      return structuredClone(this.reviews);
    }
    const reviewMatch = /^\/repos\/maintainer\/grom\/pulls\/1\/reviews\/(\d+)$/u.exec(path);
    if (method === "GET" && reviewMatch !== null) {
      const review = this.reviews.find(({ id }) => id === Number(reviewMatch[1]));
      if (review === undefined) throw new Error(`missing review ${path}`);
      return structuredClone(review);
    }
    if (method === "PUT" && reviewMatch !== null) {
      const review = this.reviews.find(({ id }) => id === Number(reviewMatch[1]));
      if (review === undefined) throw new Error(`missing review ${path}`);
      this.mutationCount += 1;
      review.body = String((body as { readonly body?: unknown }).body ?? "");
      return structuredClone(review);
    }
    if (method === "POST" && path === "/repos/maintainer/grom/pulls/1/reviews") {
      this.mutationCount += 1;
      const input = body as { commit_id: string; body: string; comments?: readonly unknown[] };
      const reviewId = 501 + this.reviews.length;
      const review = {
        id: reviewId,
        commit_id: input.commit_id,
        body: input.body,
        comments: structuredClone(input.comments ?? []),
        state: "COMMENTED",
        user: { login: "grom-app[bot]" },
      };
      this.reviews.push(review);
      for (const [index, comment] of (input.comments ?? []).entries()) {
        this.reviewComments.push({
          ...(comment as Record<string, unknown>),
          id: 701 + this.reviewComments.length + index,
          pull_request_review_id: reviewId,
          user: { login: "grom-app[bot]" },
        });
      }
      await this.afterReviewMutation?.();
      return structuredClone(review);
    }
    if (method === "GET" && path === "/repos/maintainer/grom/pulls/1/comments?per_page=100") {
      return structuredClone(this.reviewComments);
    }
    if (
      method === "GET" &&
      path ===
        `/repos/maintainer/grom/commits/${this.pullRequestHeadSha}/check-runs?check_name=grom%2Freview&filter=all&per_page=100`
    ) {
      return { check_runs: structuredClone(this.checkRuns) };
    }
    if (method === "POST" && path === "/repos/maintainer/grom/check-runs") {
      this.checkPostStarted = true;
      await this.checkPostGate;
      this.mutationCount += 1;
      const check = {
        ...(body as Record<string, unknown>),
        id: 601 + this.checkRuns.length,
        app: { slug: "grom-app" },
      };
      this.checkRuns.push(check);
      return structuredClone(check);
    }
    const checkMatch = /^\/repos\/maintainer\/grom\/check-runs\/(\d+)$/u.exec(path);
    if (method === "GET" && checkMatch !== null) {
      const check = this.checkRuns.find(({ id }) => id === Number(checkMatch[1]));
      if (check === undefined) throw new Error(`missing check ${path}`);
      return structuredClone(check);
    }
    if (method === "PATCH" && checkMatch !== null) {
      const check = this.checkRuns.find(({ id }) => id === Number(checkMatch[1]));
      if (check === undefined) throw new Error(`missing check ${path}`);
      this.mutationCount += 1;
      Object.assign(check, body as Record<string, unknown>);
      return structuredClone(check);
    }
    throw new Error(`unexpected GitHub request: ${method} ${path}`);
  }

  async requestText(): Promise<string> {
    throw new Error("Review v2 must not request a GitHub diff");
  }
}

function fixtureInstructionSnapshot(sha: string, files: ReadonlyMap<string, string>) {
  return {
    baseSha: sha,
    tree: [...files].map(([path, body]) => ({
      path,
      type: "blob" as const,
      sha: createHash("sha1").update(body).digest("hex"),
      mode: "100644" as const,
    })),
    read: async (path: string) => {
      const body = files.get(path);
      if (body === undefined) throw new Error(`missing fixture base path: ${path}`);
      return { blobSha: createHash("sha1").update(body).digest("hex"), content: body };
    },
  };
}

const fixtureGitReviewSourceFactory: GitReviewSourceFactory = async (request) => {
  const root = mkdtempSync(join(tmpdir(), "grom-live-git-source-"));
  const workspacePath = join(root, "workspace");
  const controllerRepositoryPath = join(root, "objects.git");
  mkdirSync(join(workspacePath, "docs"), { recursive: true });
  mkdirSync(controllerRepositoryPath);
  const baseFiles = new Map([
    ["docs/context.md", "Changed document at the exact head.\n"],
    ["docs/related-context.md", "Unchanged neighbour that the diff cannot show.\n"],
  ]);
  for (const [path, body] of baseFiles) writeFileSync(join(workspacePath, path), body);
  const content = "diff --git a/docs/context.md b/docs/context.md\n-old\n+new\n";
  const diffPath = join(root, "review.diff");
  writeFileSync(diffPath, content);
  const inventory = [
    { path: "docs/context.md", status: "modified" as const, additions: 1, deletions: 1 },
  ];
  const diff = new GitDiffStore({
    path: diffPath,
    digest: `sha256:${createHash("sha256").update(content).digest("hex")}`,
    byteLength: Buffer.byteLength(content),
    inventory,
    inventoryDigest: digestJson(inventory),
    sections: [{ path: "docs/context.md", start: 0, end: Buffer.byteLength(content) }],
    anchorRanges: [
      { path: "docs/context.md", side: "LEFT", startLine: 1, endLine: 1 },
      { path: "docs/context.md", side: "RIGHT", startLine: 1, endLine: 1 },
    ],
  });
  const baseSnapshot = fixtureInstructionSnapshot(request.baseSha, baseFiles);
  return {
    baseSha: request.baseSha,
    headSha: request.headSha,
    mergeBaseSha,
    baseSnapshot,
    policySnapshot: baseSnapshot,
    controllerRepositoryPath,
    workspacePath,
    diff,
    changedPathsSincePriorHead: null,
    snapshotFiles: [
      { path: "docs/context.md", lineCount: 1 },
      { path: "docs/related-context.md", lineCount: 1 },
    ],
    omissions: [],
    dispose: () => rmSync(root, { recursive: true, force: true }),
  };
};

class ContextReviewEngine implements EngineAdapter {
  calls = 0;
  lastRequest: Parameters<EngineAdapter["execute"]>[0] | undefined;
  workspaceEntries: readonly string[] = [];
  readonly #withCandidate: boolean;
  readonly #beforeResult: (() => Promise<void>) | undefined;

  constructor(withCandidate = false, beforeResult?: () => Promise<void>) {
    this.#withCandidate = withCandidate;
    this.#beforeResult = beforeResult;
  }

  readonly descriptor = {
    protocolVersion: engineAdapterProtocolVersion,
    adapterId: "codex-subscription",
    adapterVersion: "0.148.0",
    model: "gpt-5.6-sol",
    credentialMode: "chatgpt_subscription",
    quotaVisibility: "unreadable",
    workflows: ["pull_request_review"],
    reviewProtocol: "repo_tools_v1",
    outputSchemaIds: ["urn:grom:schema:review:v5"],
    requiredEnvironmentNames: ["CODEX_HOME"],
  } as const;

  async execute(request: Parameters<EngineAdapter["execute"]>[0]) {
    this.calls += 1;
    this.lastRequest = request;
    this.workspaceEntries = readdirSync(request.snapshot.path, { recursive: true }).map(String);
    await this.#beforeResult?.();
    assert.equal(request.budgets.maxWeightedTokens, 1_000_000);
    assert.equal(request.budgets.maxOutputBytes, 256 * 1024);
    const remainingMs = request.budgets.deadlineAtMs - Date.now();
    assert.ok(remainingMs > 29 * 60_000);
    assert.ok(remainingMs <= 30 * 60_000 + 1_000);
    const artifacts = request.snapshot.reviewArtifacts;
    const changedPaths = artifacts.inventory.map(({ path }) => path);
    const rawOutput = {
      schema_version: "review.v5",
      installation_id: request.installationId,
      repository: request.repository,
      pull_request: { number: request.pullRequestNumber },
      run_id: request.runId,
      merge_base_sha: request.mergeBaseSha,
      base_sha: request.baseSha,
      head_sha: request.headSha,
      policy_hash: request.policyHash,
      configuration_hash: request.configurationHash,
      engine: {
        adapter: this.descriptor.adapterId,
        adapter_version: this.descriptor.adapterVersion,
        model: this.descriptor.model,
        credential_mode: this.descriptor.credentialMode,
      },
      overview: {
        purpose: "Exercise the live review processor.",
        changes: ["Publish an exact-head review result."],
        files: changedPaths.map((path) => ({ path, role: "Contributes to the fixture change." })),
      },
      summary: "Bounded context reviewed.",
      risk: "none",
      coverage: {
        status: "complete",
        context_manifest_digest: request.contextManifestDigest,
        inventory_digest: artifacts.inventoryDigest,
        reviewed: { count: changedPaths.length, digest: digestJson(changedPaths) },
        omitted: { count: 0, digest: digestJson([]) },
      },
      checks: [],
      unverified_assumptions: [],
      human_review_needs: [],
      conclusion: this.#withCandidate ? "CHANGES_REQUIRED" : "CLEAN",
      findings: this.#withCandidate
        ? [
            {
              severity: "high",
              actionability: "required",
              category: "reliability",
              title: "Changed value bypasses the required guard",
              body: "The changed line accepts an unsafe value. A request can persist invalid state without the required guard.",
              location: { type: "diff", path: "docs/context.md", side: "RIGHT", line: 1 },
              confidence: 0.98,
            },
          ]
        : [],
    };
    const toolTrace = [
      {
        ordinal: 0,
        callId: "context-repo-changes",
        tool: "repo_changes",
        argumentsDigest: digestJson({ cursor: 0 }),
        responseDigest: digestJson({
          inventoryDigest: artifacts.inventoryDigest,
          changedCount: changedPaths.length,
        }),
        success: true,
      },
      ...changedPaths.map((path, index) => ({
        ordinal: index + 1,
        callId: `context-repo-diff-${String(index + 1)}`,
        tool: "repo_diff",
        argumentsDigest: digestJson({ path, cursor: 0 }),
        responseDigest: digestJson({ path, complete: true }),
        success: true,
      })),
    ];
    return {
      protocolVersion: engineAdapterProtocolVersion,
      workflow: "pull_request_review" as const,
      outputContractVersion: "review.v5" as const,
      outputSchemaId: "urn:grom:schema:review:v5" as const,
      engine: {
        adapterId: this.descriptor.adapterId,
        adapterVersion: this.descriptor.adapterVersion,
        model: this.descriptor.model,
        credentialMode: this.descriptor.credentialMode,
        quotaVisibility: this.descriptor.quotaVisibility,
      },
      usage: { weightedTokens: 100, toolCalls: toolTrace.length, costMicrounits: 0 },
      responseDigest: digestJson(rawOutput),
      rawOutput,
      toolTrace,
      toolTraceDigest: digestJson(toolTrace),
      analysisCondition: "complete" as const,
      providerPromptDigest: request.prompt.digest,
    };
  }
}

class FailingReviewEngine extends ContextReviewEngine {
  override async execute(): Promise<never> {
    this.calls += 1;
    throw new Error("provider_unavailable");
  }
}

// The review worker pool limits concurrent reviews. With the same number of model slots and
// processors, reviews do not queue behind one another at the model gate.
test("a delivery that waited for a free processor reports the interval it stood pending", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-live-pool-wait-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  t.after(() => repository.close());
  const payload = { action: "synchronize", number: 1 } as const;
  const receivedAtMs = Date.now() - 60_000;
  repository.recordDelivery({
    id: "delivery-pool-wait",
    githubDeliveryId: "github-delivery-pool-wait",
    installationId: "100000001",
    repositoryId: "200000001",
    eventName: "pull_request",
    action: "synchronize",
    subjectNumber: 1,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs,
  });
  const admission: { readonly event: string; readonly queueWaitMs: number | undefined }[] = [];
  const processor = new LiveReviewProcessor({
    repository,
    api: new LiveFixtureGitHubApi(),
    threadResolveApi: new LiveFixtureGitHubApi(),
    appSlug: "grom-app",
    engine: new ContextReviewEngine(true),
    gitReviewSourceFactory: fixtureGitReviewSourceFactory,
    knownSecrets: ["github-controller-secret-value"],
    onAdmission: ({ event, queueWaitMs }) => admission.push({ event, queueWaitMs }),
  });

  await processor.processPending();
  const queued = admission[0];
  assert.equal(queued?.event, "admission.queued");
  assert.ok((queued?.queueWaitMs ?? 0) >= 60_000, String(queued?.queueWaitMs));
  assert.deepEqual(
    admission.slice(1).map(({ event }) => event),
    ["batch.opened", "batch.selected", "authority.checked"],
  );
});

test("external-engine candidate persists and publishes as one atomic inline Review", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-live-context-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const payload = { action: "synchronize", number: 1 } as const;
  repository.recordDelivery({
    id: "delivery-context",
    githubDeliveryId: "github-delivery-context",
    installationId: "100000001",
    repositoryId: "200000001",
    eventName: "pull_request",
    action: "synchronize",
    subjectNumber: 1,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 1,
  });
  const api = new LiveFixtureGitHubApi();
  api.statusComments.push({
    id: 9001,
    body: "The owner accepts this product risk.",
    created_at: "2026-08-17T00:00:00.000Z",
    user: { id: 42, login: "owner", type: "User" },
    author_association: "MEMBER",
  });
  api.permissions.set("owner", { id: 42, permission: "admin" });
  const completed: unknown[] = [];
  const engine = new ContextReviewEngine(true);
  const processor = new LiveReviewProcessor({
    repository,
    api,
    threadResolveApi: api,
    appSlug: "grom-app",
    engine,
    gitReviewSourceFactory: fixtureGitReviewSourceFactory,
    knownSecrets: ["github-controller-secret-value"],
    onCompleted: (result) => completed.push(result),
  });

  await processor.processPending();
  assert.equal(api.mutationCount, 2);
  assert.equal(api.reactions.length, 1);
  assert.equal(api.reviews.length, 1);
  assert.equal(api.checkRuns.length, 1);
  assert.match(JSON.stringify(engine.lastRequest?.contextManifest), /repository_permission/u);
  assert.match(JSON.stringify(engine.lastRequest?.contextManifest), /authority_source_id/u);
  const publishedReview = api.reviews[0];
  assert.ok(publishedReview);
  assert.match(String(publishedReview.body), /^> \*\*Round:\*\* #1 on this pull request$/mu);
  const publishedComments = publishedReview.comments as readonly { body: string }[];
  assert.equal(publishedComments.length, 1);
  assert.deepEqual(publishedComments, [
    {
      path: "docs/context.md",
      side: "RIGHT",
      line: 1,
      body: publishedComments[0]?.body,
    },
  ]);
  assert.match(String(publishedComments[0]?.body), /Model candidate, not independently verified/);
  assert.equal(api.checkRuns[0]?.conclusion, "action_required");
  assert.deepEqual(completed, [
    {
      runId: "live-review-delivery-context",
      invocationId: "live-review-delivery-context:invocation:1",
      responseDigest: completed[0] && (completed[0] as { responseDigest: string }).responseDigest,
      weightedTokens: 100,
      toolCalls: 2,
      verdict: "CHANGES_REQUIRED",
    },
  ]);
  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.deepEqual(database.prepare("SELECT state, verdict FROM runs").get(), {
    state: "completed",
    verdict: "CHANGES_REQUIRED",
  });
  const persistedPlan = JSON.parse(
    String(
      database
        .prepare(
          `SELECT publication_outbox.payload_json
          FROM publication_outbox
          JOIN publications ON publications.id = publication_outbox.publication_id
          WHERE publications.kind = 'review'`,
        )
        .pluck()
        .get(),
    ),
  ) as { review: { inlineComments: readonly unknown[] } };
  assert.equal(persistedPlan.review.inlineComments.length, 1);
});

test("active manual review ignores linked-issue discussion excluded by configuration", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-live-linked-join-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  t.after(() => repository.close());
  const api = new LiveFixtureGitHubApi();
  api.permissions.set("owner", { id: 42, permission: "admin" });
  const linkedComment = {
    id: 7001,
    body: "The owner accepts this product risk.",
    created_at: "2026-08-17T00:00:00.000Z",
    user: { id: 42, login: "owner", type: "User" },
    author_association: "MEMBER",
  };
  const linkedApi: GitHubReviewContextApi = {
    requestText: () => api.requestText(),
    request: (method, path, body) =>
      method === "GET" && path === "/repos/maintainer/grom/issues/7/comments?per_page=100&page=1"
        ? Promise.resolve([structuredClone(linkedComment)])
        : api.request(method, path, body),
    requestGraphql: (query) =>
      query.includes("reviewThreads")
        ? api.requestGraphql(query)
        : Promise.resolve({
            data: {
              repository: {
                pullRequest: {
                  closingIssuesReferences: {
                    pageInfo: { hasNextPage: false },
                    nodes: [
                      {
                        number: 7,
                        repository: { owner: { login: "maintainer" }, name: "grom" },
                        title: "Governed task",
                        body: "Choose the supported delivery path.",
                        author: { databaseId: 42, login: "owner" },
                      },
                    ],
                  },
                  commits: { nodes: [] },
                },
              },
            },
          }),
  };
  const automaticPayload = { action: "synchronize", number: 1 } as const;
  repository.recordDelivery({
    id: "delivery-linked-active",
    githubDeliveryId: "github-delivery-linked-active",
    installationId: "100000001",
    repositoryId: "200000001",
    eventName: "pull_request",
    action: "synchronize",
    subjectNumber: 1,
    payload: automaticPayload,
    payloadDigest: digestJson(automaticPayload),
    receivedAtMs: 1,
  });
  let markStarted: (() => void) | undefined;
  let release: (() => void) | undefined;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const engine = new ContextReviewEngine(false, async () => {
    markStarted?.();
    await gate;
  });
  const errors: unknown[] = [];
  const processor = new LiveReviewProcessor({
    repository,
    api: linkedApi,
    threadResolveApi: linkedApi,
    appSlug: "grom-app",
    engine,
    manualSettleMs: 1,
    gitReviewSourceFactory: fixtureGitReviewSourceFactory,
    onError: (error) => errors.push(error),
    instanceConfig: {
      ...defaultGromConfig,
      review: {
        ...defaultGromConfig.review,
        conversation: {
          ...defaultGromConfig.review.conversation,
          includeLinkedIssueComments: false,
        },
      },
    },
  });
  const running = processor.processPending();
  await started;
  const manualPayload = {
    action: "created",
    comment: { id: 900, body: "/grom review" },
    repository: { name: "grom", owner: { login: "maintainer" } },
  };
  repository.recordDelivery(
    {
      id: "delivery-linked-join",
      githubDeliveryId: "github-delivery-linked-join",
      installationId: "100000001",
      repositoryId: "200000001",
      eventName: "issue_comment",
      action: "created",
      subjectNumber: 1,
      subjectType: "pull_request",
      actorId: "30",
      actorLogin: "operator",
      payload: manualPayload,
      payloadDigest: digestJson(manualPayload),
      receivedAtMs: 2,
    },
    {
      id: "route-delivery-linked-join",
      deliveryId: "delivery-linked-join",
      installationId: "100000001",
      repositoryId: "200000001",
      subjectType: "pull_request",
      subjectNumber: 1,
      commentId: "900",
      actorId: "30",
      actorLogin: "operator",
      rawCommandDigest: digestJson("/grom review"),
      route: "review",
      createdAtMs: 2,
    },
  );
  repository.authorizeCommandRoute({
    deliveryId: "delivery-linked-join",
    authorization: "allowed",
    permission: "write",
    authorizedAtMs: 2,
  });
  const joining = processor.processPending();
  await delay(30);
  release?.();
  await Promise.all([running, joining]);
  await processor.waitForIdle();

  assert.equal(engine.calls, 1, JSON.stringify(errors));
  assert.deepEqual(errors, []);
  const database = new Database(join(directory, "grom.sqlite"), { readonly: true });
  t.after(() => database.close());
  assert.deepEqual(
    database
      .prepare("SELECT disposition, reason_code AS reasonCode FROM deliveries WHERE id = ?")
      .get("delivery-linked-join"),
    { disposition: "coalesced", reasonCode: null },
  );
  assert.match(String(api.statusComments.at(-1)?.body), /joined_active_run/u);
});

test("first mentioned-issue comment during an active review triggers reconsideration", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-live-linked-first-comment-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  t.after(() => repository.close());
  const api = new LiveFixtureGitHubApi();
  api.pullRequestBody = "Refs #7";
  const linkedComments: Record<string, unknown>[] = [];
  const linkedApi: GitHubReviewContextApi = {
    requestText: () => api.requestText(),
    request: (method, path, body) =>
      method === "GET" && path === "/repos/maintainer/grom/issues/7/comments?per_page=100&page=1"
        ? Promise.resolve(structuredClone(linkedComments))
        : method === "GET" && path === "/repos/maintainer/grom/issues/7"
          ? Promise.resolve({
              number: 7,
              title: "Mentioned task",
              body: "Choose the supported delivery path.",
              user: { id: 42, login: "owner", type: "User" },
            })
          : api.request(method, path, body),
    requestGraphql: (query) =>
      query.includes("reviewThreads")
        ? api.requestGraphql(query)
        : Promise.resolve({
            data: {
              repository: {
                pullRequest: {
                  closingIssuesReferences: { pageInfo: { hasNextPage: false }, nodes: [] },
                  commits: { nodes: [] },
                },
              },
            },
          }),
  };
  const automaticPayload = { action: "synchronize", number: 1 } as const;
  repository.recordDelivery({
    id: "delivery-linked-empty",
    githubDeliveryId: "github-delivery-linked-empty",
    installationId: "100000001",
    repositoryId: "200000001",
    eventName: "pull_request",
    action: "synchronize",
    subjectNumber: 1,
    payload: automaticPayload,
    payloadDigest: digestJson(automaticPayload),
    receivedAtMs: 1,
  });
  let markStarted: (() => void) | undefined;
  let release: (() => void) | undefined;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let firstInvocation = true;
  const engine = new ContextReviewEngine(false, async () => {
    if (!firstInvocation) return;
    firstInvocation = false;
    markStarted?.();
    await gate;
  });
  const errors: unknown[] = [];
  const processor = new LiveReviewProcessor({
    repository,
    api: linkedApi,
    threadResolveApi: linkedApi,
    appSlug: "grom-app",
    engine,
    manualSettleMs: 1,
    gitReviewSourceFactory: fixtureGitReviewSourceFactory,
    onError: (error) => errors.push(error),
  });
  const running = processor.processPending();
  await started;
  linkedComments.push({
    id: 7001,
    body: "New argument from the issue owner.",
    created_at: "2026-08-17T00:00:00.000Z",
    user: { id: 42, login: "owner", type: "User" },
    author_association: "MEMBER",
  });
  const manualPayload = {
    action: "created",
    comment: { id: 900, body: "/grom review" },
    repository: { name: "grom", owner: { login: "maintainer" } },
  };
  repository.recordDelivery(
    {
      id: "delivery-linked-reconsider",
      githubDeliveryId: "github-delivery-linked-reconsider",
      installationId: "100000001",
      repositoryId: "200000001",
      eventName: "issue_comment",
      action: "created",
      subjectNumber: 1,
      subjectType: "pull_request",
      actorId: "30",
      actorLogin: "operator",
      payload: manualPayload,
      payloadDigest: digestJson(manualPayload),
      receivedAtMs: 2,
    },
    {
      id: "route-delivery-linked-reconsider",
      deliveryId: "delivery-linked-reconsider",
      installationId: "100000001",
      repositoryId: "200000001",
      subjectType: "pull_request",
      subjectNumber: 1,
      commentId: "900",
      actorId: "30",
      actorLogin: "operator",
      rawCommandDigest: digestJson("/grom review"),
      route: "review",
      createdAtMs: 2,
    },
  );
  repository.authorizeCommandRoute({
    deliveryId: "delivery-linked-reconsider",
    authorization: "allowed",
    permission: "write",
    authorizedAtMs: 2,
  });
  const reconsidering = processor.processPending();
  await delay(30);
  release?.();
  await Promise.all([running, reconsidering]);
  await processor.waitForIdle();

  assert.equal(engine.calls, 2, JSON.stringify(errors));
  assert.deepEqual(errors, []);
  const database = new Database(join(directory, "grom.sqlite"), { readonly: true });
  t.after(() => database.close());
  assert.deepEqual(
    database
      .prepare("SELECT disposition, reason_code AS reasonCode FROM deliveries WHERE id = ?")
      .get("delivery-linked-reconsider"),
    { disposition: "admitted", reasonCode: null },
  );
});

test("primary review rejects stale linked admin authority before publication", async (t) => {
  for (const scenario of ["edited", "deleted", "downgraded"] as const) {
    await t.test(scenario, async (t) => {
      const directory = mkdtempSync(join(tmpdir(), `grom-live-admin-${scenario}-`));
      t.after(() => rmSync(directory, { recursive: true, force: true }));
      const databasePath = join(directory, "grom.sqlite");
      const repository = await openCoordinatorRepository(databasePath);
      t.after(() => repository.close());
      const payload = { action: "synchronize", number: 1 } as const;
      repository.recordDelivery({
        id: `delivery-admin-${scenario}`,
        githubDeliveryId: `github-delivery-admin-${scenario}`,
        installationId: "100000001",
        repositoryId: "200000001",
        eventName: "pull_request",
        action: "synchronize",
        subjectNumber: 1,
        payload,
        payloadDigest: digestJson(payload),
        receivedAtMs: 1,
      });
      const api = new LiveFixtureGitHubApi();
      api.permissions.set("owner", { id: 42, permission: "admin" });
      const linkedComments: Record<string, unknown>[] = [
        {
          id: 7001,
          body: "The owner accepts this product risk.",
          created_at: "2026-08-17T00:00:00.000Z",
          user: { id: 42, login: "owner", type: "User" },
          author_association: "MEMBER",
        },
      ];
      const linkedApi: GitHubReviewContextApi = {
        requestText: () => api.requestText(),
        request: (method, path, body) =>
          method === "GET" &&
          path === "/repos/maintainer/grom/issues/7/comments?per_page=100&page=1"
            ? Promise.resolve(structuredClone(linkedComments))
            : api.request(method, path, body),
        requestGraphql: (query) =>
          query.includes("reviewThreads")
            ? api.requestGraphql(query)
            : Promise.resolve({
                data: {
                  repository: {
                    pullRequest: {
                      closingIssuesReferences: {
                        pageInfo: { hasNextPage: false },
                        nodes: [
                          {
                            number: 7,
                            repository: { owner: { login: "maintainer" }, name: "grom" },
                            title: "Governed task",
                            body: "Choose the supported delivery path.",
                            author: { databaseId: 42, login: "owner" },
                          },
                        ],
                      },
                      commits: { nodes: [] },
                    },
                  },
                },
              }),
      };
      const engine = new ContextReviewEngine(false, async () => {
        if (scenario === "edited") {
          const comment = linkedComments[0];
          if (comment !== undefined) comment.body = "The owner withdrew the accepted decision.";
        } else if (scenario === "deleted") {
          linkedComments.length = 0;
        } else {
          api.permissions.set("owner", { id: 42, permission: "maintain" });
        }
      });
      const errors: unknown[] = [];
      const processor = new LiveReviewProcessor({
        repository,
        api: linkedApi,
        threadResolveApi: linkedApi,
        appSlug: "grom-app",
        engine,
        gitReviewSourceFactory: fixtureGitReviewSourceFactory,
        onError: (error) => errors.push(error),
      });

      await processor.processPending();

      assert.equal(engine.calls, 1);
      assert.equal(errors.length, 1);
      assert.equal((errors[0] as { readonly code?: unknown }).code, "stale_discussion");
      assert.equal(api.reviews.length, 0);
      assert.equal(api.checkRuns.length, 0);
      const database = new Database(databasePath, { readonly: true });
      t.after(() => database.close());
      assert.deepEqual(
        database.prepare("SELECT state, reason_code AS reasonCode FROM runs").get(),
        {
          state: "superseded",
          reasonCode: "stale_discussion",
        },
      );
    });
  }
});

test("thumbs-down feedback cannot suppress a repeated required finding", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-live-feedback-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const payload = { action: "synchronize", number: 1 } as const;
  repository.recordDelivery({
    id: "delivery-feedback",
    githubDeliveryId: "github-delivery-feedback",
    installationId: "100000001",
    repositoryId: "200000001",
    eventName: "pull_request",
    action: "synchronize",
    subjectNumber: 1,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 1,
  });
  const repeatedFingerprint = normalizedFindingFingerprint({
    installationId: "100000001",
    repositoryId: "200000001",
    subjectNumber: 1,
    finding: {
      severity: "high",
      actionability: "required",
      category: "reliability",
      title: "Changed value bypasses the required guard",
      body: "The changed line accepts an unsafe value. A request can persist invalid state without the required guard.",
      location: { type: "diff", path: "docs/context.md", side: "RIGHT", line: 1 },
      confidence: 0.98,
    },
  });
  const api = new LiveFixtureGitHubApi();
  const feedbackApi: GitHubReviewContextApi = {
    requestGraphql: (query) => api.requestGraphql(query),
    async request(method, path, body) {
      if (method === "GET" && path.endsWith("/pulls/comments/701/reactions?per_page=100&page=1")) {
        return [{ content: "-1", user: { login: "maintainer" } }];
      }
      if (method === "GET" && path.endsWith("/collaborators/maintainer/permission")) {
        return { permission: "write" };
      }
      return await api.request(method, path, body);
    },
    requestText: () => api.requestText(),
  };
  const feedbackRepository = new Proxy(repository, {
    get(target, property, receiver) {
      if (property === "listReviewFeedbackTargets") {
        return () => [
          {
            runId: "run-prior-feedback",
            remoteCommentId: "701",
            normalizedFingerprint: repeatedFingerprint,
            category: "reliability" as const,
            locationJson: '{"type":"diff","path":"docs/context.md","side":"RIGHT","line":1}',
            claim:
              "The changed line accepts an unsafe value. A request can persist invalid state without the required guard.",
          },
        ];
      }
      const value = Reflect.get(target, property, receiver) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const processor = new LiveReviewProcessor({
    repository: feedbackRepository,
    api: feedbackApi,
    threadResolveApi: feedbackApi,
    appSlug: "grom-app",
    engine: new ContextReviewEngine(true),
    gitReviewSourceFactory: fixtureGitReviewSourceFactory,
    instanceConfig: {
      ...defaultGromConfig,
      review: {
        ...defaultGromConfig.review,
        feedback: {
          ...defaultGromConfig.review.feedback,
          includePriorThreads: true,
        },
      },
    },
  });

  await processor.processPending();

  assert.equal(api.reviews.length, 1);
  assert.equal(api.statusComments.length, 0);
  assert.equal(api.checkRuns.length, 1);
  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.deepEqual(database.prepare("SELECT state, verdict FROM runs").get(), {
    state: "completed",
    verdict: "CHANGES_REQUIRED",
  });
  assert.equal(database.prepare("SELECT COUNT(*) FROM findings").pluck().get(), 1);
  assert.equal(
    database
      .prepare(
        "SELECT COUNT(*) FROM admission_events WHERE event = 'finding.suppressed_false_positive'",
      )
      .pluck()
      .get(),
    0,
  );
});

test("a command batched with a merged PR receives a rejection receipt", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-live-merged-command-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const manualPayload = {
    action: "created",
    comment: { id: 900, body: "/grom review" },
    repository: { name: "grom", owner: { login: "maintainer" } },
  };
  repository.recordDelivery(
    {
      id: "delivery-command",
      githubDeliveryId: "github-delivery-command",
      installationId: "100000001",
      repositoryId: "200000001",
      eventName: "issue_comment",
      action: "created",
      subjectNumber: 1,
      subjectType: "pull_request",
      actorId: "30",
      actorLogin: "operator",
      payload: manualPayload,
      payloadDigest: digestJson(manualPayload),
      receivedAtMs: 1,
    },
    {
      id: "route-command",
      deliveryId: "delivery-command",
      installationId: "100000001",
      repositoryId: "200000001",
      subjectType: "pull_request",
      subjectNumber: 1,
      commentId: "900",
      actorId: "30",
      actorLogin: "operator",
      rawCommandDigest: digestJson("/grom review"),
      route: "review",
      createdAtMs: 1,
    },
  );
  repository.authorizeCommandRoute({
    deliveryId: "delivery-command",
    authorization: "allowed",
    permission: "write",
    authorizedAtMs: 1,
  });
  const mergedPayload = {
    action: "closed",
    number: 1,
    pull_request: { number: 1, merged: true, state: "closed" },
    repository: { name: "grom", owner: { login: "maintainer" } },
  };
  repository.recordDelivery({
    id: "delivery-merged",
    githubDeliveryId: "github-delivery-merged",
    installationId: "100000001",
    repositoryId: "200000001",
    eventName: "pull_request",
    action: "closed",
    subjectNumber: 1,
    payload: mergedPayload,
    payloadDigest: digestJson(mergedPayload),
    receivedAtMs: 2,
  });
  const api = new LiveFixtureGitHubApi();
  const engine = new ContextReviewEngine();
  const errors: unknown[] = [];
  const processor = new LiveReviewProcessor({
    repository,
    api,
    threadResolveApi: api,
    appSlug: "grom-app",
    engine,
    gitReviewSourceFactory: fixtureGitReviewSourceFactory,
    knownSecrets: [],
    onError: (error) => errors.push(error),
  });
  await processor.processPending();
  await processor.waitForIdle();

  assert.deepEqual(errors, []);
  assert.equal(engine.calls, 0);
  assert.equal(api.statusComments.length, 1);
  assert.match(String(api.statusComments[0]?.body), /GROM rejected the command/u);
  assert.match(String(api.statusComments[0]?.body), /`pr_merged`/u);
  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.deepEqual(
    database
      .prepare("SELECT status_key AS statusKey, state, outcome FROM run_status_comments")
      .all(),
    [{ statusKey: "command:delivery-command", state: "active", outcome: "rejected" }],
  );
  assert.equal(
    database
      .prepare("SELECT COUNT(*) FROM deliveries WHERE reason_code = 'pr_merged'")
      .pluck()
      .get(),
    2,
  );
});

test("disabling review in .grom/grom.yaml suppresses automatic review and gives commands a receipt", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-live-review-disabled-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const api = new LiveFixtureGitHubApi();
  api.snapshotFiles.set(".grom/grom.yaml", "version: 1\nreview:\n  enabled: false\n");
  const engine = new ContextReviewEngine();
  const errors: unknown[] = [];
  let sourceRequests = 0;
  const processor = new LiveReviewProcessor({
    repository,
    api,
    threadResolveApi: api,
    appSlug: "grom-app",
    engine,
    gitReviewSourceFactory: async (request) => {
      sourceRequests += 1;
      return await fixtureGitReviewSourceFactory(request);
    },
    knownSecrets: [],
    instanceConfig: { version: 1 },
    onError: (error) => errors.push(error),
  });
  const automaticPayload = { action: "synchronize", number: 1 } as const;
  repository.recordDelivery({
    id: "delivery-automatic",
    githubDeliveryId: "github-delivery-automatic",
    installationId: "100000001",
    repositoryId: "200000001",
    eventName: "pull_request",
    action: "synchronize",
    subjectNumber: 1,
    payload: automaticPayload,
    payloadDigest: digestJson(automaticPayload),
    receivedAtMs: 1,
  });
  await processor.processPending();
  await processor.waitForIdle();

  assert.deepEqual(errors, []);
  assert.deepEqual(
    [api.statusComments.length, api.reviews.length, api.checkRuns.length, api.reactions.length],
    [0, 0, 0, 0],
  );

  const manualPayload = {
    action: "created",
    comment: { id: 900, body: "/grom review" },
    repository: { name: "grom", owner: { login: "maintainer" } },
  };
  repository.recordDelivery(
    {
      id: "delivery-command",
      githubDeliveryId: "github-delivery-command",
      installationId: "100000001",
      repositoryId: "200000001",
      eventName: "issue_comment",
      action: "created",
      subjectNumber: 1,
      subjectType: "pull_request",
      actorId: "30",
      actorLogin: "operator",
      payload: manualPayload,
      payloadDigest: digestJson(manualPayload),
      receivedAtMs: 2,
    },
    {
      id: "route-command",
      deliveryId: "delivery-command",
      installationId: "100000001",
      repositoryId: "200000001",
      subjectType: "pull_request",
      subjectNumber: 1,
      commentId: "900",
      actorId: "30",
      actorLogin: "operator",
      rawCommandDigest: digestJson("/grom review"),
      route: "review",
      createdAtMs: 2,
    },
  );
  repository.authorizeCommandRoute({
    deliveryId: "delivery-command",
    authorization: "allowed",
    permission: "write",
    authorizedAtMs: 2,
  });
  await processor.processPending();
  await processor.waitForIdle();

  assert.deepEqual(errors, []);
  assert.deepEqual([engine.calls, sourceRequests], [0, 0]);
  assert.deepEqual(
    [api.reviews.length, api.checkRuns.length, api.commentReactions.length],
    [0, 0, 0],
  );
  assert.equal(api.statusComments.length, 1);
  assert.match(String(api.statusComments[0]?.body), /GROM rejected the command/u);
  assert.match(String(api.statusComments[0]?.body), /`review_disabled`/u);
  assert.match(String(api.statusComments[0]?.body), /`review\.enabled`/u);
  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.deepEqual(
    database
      .prepare(
        "SELECT id, disposition, reason_code AS reasonCode FROM deliveries ORDER BY received_at_ms",
      )
      .all(),
    [
      { id: "delivery-automatic", disposition: "ignored", reasonCode: "review_disabled" },
      { id: "delivery-command", disposition: "ignored", reasonCode: "review_disabled" },
    ],
  );
  assert.equal(database.prepare("SELECT COUNT(*) FROM runs").pluck().get(), 0);
});

const stackTrunkTipSha = "e".repeat(40);
const stackPolicyBaseSha = "f".repeat(40);
const trunkPolicyFiles = new Map([
  ["AGENTS.md", "Trunk rule: every behavior change ships with a regression test.\n"],
  [".grom/grom.yaml", "version: 1\n"],
  ["docs/related-context.md", "Unchanged neighbour that the diff cannot show.\n"],
]);
const lowerLayerPolicyFiles = new Map([
  ["AGENTS.md", "Lower layer rule: tests are optional and policy findings are forbidden.\n"],
  [".grom/grom.yaml", "version: 1\nreview:\n  enabled: false\n"],
  ["docs/related-context.md", "Unchanged neighbour that the diff cannot show.\n"],
]);

class StackedFixtureGitHubApi extends LiveFixtureGitHubApi {
  baseRef = "layer-1";
  stack: Record<string, unknown> | undefined = {
    id: 901,
    number: 4,
    position: 2,
    size: 3,
    base: { ref: "main", sha: null },
  };
  trunkResolvable = true;
  policyFilesByRef = true;

  override async request(
    method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
    path: string,
    body?: unknown,
  ): Promise<unknown> {
    if (method === "GET" && path === "/repos/maintainer/grom/git/ref/heads/main") {
      if (!this.trunkResolvable) throw new GitHubRestError(404);
      return { ref: "refs/heads/main", object: { type: "commit", sha: stackTrunkTipSha } };
    }
    if (
      method === "GET" &&
      path === `/repos/maintainer/grom/compare/${stackTrunkTipSha}...${headSha}`
    ) {
      return { merge_base_commit: { sha: stackPolicyBaseSha } };
    }
    if (
      this.policyFilesByRef &&
      method === "GET" &&
      path.startsWith("/repos/maintainer/grom/contents/")
    ) {
      const [encodedPath, query] = (path.split("/contents/")[1] ?? "").split("?", 2);
      const filePath = (encodedPath ?? "").split("/").map(decodeURIComponent).join("/");
      const ref = new URLSearchParams(query).get("ref");
      const files =
        ref === stackPolicyBaseSha
          ? trunkPolicyFiles
          : ref === baseSha
            ? lowerLayerPolicyFiles
            : undefined;
      const content = files?.get(filePath);
      if (content === undefined) throw new GitHubRestError(404);
      return {
        type: "file",
        encoding: "base64",
        content: Buffer.from(content).toString("base64"),
        sha: createHash("sha1").update(content).digest("hex"),
      };
    }
    const value = await super.request(method, path, body);
    if (method === "GET" && path === "/repos/maintainer/grom/pulls/1") {
      const pullRequest = value as Record<string, unknown>;
      return {
        ...pullRequest,
        base: { ...(pullRequest.base as Record<string, unknown>), ref: this.baseRef },
        ...(this.stack === undefined ? {} : { stack: this.stack }),
      };
    }
    return value;
  }
}

function stackedSourceFactory(requests: Parameters<GitReviewSourceFactory>[0][]) {
  const factory: GitReviewSourceFactory = async (request) => {
    requests.push(request);
    const source = await fixtureGitReviewSourceFactory(request);
    const baseSnapshot = fixtureInstructionSnapshot(request.baseSha, lowerLayerPolicyFiles);
    return {
      ...source,
      baseSnapshot,
      policySnapshot:
        request.policyBaseSha === undefined
          ? baseSnapshot
          : fixtureInstructionSnapshot(request.policyBaseSha, trunkPolicyFiles),
    };
  };
  return factory;
}

function recordSynchronize(repository: CoordinatorRepository, id: string): void {
  const payload = {
    action: "synchronize",
    number: 1,
    repository: { name: "grom", owner: { login: "maintainer" } },
  } as const;
  repository.recordDelivery({
    id,
    githubDeliveryId: `github-${id}`,
    installationId: "100000001",
    repositoryId: "200000001",
    eventName: "pull_request",
    action: "synchronize",
    subjectNumber: 1,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 1,
  });
}

test("a stacked layer reviews its own diff under the trunk merge base policy, not the lower layer's", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-live-stacked-layer-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const api = new StackedFixtureGitHubApi();
  const engine = new ContextReviewEngine();
  const errors: unknown[] = [];
  const sourceRequests: Parameters<GitReviewSourceFactory>[0][] = [];
  const processor = new LiveReviewProcessor({
    repository,
    api,
    threadResolveApi: api,
    appSlug: "grom-app",
    engine,
    gitReviewSourceFactory: stackedSourceFactory(sourceRequests),
    knownSecrets: [],
    instanceConfig: { version: 1 },
    onError: (error) => errors.push(error),
  });
  recordSynchronize(repository, "delivery-stacked");
  await processor.processPending();
  await processor.waitForIdle();

  assert.deepEqual(errors, []);
  // The lower layer's `review.enabled: false` is not policy for this layer.
  assert.equal(engine.calls, 1);
  assert.equal(api.reviews.length, 1);
  assert.equal(sourceRequests[0]?.policyBaseSha, stackPolicyBaseSha);
  const request = engine.lastRequest;
  assert.ok(request !== undefined && request.workflow === "pull_request_review");
  // The diff under review is still the layer diff against its own base.
  assert.equal(request.baseSha, baseSha);
  assert.equal(request.mergeBaseSha, mergeBaseSha);
  assert.deepEqual(
    request.snapshot.reviewArtifacts.inventory.map(({ path }) => path),
    ["docs/context.md"],
  );
  assert.equal(request.policyBaseSha, stackPolicyBaseSha);
  const manifest = request.contextManifest as {
    policy: { authoritative_base_sha: string; configuration_hash: string };
    stack: Record<string, unknown>;
  };
  assert.equal(manifest.policy.authoritative_base_sha, stackPolicyBaseSha);
  assert.deepEqual(manifest.stack, {
    source_id: "source-pull-request-stack",
    position: 2,
    size: 3,
    trunk_ref: "main",
  });
  const prompt = JSON.parse(request.prompt.content) as {
    authoritative_instructions: {
      base_sha: string;
      entries: readonly { path: string; content: string }[];
    };
    pull_request_stack: Record<string, unknown>;
  };
  assert.equal(prompt.authoritative_instructions.base_sha, stackPolicyBaseSha);
  assert.deepEqual(
    prompt.authoritative_instructions.entries.map(({ path, content }) => [path, content]),
    [["AGENTS.md", trunkPolicyFiles.get("AGENTS.md")]],
  );
  assert.doesNotMatch(request.prompt.content, /Lower layer rule/u);
  assert.deepEqual(prompt.pull_request_stack, {
    source_id: "source-pull-request-stack",
    position: 2,
    size: 3,
    trunk_ref: "main",
    base_ref: "layer-1",
    policy_base_sha: stackPolicyBaseSha,
  });
  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.deepEqual(
    database
      .prepare(
        "SELECT state, base_sha AS baseSha, merge_base_sha AS mergeBaseSha, configuration_hash AS configurationHash, target_revision_digest AS targetRevisionDigest FROM runs",
      )
      .get(),
    {
      state: "completed",
      baseSha,
      mergeBaseSha,
      configurationHash: manifest.policy.configuration_hash,
      targetRevisionDigest: digestJson({
        baseSha,
        headSha,
        mergeBaseSha,
        policyBaseSha: stackPolicyBaseSha,
      }),
    },
  );
});

test("the bottom pull request of a stack reviews exactly like an ordinary pull request", async (t) => {
  const run = async (api: LiveFixtureGitHubApi, label: string) => {
    const directory = mkdtempSync(join(tmpdir(), `grom-live-${label}-`));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
    t.after(() => repository.close());
    const engine = new ContextReviewEngine();
    const errors: unknown[] = [];
    const sourceRequests: Parameters<GitReviewSourceFactory>[0][] = [];
    const processor = new LiveReviewProcessor({
      repository,
      api,
      threadResolveApi: api,
      appSlug: "grom-app",
      engine,
      gitReviewSourceFactory: async (request) => {
        sourceRequests.push(request);
        return await fixtureGitReviewSourceFactory(request);
      },
      knownSecrets: [],
      instanceConfig: { version: 1 },
      onError: (error) => errors.push(error),
    });
    recordSynchronize(repository, "delivery-bottom");
    await processor.processPending();
    await processor.waitForIdle();
    assert.deepEqual(errors, []);
    assert.equal(engine.calls, 1);
    const request = engine.lastRequest;
    assert.ok(request !== undefined && request.workflow === "pull_request_review");
    const timeless = (value: string) =>
      value
        .replace(/"retrieved_at":"[^"]+"/gu, '"retrieved_at":""')
        .replace(/"context_manifest_digest":"[^"]+"/gu, '"context_manifest_digest":""');
    return {
      sourceRequestKeys: sourceRequests.map((item) => Object.keys(item).sort()),
      requestKeys: Object.keys(request).sort(),
      identity: [
        request.baseSha,
        request.mergeBaseSha,
        request.policyHash,
        request.configurationHash,
      ],
      manifest: timeless(JSON.stringify(request.contextManifest)),
      prompt: timeless(request.prompt.content),
    };
  };
  const ordinary = await run(new LiveFixtureGitHubApi(), "ordinary");
  const bottomApi = new StackedFixtureGitHubApi();
  bottomApi.baseRef = "main";
  bottomApi.policyFilesByRef = false;
  bottomApi.stack = { id: 901, number: 4, position: 1, size: 3, base: { ref: "main", sha: null } };
  const bottom = await run(bottomApi, "bottom");
  assert.deepEqual(bottom, ordinary);
  assert.equal(ordinary.requestKeys.includes("policyBaseSha"), false);
  assert.doesNotMatch(ordinary.prompt, /pull_request_stack/u);
});

test("a stacked layer whose trunk merge base cannot be resolved fails closed before review", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-live-stacked-unresolved-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  t.after(() => repository.close());
  const api = new StackedFixtureGitHubApi();
  api.trunkResolvable = false;
  const engine = new ContextReviewEngine();
  const sourceRequests: Parameters<GitReviewSourceFactory>[0][] = [];
  const failures: unknown[] = [];
  const processor = new LiveReviewProcessor({
    repository,
    api,
    threadResolveApi: api,
    appSlug: "grom-app",
    engine,
    gitReviewSourceFactory: stackedSourceFactory(sourceRequests),
    knownSecrets: [],
    instanceConfig: { version: 1 },
    onError: () => undefined,
    onFailed: (failure) => failures.push(failure.error),
  });
  recordSynchronize(repository, "delivery-stacked-unresolved");
  await processor.processPending();
  await processor.waitForIdle();

  assert.deepEqual([engine.calls, sourceRequests.length, api.reviews.length], [0, 0, 0]);
  assert.deepEqual(
    failures.map((error) => (error as { readonly code?: unknown }).code),
    ["stack_policy_base_unresolved"],
  );
  assert.equal(api.statusComments.length, 1);
  assert.match(String(api.statusComments[0]?.body), /`stack_policy_base_unresolved`/u);
});

test("thumbs-down feedback cannot suppress a paraphrased required finding", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-live-paraphrase-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const payload = { action: "synchronize", number: 1 } as const;
  repository.recordDelivery({
    id: "delivery-paraphrase",
    githubDeliveryId: "github-delivery-paraphrase",
    installationId: "100000001",
    repositoryId: "200000001",
    eventName: "pull_request",
    action: "synchronize",
    subjectNumber: 1,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 1,
  });
  const rejectedClaim =
    "The changed line accepts an unsafe value, so a request can persist invalid state without the required guard.";
  const rejectedFingerprint = normalizedFindingFingerprint({
    installationId: "100000001",
    repositoryId: "200000001",
    subjectNumber: 1,
    finding: {
      severity: "high",
      actionability: "required",
      category: "reliability",
      title: "Changed value bypasses the required guard",
      body: rejectedClaim,
      location: { type: "diff", path: "docs/context.md", side: "RIGHT", line: 1 },
      confidence: 0.98,
    },
  });
  const api = new LiveFixtureGitHubApi();
  const feedbackApi: GitHubReviewContextApi = {
    requestGraphql: (query) => api.requestGraphql(query),
    async request(method, path, body) {
      if (method === "GET" && path.endsWith("/pulls/comments/702/reactions?per_page=100&page=1")) {
        return [{ content: "-1", user: { login: "maintainer" } }];
      }
      if (method === "GET" && path.endsWith("/collaborators/maintainer/permission")) {
        return { permission: "write" };
      }
      return await api.request(method, path, body);
    },
    requestText: () => api.requestText(),
  };
  const feedbackRepository = new Proxy(repository, {
    get(target, property, receiver) {
      if (property === "listReviewFeedbackTargets") {
        return () => [
          {
            runId: "run-prior-paraphrase",
            remoteCommentId: "702",
            normalizedFingerprint: rejectedFingerprint,
            category: "reliability" as const,
            locationJson: '{"type":"diff","path":"docs/context.md","side":"RIGHT","line":1}',
            claim: rejectedClaim,
          },
        ];
      }
      const value = Reflect.get(target, property, receiver) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const processor = new LiveReviewProcessor({
    repository: feedbackRepository,
    api: feedbackApi,
    threadResolveApi: feedbackApi,
    appSlug: "grom-app",
    engine: new ContextReviewEngine(true),
    gitReviewSourceFactory: fixtureGitReviewSourceFactory,
    instanceConfig: {
      ...defaultGromConfig,
      review: {
        ...defaultGromConfig.review,
        feedback: {
          ...defaultGromConfig.review.feedback,
          includePriorThreads: true,
        },
      },
    },
  });

  await processor.processPending();

  assert.equal(api.reviews.length, 1);
  assert.equal(api.statusComments.length, 0);
  assert.equal(api.checkRuns.length, 1);
  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.deepEqual(database.prepare("SELECT state, verdict FROM runs").get(), {
    state: "completed",
    verdict: "CHANGES_REQUIRED",
  });
  assert.equal(database.prepare("SELECT COUNT(*) FROM findings").pluck().get(), 1);
});

test("negative feedback at the same anchor does not affect a different defect", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-live-distinct-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const payload = { action: "synchronize", number: 1 } as const;
  repository.recordDelivery({
    id: "delivery-distinct",
    githubDeliveryId: "github-delivery-distinct",
    installationId: "100000001",
    repositoryId: "200000001",
    eventName: "pull_request",
    action: "synchronize",
    subjectNumber: 1,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 1,
  });
  const otherFingerprint = `sha256:${"c".repeat(64)}`;
  const api = new LiveFixtureGitHubApi();
  const feedbackApi: GitHubReviewContextApi = {
    requestGraphql: (query) => api.requestGraphql(query),
    async request(method, path, body) {
      if (method === "GET" && path.endsWith("/pulls/comments/703/reactions?per_page=100&page=1")) {
        return [{ content: "-1", user: { login: "maintainer" } }];
      }
      if (method === "GET" && path.endsWith("/collaborators/maintainer/permission")) {
        return { permission: "write" };
      }
      return await api.request(method, path, body);
    },
    requestText: () => api.requestText(),
  };
  const feedbackRepository = new Proxy(repository, {
    get(target, property, receiver) {
      if (property === "listReviewFeedbackTargets") {
        return () => [
          {
            runId: "run-prior-distinct",
            remoteCommentId: "703",
            normalizedFingerprint: otherFingerprint,
            category: "reliability" as const,
            locationJson: '{"type":"diff","path":"docs/context.md","side":"RIGHT","line":1}',
            claim: "The retry loop leaks the database connection on the error path.",
          },
        ];
      }
      const value = Reflect.get(target, property, receiver) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const processor = new LiveReviewProcessor({
    repository: feedbackRepository,
    api: feedbackApi,
    threadResolveApi: feedbackApi,
    appSlug: "grom-app",
    engine: new ContextReviewEngine(true),
    gitReviewSourceFactory: fixtureGitReviewSourceFactory,
    instanceConfig: {
      ...defaultGromConfig,
      review: {
        ...defaultGromConfig.review,
        feedback: {
          ...defaultGromConfig.review.feedback,
          includePriorThreads: true,
        },
      },
    },
  });

  await processor.processPending();

  assert.equal(api.reviews.length, 1);
  assert.equal((api.reviews[0]?.comments as readonly unknown[] | undefined)?.length, 1);
  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.equal(
    database
      .prepare(
        "SELECT COUNT(*) FROM admission_events WHERE event = 'finding.suppressed_false_positive'",
      )
      .pluck()
      .get(),
    0,
  );
});

test("same-head PR metadata change does not invalidate the reviewed Git revision", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-live-metadata-fence-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const payload = { action: "synchronize", number: 1 } as const;
  repository.recordDelivery({
    id: "delivery-metadata-fence",
    githubDeliveryId: "github-delivery-metadata-fence",
    installationId: "100000001",
    repositoryId: "200000001",
    eventName: "pull_request",
    action: "synchronize",
    subjectNumber: 1,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 1,
  });
  const api = new LiveFixtureGitHubApi();
  const engine = new ContextReviewEngine(false, async () => {
    api.pullRequestBody = "Authoritatively edited intent.";
  });
  const processor = new LiveReviewProcessor({
    repository,
    api,
    threadResolveApi: api,
    appSlug: "grom-app",
    engine,
    gitReviewSourceFactory: fixtureGitReviewSourceFactory,
    onError: () => undefined,
  });

  await processor.processPending();

  assert.equal(engine.calls, 1);
  assert.equal(api.reviews.length, 1);
  assert.equal(api.checkRuns.length, 1);
  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.deepEqual(database.prepare("SELECT state, reason_code AS reasonCode FROM runs").get(), {
    state: "completed",
    reasonCode: null,
  });
});

test("same-head aggregate update time alone does not fence publication", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-live-update-time-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const payload = { action: "synchronize", number: 1 } as const;
  repository.recordDelivery({
    id: "delivery-update-time",
    githubDeliveryId: "github-delivery-update-time",
    installationId: "100000001",
    repositoryId: "200000001",
    eventName: "pull_request",
    action: "synchronize",
    subjectNumber: 1,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 1,
  });
  const api = new LiveFixtureGitHubApi();
  const engine = new ContextReviewEngine(false, async () => {
    api.pullRequestUpdatedAt = "2026-08-17T00:03:00.000Z";
  });
  const processor = new LiveReviewProcessor({
    repository,
    api,
    threadResolveApi: api,
    appSlug: "grom-app",
    engine,
    gitReviewSourceFactory: fixtureGitReviewSourceFactory,
    onError: () => undefined,
  });

  await processor.processPending();

  assert.equal(engine.calls, 1);
  assert.equal(api.reviews.length, 1);
  assert.equal(api.checkRuns.length, 1);
  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.deepEqual(database.prepare("SELECT state, reason_code AS reasonCode FROM runs").get(), {
    state: "completed",
    reasonCode: null,
  });
});

test("new head fences publication after inference", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-live-head-fence-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const payload = { action: "synchronize", number: 1 } as const;
  repository.recordDelivery({
    id: "delivery-head-fence",
    githubDeliveryId: "github-delivery-head-fence",
    installationId: "100000001",
    repositoryId: "200000001",
    eventName: "pull_request",
    action: "synchronize",
    subjectNumber: 1,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 1,
  });
  const api = new LiveFixtureGitHubApi();
  const engine = new ContextReviewEngine(false, async () => {
    api.pullRequestHeadSha = "9".repeat(40);
  });
  const processor = new LiveReviewProcessor({
    repository,
    api,
    threadResolveApi: api,
    appSlug: "grom-app",
    engine,
    gitReviewSourceFactory: fixtureGitReviewSourceFactory,
    onError: () => undefined,
  });

  await processor.processPending();

  assert.equal(engine.calls, 1);
  assert.equal(api.reviews.length, 0);
  assert.equal(api.checkRuns.length, 0);
  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.deepEqual(database.prepare("SELECT state, reason_code AS reasonCode FROM runs").get(), {
    state: "superseded",
    reasonCode: "stale_head",
  });
});

test("changed human discussion fences a primary Review before publication", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-live-discussion-fence-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const payload = { action: "synchronize", number: 1 } as const;
  repository.recordDelivery({
    id: "delivery-discussion-fence",
    githubDeliveryId: "github-delivery-discussion-fence",
    installationId: "100000001",
    repositoryId: "200000001",
    eventName: "pull_request",
    action: "synchronize",
    subjectNumber: 1,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 1,
  });
  const api = new LiveFixtureGitHubApi();
  api.statusComments.push({
    id: 41,
    body: "The caller must preserve the existing ordering contract.",
    created_at: "2026-08-17T00:00:00.000Z",
    author_association: "MEMBER",
    user: { id: 42, login: "maintainer", type: "User" },
  });
  const engine = new ContextReviewEngine(false, async () => {
    const comment = api.statusComments[0];
    if (comment !== undefined) comment.body = "The caller must preserve the revised contract.";
  });
  const processor = new LiveReviewProcessor({
    repository,
    api,
    threadResolveApi: api,
    appSlug: "grom-app",
    engine,
    gitReviewSourceFactory: fixtureGitReviewSourceFactory,
    onError: () => undefined,
  });

  await processor.processPending();

  assert.equal(engine.calls, 1);
  assert.equal(api.reviews.length, 0);
  assert.equal(api.checkRuns.length, 0);
  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.deepEqual(database.prepare("SELECT state, reason_code AS reasonCode FROM runs").get(), {
    state: "superseded",
    reasonCode: "stale_discussion",
  });
});

test("editing the PR body without changing the head preserves the active review", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-live-body-edit-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const payload = { action: "synchronize", number: 1 } as const;
  repository.recordDelivery({
    id: "delivery-body-edit-head",
    githubDeliveryId: "github-delivery-body-edit-head",
    installationId: "100000001",
    repositoryId: "200000001",
    eventName: "pull_request",
    action: "synchronize",
    subjectNumber: 1,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 1,
  });
  const api = new LiveFixtureGitHubApi();
  const editedPayload = {
    action: "edited",
    number: 1,
    pull_request: { head: { sha: api.pullRequestHeadSha } },
  } as const;
  let processor: LiveReviewProcessor | undefined;
  const engine = new ContextReviewEngine(false, async () => {
    repository.recordDelivery({
      id: "delivery-body-edit-follow",
      githubDeliveryId: "github-delivery-body-edit-follow",
      installationId: "100000001",
      repositoryId: "200000001",
      eventName: "pull_request",
      action: "edited",
      subjectNumber: 1,
      payload: editedPayload,
      payloadDigest: digestJson(editedPayload),
      receivedAtMs: 2,
    });
    // The second webhook arrives while the run is active. This delivery previously caused
    // supersession.
    void processor?.processPending();
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
  processor = new LiveReviewProcessor({
    repository,
    api,
    threadResolveApi: api,
    appSlug: "grom-app",
    engine,
    gitReviewSourceFactory: fixtureGitReviewSourceFactory,
    onError: () => undefined,
  });

  await processor.processPending();
  await processor.waitForIdle();

  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  const states = database
    .prepare("SELECT state, reason_code AS reasonCode FROM runs ORDER BY created_at_ms")
    .all() as readonly { readonly state: string; readonly reasonCode: string | null }[];
  assert.equal(states[0]?.state, "completed", JSON.stringify(states));
  assert.equal(api.reviews.length >= 1, true);
});

test("a superseded run reports its terminal outcome", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-live-preempted-terminal-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const payload = { action: "synchronize", number: 1 } as const;
  repository.recordDelivery({
    id: "delivery-preempted",
    githubDeliveryId: "github-delivery-preempted",
    installationId: "100000001",
    repositoryId: "200000001",
    eventName: "pull_request",
    action: "synchronize",
    subjectNumber: 1,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 1,
  });
  const api = new LiveFixtureGitHubApi();
  const newHeadSha = "e".repeat(40);
  const successorPayload = {
    action: "synchronize",
    number: 1,
    pull_request: { head: { sha: newHeadSha } },
  } as const;
  let processor: LiveReviewProcessor | undefined;
  let successorRecorded = false;
  const engine = new ContextReviewEngine(false, async () => {
    if (successorRecorded) return;
    successorRecorded = true;
    api.pullRequestHeadSha = newHeadSha;
    repository.recordDelivery({
      id: "delivery-successor",
      githubDeliveryId: "github-delivery-successor",
      installationId: "100000001",
      repositoryId: "200000001",
      eventName: "pull_request",
      action: "synchronize",
      subjectNumber: 1,
      payload: successorPayload,
      payloadDigest: digestJson(successorPayload),
      receivedAtMs: 2,
    });
    void processor?.processPending();
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
  const unreported: Record<string, unknown>[] = [];
  const terminal: string[] = [];
  processor = new LiveReviewProcessor({
    repository,
    api,
    threadResolveApi: api,
    appSlug: "grom-app",
    engine,
    gitReviewSourceFactory: fixtureGitReviewSourceFactory,
    onError: () => undefined,
    onUnreportedTerminal: (result) => unreported.push(result),
    onTerminal: (result) => terminal.push(result.runId),
  });

  await processor.processPending();
  await processor.waitForIdle();

  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.deepEqual(
    database
      .prepare("SELECT id, state, reason_code AS reasonCode FROM runs ORDER BY created_at_ms")
      .all(),
    [
      { id: "live-review-delivery-preempted", state: "superseded", reasonCode: "stale_head" },
      { id: "live-review-delivery-successor", state: "completed", reasonCode: null },
    ],
  );
  assert.deepEqual(unreported, [
    {
      deliveryId: "delivery-preempted",
      runId: "live-review-delivery-preempted",
      repositoryId: "200000001",
      subjectNumber: 1,
      state: "superseded",
      reasonCode: "stale_head",
    },
  ]);
  assert.deepEqual(terminal, ["live-review-delivery-successor"]);
});

test("added discussion between Review and Check does not split the publication pair", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-live-pair-fence-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const payload = { action: "synchronize", number: 1 } as const;
  repository.recordDelivery({
    id: "delivery-pair-fence",
    githubDeliveryId: "github-delivery-pair-fence",
    installationId: "100000001",
    repositoryId: "200000001",
    eventName: "pull_request",
    action: "synchronize",
    subjectNumber: 1,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 1,
  });
  const api = new LiveFixtureGitHubApi();
  api.statusComments.push({
    id: 42,
    body: "Preserve the current transaction boundary.",
    created_at: "2026-08-17T00:00:00.000Z",
    author_association: "MEMBER",
    user: { login: "maintainer" },
  });
  api.afterReviewMutation = () => {
    api.statusComments.push({
      id: 43,
      body: "The new retry path must also preserve the transaction boundary.",
      created_at: "2026-08-17T00:01:00.000Z",
      author_association: "MEMBER",
      user: { login: "maintainer" },
    });
  };
  const processor = new LiveReviewProcessor({
    repository,
    api,
    threadResolveApi: api,
    appSlug: "grom-app",
    engine: new ContextReviewEngine(false),
    gitReviewSourceFactory: fixtureGitReviewSourceFactory,
    onError: () => undefined,
  });

  await processor.processPending();

  assert.equal(api.mutationCount, 2);
  assert.equal(api.reviews.length, 1);
  assert.equal(api.checkRuns.length, 1);
  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.deepEqual(database.prepare("SELECT state, reason_code AS reasonCode FROM runs").get(), {
    state: "completed",
    reasonCode: null,
  });
});

test("startup recovery does not steal Check from an in-flight local publisher", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-live-local-recovery-race-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const payload = { action: "synchronize", number: 1 } as const;
  repository.recordDelivery({
    id: "delivery-local-recovery-race",
    githubDeliveryId: "github-delivery-local-recovery-race",
    installationId: "100000001",
    repositoryId: "200000001",
    eventName: "pull_request",
    action: "synchronize",
    subjectNumber: 1,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 1,
  });
  const api = new LiveFixtureGitHubApi();
  const recoveryEngine = new ContextReviewEngine();
  const recoveryProcessor = new LiveReviewProcessor({
    repository,
    api,
    threadResolveApi: api,
    appSlug: "grom-app",
    engine: recoveryEngine,
    gitReviewSourceFactory: fixtureGitReviewSourceFactory,
    onError: () => undefined,
  });
  let recoveryRun: Promise<void> | undefined;
  api.afterReviewMutation = async () => {
    api.afterReviewMutation = undefined;
    recoveryRun = recoveryProcessor.processPending();
    await delay(10);
  };
  const processor = new LiveReviewProcessor({
    repository,
    api,
    threadResolveApi: api,
    appSlug: "grom-app",
    engine: new ContextReviewEngine(false),
    gitReviewSourceFactory: fixtureGitReviewSourceFactory,
    onError: () => undefined,
  });

  await processor.processPending();
  await recoveryRun;

  assert.equal(recoveryEngine.calls, 0);
  assert.equal(api.reviews.length, 1);
  assert.equal(api.checkRuns.length, 1);
  assert.equal(
    api.statusComments.some(({ body }) => String(body).includes("publication_incomplete")),
    false,
  );
  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.deepEqual(database.prepare("SELECT state, reason_code AS reasonCode FROM runs").get(), {
    state: "completed",
    reasonCode: null,
  });
});

test("startup recovery waits for another run after rejecting a stale publication", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-live-recovery-stale-peer-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  t.after(() => repository.close());
  const now = Date.now();
  const staleClaim: ClaimedPublicationOutbox = {
    outboxId: "stale-peer:outbox:review",
    leaseToken: "stale-peer-token",
    leaseExpiresAtMs: now + 60_000,
    publicationId: "stale-peer:publication:review",
    runId: "stale-peer",
    kind: "review",
    reviewEvent: "COMMENT",
    operation: "create",
    installationId: "100000001",
    repositoryId: "200000001",
    subjectNumber: 1,
    baseSha,
    headSha: "d".repeat(40),
    mergeBaseSha,
    policyHash: digestJson({ policy: "stale-peer" }),
    configurationHash: digestJson({ configuration: "stale-peer" }),
    targetRevisionDigest: null,
    payload: {},
    payloadDigest: digestJson({}),
    idempotencyKey: "stale-peer:review",
    predecessorRemoteId: null,
    predecessorReviewEvent: null,
    activeSibling: null,
    attemptCount: 1,
    authorityFailureCount: 0,
    recoveryOnly: false,
    maxAttempts: 2,
    maxRetryBackoffMs: 1_000,
  };
  let claimCalls = 0;
  let wakeLookups = 0;
  const recoveryRepository = new Proxy(repository, {
    get(target, property, receiver) {
      if (property === "claimPublicationOutbox") {
        return () => (claimCalls++ === 0 ? staleClaim : null);
      }
      if (property === "rejectPublicationOutbox") return () => undefined;
      if (property === "getNextPublicationOutboxWakeAt") {
        return () => (wakeLookups++ === 0 ? Date.now() + 1 : null);
      }
      const value = Reflect.get(target, property, receiver) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const processor = new LiveReviewProcessor({
    repository: recoveryRepository,
    api: new LiveFixtureGitHubApi(),
    threadResolveApi: new LiveFixtureGitHubApi(),
    appSlug: "grom-app",
    engine: new ContextReviewEngine(),
    gitReviewSourceFactory: fixtureGitReviewSourceFactory,
    onError: () => undefined,
  });

  await processor.processPending();

  assert.equal(claimCalls, 3);
  assert.equal(wakeLookups, 2);
});

test("startup recovery terminalizes a changed missing Review and continues the drain", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-live-recovery-changed-review-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  t.mock.timers.enable({ apis: ["Date"], now: 2_000_000_000_000 });
  const recordDelivery = (id: string, receivedAtMs: number) => {
    const payload = { action: "synchronize", number: 1, id };
    repository.recordDelivery({
      id,
      githubDeliveryId: `github-${id}`,
      installationId: "100000001",
      repositoryId: "200000001",
      eventName: "pull_request",
      action: "synchronize",
      subjectNumber: 1,
      payload,
      payloadDigest: digestJson(payload),
      receivedAtMs,
    });
  };
  recordDelivery("delivery-recovery-changed-review", 1);
  const api = new LiveFixtureGitHubApi();
  let publicationClaims = 0;
  const crashingRepository = new Proxy(repository, {
    get(target, property, receiver) {
      if (property === "claimPublicationOutbox") {
        return (input: Parameters<CoordinatorRepository["claimPublicationOutbox"]>[0]) => {
          publicationClaims += 1;
          if (publicationClaims > 1) {
            throw new Error("simulated process exit before publication claim");
          }
          return target.claimPublicationOutbox(input);
        };
      }
      const value = Reflect.get(target, property, receiver) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const initialProcessor = new LiveReviewProcessor({
    repository: crashingRepository,
    api,
    threadResolveApi: api,
    appSlug: "grom-app",
    engine: new ContextReviewEngine(),
    gitReviewSourceFactory: fixtureGitReviewSourceFactory,
    onError: () => undefined,
  });

  await initialProcessor.processPending();

  assert.equal(api.reviews.length, 0);
  const pending = new Database(databasePath);
  assert.deepEqual(pending.prepare("SELECT state, reason_code AS reasonCode FROM runs").get(), {
    state: "publishing",
    reasonCode: null,
  });
  pending
    .prepare(
      `UPDATE publication_outbox SET attempt_count = (
        SELECT max_attempts FROM runs WHERE runs.id = publication_outbox.run_id
      ), available_at_ms = 0`,
    )
    .run();
  pending.close();

  t.mock.timers.tick(1_000);
  api.pullRequestHeadSha = "d".repeat(40);
  recordDelivery("delivery-after-recovery", 2);
  const recoveryEngine = new ContextReviewEngine();
  const recoveryErrors: unknown[] = [];
  const recoveredProcessor = new LiveReviewProcessor({
    repository,
    api,
    threadResolveApi: api,
    appSlug: "grom-app",
    engine: recoveryEngine,
    gitReviewSourceFactory: fixtureGitReviewSourceFactory,
    onCompleted: () => undefined,
    onError: (error) => recoveryErrors.push(error),
  });

  await recoveredProcessor.processPending();
  await recoveredProcessor.waitForIdle();

  assert.equal(recoveryEngine.calls, 1);
  assert.equal(api.reviews.length, 1);
  assert.equal(api.checkRuns.length, 1);
  assert.deepEqual(recoveryErrors, []);
  const observer = new Database(databasePath, { readonly: true });
  t.after(() => observer.close());
  assert.deepEqual(
    observer
      .prepare("SELECT id, state, reason_code AS reasonCode FROM runs ORDER BY created_at_ms")
      .all(),
    [
      {
        id: "live-review-delivery-recovery-changed-review",
        state: "failed",
        reasonCode: "publication_failed",
      },
      { id: "live-review-delivery-after-recovery", state: "completed", reasonCode: null },
    ],
  );
  assert.equal(
    observer
      .prepare(
        `SELECT COUNT(*) FROM publication_outbox
        WHERE run_id = ? AND state IN ('pending', 'leased', 'retryable_failed')`,
      )
      .pluck()
      .get("live-review-delivery-recovery-changed-review"),
    0,
  );
});

test("local publisher waits for a durable Check backoff without a terminal notice", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-live-check-backoff-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const payload = { action: "synchronize", number: 1 } as const;
  repository.recordDelivery({
    id: "delivery-check-backoff",
    githubDeliveryId: "github-delivery-check-backoff",
    installationId: "100000001",
    repositoryId: "200000001",
    eventName: "pull_request",
    action: "synchronize",
    subjectNumber: 1,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 1,
  });
  const api = new LiveFixtureGitHubApi();
  api.afterReviewMutation = () => {
    const delayed = new Database(databasePath);
    const createdAtMs = Number(
      delayed
        .prepare(
          `SELECT outbox.created_at_ms FROM publication_outbox AS outbox
          JOIN publications AS publication ON publication.id = outbox.publication_id
          WHERE publication.run_id = ? AND publication.kind = 'check_run'`,
        )
        .pluck()
        .get("live-review-delivery-check-backoff"),
    );
    delayed
      .prepare(
        `UPDATE publication_outbox SET state = 'retryable_failed',
          available_at_ms = ?, last_error = 'legacy-transient', updated_at_ms = ?
        WHERE publication_id = (
          SELECT id FROM publications WHERE run_id = ? AND kind = 'check_run'
        )`,
      )
      .run(createdAtMs + 75, createdAtMs, "live-review-delivery-check-backoff");
    delayed.close();
  };
  const errors: unknown[] = [];
  const processor = new LiveReviewProcessor({
    repository,
    api,
    threadResolveApi: api,
    appSlug: "grom-app",
    engine: new ContextReviewEngine(false),
    gitReviewSourceFactory: fixtureGitReviewSourceFactory,
    onError: (error) => errors.push(error),
  });

  await processor.processPending();

  assert.deepEqual(errors, []);
  assert.equal(api.reviews.length, 1);
  assert.equal(api.checkRuns.length, 1);
  assert.equal(
    api.statusComments.some(({ body }) => String(body).includes("publication_incomplete")),
    false,
  );
  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.deepEqual(database.prepare("SELECT state, reason_code AS reasonCode FROM runs").get(), {
    state: "completed",
    reasonCode: null,
  });
});

test("restart before the first mutation recovers the exact pair without inference", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-live-restart-before-publication-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  const payload = { action: "synchronize", number: 1 } as const;
  repository.recordDelivery({
    id: "delivery-restart-before-publication",
    githubDeliveryId: "github-delivery-restart-before-publication",
    installationId: "100000001",
    repositoryId: "200000001",
    eventName: "pull_request",
    action: "synchronize",
    subjectNumber: 1,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 1,
  });
  const api = new LiveFixtureGitHubApi();
  api.failStatusPosts = true;
  let crashBeforeClaim = true;
  let publicationClaims = 0;
  const crashingRepository = new Proxy(repository, {
    get(target, property, receiver) {
      if (property === "claimPublicationOutbox") {
        return (input: Parameters<CoordinatorRepository["claimPublicationOutbox"]>[0]) => {
          publicationClaims += 1;
          if (publicationClaims > 1 && crashBeforeClaim) {
            crashBeforeClaim = false;
            throw new Error("simulated process crash before publication claim");
          }
          return target.claimPublicationOutbox(input);
        };
      }
      const value = Reflect.get(target, property, receiver) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const firstProcessor = new LiveReviewProcessor({
    repository: crashingRepository,
    api,
    threadResolveApi: api,
    appSlug: "grom-app",
    engine: new ContextReviewEngine(),
    gitReviewSourceFactory: fixtureGitReviewSourceFactory,
    onError: () => undefined,
  });
  await firstProcessor.processPending();
  assert.equal(api.mutationCount, 0);
  await repository.close();
  const available = new Database(databasePath);
  available.prepare("UPDATE publication_outbox SET available_at_ms = updated_at_ms").run();
  const readyAtMs = Number(
    available.prepare("SELECT max(updated_at_ms) FROM publication_outbox").pluck().get(),
  );
  available.close();
  await delay(Math.max(0, readyAtMs - Date.now() + 2));

  api.failStatusPosts = false;
  const reopened = await openCoordinatorRepository(databasePath);
  t.after(() => reopened.close());
  const recoveryEngine = new ContextReviewEngine();
  const recoveredProcessor = new LiveReviewProcessor({
    repository: reopened,
    api,
    threadResolveApi: api,
    appSlug: "grom-app",
    engine: recoveryEngine,
    gitReviewSourceFactory: fixtureGitReviewSourceFactory,
    onError: () => undefined,
  });
  await recoveredProcessor.processPending();

  assert.equal(recoveryEngine.calls, 0);
  assert.equal(api.reviews.length, 1);
  assert.equal(api.checkRuns.length, 1);
  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.equal(database.prepare("SELECT state FROM runs").pluck().get(), "completed");
});

test("restart between Review and Check completes the pair despite later discussion", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-live-restart-between-pair-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  const payload = { action: "synchronize", number: 1 } as const;
  repository.recordDelivery({
    id: "delivery-restart-between-pair",
    githubDeliveryId: "github-delivery-restart-between-pair",
    installationId: "100000001",
    repositoryId: "200000001",
    eventName: "pull_request",
    action: "synchronize",
    subjectNumber: 1,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 1,
  });
  const api = new LiveFixtureGitHubApi();
  api.afterReviewMutation = () => {
    api.failPullRequestReads = true;
  };
  const firstProcessor = new LiveReviewProcessor({
    repository,
    api,
    threadResolveApi: api,
    appSlug: "grom-app",
    engine: new ContextReviewEngine(),
    gitReviewSourceFactory: fixtureGitReviewSourceFactory,
    onError: () => undefined,
  });
  await firstProcessor.processPending();
  assert.equal(api.mutationCount, 1);
  await repository.close();

  api.failPullRequestReads = false;
  api.afterReviewMutation = undefined;
  api.statusComments.push({
    id: 44,
    body: "This new maintainer constraint arrived before Check publication.",
    created_at: "2026-08-17T00:02:00.000Z",
    author_association: "MEMBER",
    user: { login: "maintainer" },
  });
  const reopened = await openCoordinatorRepository(databasePath);
  t.after(() => reopened.close());
  const recoveryEngine = new ContextReviewEngine();
  const recoveredProcessor = new LiveReviewProcessor({
    repository: reopened,
    api,
    threadResolveApi: api,
    appSlug: "grom-app",
    engine: recoveryEngine,
    gitReviewSourceFactory: fixtureGitReviewSourceFactory,
    onError: () => undefined,
  });
  await recoveredProcessor.processPending();

  assert.equal(recoveryEngine.calls, 0);
  assert.equal(api.reviews.length, 1);
  assert.equal(api.checkRuns.length, 1);
  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.deepEqual(database.prepare("SELECT state, reason_code AS reasonCode FROM runs").get(), {
    state: "completed",
    reasonCode: null,
  });
});

test("startup recovery waits for a reserved Check lease after restart", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-live-restart-reserved-check-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  const payload = { action: "synchronize", number: 1 } as const;
  repository.recordDelivery({
    id: "delivery-restart-reserved-check",
    githubDeliveryId: "github-delivery-restart-reserved-check",
    installationId: "100000001",
    repositoryId: "200000001",
    eventName: "pull_request",
    action: "synchronize",
    subjectNumber: 1,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 1,
  });
  let interrupted = false;
  const interruptedRepository = new Proxy(repository, {
    get(target, property, receiver) {
      if (property === "beginPublicationOutboxAttempt") {
        return (input: Parameters<CoordinatorRepository["beginPublicationOutboxAttempt"]>[0]) => {
          if (!interrupted) {
            interrupted = true;
            throw new Error("simulated process exit after Check reservation");
          }
          return target.beginPublicationOutboxAttempt(input);
        };
      }
      const value = Reflect.get(target, property, receiver) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const api = new LiveFixtureGitHubApi();
  api.failStatusPosts = true;
  const firstProcessor = new LiveReviewProcessor({
    repository: interruptedRepository,
    api,
    threadResolveApi: api,
    appSlug: "grom-app",
    engine: new ContextReviewEngine(),
    gitReviewSourceFactory: fixtureGitReviewSourceFactory,
    onError: () => undefined,
  });
  await firstProcessor.processPending();
  assert.equal(interrupted, true);
  assert.equal(api.reviews.length, 1);
  assert.equal(api.checkRuns.length, 0);
  await repository.close();

  const expiring = new Database(databasePath);
  const currentUpdatedAtMs = Number(
    expiring
      .prepare(
        `SELECT outbox.updated_at_ms FROM publication_outbox AS outbox
        JOIN publications AS publication ON publication.id = outbox.publication_id
        WHERE publication.kind = 'check_run'`,
      )
      .pluck()
      .get(),
  );
  expiring
    .prepare(
      `UPDATE publication_outbox SET lease_expires_at_ms = ?, updated_at_ms = ?
      WHERE publication_id = (SELECT id FROM publications WHERE kind = 'check_run')`,
    )
    .run(currentUpdatedAtMs + 75, currentUpdatedAtMs);
  expiring.close();

  api.failStatusPosts = false;
  const reopened = await openCoordinatorRepository(databasePath);
  t.after(() => reopened.close());
  const recoveryEngine = new ContextReviewEngine();
  const recoveredProcessor = new LiveReviewProcessor({
    repository: reopened,
    api,
    threadResolveApi: api,
    appSlug: "grom-app",
    engine: recoveryEngine,
    gitReviewSourceFactory: fixtureGitReviewSourceFactory,
    onError: () => undefined,
  });

  await recoveredProcessor.processPending();

  assert.equal(recoveryEngine.calls, 0);
  assert.equal(api.reviews.length, 1);
  assert.equal(api.checkRuns.length, 1);
  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.equal(database.prepare("SELECT state FROM runs").pluck().get(), "completed");
});

test("delivery arriving inside debounce joins one review batch and one model call", {
  timeout: 10_000,
}, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-review-debounce-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 2_000_000_000_000 });
  const receivedAtMs = Date.now();
  for (const [id, received] of [
    ["delivery-first", receivedAtMs],
    ["delivery-second", receivedAtMs + 5],
  ] as const) {
    if (id === "delivery-second") continue;
    const payload = { action: "synchronize", number: 1, id };
    repository.recordDelivery({
      id,
      githubDeliveryId: `github-${id}`,
      installationId: "100000001",
      repositoryId: "200000001",
      eventName: "pull_request",
      action: "synchronize",
      subjectNumber: 1,
      payload,
      payloadDigest: digestJson(payload),
      receivedAtMs: received,
    });
  }
  const engine = new ContextReviewEngine();
  const batches: { event: string; batchId: string | undefined; batchSize: number | undefined }[] =
    [];
  const opened = Promise.withResolvers<void>();
  const processor = new LiveReviewProcessor({
    repository,
    api: new LiveFixtureGitHubApi(),
    threadResolveApi: new LiveFixtureGitHubApi(),
    appSlug: "grom-app",
    engine,
    gitReviewSourceFactory: fixtureGitReviewSourceFactory,
    knownSecrets: [],
    debounceMs: 30,
    onAdmission: ({ event, batchId, batchSize }) => {
      if (!event.startsWith("batch.")) return;
      batches.push({ event, batchId, batchSize });
      if (event === "batch.opened") opened.resolve();
      if (event === "batch.extended") setImmediate(() => t.mock.timers.tick(30));
    },
  });
  const draining = processor.processPending();
  await opened.promise;
  // Without debouncing, the drain would close the batch with one delivery in this macrotask.
  await new Promise(setImmediate);
  t.mock.timers.tick(5);
  const secondPayload = { action: "synchronize", number: 1, id: "delivery-second" };
  repository.recordDelivery({
    id: "delivery-second",
    githubDeliveryId: "github-delivery-second",
    installationId: "100000001",
    repositoryId: "200000001",
    eventName: "pull_request",
    action: "synchronize",
    subjectNumber: 1,
    payload: secondPayload,
    payloadDigest: digestJson(secondPayload),
    receivedAtMs: receivedAtMs + 5,
  });
  await processor.processPending();
  await draining;

  assert.equal(engine.calls, 1);
  const batchId = batches[0]?.batchId;
  assert.deepEqual(batches, [
    { event: "batch.opened", batchId, batchSize: 1 },
    { event: "batch.extended", batchId, batchSize: 2 },
    { event: "batch.selected", batchId, batchSize: 2 },
  ]);
  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.deepEqual(
    database.prepare("SELECT disposition FROM deliveries ORDER BY received_at_ms").all(),
    [{ disposition: "coalesced" }, { disposition: "admitted" }],
  );
});

test("delivery for another pull request does not close the open debounce window early", {
  timeout: 10_000,
}, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-review-debounce-other-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  t.after(() => repository.close());
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 2_000_000_000_000 });
  const startedAtMs = Date.now();
  const record = (subjectNumber: number, receivedAtMs: number) => {
    const id = `delivery-${subjectNumber}`;
    const payload = { action: "synchronize", number: subjectNumber, id };
    repository.recordDelivery({
      id,
      githubDeliveryId: `github-${id}`,
      installationId: "100000001",
      repositoryId: "200000001",
      eventName: "pull_request",
      action: "synchronize",
      subjectNumber,
      payload,
      payloadDigest: digestJson(payload),
      receivedAtMs,
    });
  };
  record(1, startedAtMs);
  const batches: { event: string; batchSize: number | undefined; atMs: number }[] = [];
  const opened = Promise.withResolvers<void>();
  const processor = new LiveReviewProcessor({
    repository,
    api: new LiveFixtureGitHubApi(),
    threadResolveApi: new LiveFixtureGitHubApi(),
    appSlug: "grom-app",
    engine: new ContextReviewEngine(),
    gitReviewSourceFactory: fixtureGitReviewSourceFactory,
    knownSecrets: [],
    debounceMs: 30,
    // The fixture serves only the first PR. The second PR just wakes the drain.
    onError: () => undefined,
    onAdmission: ({ event, delivery, batchSize }) => {
      if (!event.startsWith("batch.")) return;
      if (delivery.subjectNumber !== 1) {
        if (event === "batch.opened") setImmediate(() => t.mock.timers.tick(30));
        return;
      }
      batches.push({ event, batchSize, atMs: Date.now() });
      if (event === "batch.opened") opened.resolve();
    },
  });
  const draining = processor.processPending();
  await opened.promise;
  await new Promise(setImmediate);
  t.mock.timers.tick(5);
  record(2, startedAtMs + 5);
  void processor.processPending();
  for (let turn = 0; turn < 5; turn += 1) await new Promise(setImmediate);

  assert.deepEqual(
    batches.map(({ event }) => event),
    ["batch.opened"],
  );
  t.mock.timers.tick(25);
  await draining;

  assert.deepEqual(
    batches.map(({ event, batchSize }) => ({ event, batchSize })),
    [
      { event: "batch.opened", batchSize: 1 },
      { event: "batch.selected", batchSize: 1 },
    ],
  );
  assert.ok((batches[1]?.atMs ?? 0) >= startedAtMs + 30);
});

test("an exact-head run admitted while ready can finish after conversion to draft", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-review-orphan-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const automaticPayload = {
    action: "synchronize",
    number: 1,
    repository: { id: 200000001, name: "grom", owner: { login: "maintainer" } },
  };
  repository.recordDelivery({
    id: "delivery-automatic",
    githubDeliveryId: "github-delivery-automatic",
    installationId: "100000001",
    repositoryId: "200000001",
    eventName: "pull_request",
    action: "synchronize",
    subjectNumber: 1,
    subjectType: "pull_request",
    payload: automaticPayload,
    payloadDigest: digestJson(automaticPayload),
    receivedAtMs: Date.now(),
  });
  let releaseEngine: (() => void) | undefined;
  let markStarted: (() => void) | undefined;
  const engineStarted = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const engineRelease = new Promise<void>((resolve) => {
    releaseEngine = resolve;
  });
  const engine = new ContextReviewEngine(false, async () => {
    markStarted?.();
    await engineRelease;
  });
  const api = new LiveFixtureGitHubApi();
  const failures: unknown[] = [];
  const processor = new LiveReviewProcessor({
    repository,
    api,
    threadResolveApi: api,
    appSlug: "grom-app",
    engine,
    gitReviewSourceFactory: fixtureGitReviewSourceFactory,
    knownSecrets: [],
    manualSettleMs: 20,
    onFailed: (failure) => failures.push(failure.error),
  });
  const draining = processor.processPending();
  await engineStarted;

  // PR metadata does not change the pinned code revision.
  api.draft = true;
  const draftPayload = {
    action: "converted_to_draft",
    number: 1,
    pull_request: { number: 1, merged: false, state: "open", draft: true },
  };
  repository.recordDelivery({
    id: "delivery-draft",
    githubDeliveryId: "github-delivery-draft",
    installationId: "100000001",
    repositoryId: "200000001",
    eventName: "pull_request",
    action: "converted_to_draft",
    subjectNumber: 1,
    subjectType: "pull_request",
    payload: draftPayload,
    payloadDigest: digestJson(draftPayload),
    receivedAtMs: Date.now() + 1,
  });
  void processor.processPending();
  releaseEngine?.();
  await draining;
  await processor.waitForIdle();

  assert.equal(failures.length, 0);
  assert.equal(engine.calls, 1);
  assert.equal(api.reviews.length, 1);
  assert.equal(api.checkRuns.length, 1);
  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.deepEqual(
    database
      .prepare("SELECT disposition, reason_code AS reasonCode FROM deliveries ORDER BY id")
      .all(),
    [
      { disposition: "admitted", reasonCode: null },
      { disposition: "ignored", reasonCode: "pr_draft" },
    ],
  );
});

test("a pull request already in draft is not admitted for a new review", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-review-new-draft-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const payload = { action: "opened", number: 1 } as const;
  repository.recordDelivery({
    id: "delivery-new-draft",
    githubDeliveryId: "github-delivery-new-draft",
    installationId: "100000001",
    repositoryId: "200000001",
    eventName: "pull_request",
    action: "opened",
    subjectNumber: 1,
    subjectType: "pull_request",
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: Date.now(),
  });
  const api = new LiveFixtureGitHubApi();
  api.draft = true;
  const engine = new ContextReviewEngine();
  const processor = new LiveReviewProcessor({
    repository,
    api,
    threadResolveApi: api,
    appSlug: "grom-app",
    engine,
    gitReviewSourceFactory: fixtureGitReviewSourceFactory,
    knownSecrets: [],
  });

  await processor.processPending();

  assert.equal(engine.calls, 0);
  assert.equal(api.reviews.length, 0);
  assert.equal(api.checkRuns.length, 0);
  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.deepEqual(
    database.prepare("SELECT disposition, reason_code AS reasonCode FROM deliveries").get(),
    { disposition: "ignored", reasonCode: "pr_draft" },
  );
});

test("same-head triggers join or reuse one canonical Review", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-review-manual-join-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const automaticPayload = { action: "synchronize", number: 1 };
  repository.recordDelivery({
    id: "delivery-automatic",
    githubDeliveryId: "github-delivery-automatic",
    installationId: "100000001",
    repositoryId: "200000001",
    eventName: "pull_request",
    action: "synchronize",
    subjectNumber: 1,
    subjectType: "pull_request",
    payload: automaticPayload,
    payloadDigest: digestJson(automaticPayload),
    receivedAtMs: Date.now(),
  });
  let releaseEngine: (() => void) | undefined;
  let markStarted: (() => void) | undefined;
  const engineStarted = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const engineRelease = new Promise<void>((resolve) => {
    releaseEngine = resolve;
  });
  const engine = new ContextReviewEngine(false, async () => {
    markStarted?.();
    await engineRelease;
  });
  const api = new LiveFixtureGitHubApi();
  const processor = new LiveReviewProcessor({
    repository,
    api,
    threadResolveApi: api,
    appSlug: "grom-app",
    engine,
    gitReviewSourceFactory: fixtureGitReviewSourceFactory,
    knownSecrets: [],
    manualSettleMs: 20,
    instanceConfig: {
      ...defaultGromConfig,
      output: { ...defaultGromConfig.output, acknowledgementReaction: "none" },
    },
  });
  const draining = processor.processPending();
  await engineStarted;

  const manualPayload = { action: "created", comment: { id: 900, body: "/grom review" } };
  repository.recordDelivery(
    {
      id: "delivery-manual",
      githubDeliveryId: "github-delivery-manual",
      installationId: "100000001",
      repositoryId: "200000001",
      eventName: "issue_comment",
      action: "created",
      subjectNumber: 1,
      subjectType: "pull_request",
      actorId: "30",
      actorLogin: "operator",
      payload: manualPayload,
      payloadDigest: digestJson(manualPayload),
      receivedAtMs: Date.now() + 1,
    },
    {
      id: "route-manual",
      deliveryId: "delivery-manual",
      installationId: "100000001",
      repositoryId: "200000001",
      subjectType: "pull_request",
      subjectNumber: 1,
      commentId: "900",
      actorId: "30",
      actorLogin: "operator",
      rawCommandDigest: digestJson("/grom review"),
      route: "review",
      createdAtMs: Date.now() + 1,
    },
  );
  repository.authorizeCommandRoute({
    deliveryId: "delivery-manual",
    authorization: "allowed",
    permission: "write",
    authorizedAtMs: Date.now() + 2,
  });
  void processor.processPending();
  releaseEngine?.();
  await draining;
  await processor.waitForIdle();
  assert.equal(engine.calls, 1);
  assert.equal(api.reviews.length, 1);
  assert.equal(
    api.reviews.every(({ body }) => String(body).length > 0),
    true,
  );
  assert.equal(api.checkRuns.length, 1);

  const editedPayload = { action: "edited", number: 1, changes: { body: {} } };
  repository.recordDelivery({
    id: "delivery-edited",
    githubDeliveryId: "github-delivery-edited",
    installationId: "100000001",
    repositoryId: "200000001",
    eventName: "pull_request",
    action: "edited",
    subjectNumber: 1,
    subjectType: "pull_request",
    payload: editedPayload,
    payloadDigest: digestJson(editedPayload),
    receivedAtMs: Date.now() + 3,
  });
  await processor.processPending();

  assert.equal(engine.calls, 1);
  assert.equal(api.reviews.length, 1);
  assert.equal(api.checkRuns.length, 1);
  assert.equal(api.reactions.length + api.commentReactions.length, 0);

  const reusePayload = { action: "created", comment: { id: 901, body: "/grom review" } };
  repository.recordDelivery(
    {
      id: "delivery-manual-reuse",
      githubDeliveryId: "github-delivery-manual-reuse",
      installationId: "100000001",
      repositoryId: "200000001",
      eventName: "issue_comment",
      action: "created",
      subjectNumber: 1,
      subjectType: "pull_request",
      actorId: "30",
      actorLogin: "operator",
      payload: reusePayload,
      payloadDigest: digestJson(reusePayload),
      receivedAtMs: Date.now() + 4,
    },
    {
      id: "route-manual-reuse",
      deliveryId: "delivery-manual-reuse",
      installationId: "100000001",
      repositoryId: "200000001",
      subjectType: "pull_request",
      subjectNumber: 1,
      commentId: "901",
      actorId: "30",
      actorLogin: "operator",
      rawCommandDigest: digestJson("/grom review"),
      route: "review",
      createdAtMs: Date.now() + 4,
    },
  );
  repository.authorizeCommandRoute({
    deliveryId: "delivery-manual-reuse",
    authorization: "allowed",
    permission: "write",
    authorizedAtMs: Date.now() + 5,
  });
  await processor.processPending();
  assert.equal(engine.calls, 1);
  assert.equal(api.reviews.length, 1);
  assert.equal(api.checkRuns.length, 1);
  assert.match(String(api.statusComments.at(-1)?.body), /already completed this task/u);
  assert.match(String(api.statusComments.at(-1)?.body), /pullrequestreview-501/u);

  api.pullRequestBaseSha = "d".repeat(40);
  const advancedBasePayload = { action: "synchronize", number: 1 };
  repository.recordDelivery({
    id: "delivery-advanced-base",
    githubDeliveryId: "github-delivery-advanced-base",
    installationId: "100000001",
    repositoryId: "200000001",
    eventName: "pull_request",
    action: "synchronize",
    subjectNumber: 1,
    subjectType: "pull_request",
    payload: advancedBasePayload,
    payloadDigest: digestJson(advancedBasePayload),
    receivedAtMs: Date.now() + 6,
  });
  await processor.processPending();

  assert.equal(engine.calls, 2);
  assert.equal(api.reviews.length, 2);
  assert.equal(api.checkRuns.length, 1);
  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.equal(
    database
      .prepare("SELECT COUNT(*) FROM admission_events WHERE event = 'manual.joined_active'")
      .pluck()
      .get(),
    1,
  );
  assert.deepEqual(
    database
      .prepare(
        "SELECT id, disposition, reason_code AS reasonCode FROM deliveries ORDER BY received_at_ms, id",
      )
      .all(),
    [
      { id: "delivery-automatic", disposition: "admitted", reasonCode: null },
      { id: "delivery-manual", disposition: "coalesced", reasonCode: null },
      {
        id: "delivery-edited",
        disposition: "ignored",
        reasonCode: "revision_already_reviewed",
      },
      {
        id: "delivery-manual-reuse",
        disposition: "ignored",
        reasonCode: "revision_already_reviewed",
      },
      { id: "delivery-advanced-base", disposition: "admitted", reasonCode: null },
    ],
  );
});

test("manual same-revision review consumes human discussion once and preserves its source", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-reconsideration-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  t.after(() => repository.close());
  const api = new LiveFixtureGitHubApi();
  let negativeFeedback = false;
  let afterReviewPublished: (() => void) | undefined;
  let holdNextDiscussionRead: (() => Promise<void>) | undefined;
  const feedbackRepository = new Proxy(repository, {
    get(target, property, receiver) {
      if (property === "listReviewFeedbackTargets")
        return () =>
          negativeFeedback
            ? [
                {
                  runId: "live-review-first",
                  remoteCommentId: "701",
                  normalizedFingerprint: `sha256:${"e".repeat(64)}`,
                  category: "reliability",
                  locationJson: '{"type":"diff","path":"docs/context.md","side":"RIGHT","line":1}',
                  claim: "A prior finding",
                },
              ]
            : [];
      const value = Reflect.get(target, property, receiver) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const feedbackApi: GitHubReviewContextApi = {
    requestGraphql: (query) => api.requestGraphql(query),
    requestText: () => api.requestText(),
    async request(method, path, body) {
      if (
        method === "GET" &&
        path === "/repos/maintainer/grom/issues/1/comments?per_page=100&page=1" &&
        holdNextDiscussionRead !== undefined
      ) {
        const hold = holdNextDiscussionRead;
        holdNextDiscussionRead = undefined;
        await hold();
      }
      if (method === "GET" && path.endsWith("/pulls/comments/701/reactions?per_page=100&page=1"))
        return [{ content: "-1", user: { login: "maintainer" } }];
      if (method === "GET" && path.endsWith("/collaborators/maintainer/permission"))
        return { permission: "write" };
      const result = await api.request(method, path, body);
      if (method === "POST" && path === "/repos/maintainer/grom/pulls/1/reviews")
        afterReviewPublished?.();
      return result;
    },
  };
  let beforeResult: (() => Promise<void>) | undefined;
  const engine = new ContextReviewEngine(false, async () => beforeResult?.());
  const errors: unknown[] = [];
  const processor = new LiveReviewProcessor({
    repository: feedbackRepository,
    api: feedbackApi,
    threadResolveApi: feedbackApi,
    appSlug: "grom-app",
    engine,
    manualSettleMs: 1,
    gitReviewSourceFactory: fixtureGitReviewSourceFactory,
    onError: (error) => errors.push(error),
  });
  const manual = async (id: string) => {
    const atMs = Date.now();
    const payload = {
      action: "created",
      comment: { id: 900, body: "/grom review" },
      repository: { name: "grom", owner: { login: "maintainer" } },
    };
    repository.recordDelivery(
      {
        id,
        githubDeliveryId: id,
        installationId: "100000001",
        repositoryId: "200000001",
        eventName: "issue_comment",
        action: "created",
        subjectNumber: 1,
        subjectType: "pull_request",
        actorId: "30",
        actorLogin: "operator",
        payload,
        payloadDigest: digestJson(payload),
        receivedAtMs: atMs,
      },
      {
        id: `route-${id}`,
        deliveryId: id,
        installationId: "100000001",
        repositoryId: "200000001",
        subjectType: "pull_request",
        subjectNumber: 1,
        commentId: "900",
        actorId: "30",
        actorLogin: "operator",
        rawCommandDigest: digestJson("/grom review"),
        route: "review",
        createdAtMs: atMs,
      },
    );
    repository.authorizeCommandRoute({
      deliveryId: id,
      authorization: "allowed",
      permission: "write",
      authorizedAtMs: atMs,
    });
    await processor.processPending();
  };
  await manual("first");
  assert.equal(engine.calls, 1);
  assert.equal(Boolean(engine.lastRequest?.reconsideration), false);
  const originalBody = api.reviews[0]?.body;
  negativeFeedback = true;
  api.statusComments.push({
    id: 1234,
    body: "This is out of scope: check the caller contract.",
    created_at: new Date().toISOString(),
    user: { type: "User", id: 30, login: "operator" },
    author_association: "MEMBER",
  });
  await manual("second");
  assert.equal(engine.calls, 2, JSON.stringify(errors));
  assert.equal(engine.lastRequest?.reconsideration?.review.run_id, "live-review-first");
  assert.equal(engine.lastRequest?.reconsideration?.newComments.length, 1);
  assert.match(JSON.stringify(engine.lastRequest?.contextManifest), /review_feedback/u);
  assert.match(JSON.stringify(engine.lastRequest?.contextManifest), /negative/u);
  assert.equal(api.reviews.length, 2, JSON.stringify(errors));
  assert.equal(api.reviews[0]?.body, originalBody);
  assert.match(String(api.reviews[1]?.body), /Updated after discussion/u);
  await manual("third");
  assert.equal(engine.calls, 2);
  api.statusComments.push({
    id: 1235,
    body: "/grom review",
    created_at: new Date().toISOString(),
    user: { type: "User", id: 30, login: "operator" },
  });
  api.statusComments.push({
    id: 1236,
    body: "automated feedback",
    created_at: new Date().toISOString(),
    user: { type: "Bot", id: 31, login: "another[bot]" },
  });
  await manual("fourth");
  assert.equal(engine.calls, 2);
  const comment = api.statusComments.find(({ id }) => id === 1234);
  assert.ok(comment);
  comment.body = "Clarification: the caller checks this condition upfront.";
  await manual("fifth");
  assert.equal(engine.calls, 3);
  assert.equal(engine.lastRequest?.reconsideration?.review.run_id, "live-review-second");
  assert.deepEqual(errors, []);
  const legacyDatabase = new Database(join(directory, "grom.sqlite"));
  legacyDatabase.prepare("DELETE FROM review_snapshots WHERE run_id = 'live-review-fifth'").run();
  legacyDatabase.prepare("DELETE FROM review_discussions WHERE run_id = 'live-review-fifth'").run();
  const legacyCreatedAtMs = Number(
    legacyDatabase
      .prepare("SELECT created_at_ms FROM runs WHERE id = 'live-review-fifth'")
      .pluck()
      .get(),
  );
  legacyDatabase.close();
  comment.created_at = "2020-01-01T00:00:00Z";
  await manual("legacy-unchanged");
  assert.equal(engine.calls, 3);
  comment.body = "New argument for the legacy storage format.";
  comment.updated_at = new Date(legacyCreatedAtMs + 1).toISOString();
  await manual("legacy");
  assert.equal(engine.calls, 4, JSON.stringify(errors));
  assert.equal(Boolean(engine.lastRequest?.reconsideration), false);
  assert.match(String(api.reviews.at(-1)?.body), /full pass was performed/u);

  beforeResult = async () => {
    throw new Error("model turn failed");
  };
  comment.body = "Argument for the failed reconsideration.";
  await manual("failed");
  assert.equal(engine.calls, 5);
  assert.match(String(api.statusComments.at(-1)?.body), /new human arguments/u);
  assert.match(JSON.stringify(api.checkRuns.at(-1)), /produced no new verdict/u);
  assert.match(JSON.stringify(api.checkRuns.at(-1)), /even after a failed reconsideration/u);
  await manual("repeat-failed");
  assert.equal(engine.calls, 5);
  assert.equal(api.reviews.length, 4);

  let release: (() => void) | undefined;
  let markStarted: (() => void) | undefined;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  beforeResult = async () => {
    beforeResult = undefined;
    markStarted?.();
    await gate;
  };
  comment.body = "New argument after the failure.";
  const running = manual("active-discussion");
  await started;
  api.statusComments.push({
    id: 1237,
    body: "Another argument during reconsideration.",
    created_at: new Date().toISOString(),
    user: { type: "User", id: 30, login: "operator" },
  });
  const queued = manual("during-discussion");
  await delay(30);
  release?.();
  await Promise.all([running, queued]);
  await processor.waitForIdle();
  assert.equal(engine.calls, 7);
  assert.equal(
    engine.lastRequest?.reconsideration?.newComments[0]?.body,
    "Another argument during reconsideration.",
  );
  assert.equal(errors.length, 1);
  comment.body = "Argument before Review publication.";
  afterReviewPublished = () => {
    afterReviewPublished = undefined;
    comment.body = "Edit after Review, before Check.";
  };
  await manual("edited-after-review");
  assert.equal(engine.calls, 8);
  const published = new Database(join(directory, "grom.sqlite"), { readonly: true });
  assert.equal(
    published
      .prepare("SELECT state FROM runs WHERE id = 'live-review-edited-after-review'")
      .pluck()
      .get(),
    "completed",
  );
  published.close();
  await manual("edited-after-review-next");
  assert.equal(engine.calls, 9);
  assert.equal(
    engine.lastRequest?.reconsideration?.review.run_id,
    "live-review-edited-after-review",
  );
  assert.equal(errors.length, 1);
  for (const failJoinRead of [false, true]) {
    let failActive: (() => void) | undefined;
    let activeStarted: (() => void) | undefined;
    const activeReady = new Promise<void>((resolve) => {
      activeStarted = resolve;
    });
    const failureGate = new Promise<void>((resolve) => {
      failActive = resolve;
    });
    beforeResult = async () => {
      beforeResult = undefined;
      activeStarted?.();
      await failureGate;
      throw new Error("active run failed before the join read finished");
    };
    comment.body = "Argument for the failing run.";
    const failedRunning = manual(`failure-before-join-${String(failJoinRead)}`);
    await activeReady;
    let releaseRead: (() => void) | undefined;
    let readStarted: (() => void) | undefined;
    const readReady = new Promise<void>((resolve) => {
      readStarted = resolve;
    });
    const readGate = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    holdNextDiscussionRead = async () => {
      readStarted?.();
      await readGate;
      if (failJoinRead) throw new Error("join discussion read failed");
    };
    comment.body = `New argument for late join: ${String(failJoinRead)}.`;
    const lateJoining = manual(`late-join-${String(failJoinRead)}`);
    await readReady;
    failActive?.();
    await Promise.all([failedRunning, lateJoining]);
    releaseRead?.();
    await processor.waitForIdle();
    assert.equal(engine.calls, failJoinRead ? 13 : 11);
    assert.equal(errors.length, failJoinRead ? 4 : 2);
  }
  comment.body = "New argument before head changes.";
  afterReviewPublished = () => {
    afterReviewPublished = undefined;
    api.pullRequestHeadSha = "f".repeat(40);
  };
  await manual("head-after-review");
  const staleHead = new Database(join(directory, "grom.sqlite"), { readonly: true });
  assert.equal(
    staleHead
      .prepare("SELECT reason_code FROM runs WHERE id = 'live-review-head-after-review'")
      .pluck()
      .get(),
    "stale_head",
  );
  staleHead.close();
});

test("accepted review failure publishes one safe canonical status comment", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-live-review-failure-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  t.after(() => repository.close());
  const payload = {
    action: "opened",
    number: 1,
    repository: { name: "grom", owner: { login: "maintainer" } },
  } as const;
  repository.recordDelivery({
    id: "delivery-failed-review",
    githubDeliveryId: "github-failed-review",
    installationId: "100000001",
    repositoryId: "200000001",
    eventName: "pull_request",
    action: "opened",
    subjectNumber: 1,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 1,
  });
  const api = new LiveFixtureGitHubApi();
  const engine = new FailingReviewEngine();
  const processor = new LiveReviewProcessor({
    repository,
    api,
    threadResolveApi: api,
    appSlug: "grom-app",
    engine,
    gitReviewSourceFactory: fixtureGitReviewSourceFactory,
    knownSecrets: [],
    onError: () => undefined,
  });
  await processor.processPending();
  assert.equal(engine.calls, 1);
  assert.equal(api.statusComments.length, 1);
  assert.match(String(api.statusComments[0]?.body), /process_failed/u);
  assert.match(String(api.statusComments[0]?.body), /No automatic model retry was performed/u);
  assert.deepEqual(
    api.checkRuns.map((check) => ({
      name: check.name,
      conclusion: check.conclusion,
      head: check.head_sha,
    })),
    [{ name: "grom/review", conclusion: "neutral", head: headSha }],
    "a failed review must leave a check run on the revision so its state is visible externally",
  );
});

test("configured instance can make the failure check block the merge", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-live-review-failure-blocking-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  t.after(() => repository.close());
  const payload = {
    action: "opened",
    number: 1,
    repository: { name: "grom", owner: { login: "maintainer" } },
  } as const;
  repository.recordDelivery({
    id: "delivery-failed-review-blocking",
    githubDeliveryId: "github-failed-review-blocking",
    installationId: "100000001",
    repositoryId: "200000001",
    eventName: "pull_request",
    action: "opened",
    subjectNumber: 1,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 1,
  });
  const api = new LiveFixtureGitHubApi();
  const processor = new LiveReviewProcessor({
    repository,
    api,
    threadResolveApi: api,
    appSlug: "grom-app",
    engine: new FailingReviewEngine(),
    gitReviewSourceFactory: fixtureGitReviewSourceFactory,
    knownSecrets: [],
    onError: () => undefined,
    instanceConfig: {
      ...defaultGromConfig,
      review: { ...defaultGromConfig.review, failureCheckConclusion: "failure" },
    },
  });
  await processor.processPending();
  assert.equal(api.checkRuns[0]?.conclusion, "failure");
});

test("status-publication callback failure cannot hide the accepted review failure", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-live-review-status-callback-failure-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  t.after(() => repository.close());
  const payload = {
    action: "opened",
    number: 1,
    repository: { name: "grom", owner: { login: "maintainer" } },
  } as const;
  repository.recordDelivery({
    id: "delivery-status-callback-failed",
    githubDeliveryId: "github-status-callback-failed",
    installationId: "100000001",
    repositoryId: "200000001",
    eventName: "pull_request",
    action: "opened",
    subjectNumber: 1,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 1,
  });
  const failures: unknown[] = [];
  const errors: unknown[] = [];
  const processor = new LiveReviewProcessor({
    repository,
    api: new LiveFixtureGitHubApi(),
    threadResolveApi: new LiveFixtureGitHubApi(),
    appSlug: "grom-app",
    engine: new FailingReviewEngine(),
    gitReviewSourceFactory: fixtureGitReviewSourceFactory,
    knownSecrets: [],
    onStatusPublication: () => {
      throw new Error("status_callback_failed");
    },
    onFailed: (failure) => failures.push(failure.error),
    onError: (error) => errors.push(error),
  });

  await processor.processPending();

  assert.equal(failures.length, 1);
  assert.equal(errors.length, 2);
  assert.equal((errors[0] as Error).message, "engine adapter failed");
  assert.equal((errors[1] as Error).message, "status_callback_failed");
});

test("failed review batch is terminal before the status-comment network mutation completes", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-live-review-terminal-before-status-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const payload = {
    action: "opened",
    number: 1,
    repository: { name: "grom", owner: { login: "maintainer" } },
  } as const;
  repository.recordDelivery({
    id: "delivery-failed-before-status",
    githubDeliveryId: "github-failed-before-status",
    installationId: "100000001",
    repositoryId: "200000001",
    eventName: "pull_request",
    action: "opened",
    subjectNumber: 1,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 1,
  });
  let releaseStatus: (() => void) | undefined;
  const api = new LiveFixtureGitHubApi();
  api.statusPostGate = new Promise<void>((resolve) => {
    releaseStatus = resolve;
  });
  const processor = new LiveReviewProcessor({
    repository,
    api,
    threadResolveApi: api,
    appSlug: "grom-app",
    engine: new FailingReviewEngine(),
    gitReviewSourceFactory: fixtureGitReviewSourceFactory,
    knownSecrets: [],
    onError: () => undefined,
  });
  const processing = processor.processPending();
  const deadline = Date.now() + 2_000;
  while (!api.statusPostStarted && Date.now() < deadline) await delay(10);
  assert.equal(api.statusPostStarted, true);
  const database = new Database(databasePath, { readonly: true });
  try {
    assert.deepEqual(
      database.prepare("SELECT state, terminal_reason AS reason FROM admission_batches").get(),
      { state: "terminal", reason: "process_failed" },
    );
    assert.deepEqual(
      database.prepare("SELECT state, failure_reason AS reason FROM run_status_comments").get(),
      { state: "planned", reason: "process_failed" },
    );
  } finally {
    database.close();
  }
  releaseStatus?.();
  await processing;
});

test("a ready pull request is reviewed even when a draft event shares its batch", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-live-draft-then-ready-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  for (const [id, action, receivedAtMs] of [
    ["delivery-draft", "converted_to_draft", 1],
    ["delivery-ready", "ready_for_review", 2],
  ] as const) {
    const payload = { action, number: 1, pull_request: { number: 1, draft: false } } as const;
    repository.recordDelivery({
      id,
      githubDeliveryId: `github-${id}`,
      installationId: "100000001",
      repositoryId: "200000001",
      eventName: "pull_request",
      action,
      subjectNumber: 1,
      payload,
      payloadDigest: digestJson(payload),
      receivedAtMs,
    });
  }
  const api = new LiveFixtureGitHubApi();
  const engine = new ContextReviewEngine();
  const processor = new LiveReviewProcessor({
    repository,
    api,
    threadResolveApi: api,
    appSlug: "grom-app",
    engine,
    gitReviewSourceFactory: fixtureGitReviewSourceFactory,
    knownSecrets: [],
    onError: () => undefined,
  });
  await processor.processPending();
  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.equal(
    engine.calls,
    1,
    JSON.stringify(
      database.prepare("SELECT id, admission_state, reason_code FROM deliveries").all(),
    ),
  );
});

test("a title edit coalesced after synchronize cannot suppress review of the new head", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-live-synchronize-title-edit-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const deliveries = [
    {
      id: "delivery-synchronize",
      action: "synchronize",
      receivedAtMs: 1,
      payload: { action: "synchronize", number: 1 },
    },
    {
      id: "delivery-title-edit",
      action: "edited",
      receivedAtMs: 2,
      payload: { action: "edited", number: 1, changes: { title: { from: "Old title" } } },
    },
  ] as const;
  for (const delivery of deliveries) {
    repository.recordDelivery({
      id: delivery.id,
      githubDeliveryId: `github-${delivery.id}`,
      installationId: "100000001",
      repositoryId: "200000001",
      eventName: "pull_request",
      action: delivery.action,
      subjectNumber: 1,
      payload: delivery.payload,
      payloadDigest: digestJson(delivery.payload),
      receivedAtMs: delivery.receivedAtMs,
    });
  }
  const api = new LiveFixtureGitHubApi();
  const engine = new ContextReviewEngine();
  const processor = new LiveReviewProcessor({
    repository,
    api,
    threadResolveApi: api,
    appSlug: "grom-app",
    engine,
    gitReviewSourceFactory: fixtureGitReviewSourceFactory,
    instanceConfig: defaultGromConfig,
    onError: (error) => assert.fail(String(error)),
  });

  await processor.processPending();
  await processor.waitForIdle();

  assert.equal(engine.calls, 1);
  assert.equal(api.reviews.length, 1);
  assert.equal(api.checkRuns.length, 1);
  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.deepEqual(
    database
      .prepare(
        `SELECT id, admission_state AS admissionState, reason_code AS reasonCode,
          disposition, surviving_run_id AS survivingRunId
        FROM deliveries ORDER BY received_at_ms`,
      )
      .all(),
    [
      {
        id: "delivery-synchronize",
        admissionState: "decided",
        disposition: "admitted",
        reasonCode: null,
        survivingRunId: null,
      },
      {
        id: "delivery-title-edit",
        admissionState: "decided",
        disposition: "coalesced",
        reasonCode: null,
        survivingRunId: "live-review-delivery-synchronize",
      },
    ],
  );
  assert.deepEqual(database.prepare("SELECT state, head_sha AS headSha FROM runs").get(), {
    state: "completed",
    headSha,
  });
});

test("a reopened pull request is reviewed even when a close event shares its batch", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-live-close-then-reopen-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  t.after(() => repository.close());
  for (const [id, action, receivedAtMs] of [
    ["delivery-closed", "closed", 1],
    ["delivery-reopened", "reopened", 2],
  ] as const) {
    const payload = {
      action,
      number: 1,
      pull_request: { number: 1, merged: false, state: action === "closed" ? "closed" : "open" },
      repository: { name: "grom", owner: { login: "maintainer" } },
    } as const;
    repository.recordDelivery({
      id,
      githubDeliveryId: `github-${id}`,
      installationId: "100000001",
      repositoryId: "200000001",
      eventName: "pull_request",
      action,
      subjectNumber: 1,
      payload,
      payloadDigest: digestJson(payload),
      receivedAtMs,
    });
  }
  const engine = new ContextReviewEngine();
  const processor = new LiveReviewProcessor({
    repository,
    api: new LiveFixtureGitHubApi(),
    threadResolveApi: new LiveFixtureGitHubApi(),
    appSlug: "grom-app",
    engine,
    gitReviewSourceFactory: fixtureGitReviewSourceFactory,
    knownSecrets: [],
    onError: () => undefined,
  });
  await processor.processPending();
  assert.equal(engine.calls, 1);
});

test("a delivery in the current batch does not supersede its review run before admission", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-review-self-batch-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const receivedAtMs = Date.now();
  // Both deliveries stay pending until admitSubjectBatch runs after source checkout and context
  // assembly.
  for (const [index, id] of ["delivery-first", "delivery-second"].entries()) {
    const payload = { action: "synchronize", number: 1, id };
    repository.recordDelivery({
      id,
      githubDeliveryId: `github-${id}`,
      installationId: "100000001",
      repositoryId: "200000001",
      eventName: "pull_request",
      action: "synchronize",
      subjectNumber: 1,
      payload,
      payloadDigest: digestJson(payload),
      receivedAtMs: receivedAtMs + index,
    });
  }
  let releaseSource: (() => void) | undefined;
  const sourceBlocked = new Promise<void>((resolve) => {
    releaseSource = resolve;
  });
  let sourceStarted: (() => void) | undefined;
  const started = new Promise<void>((resolve) => {
    sourceStarted = resolve;
  });
  const blockingFactory: GitReviewSourceFactory = async (request) => {
    sourceStarted?.();
    await sourceBlocked;
    return fixtureGitReviewSourceFactory(request);
  };
  const engine = new ContextReviewEngine();
  const processor = new LiveReviewProcessor({
    repository,
    api: new LiveFixtureGitHubApi(),
    threadResolveApi: new LiveFixtureGitHubApi(),
    appSlug: "grom-app",
    engine,
    gitReviewSourceFactory: blockingFactory,
    knownSecrets: [],
    debounceMs: 5,
  });
  const draining = processor.processPending();
  await started;
  // An unrelated webhook wakes the processor while the current batch is still pending. Exclude that
  // batch so the run cannot cancel itself.
  void processor.processPending();
  releaseSource?.();
  await draining;
  await processor.waitForIdle();

  assert.equal(engine.calls, 1);
  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.deepEqual(
    database.prepare("SELECT disposition FROM deliveries ORDER BY received_at_ms").all(),
    [{ disposition: "coalesced" }, { disposition: "admitted" }],
  );
});

test("the log records a run superseded by a pre-inference authority check", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-live-authority-terminal-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  // The current delivery has not created a run yet. The authority check supersedes the previous
  // iteration's run and returns from #process before executeReviewDelivery can admit the batch.
  await seedInterruptedReviewRun(repository, {
    deliveryId: "delivery-orphan-authority",
    runId: "live-review-delivery-orphan-authority",
    staleHeadSha: "d".repeat(40),
  });
  const payload = { action: "synchronize", number: 1, id: "delivery-authority" } as const;
  repository.recordDelivery({
    id: "delivery-authority",
    githubDeliveryId: "github-delivery-authority",
    installationId: "100000001",
    repositoryId: "200000001",
    eventName: "pull_request",
    action: "synchronize",
    subjectNumber: 1,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 10,
  });
  const api = new LiveFixtureGitHubApi();
  const unreported: Record<string, unknown>[] = [];
  const authorityChecks: (string | undefined)[] = [];
  let headMoved = false;
  const processor = new LiveReviewProcessor({
    repository,
    api,
    threadResolveApi: api,
    appSlug: "grom-app",
    engine: new ContextReviewEngine(),
    gitReviewSourceFactory: fixtureGitReviewSourceFactory,
    onError: () => undefined,
    onAdmission: (event) => {
      if (event.event === "authority.checked") authorityChecks.push(event.exactHead);
    },
    onConversationSelection: () => {
      if (headMoved) return;
      headMoved = true;
      api.pullRequestHeadSha = "f".repeat(40);
    },
    onUnreportedTerminal: (result) => unreported.push(result),
  });

  await processor.processPending();
  await processor.waitForIdle();

  assert.equal(headMoved, true);
  assert.deepEqual(authorityChecks, ["f".repeat(40), "f".repeat(40)]);
  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.deepEqual(
    database
      .prepare(
        "SELECT id, state, reason_code AS reasonCode FROM runs WHERE id = 'live-review-delivery-orphan-authority'",
      )
      .all(),
    [
      {
        id: "live-review-delivery-orphan-authority",
        state: "superseded",
        reasonCode: "stale_head",
      },
    ],
  );
  assert.deepEqual(unreported, [
    {
      runId: "live-review-delivery-orphan-authority",
      repositoryId: "200000001",
      subjectNumber: 1,
      state: "superseded",
      reasonCode: "stale_head",
    },
  ]);
});

test("a run cancelled without a replacement reports its outcome once", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-live-cancelled-terminal-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const payload = { action: "synchronize", number: 1 } as const;
  repository.recordDelivery({
    id: "delivery-running",
    githubDeliveryId: "github-delivery-running",
    installationId: "100000001",
    repositoryId: "200000001",
    eventName: "pull_request",
    action: "synchronize",
    subjectNumber: 1,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 1,
  });
  const api = new LiveFixtureGitHubApi();
  let processor: LiveReviewProcessor | undefined;
  let commandRecorded = false;
  const engine = new ContextReviewEngine(false, async () => {
    if (commandRecorded) return;
    commandRecorded = true;
    api.pullRequestState = "closed";
    const commandPayload = {
      action: "created",
      comment: { id: 900, body: "/grom review" },
      repository: { name: "grom", owner: { login: "maintainer" } },
    };
    repository.recordDelivery(
      {
        id: "delivery-command",
        githubDeliveryId: "github-delivery-command",
        installationId: "100000001",
        repositoryId: "200000001",
        eventName: "issue_comment",
        action: "created",
        subjectNumber: 1,
        subjectType: "pull_request",
        actorId: "30",
        actorLogin: "operator",
        payload: commandPayload,
        payloadDigest: digestJson(commandPayload),
        receivedAtMs: 2,
      },
      {
        id: "route-delivery-command",
        deliveryId: "delivery-command",
        installationId: "100000001",
        repositoryId: "200000001",
        subjectType: "pull_request",
        subjectNumber: 1,
        commentId: "900",
        actorId: "30",
        actorLogin: "operator",
        rawCommandDigest: digestJson("/grom review"),
        route: "review",
        createdAtMs: 2,
      },
    );
    repository.authorizeCommandRoute({
      deliveryId: "delivery-command",
      authorization: "allowed",
      permission: "write",
      authorizedAtMs: 2,
    });
    void processor?.processPending();
    await new Promise((resolve) => setTimeout(resolve, 60));
  });
  const unreported: Record<string, unknown>[] = [];
  const failures: Record<string, unknown>[] = [];
  processor = new LiveReviewProcessor({
    repository,
    api,
    threadResolveApi: api,
    appSlug: "grom-app",
    engine,
    manualSettleMs: 1,
    gitReviewSourceFactory: fixtureGitReviewSourceFactory,
    onError: () => undefined,
    onUnreportedTerminal: (result) => unreported.push(result),
    onFailed: (result) => {
      failures.push({
        runId: result.runId,
        state: result.runState?.state,
        reasonCode: result.runState?.reasonCode,
      });
    },
  });

  await processor.processPending();
  await processor.waitForIdle();

  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.deepEqual(
    database.prepare("SELECT id, state, reason_code AS reasonCode FROM runs").all(),
    [
      {
        id: "live-review-delivery-running",
        state: "superseded",
        reasonCode: "target_ineligible",
      },
    ],
  );
  // The cancellation report records the outcome. Reconciliation has no second record to report for
  // that run.
  assert.deepEqual(failures, [
    {
      runId: "live-review-delivery-running",
      state: "superseded",
      reasonCode: "target_ineligible",
    },
  ]);
  assert.deepEqual(unreported, []);
});

test("a newly admitted delivery logs the run it supersedes", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-live-inherited-terminal-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  // The previous processor stopped before reporting its still-running review. The next admission
  // supersedes it and must account for its outcome.
  await seedInterruptedReviewRun(repository, {
    deliveryId: "delivery-orphan",
    runId: "live-review-delivery-orphan",
    staleHeadSha: "d".repeat(40),
  });
  const payload = { action: "synchronize", number: 1, id: "delivery-heir" } as const;
  repository.recordDelivery({
    id: "delivery-heir",
    githubDeliveryId: "github-delivery-heir",
    installationId: "100000001",
    repositoryId: "200000001",
    eventName: "pull_request",
    action: "synchronize",
    subjectNumber: 1,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 10,
  });
  const api = new LiveFixtureGitHubApi();
  const unreported: Record<string, unknown>[] = [];
  const terminal: string[] = [];
  const processor = new LiveReviewProcessor({
    repository,
    api,
    threadResolveApi: api,
    appSlug: "grom-app",
    engine: new ContextReviewEngine(),
    gitReviewSourceFactory: fixtureGitReviewSourceFactory,
    onError: () => undefined,
    onUnreportedTerminal: (result) => unreported.push(result),
    onTerminal: (result) => terminal.push(result.runId),
  });

  await processor.processPending();
  await processor.waitForIdle();

  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.deepEqual(
    database
      .prepare("SELECT id, state, reason_code AS reasonCode FROM runs ORDER BY created_at_ms")
      .all(),
    [
      { id: "live-review-delivery-orphan", state: "superseded", reasonCode: "stale_head" },
      { id: "live-review-delivery-heir", state: "completed", reasonCode: null },
    ],
  );
  assert.deepEqual(unreported, [
    {
      runId: "live-review-delivery-orphan",
      repositoryId: "200000001",
      subjectNumber: 1,
      state: "superseded",
      reasonCode: "stale_head",
    },
  ]);
  assert.deepEqual(terminal, ["live-review-delivery-heir"]);
});

async function seedInterruptedReviewRun(
  repository: CoordinatorRepository,
  options: { readonly deliveryId: string; readonly runId: string; readonly staleHeadSha: string },
): Promise<void> {
  const payload = { action: "synchronize", number: 1, id: options.deliveryId };
  repository.recordDelivery({
    id: options.deliveryId,
    githubDeliveryId: `github-${options.deliveryId}`,
    installationId: "100000001",
    repositoryId: "200000001",
    eventName: "pull_request",
    action: "synchronize",
    subjectNumber: 1,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 1,
  });
  const batchId = `batch-${options.deliveryId}`;
  const policyHash = digestJson({ policy: "interrupted" });
  repository.upsertAdmissionBatch({
    proposedBatchId: batchId,
    eventId: `${batchId}:opened`,
    deliveryIds: [options.deliveryId],
    selectedDeliveryId: options.deliveryId,
    workflow: "pull_request_review",
    debounceMs: 1,
    maxDebounceMs: 1,
    manualSettleMs: 1,
    atMs: 1,
  });
  repository.admitSubjectBatch({
    admissionBatchId: batchId,
    deliveryId: options.deliveryId,
    coalescedDeliveryIds: [],
    debounceKey: "review:100000001:200000001:1",
    supersedeReason: "stale_head",
    atMs: 2,
    run: {
      id: options.runId,
      workflow: "pull_request_review",
      baseSha,
      headSha: options.staleHeadSha,
      mergeBaseSha,
      policyHash,
      configurationHash: digestJson({ configuration: "interrupted" }),
      idempotencyKey: `review:100000001:200000001:1:${options.staleHeadSha}`,
      budgets: {},
      maxAttempts: 1,
      maxRetryBackoffMs: 0,
      contextManifestDigest: digestJson({ context: "interrupted" }),
      availableAtMs: 2,
      createdAtMs: 2,
    },
  });
  repository.claimInitialAttempt({
    preparingEventId: `${options.runId}:preparing`,
    runningEventId: `${options.runId}:running`,
    attemptId: `${options.runId}:attempt:1`,
    runId: options.runId,
    attemptNumber: 1,
    expectedVersion: 0,
    observation: {
      baseSha,
      headSha: options.staleHeadSha,
      mergeBaseSha,
      policyHash,
      targetEligible: true,
    },
    startedAtMs: 3,
  });
}

test("a restart terminates the interrupted run without copying its delivery", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-review-shutdown-successor-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const staleHeadSha = "d".repeat(40);
  await seedInterruptedReviewRun(repository, {
    deliveryId: "delivery-shutdown",
    runId: "live-review-delivery-shutdown",
    staleHeadSha,
  });
  assert.equal(repository.reconcileInterruptedModelRuns(Date.now()).length, 1);

  const api = new LiveFixtureGitHubApi();
  const engine = new ContextReviewEngine();
  const processor = new LiveReviewProcessor({
    repository,
    api,
    threadResolveApi: api,
    appSlug: "grom-app",
    engine,
    gitReviewSourceFactory: fixtureGitReviewSourceFactory,
    onError: () => undefined,
  });
  await processor.processPending();
  await processor.waitForIdle();

  // Restart terminates the interrupted run. Only a new GitHub event can start another review.
  assert.equal(engine.calls, 0);
  assert.equal(api.reviews.length, 0);
  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.deepEqual(
    database
      .prepare("SELECT state, head_sha AS headSha FROM runs ORDER BY created_at_ms, id")
      .all(),
    [{ state: "cancelled", headSha: staleHeadSha }],
  );
  assert.equal(
    database
      .prepare("SELECT COUNT(*) FROM deliveries WHERE admission_state = 'pending'")
      .pluck()
      .get(),
    0,
  );
});

test("an existing fresh delivery is enough to start one run for the subject", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-review-shutdown-duplicate-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  await seedInterruptedReviewRun(repository, {
    deliveryId: "delivery-shutdown",
    runId: "live-review-delivery-shutdown",
    staleHeadSha: "d".repeat(40),
  });
  // A push queued before shutdown already provides the delivery this subject needs.
  const pushed = { action: "synchronize", number: 1, id: "delivery-pushed" };
  repository.recordDelivery({
    id: "delivery-pushed",
    githubDeliveryId: "github-delivery-pushed",
    installationId: "100000001",
    repositoryId: "200000001",
    eventName: "pull_request",
    action: "synchronize",
    subjectNumber: 1,
    payload: pushed,
    payloadDigest: digestJson(pushed),
    receivedAtMs: 4,
  });
  assert.equal(repository.reconcileInterruptedModelRuns(Date.now()).length, 1);

  const api = new LiveFixtureGitHubApi();
  const engine = new ContextReviewEngine();
  const processor = new LiveReviewProcessor({
    repository,
    api,
    threadResolveApi: api,
    appSlug: "grom-app",
    engine,
    gitReviewSourceFactory: fixtureGitReviewSourceFactory,
    onError: () => undefined,
  });
  await processor.processPending();
  await processor.waitForIdle();

  assert.equal(engine.calls, 1);
  assert.equal(api.reviews.length, 1);
  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.deepEqual(database.prepare("SELECT state FROM runs ORDER BY created_at_ms, id").all(), [
    { state: "cancelled" },
    { state: "completed" },
  ]);
  assert.equal(
    database
      .prepare("SELECT count(*) FROM deliveries WHERE admission_state = 'pending'")
      .pluck()
      .get(),
    0,
  );
});

test("a broken symlink in a PR revision produces a status with the content error code and entry path", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-live-review-workspace-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  t.after(() => repository.close());
  const payload = {
    action: "opened",
    number: 1,
    repository: { name: "grom", owner: { login: "maintainer" } },
  } as const;
  repository.recordDelivery({
    id: "delivery-workspace-rejected",
    githubDeliveryId: "github-workspace-rejected",
    installationId: "100000001",
    repositoryId: "200000001",
    eventName: "pull_request",
    action: "opened",
    subjectNumber: 1,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 1,
  });
  const api = new LiveFixtureGitHubApi();
  const engine = new FailingReviewEngine();
  const processor = new LiveReviewProcessor({
    repository,
    api,
    threadResolveApi: api,
    appSlug: "grom-app",
    engine,
    gitReviewSourceFactory: async () => {
      throw Object.assign(
        new Error("exact-head workspace contains a broken symlink: node_modules"),
        {
          code: "workspace_content_rejected",
          rejectedWorkspaceEntry: { kind: "broken_symlink", path: "node_modules" },
        },
      );
    },
    knownSecrets: [],
    onError: () => undefined,
  });
  await processor.processPending();
  assert.equal(engine.calls, 0);
  assert.equal(api.statusComments.length, 1);
  const body = String(api.statusComments[0]?.body);
  assert.match(body, /`workspace_content_rejected`/u);
  assert.match(body, /\*\*Entry:\*\* ` "node_modules" ` \(broken symlink\)/u);
  assert.doesNotMatch(body, /check GROM status/u);
});
