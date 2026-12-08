import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import Database from "better-sqlite3";
import {
  digestJson,
  type EngineAdapter,
  type EngineAdapterResult,
  type EngineRequest,
  engineAdapterProtocolVersion,
  issueSpecificationContractVersion,
  issueSpecificationSchemaId,
  triageContractVersion,
  triageSchemaId,
} from "./engines/contract.js";
import { GitHubRestError, type GitHubReviewContextApi } from "./github-publication.js";
import { GitHubRunStatusCommentPublisher } from "./github-run-status-comment.js";
import { issueConversationPolicy } from "./github-triage-context.js";
import type { DuplicateEvidence } from "./duplicate-evidence.js";
import { defaultGromConfig } from "./grom-config.js";
import { duplicateDecision, renderIssueAnalysis, restoreIssueAnalysis } from "./issue-analysis.js";
import {
  LiveIssueTriageProcessor,
  issueTriagePolicyHash,
  resolveSpecificationOutputLanguage,
  selectTriageBatchDelivery,
} from "./live-issue-triage-processor.js";
import type { CoordinatorRepository, PendingIssueDelivery } from "./storage/repository.js";
import { QuotaAwareEngine } from "./quota-aware-engine.js";
import { readSupportBundle } from "./storage/operator-storage.js";
import { openCoordinatorRepository } from "./storage/sqlite-repository.js";
import { type RunState, terminalRunStates } from "./state-machines.js";

function pendingTriageDelivery(
  id: string,
  eventName: "issues" | "issue_comment",
  receivedAtMs: number,
): PendingIssueDelivery {
  return {
    id,
    githubDeliveryId: `github-${id}`,
    installationId: "10001",
    repositoryId: "20002",
    eventName,
    action: eventName === "issues" ? "edited" : "created",
    subjectNumber: 7,
    payload: {},
    payloadDigest: digestJson({}),
    receivedAtMs,
  };
}

test("manual triage wins its subject batch even when an automatic event is newer", () => {
  const automatic = pendingTriageDelivery("automatic", "issues", 20);
  const manual = pendingTriageDelivery("manual", "issue_comment", 10);
  assert.equal(selectTriageBatchDelivery([manual, automatic]).id, "manual");
});

test("a reopen after a close keeps the subject in triage instead of burying the batch", () => {
  const closed = { ...pendingTriageDelivery("closed", "issues", 10), action: "closed" };
  const reopened = { ...pendingTriageDelivery("reopened", "issues", 20), action: "reopened" };
  assert.equal(selectTriageBatchDelivery([closed, reopened]).id, "reopened");
});

test("a close arriving after a reopen still buries the batch", () => {
  const reopened = { ...pendingTriageDelivery("reopened", "issues", 10), action: "reopened" };
  const closed = { ...pendingTriageDelivery("closed", "issues", 20), action: "closed" };
  assert.equal(selectTriageBatchDelivery([reopened, closed]).id, "closed");
});

test("a close raced ahead of a live reopen yields triage, not burial", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-close-race-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const api = new FakeIssueApi();
  const engine = new FakeTriageEngine(null);
  const processor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine,
    knownSecrets: [],
  });
  for (const [id, action, receivedAtMs] of [
    ["delivery-race-reopened", "reopened", 1],
    ["delivery-race-closed", "closed", 2],
  ] as const) {
    const payload = { action, issue: { number: 7 } };
    repository.recordDelivery({
      id,
      githubDeliveryId: `github-${id}`,
      installationId: "10001",
      repositoryId: "20002",
      eventName: "issues",
      action,
      subjectNumber: 7,
      payload,
      payloadDigest: digestJson(payload),
      receivedAtMs,
    });
  }

  await processor.processPending();

  assert.equal(engine.calls, 1);
  assert.ok(api.comments.length > 0);
  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.equal(
    database
      .prepare("SELECT COUNT(*) FROM deliveries WHERE reason_code = 'issue_closed'")
      .pluck()
      .get(),
    0,
  );
});

test("specification auto language follows authoritative issue prose", () => {
  assert.equal(
    resolveSpecificationOutputLanguage({
      configuredLanguage: "auto",
      issueTitle: "Добавить отчёт",
      issueBody: "Показать задержки обработки.",
    }),
    "ru",
  );
  assert.equal(
    resolveSpecificationOutputLanguage({
      configuredLanguage: "auto",
      issueTitle: "Add report",
      issueBody: "Show processing latency.",
    }),
    "en",
  );
});

class FakeIssueApi implements GitHubReviewContextApi {
  readonly comments: Array<Record<string, unknown>> = [];
  readonly reactions: Array<Record<string, unknown>> = [];
  baseSha = "a".repeat(40);
  posts = 0;
  patches = 0;
  labelAdds = 0;
  labelAttempts = 0;
  labelFailures = 0;
  duplicateSearches = 0;
  duplicateTitle = false;
  loseNextCommentResponse = false;
  failCommentPosts = 0;
  failCommentPostsAfterSave = 0;
  rateLimitCommentPosts = 0;
  failCommentPatches = 0;
  failCommentPatchesAfterSave = 0;
  loseNextPatchResponse = false;
  failNextCommentRead = false;
  issueState: "open" | "closed" = "open";
  repositoryArchived = false;
  issueBody = "Plan issue triage.";
  invalidateTreeAndEdit = false;
  projectEnabled = false;
  hangProjectMutation = false;
  projectSizeValue: string | null = "S";
  #announceProjectMutation: () => void = () => undefined;
  readonly projectMutationStarted = new Promise<void>((resolve) => {
    this.#announceProjectMutation = resolve;
  });
  appliedMetadataFields: readonly string[] = [];
  appliedProjectFields = 0;
  boardPriority: string | null = null;
  subIssueNumber: number | null = null;
  repositoryConfig: string | null = null;

  get projectManifest(): string {
    return `
version: 1
project: { key: grom-project, organization: acme, number: 3 }
repositories: { default: grom, members: [grom] }
metadata:
${
  this.appliedMetadataFields.length === 0
    ? ""
    : `  apply: { mode: apply, fields: [${this.appliedMetadataFields.join(", ")}] }\n`
}  labels:
    enhancement: { grom: enhancement }
  project:
    priority: { field: Priority, options: { high: High, urgent: Urgent } }
    size: { field: Size, options: { small: S } }
    status: { field: Status, options: { ready: Ready } }
limits:
  triage:
    deep: { maxWeightedTokens: 512000 }
`;
  }

  async request(method: "GET" | "POST" | "PATCH", path: string, body?: unknown): Promise<unknown> {
    if (
      method === "GET" &&
      path === `/repos/acme/grom/contents/.grom/grom.yaml?ref=${this.baseSha}`
    ) {
      if (this.repositoryConfig === null) throw new GitHubRestError(404);
      return {
        type: "file",
        encoding: "base64",
        sha: "e".repeat(40),
        content: Buffer.from(this.repositoryConfig).toString("base64"),
      };
    }
    if (
      !this.projectEnabled &&
      method === "GET" &&
      path === `/repos/acme/grom/contents/.grom/project.yaml?ref=${this.baseSha}`
    ) {
      throw new GitHubRestError(404);
    }
    if (this.projectEnabled && method === "GET" && path === "/repos/acme/grom") {
      return { id: 20002, name: "grom", owner: { login: "acme" }, default_branch: "main" };
    }
    if (this.projectEnabled && method === "GET" && path === "/repos/acme/grom/commits/main") {
      return { sha: this.baseSha };
    }
    if (
      this.projectEnabled &&
      method === "GET" &&
      path === `/repos/acme/grom/contents/.grom/project.yaml?ref=${this.baseSha}`
    ) {
      return {
        type: "file",
        encoding: "base64",
        size: Buffer.byteLength(this.projectManifest),
        content: Buffer.from(this.projectManifest).toString("base64"),
      };
    }
    if (
      this.projectEnabled &&
      method === "GET" &&
      path === "/repos/acme/grom/labels?per_page=100"
    ) {
      return [{ id: 9001, name: "enhancement" }];
    }
    if (method === "GET" && path === "/repositories/20002") {
      return {
        id: 20002,
        name: "grom",
        default_branch: "main",
        archived: this.repositoryArchived,
        disabled: false,
        owner: { login: "acme" },
      };
    }
    if (method === "GET" && path === "/repos/acme/grom/issues/7") {
      return {
        number: 7,
        node_id: "I_issue7",
        state: this.issueState,
        title: "Add durable triage",
        body: this.issueBody,
      };
    }
    if (method === "GET" && path === "/repos/acme/grom/issues/7/parent") {
      throw new GitHubRestError(404);
    }
    if (method === "GET" && path === "/repos/acme/grom/issues/7/sub_issues?per_page=100&page=1") {
      return this.subIssueNumber === null
        ? []
        : [
            {
              id: 10_000 + this.subIssueNumber,
              repository_url: "https://api.github.com/repos/acme/grom",
              number: this.subIssueNumber,
              title: `Related issue ${String(this.subIssueNumber)}`,
              state: "open",
            },
          ];
    }
    if (
      method === "GET" &&
      (path === "/repos/acme/grom/issues/7/dependencies/blocked_by?per_page=100&page=1" ||
        path === "/repos/acme/grom/issues/7/dependencies/blocking?per_page=100&page=1")
    ) {
      return [];
    }
    if (
      method === "GET" &&
      path === "/repos/acme/grom/issues/7/reactions?content=eyes&per_page=100"
    ) {
      return structuredClone(this.reactions);
    }
    if (method === "POST" && path === "/repos/acme/grom/issues/7/reactions") {
      const reaction = {
        id: 4001,
        content: (body as { content: string }).content,
        user: { login: "grom-app[bot]" },
      };
      this.reactions.push(reaction);
      return structuredClone(reaction);
    }
    if (
      method === "GET" &&
      path === "/repos/acme/grom/issues/comments/8001/reactions?content=eyes&per_page=100"
    ) {
      return [];
    }
    if (method === "POST" && path === "/repos/acme/grom/issues/comments/8001/reactions") {
      return {
        id: 4002,
        content: (body as { content: string }).content,
        user: { login: "grom-app[bot]" },
      };
    }
    if (method === "GET" && path === "/repos/acme/grom/branches/main") {
      return { commit: { sha: this.baseSha } };
    }
    if (method === "GET" && path === "/repos/acme/grom/issues/7/comments?per_page=100") {
      if (this.failNextCommentRead) {
        this.failNextCommentRead = false;
        throw new Error("simulated transient comment discovery failure");
      }
      return structuredClone(this.comments);
    }
    if (method === "GET" && path === "/repos/acme/grom/issues/7/comments?per_page=100&page=1") {
      if (this.failNextCommentRead) {
        this.failNextCommentRead = false;
        throw new Error("simulated transient comment discovery failure");
      }
      return structuredClone(this.comments);
    }
    if (
      method === "GET" &&
      path === "/repos/acme/grom/issues?state=open&sort=created&direction=desc&per_page=20"
    ) {
      this.duplicateSearches += 1;
      return [
        { number: 7, title: "Add durable triage" },
        {
          number: 6,
          title: this.duplicateTitle ? "Add durable triage" : "Unrelated issue",
        },
      ];
    }
    if (method === "GET" && path === `/repos/acme/grom/git/trees/${this.baseSha}?recursive=1`) {
      return {
        truncated: false,
        tree: [{ path: "README.md", type: "blob", mode: "100644", sha: "d".repeat(40) }],
      };
    }
    if (method === "GET" && path === `/repos/acme/grom/contents/README.md?ref=${this.baseSha}`) {
      return {
        type: "file",
        encoding: "base64",
        sha: "d".repeat(40),
        content: Buffer.from("# GROM\nRepository instructions.").toString("base64"),
      };
    }
    if (method === "POST" && path === "/repos/acme/grom/issues/7/labels") {
      assert.deepEqual(body, { labels: ["enhancement"] });
      this.labelAttempts += 1;
      if (this.labelFailures > 0) {
        this.labelFailures -= 1;
        throw new Error("transient metadata failure");
      }
      this.labelAdds += 1;
      return { labels: [{ name: "enhancement" }] };
    }
    if (method === "POST" && path === "/repos/acme/grom/issues/7/comments") {
      this.posts += 1;
      if (this.rateLimitCommentPosts > 0) {
        this.rateLimitCommentPosts -= 1;
        throw new GitHubRestError(429);
      }
      if (this.failCommentPosts > 0) {
        this.failCommentPosts -= 1;
        throw new GitHubRestError(500);
      }
      const comment = {
        id: 7001 + this.comments.length,
        body: (body as { body: string }).body,
        user: { login: "grom-app[bot]" },
      };
      this.comments.push(comment);
      if (this.failCommentPostsAfterSave > 0) {
        this.failCommentPostsAfterSave -= 1;
        throw new GitHubRestError(500);
      }
      if (this.loseNextCommentResponse) {
        this.loseNextCommentResponse = false;
        throw new Error("simulated lost comment response");
      }
      return structuredClone(comment);
    }
    const commentPatch = path.match(/^\/repos\/acme\/grom\/issues\/comments\/([1-9][0-9]*)$/u);
    if (method === "PATCH" && commentPatch !== null) {
      this.patches += 1;
      if (this.failCommentPatches > 0) {
        this.failCommentPatches -= 1;
        throw new GitHubRestError(500);
      }
      const comment = this.comments.find(({ id }) => String(id) === commentPatch[1]);
      assert.ok(comment);
      comment.body = (body as { body: string }).body;
      if (this.failCommentPatchesAfterSave > 0) {
        this.failCommentPatchesAfterSave -= 1;
        throw new GitHubRestError(500);
      }
      if (this.loseNextPatchResponse) {
        this.loseNextPatchResponse = false;
        throw new Error("simulated lost comment patch response");
      }
      return structuredClone(comment);
    }
    throw new Error(`unexpected GitHub request ${method} ${path}`);
  }

  async requestText(path: string, accept: string, maxBytes: number): Promise<string> {
    assert.equal(path, `/repos/acme/grom/git/trees/${this.baseSha}`);
    assert.equal(accept, "application/vnd.github+json");
    if (this.invalidateTreeAndEdit) {
      this.issueBody = "Edited after context observation.";
      return "{";
    }
    const body = JSON.stringify({ tree: [{ path: "src" }, { path: "README.md" }] });
    assert.ok(Buffer.byteLength(body) < maxBytes);
    return body;
  }

  async requestGraphql(query: string): Promise<unknown> {
    if (!this.projectEnabled) throw new Error("unexpected GitHub GraphQL request");
    if (query.includes("GromProjectItem")) {
      return {
        data: {
          node: { projectItems: { nodes: [{ id: "PVTI_grom", project: { id: "PVT_grom" } }] } },
        },
      };
    }
    if (query.includes("GromSetProjectField")) {
      this.#announceProjectMutation();
      if (this.hangProjectMutation) return new Promise<never>(() => undefined);
      this.appliedProjectFields += 1;
      return { data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: "PVTI_grom" } } } };
    }
    if (query.includes("GromIssueProjectItem")) {
      return {
        data: {
          repository: {
            issue: {
              projectItems: {
                nodes: [
                  {
                    id: "PVTI_grom",
                    project: { id: "PVT_grom" },
                    fieldValues: {
                      nodes: [
                        ...(this.projectSizeValue === null
                          ? []
                          : [{ name: this.projectSizeValue, field: { name: "Size" } }]),
                        ...(this.boardPriority === null
                          ? []
                          : [{ name: this.boardPriority, field: { name: "Priority" } }]),
                      ],
                    },
                  },
                ],
              },
            },
          },
        },
      };
    }
    if (query.includes("GromIssueProjects")) {
      return {
        data: { repository: { issue: { projectItems: { nodes: [] } } } },
      };
    }
    if (query.includes("GromProjectManifest")) {
      return {
        data: {
          organization: {
            projectV2: {
              id: "PVT_grom",
              number: 3,
              closed: false,
              fields: {
                nodes: [
                  {
                    id: "F_priority",
                    name: "Priority",
                    options: [
                      { id: "O_high", name: "High" },
                      { id: "O_urgent", name: "Urgent" },
                    ],
                  },
                  { id: "F_size", name: "Size", options: [{ id: "O_small", name: "S" }] },
                  { id: "F_status", name: "Status", options: [{ id: "O_ready", name: "Ready" }] },
                ],
              },
            },
          },
        },
      };
    }
    throw new Error("unexpected GitHub GraphQL query");
  }
}

function readyTriageRawOutput(
  request: EngineRequest,
  size: string | null = "small",
): Record<string, unknown> {
  const ru = request.outputLanguage === "ru";
  return {
    schema_version: "issue-analysis.v1",
    disposition: "ready_for_specification",
    title: ru ? "Durable-анализ задачи" : "Durable issue analysis",
    summary: ru ? "Реализовать durable-анализ задачи." : "Implement durable issue analysis.",
    direction: [ru ? "Дополнить существующий seam." : "Extend the existing seam."],
    evidence_refs: ["src/live-issue-triage-processor.ts"],
    unknowns: [],
    metadata: { labels: [], size },
  };
}

function needsHumanTriageRawOutput(): Record<string, unknown> {
  return {
    schema_version: "issue-analysis.v1",
    disposition: "needs_human",
    title: "Product decision required",
    summary: "The request needs a product decision.",
    direction: [],
    evidence_refs: [],
    unknowns: ["Expected product behavior"],
    metadata: { labels: [] },
  };
}

function triageResult(
  descriptor: {
    readonly adapterId: string;
    readonly adapterVersion: string;
    readonly model: string;
    readonly credentialMode: string;
    readonly quotaVisibility: "not_applicable";
  },
  rawOutput: Record<string, unknown>,
  weightedTokens = 10,
): EngineAdapterResult {
  return {
    protocolVersion: engineAdapterProtocolVersion,
    workflow: "issue_triage",
    outputContractVersion: triageContractVersion,
    outputSchemaId: triageSchemaId,
    engine: {
      adapterId: descriptor.adapterId,
      adapterVersion: descriptor.adapterVersion,
      model: descriptor.model,
      credentialMode: descriptor.credentialMode,
      quotaVisibility: descriptor.quotaVisibility,
    },
    usage: { weightedTokens, toolCalls: 0, costMicrounits: 0 },
    responseDigest: digestJson(rawOutput),
    toolTrace: [],
    toolTraceDigest: digestJson([]),
    rawOutput,
  };
}

class FakeTriageEngine implements EngineAdapter<EngineRequest> {
  calls = 0;
  readonly descriptor = {
    protocolVersion: engineAdapterProtocolVersion,
    adapterId: "fixture-triage",
    adapterVersion: "1.0.0",
    model: "fixture-triage",
    credentialMode: "none",
    quotaVisibility: "not_applicable" as const,
    workflows: ["issue_triage", "issue_specification"] as const,
    outputSchemaIds: [triageSchemaId, issueSpecificationSchemaId] as const,
    requiredEnvironmentNames: [] as const,
  };

  triageCalls = 0;

  constructor(private readonly triageSize: string | null = "small") {}

  async execute(request: EngineRequest): Promise<EngineAdapterResult> {
    if (request.workflow === "issue_triage") {
      this.triageCalls += 1;
      return triageResult(this.descriptor, readyTriageRawOutput(request, this.triageSize));
    }
    assert.equal(request.workflow, "issue_specification");
    assert.equal(request.budgets.maxWeightedTokens, 512_000);
    assert.ok("issue_analysis" in (request.contextManifest as Record<string, unknown>));
    assert.match(request.prompt.content, /Issue analysis/);
    this.calls += 1;
    const ru = request.outputLanguage === "ru";
    const rawOutput = {
      schema_version: "issue-specification.v2",
      state: "ready",
      goal: ru ? "Реализовать durable-анализ задачи." : "Implement durable issue analysis.",
      non_goals: [ru ? "Не выполнять deployment." : "No deployment."],
      plan: [
        ru
          ? "Сохранить и опубликовать валидированную спецификацию."
          : "Persist and publish the validated specification.",
      ],
      acceptance: [
        ru
          ? "Поддерживается один канонический комментарий спецификации."
          : "One canonical specification comment is maintained.",
      ],
      validation: [
        ru ? "Запустить focused-тест спецификации." : "Run the focused specification test.",
      ],
      risks: [ru ? "Дубли комментариев после повторов." : "Duplicate comments after retries"],
      open_decisions: [],
      evidence_refs: ["src/live-issue-triage-processor.ts"],
    };
    return {
      protocolVersion: engineAdapterProtocolVersion,
      workflow: "issue_specification",
      outputContractVersion: issueSpecificationContractVersion,
      outputSchemaId: issueSpecificationSchemaId,
      engine: {
        adapterId: this.descriptor.adapterId,
        adapterVersion: this.descriptor.adapterVersion,
        model: this.descriptor.model,
        credentialMode: this.descriptor.credentialMode,
        quotaVisibility: this.descriptor.quotaVisibility,
      },
      usage: { weightedTokens: 10, toolCalls: 0, costMicrounits: 0 },
      responseDigest: digestJson(rawOutput),
      toolTrace: [],
      toolTraceDigest: digestJson([]),
      rawOutput,
    };
  }
}

class EnglishOutputTriageEngine extends FakeTriageEngine {
  override async execute(request: EngineRequest): Promise<EngineAdapterResult> {
    return super.execute({ ...request, outputLanguage: "en" });
  }
}

class AnalysisFirstTriageEngine extends FakeTriageEngine {
  sawPublishedAnalysis = false;

  constructor(private readonly api: FakeIssueApi) {
    super();
  }

  override async execute(request: EngineRequest): Promise<EngineAdapterResult> {
    if (request.workflow === "issue_specification") {
      assert.equal(this.api.comments.length, 1);
      assert.match(String(this.api.comments[0]?.body), /grom:issue-analysis:v1/u);
      assert.doesNotMatch(String(this.api.comments[0]?.body), /grom:specification:v2/u);
      this.sawPublishedAnalysis = true;
    }
    return super.execute(request);
  }
}

class RunLifecycleTriageEngine extends FakeTriageEngine {
  readonly events: string[] = [];

  override async execute(request: EngineRequest): Promise<EngineAdapterResult> {
    this.events.push(`${request.workflow}@${request.runId}`);
    return super.execute(request);
  }
}

class StaleSpecificationEngine extends FakeTriageEngine {
  constructor(private readonly api: FakeIssueApi) {
    super();
  }

  override async execute(request: EngineRequest): Promise<EngineAdapterResult> {
    const result = await super.execute(request);
    if (request.workflow === "issue_specification") {
      this.api.issueBody = "Requirements changed during specification inference.";
    }
    return result;
  }
}

class BaseShiftDuringSpecificationEngine extends FakeTriageEngine {
  #shifted = false;

  constructor(private readonly api: FakeIssueApi) {
    super();
  }

  override async execute(request: EngineRequest): Promise<EngineAdapterResult> {
    const result = await super.execute(request);
    if (request.workflow === "issue_specification" && !this.#shifted) {
      this.#shifted = true;
      this.api.baseSha = "d".repeat(40);
    }
    return result;
  }
}

test("base-only shift during specification inference keeps the publication alive", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-specification-base-shift-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const api = new FakeIssueApi();
  const engine = new BaseShiftDuringSpecificationEngine(api);
  const errors: unknown[] = [];
  const processor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine,
    knownSecrets: [],
    onError: (error) => errors.push(error),
  });
  const payload = {
    action: "opened",
    issue: { number: 7 },
    repository: { name: "grom", owner: { login: "acme" } },
  };
  repository.recordDelivery({
    id: "delivery-spec-base-shift",
    githubDeliveryId: "github-spec-base-shift",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "opened",
    subjectNumber: 7,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 1,
  });

  await processor.processPending();

  assert.deepEqual(errors, []);
  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  // A base-only change leaves the issue revision intact. Publish the completed specification with
  // the base it actually inspected.
  assert.equal(database.prepare("SELECT COUNT(*) FROM deliveries").pluck().get(), 1);
  assert.deepEqual(
    database.prepare("SELECT DISTINCT state FROM runs ORDER BY state").pluck().all(),
    ["completed"],
  );
  assert.match(String(api.comments.at(-1)?.body), /<!-- grom:specification:v2/u);
  assert.deepEqual(
    database.prepare("SELECT DISTINCT head_sha FROM publications").pluck().all(),
    ["a".repeat(40)],
    "published provenance keeps the inspected exact base rather than the shifted one",
  );
  const invocationCount = database
    .prepare("SELECT COUNT(*) FROM model_invocations")
    .pluck()
    .get() as number;

  await processor.processPending();

  assert.deepEqual(errors, []);
  assert.equal(
    database.prepare("SELECT COUNT(*) FROM model_invocations").pluck().get(),
    invocationCount,
    "a repeat pass does not start new inference without a genuine delivery",
  );
  assert.equal(
    database.prepare("SELECT DISTINCT state FROM admission_batches").pluck().get(),
    "terminal",
    "the batch is terminal rather than frozen",
  );
});

class BaseShiftingTriageEngine extends FakeTriageEngine {
  #shifted = false;

  constructor(
    private readonly api: FakeIssueApi,
    private readonly archiveRepository = false,
  ) {
    super();
  }

  override async execute(request: EngineRequest): Promise<EngineAdapterResult> {
    const result = await super.execute(request);
    if (!this.#shifted) {
      this.#shifted = true;
      this.api.baseSha = "d".repeat(40);
      if (this.archiveRepository) this.api.repositoryArchived = true;
    }
    return result;
  }
}

test("manual triage survives a base-only shift and publishes examined-base provenance", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-base-shift-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const api = new FakeIssueApi();
  const engine = new BaseShiftingTriageEngine(api);
  const processorErrors: unknown[] = [];
  const processor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine,
    knownSecrets: [],
    onError: (error) => processorErrors.push(error),
  });
  const payload = {
    action: "created",
    issue: { number: 7 },
    comment: { id: 8001, body: "/grom triage" },
    repository: { name: "grom", owner: { login: "acme" } },
  };
  repository.recordDelivery(
    {
      id: "delivery-base-shift",
      githubDeliveryId: "github-base-shift",
      installationId: "10001",
      repositoryId: "20002",
      eventName: "issue_comment",
      action: "created",
      subjectNumber: 7,
      subjectType: "issue",
      actorId: "30",
      actorLogin: "operator",
      payload,
      payloadDigest: digestJson(payload),
      receivedAtMs: 1,
    },
    {
      id: "route-base-shift",
      deliveryId: "delivery-base-shift",
      installationId: "10001",
      repositoryId: "20002",
      subjectType: "issue",
      subjectNumber: 7,
      commentId: "8001",
      actorId: "30",
      actorLogin: "operator",
      rawCommandDigest: digestJson("/grom triage"),
      route: "triage",
      createdAtMs: 1,
    },
  );
  repository.authorizeCommandRoute({
    deliveryId: "delivery-base-shift",
    authorization: "allowed",
    permission: "write",
    authorizedAtMs: 1,
  });

  await processor.processPending();

  assert.deepEqual(processorErrors, []);
  assert.equal(engine.triageCalls, 1);
  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  // A base-only change during inference leaves the command valid. Publish the analysis with the
  // base it inspected.
  assert.equal(database.prepare("SELECT COUNT(*) FROM deliveries").pluck().get(), 1);
  assert.equal(
    database.prepare("SELECT COUNT(*) FROM runs WHERE state != 'completed'").pluck().get(),
    0,
  );
  assert.match(String(api.comments.at(-1)?.body), /<!-- grom:issue-analysis:v1/u);
  assert.deepEqual(
    database.prepare("SELECT DISTINCT head_sha FROM publications").pluck().all(),
    ["a".repeat(40)],
    "published provenance keeps the inspected exact base rather than the shifted one",
  );

  await processor.processPending();

  assert.equal(engine.triageCalls, 1, "no second inference without a new genuine delivery");
  assert.equal(
    database.prepare("SELECT COUNT(*) FROM runs WHERE state != 'completed'").pluck().get(),
    0,
  );
});

test("a target turning ineligible during inference stays terminal without a successor", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-ineligible-shift-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const api = new FakeIssueApi();
  const engine = new BaseShiftingTriageEngine(api, true);
  const processor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine,
    knownSecrets: [],
  });
  const payload = {
    action: "created",
    issue: { number: 7 },
    comment: { id: 8001, body: "/grom triage" },
    repository: { name: "grom", owner: { login: "acme" } },
  };
  repository.recordDelivery(
    {
      id: "delivery-ineligible-shift",
      githubDeliveryId: "github-ineligible-shift",
      installationId: "10001",
      repositoryId: "20002",
      eventName: "issue_comment",
      action: "created",
      subjectNumber: 7,
      subjectType: "issue",
      actorId: "30",
      actorLogin: "operator",
      payload,
      payloadDigest: digestJson(payload),
      receivedAtMs: 1,
    },
    {
      id: "route-ineligible-shift",
      deliveryId: "delivery-ineligible-shift",
      installationId: "10001",
      repositoryId: "20002",
      subjectType: "issue",
      subjectNumber: 7,
      commentId: "8001",
      actorId: "30",
      actorLogin: "operator",
      rawCommandDigest: digestJson("/grom triage"),
      route: "triage",
      createdAtMs: 1,
    },
  );
  repository.authorizeCommandRoute({
    deliveryId: "delivery-ineligible-shift",
    authorization: "allowed",
    permission: "write",
    authorizedAtMs: 1,
  });

  await processor.processPending();

  assert.equal(engine.triageCalls, 1);
  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.equal(database.prepare("SELECT COUNT(*) FROM deliveries").pluck().get(), 1);
  assert.match(String(api.comments.at(-1)?.body), /cancelled the task/u);
  assert.match(String(api.comments.at(-1)?.body), /target_ineligible/u);
  assert.equal(
    database
      .prepare("SELECT terminal_reason FROM admission_batches WHERE state = 'terminal'")
      .pluck()
      .get(),
    "target_ineligible",
  );
});

test("null Size recommendation is neither rendered nor applied", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-null-project-size-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const api = new FakeIssueApi();
  api.projectEnabled = true;
  api.appliedMetadataFields = ["size"];
  const engine = new FakeTriageEngine(null);
  const processor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine,
    knownSecrets: [],
  });
  const payload = { action: "opened", issue: { number: 7 } };
  repository.recordDelivery({
    id: "delivery-null-project-size",
    githubDeliveryId: "github-null-project-size",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "opened",
    subjectNumber: 7,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 1,
  });

  await processor.processPending();

  assert.equal(api.appliedProjectFields, 0);
  assert.doesNotMatch(String(api.comments[0]?.body), /Size:/);
  const database = new Database(databasePath, { readonly: true });
  try {
    assert.equal(
      database
        .prepare("SELECT COUNT(*) FROM admission_events WHERE event = 'project_size.planned'")
        .pluck()
        .get(),
      0,
    );
  } finally {
    database.close();
  }
});

class DelegatingTriageEngine extends FakeTriageEngine {
  override readonly descriptor = {
    protocolVersion: engineAdapterProtocolVersion,
    adapterId: "grom-provider-router",
    adapterVersion: "1.0.0",
    model: "policy-selected",
    credentialMode: "subscription",
    quotaVisibility: "not_applicable" as const,
    workflows: ["issue_triage", "issue_specification"] as const,
    outputSchemaIds: [triageSchemaId, issueSpecificationSchemaId] as const,
    requiredEnvironmentNames: [] as const,
    delegatedResultIdentity: true,
  };

  override async execute(request: EngineRequest): Promise<EngineAdapterResult> {
    const result = await super.execute(request);
    return {
      ...result,
      engine: {
        adapterId: "claude-subscription",
        adapterVersion: "1.0.0",
        model: "claude-sonnet-4-6",
        credentialMode: "subscription",
        quotaVisibility: "unreadable",
      },
    };
  }
}

class FailOnceSpecificationEngine extends FakeTriageEngine {
  override async execute(request: EngineRequest): Promise<EngineAdapterResult> {
    if (request.workflow === "issue_specification" && this.calls === 0) {
      this.calls += 1;
      throw new Error("simulated specification provider failure");
    }
    return super.execute(request);
  }
}

class BlockingTriageEngine extends FakeTriageEngine {
  readonly started: Promise<void>;
  readonly #announceStart: () => void;
  readonly #release: Promise<void>;
  readonly #openGate: () => void;

  constructor() {
    super();
    let announce: () => void = () => undefined;
    this.started = new Promise<void>((resolve) => {
      announce = resolve;
    });
    this.#announceStart = announce;
    let open: () => void = () => undefined;
    this.#release = new Promise<void>((resolve) => {
      open = resolve;
    });
    this.#openGate = open;
  }

  override async execute(request: EngineRequest): Promise<EngineAdapterResult> {
    if (request.workflow === "issue_triage") {
      this.#announceStart();
      await this.#release;
    }
    return super.execute(request);
  }

  release(): void {
    this.#openGate();
  }
}

class FailingTriageEngine implements EngineAdapter<EngineRequest> {
  calls = 0;
  readonly descriptor = {
    protocolVersion: engineAdapterProtocolVersion,
    adapterId: "fixture-triage-failure",
    adapterVersion: "1.0.0",
    model: "fixture-triage",
    credentialMode: "none",
    quotaVisibility: "not_applicable" as const,
    workflows: ["issue_triage"] as const,
    outputSchemaIds: [triageSchemaId] as const,
    requiredEnvironmentNames: [] as const,
  };

  async execute(_request: EngineRequest): Promise<EngineAdapterResult> {
    this.calls += 1;
    throw new Error("triage provider failed");
  }
}

class FailThenCompleteTriageEngine extends FailingTriageEngine {
  override async execute(_request: EngineRequest): Promise<EngineAdapterResult> {
    this.calls += 1;
    if (this.calls === 1) throw new Error("triage provider failed");
    return triageResult(this.descriptor, needsHumanTriageRawOutput());
  }
}

class InvalidSpecificationEngine extends FakeTriageEngine {
  override async execute(request: EngineRequest): Promise<EngineAdapterResult> {
    if (request.workflow === "issue_triage") return super.execute(request);
    this.calls += 1;
    const rawOutput = { schema_version: "issue-specification.v2" };
    return {
      protocolVersion: engineAdapterProtocolVersion,
      workflow: "issue_specification",
      outputContractVersion: issueSpecificationContractVersion,
      outputSchemaId: issueSpecificationSchemaId,
      engine: {
        adapterId: this.descriptor.adapterId,
        adapterVersion: this.descriptor.adapterVersion,
        model: this.descriptor.model,
        credentialMode: this.descriptor.credentialMode,
        quotaVisibility: this.descriptor.quotaVisibility,
      },
      usage: { weightedTokens: 10, toolCalls: 0, costMicrounits: 0 },
      responseDigest: digestJson(rawOutput),
      rawOutput,
    };
  }
}

class ReadyTriageEngine implements EngineAdapter<EngineRequest> {
  calls = 0;
  readonly descriptor = {
    protocolVersion: engineAdapterProtocolVersion,
    adapterId: "fixture-ready-triage",
    adapterVersion: "1.0.0",
    model: "fixture-triage",
    credentialMode: "none",
    quotaVisibility: "not_applicable" as const,
    workflows: ["issue_triage"] as const,
    outputSchemaIds: [triageSchemaId] as const,
    requiredEnvironmentNames: [] as const,
  };

  async execute(request: EngineRequest): Promise<EngineAdapterResult> {
    this.calls += 1;
    assert.equal(request.workflow, "issue_triage");
    return triageResult(this.descriptor, readyTriageRawOutput(request));
  }
}

class CanonicalAnalysisOutsideLegacyCapsEngine extends ReadyTriageEngine {
  override async execute(request: EngineRequest): Promise<EngineAdapterResult> {
    const result = await super.execute(request);
    const rawOutput = {
      ...readyTriageRawOutput(request),
      disposition: "no_action",
      summary: "x".repeat(4097),
    };
    return { ...result, responseDigest: digestJson(rawOutput), rawOutput };
  }
}

type TestIssueDisposition =
  | "ready_for_specification"
  | "needs_clarification"
  | "needs_human"
  | "needs_decomposition"
  | "duplicate"
  | "no_action";

class DispositionTriageEngine extends FakeTriageEngine {
  readonly #disposition: TestIssueDisposition;

  constructor(disposition: TestIssueDisposition) {
    super();
    this.#disposition = disposition;
  }

  override async execute(request: EngineRequest): Promise<EngineAdapterResult> {
    if (request.workflow !== "issue_triage" || this.#disposition === "ready_for_specification") {
      return super.execute(request);
    }
    this.triageCalls += 1;
    const rawOutput = {
      ...readyTriageRawOutput(request),
      disposition: this.#disposition,
      unknowns:
        this.#disposition === "needs_clarification" || this.#disposition === "needs_human"
          ? ["Human answer"]
          : [],
    };
    return triageResult(this.descriptor, rawOutput);
  }
}

class InvalidTriageEngine extends ReadyTriageEngine {
  override async execute(request: EngineRequest): Promise<EngineAdapterResult> {
    const result = await super.execute(request);
    const rawOutput = { schema_version: "issue-analysis.v1" };
    return { ...result, responseDigest: digestJson(rawOutput), rawOutput };
  }
}

class ConfiguredBudgetTriageEngine implements EngineAdapter<EngineRequest> {
  triageCalls = 0;
  deepCalls = 0;
  readonly deadlineWindowsMs: number[] = [];
  readonly #triageTokens: number;
  readonly descriptor = {
    protocolVersion: engineAdapterProtocolVersion,
    adapterId: "fixture-configured-triage-budget",
    adapterVersion: "1.0.0",
    model: "fixture-triage",
    credentialMode: "none",
    quotaVisibility: "not_applicable" as const,
    workflows: ["issue_triage", "issue_specification"] as const,
    outputSchemaIds: [triageSchemaId, issueSpecificationSchemaId] as const,
    requiredEnvironmentNames: [] as const,
  };

  constructor(triageTokens = 15_623) {
    this.#triageTokens = triageTokens;
  }

  async execute(request: EngineRequest): Promise<EngineAdapterResult> {
    this.deadlineWindowsMs.push(request.budgets.deadlineAtMs - Date.now());
    if (request.workflow === "issue_triage") {
      this.triageCalls += 1;
      assert.deepEqual(request.budgets, {
        deadlineAtMs: request.budgets.deadlineAtMs,
        maxOutputBytes: 131_072,
        maxWeightedTokens: 512_000,
        maxCostMicrounits: 0,
      });
      return triageResult(
        this.descriptor,
        {
          ...readyTriageRawOutput(request),
          summary: "Investigate production incident.",
        },
        this.#triageTokens,
      );
    }
    assert.equal(request.workflow, "issue_specification");
    this.deepCalls += 1;
    assert.equal(request.budgets.maxWeightedTokens, 512_000);
    const rawOutput = {
      schema_version: "issue-specification.v2",
      state: "needs_human",
      goal: "Investigate production incident.",
      non_goals: ["Do not perform production mutations."],
      plan: ["Collect evidence."],
      acceptance: ["Decision is backed by facts."],
      validation: ["Verify provider evidence."],
      risks: ["Unknown provider outcome."],
      open_decisions: ["Requires production approval."],
      evidence_refs: [],
    };
    return {
      protocolVersion: engineAdapterProtocolVersion,
      workflow: "issue_specification",
      outputContractVersion: issueSpecificationContractVersion,
      outputSchemaId: issueSpecificationSchemaId,
      engine: {
        adapterId: this.descriptor.adapterId,
        adapterVersion: this.descriptor.adapterVersion,
        model: this.descriptor.model,
        credentialMode: this.descriptor.credentialMode,
        quotaVisibility: this.descriptor.quotaVisibility,
      },
      usage: { weightedTokens: 87_149, toolCalls: 0, costMicrounits: 0 },
      responseDigest: digestJson(rawOutput),
      rawOutput,
    };
  }
}

class ClosingAfterTriageEngine extends ReadyTriageEngine {
  readonly #api: FakeIssueApi;

  constructor(api: FakeIssueApi) {
    super();
    this.#api = api;
  }

  override async execute(request: EngineRequest): Promise<EngineAdapterResult> {
    const result = await super.execute(request);
    this.#api.issueState = "closed";
    return result;
  }
}

test("canonical Issue analysis is not rejected by legacy triage projection caps", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-canonical-analysis-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const api = new FakeIssueApi();
  const engine = new CanonicalAnalysisOutsideLegacyCapsEngine();
  const errors: unknown[] = [];
  const processor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine,
    knownSecrets: [],
    onError: (error) => errors.push(error),
  });
  const payload = { action: "opened", issue: { number: 7 } };
  repository.recordDelivery({
    id: "delivery-canonical-analysis",
    githubDeliveryId: "github-canonical-analysis",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "opened",
    subjectNumber: 7,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 1,
  });

  await processor.processPending();

  assert.deepEqual(errors, []);
  assert.equal(engine.calls, 1);
  assert.equal(api.posts, 1);
  assert.match(String(api.comments[0]?.body), /Disposition:\*\* `no_action`/);
  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.equal(
    database
      .prepare("SELECT COUNT(*) FROM sqlite_master WHERE name = 'triage_v2_results'")
      .pluck()
      .get(),
    0,
  );
});

test("all canonical Issue dispositions reach their exact terminal branch", async (t) => {
  for (const disposition of [
    "ready_for_specification",
    "needs_clarification",
    "needs_human",
    "needs_decomposition",
    "duplicate",
    "no_action",
  ] as const) {
    await t.test(disposition, async () => {
      const directory = mkdtempSync(join(tmpdir(), `grom-disposition-${disposition}-`));
      const databasePath = join(directory, "grom.sqlite");
      const repository = await openCoordinatorRepository(databasePath);
      try {
        const api = new FakeIssueApi();
        const engine = new DispositionTriageEngine(disposition);
        const errors: unknown[] = [];
        const processor = new LiveIssueTriageProcessor({
          repository,
          api,
          appSlug: "grom-app",
          engine,
          knownSecrets: [],
          onError: (error) => errors.push(error),
        });
        const payload = { action: "opened", issue: { number: 7 } };
        repository.recordDelivery({
          id: `delivery-${disposition}`,
          githubDeliveryId: `github-${disposition}`,
          installationId: "10001",
          repositoryId: "20002",
          eventName: "issues",
          action: "opened",
          subjectNumber: 7,
          payload,
          payloadDigest: digestJson(payload),
          receivedAtMs: 1,
        });

        await processor.processPending();

        assert.deepEqual(errors, []);
        assert.equal(engine.triageCalls, 1);
        assert.equal(engine.calls, disposition === "ready_for_specification" ? 1 : 0);
        assert.equal(api.comments.length, 1);
        assert.equal(
          String(api.comments[0]?.body).includes(`**Disposition:** \`${disposition}\``),
          true,
        );
        assert.equal(
          String(api.comments[0]?.body).includes("grom:specification:v2"),
          disposition === "ready_for_specification",
        );
        const result = repository.getIssueAnalysisResultByDelivery(`delivery-${disposition}`);
        assert.ok(result);
        const prior = repository.getPriorSubjectState({
          installationId: "10001",
          repositoryId: "20002",
          subjectType: "issue",
          subjectNumber: 7,
        });
        assert.equal(prior?.analysisDisposition, disposition);
        assert.equal(Object.hasOwn(prior ?? {}, "triageOutcome"), false);
        const support = readSupportBundle(databasePath, result.runId) as {
          readonly run: Record<string, unknown>;
        };
        assert.equal(support.run.analysisDisposition, disposition);
        assert.equal(Object.hasOwn(support.run, "triageOutcome"), false);
        const database = new Database(databasePath, { readonly: true });
        try {
          assert.equal(
            database.prepare("SELECT COUNT(*) FROM issue_analysis_results").pluck().get(),
            1,
          );
          for (const table of [
            "specification_approvals",
            "specification_executions",
            "specification_execution_events",
            "specification_execution_outbox",
            "spec_linked_pull_requests",
          ]) {
            assert.equal(
              database
                .prepare("SELECT COUNT(*) FROM sqlite_master WHERE name = ?")
                .pluck()
                .get(table),
              0,
              table,
            );
          }
        } finally {
          database.close();
        }
      } finally {
        await repository.close();
        rmSync(directory, { recursive: true, force: true });
      }
    });
  }
});

test("publication retries a transient 5xx and delivers the accepted analysis", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-publication-transient-5xx-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const api = new FakeIssueApi();
  api.failCommentPosts = 1;
  const engine = new DispositionTriageEngine("needs_human");
  const errors: unknown[] = [];
  const processor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine,
    knownSecrets: [],
    onError: (error) => errors.push(error),
  });
  const payload = { action: "opened", issue: { number: 7 } };
  repository.recordDelivery({
    id: "delivery-transient-5xx",
    githubDeliveryId: "github-transient-5xx",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "opened",
    subjectNumber: 7,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 1,
  });

  await processor.processPending();

  // Publication retries the accepted result without rerunning inference. One engine invocation
  // produces two POSTs, one failed and one successful.
  assert.equal(engine.triageCalls, 1);
  assert.equal(api.posts, 2);
  assert.equal(api.comments.length, 1);
  assert.match(String(api.comments[0]?.body), /grom:issue-analysis:v1/u);
  assert.deepEqual(errors, []);
  const result = repository.getIssueAnalysisResultByDelivery("delivery-transient-5xx");
  assert.ok(result);
  const database = new Database(databasePath, { readonly: true });
  try {
    assert.deepEqual(
      database
        .prepare("SELECT state, reason_code AS reasonCode FROM runs WHERE id = ?")
        .get(result.runId),
      { state: "completed", reasonCode: null },
    );
    assert.deepEqual(
      database
        .prepare("SELECT state, last_error AS lastError FROM publication_outbox WHERE run_id = ?")
        .get(result.runId),
      { state: "delivered", lastError: null },
    );
  } finally {
    database.close();
  }
});

test("retry after a lost response reuses the comment GitHub already created", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-publication-idempotent-retry-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const api = new FakeIssueApi();
  api.failCommentPostsAfterSave = 1;
  const engine = new DispositionTriageEngine("needs_human");
  const errors: unknown[] = [];
  const processor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine,
    knownSecrets: [],
    onError: (error) => errors.push(error),
  });
  const payload = { action: "opened", issue: { number: 7 } };
  repository.recordDelivery({
    id: "delivery-idempotent-retry",
    githubDeliveryId: "github-idempotent-retry",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "opened",
    subjectNumber: 7,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 1,
  });

  await processor.processPending();

  // GitHub saved the comment before returning 5xx. The retry finds it by revision marker and
  // returns its ID without posting again.
  assert.equal(api.posts, 1);
  assert.equal(api.comments.length, 1);
  assert.deepEqual(errors, []);
  const result = repository.getIssueAnalysisResultByDelivery("delivery-idempotent-retry");
  assert.ok(result);
  const database = new Database(databasePath, { readonly: true });
  try {
    assert.deepEqual(
      database.prepare("SELECT state FROM publication_outbox WHERE run_id = ?").get(result.runId),
      { state: "delivered" },
    );
    assert.deepEqual(
      database
        .prepare(
          "SELECT state, github_artifact_id AS githubArtifactId FROM publications WHERE run_id = ?",
        )
        .get(result.runId),
      { state: "active", githubArtifactId: String(api.comments[0]?.id) },
    );
  } finally {
    database.close();
  }
});

test("a transient 5xx while posting pre-specification analysis is retried successfully", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-analysis-post-transient-5xx-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  t.after(() => repository.close());
  const api = new FakeIssueApi();
  api.failCommentPosts = 1;
  const engine = new AnalysisFirstTriageEngine(api);
  const errors: unknown[] = [];
  const processor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine,
    knownSecrets: [],
    onError: (error) => errors.push(error),
  });
  const payload = { action: "opened", issue: { number: 7 } };
  repository.recordDelivery({
    id: "delivery-analysis-post-transient-5xx",
    githubDeliveryId: "github-analysis-post-transient-5xx",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "opened",
    subjectNumber: 7,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 1,
  });

  await processor.processPending();

  // Analysis that requires a specification is published directly. A transient 5xx must be retried
  // on this path as well.
  assert.equal(engine.sawPublishedAnalysis, true);
  assert.equal(api.posts, 2);
  assert.equal(api.patches, 1);
  assert.equal(api.comments.length, 1);
  assert.match(String(api.comments[0]?.body), /grom:specification:v2/u);
  assert.deepEqual(errors, []);
});

test("a lost response while posting pre-specification analysis leaves one comment", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-analysis-post-idempotent-retry-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  t.after(() => repository.close());
  const api = new FakeIssueApi();
  api.failCommentPostsAfterSave = 1;
  const engine = new AnalysisFirstTriageEngine(api);
  const errors: unknown[] = [];
  const processor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine,
    knownSecrets: [],
    onError: (error) => errors.push(error),
  });
  const payload = { action: "opened", issue: { number: 7 } };
  repository.recordDelivery({
    id: "delivery-analysis-post-idempotent-retry",
    githubDeliveryId: "github-analysis-post-idempotent-retry",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "opened",
    subjectNumber: 7,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 1,
  });

  await processor.processPending();

  // On retry, #findOwned finds the existing comment by revision marker and avoids a second POST.
  assert.equal(engine.sawPublishedAnalysis, true);
  assert.equal(api.posts, 1);
  assert.equal(api.comments.length, 1);
  assert.match(String(api.comments[0]?.body), /grom:specification:v2/u);
  assert.deepEqual(errors, []);
});

test("a lost response while posting a specification leaves one comment", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-specification-idempotent-retry-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  t.after(() => repository.close());
  const api = new FakeIssueApi();
  api.failCommentPatchesAfterSave = 1;
  const engine = new AnalysisFirstTriageEngine(api);
  const errors: unknown[] = [];
  const processor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine,
    knownSecrets: [],
    onError: (error) => errors.push(error),
  });
  const payload = { action: "opened", issue: { number: 7 } };
  repository.recordDelivery({
    id: "delivery-specification-idempotent-retry",
    githubDeliveryId: "github-specification-idempotent-retry",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "opened",
    subjectNumber: 7,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 1,
  });

  await processor.processPending();

  // Retrying the PATCH applies the same body to the same comment.
  assert.equal(api.posts, 1);
  assert.equal(api.patches, 2);
  assert.equal(api.comments.length, 1);
  assert.match(String(api.comments[0]?.body), /grom:specification:v2/u);
  assert.deepEqual(errors, []);
});

test("a GitHub secondary rate limit stops retries within the lease", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-publication-rate-limited-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  t.after(() => repository.close());
  const api = new FakeIssueApi();
  api.rateLimitCommentPosts = 1;
  const engine = new DispositionTriageEngine("needs_human");
  const errors: unknown[] = [];
  const processor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine,
    knownSecrets: [],
    onError: (error) => errors.push(error),
  });
  const payload = { action: "opened", issue: { number: 7 } };
  repository.recordDelivery({
    id: "delivery-rate-limited",
    githubDeliveryId: "github-rate-limited",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "opened",
    subjectNumber: 7,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 1,
  });

  await processor.processPending();

  // The installation shares its secondary limit, so an immediate retry would also affect review
  // runs.
  assert.equal(api.posts, 1);
  assert.equal(api.comments.length, 0);
});

test("a transient 5xx while posting a specification is retried successfully", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-specification-transient-5xx-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  t.after(() => repository.close());
  const api = new FakeIssueApi();
  api.failCommentPatches = 1;
  const engine = new AnalysisFirstTriageEngine(api);
  const errors: unknown[] = [];
  const processor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine,
    knownSecrets: [],
    onError: (error) => errors.push(error),
  });
  const payload = { action: "opened", issue: { number: 7 } };
  repository.recordDelivery({
    id: "delivery-specification-transient-5xx",
    githubDeliveryId: "github-specification-transient-5xx",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "opened",
    subjectNumber: 7,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 1,
  });

  await processor.processPending();

  // Specification publication must survive the first transient 5xx before failPublicationOutbox can
  // terminate the run.
  assert.equal(api.posts, 1);
  assert.equal(api.patches, 2);
  assert.equal(api.comments.length, 1);
  assert.match(String(api.comments[0]?.body), /grom:specification:v2/u);
  assert.deepEqual(errors, []);
});

test("ready analysis is published before specification and specification patches it", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-analysis-first-specification-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  t.after(() => repository.close());
  const api = new FakeIssueApi();
  const engine = new AnalysisFirstTriageEngine(api);
  const processor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine,
    knownSecrets: [],
  });
  const payload = { action: "opened", issue: { number: 7 } };
  repository.recordDelivery({
    id: "delivery-analysis-first-specification",
    githubDeliveryId: "github-analysis-first-specification",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "opened",
    subjectNumber: 7,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 1,
  });

  await processor.processPending();

  assert.equal(engine.sawPublishedAnalysis, true);
  assert.equal(api.posts, 1);
  assert.equal(api.patches, 1);
  assert.equal(api.comments.length, 1);
  assert.match(String(api.comments[0]?.body), /grom:issue-analysis:v1/u);
  assert.match(String(api.comments[0]?.body), /grom:specification:v2/u);
});

test("analysis and specification share one accepted run and one fallback opportunity", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-run-lifecycle-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  t.after(() => repository.close());
  const api = new FakeIssueApi();
  const engine = new RunLifecycleTriageEngine();
  const processor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine,
    knownSecrets: [],
  });
  const payload = { action: "opened", issue: { number: 7 } };
  repository.recordDelivery({
    id: "delivery-run-lifecycle",
    githubDeliveryId: "github-run-lifecycle",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "opened",
    subjectNumber: 7,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 1,
  });

  await processor.processPending();

  // Both phases use the same runId and share its durable fallback allowance.
  assert.deepEqual(engine.events, [
    "issue_triage@live-triage-delivery-run-lifecycle",
    "issue_specification@live-triage-delivery-run-lifecycle",
  ]);

  const claim = (provider: "codex" | "claude", runId = "live-triage-delivery-run-lifecycle") =>
    repository.claimRunFallbackProvider({ runId, provider, atMs: 2 });
  assert.equal(claim("claude"), true);
  assert.equal(claim("codex"), false);
  assert.equal(claim("claude", "live-triage-unknown"), false);
});

test("human reply after needs_human specification creates one successor revision", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-specification-human-successor-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const api = new FakeIssueApi();
  const engine = new ConfiguredBudgetTriageEngine();
  const processor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine,
    knownSecrets: [],
  });
  const opened = { action: "opened", issue: { number: 7 } };
  repository.recordDelivery({
    id: "delivery-needs-human-specification",
    githubDeliveryId: "github-needs-human-specification",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "opened",
    subjectNumber: 7,
    payload: opened,
    payloadDigest: digestJson(opened),
    receivedAtMs: 1,
  });
  await processor.processPending();

  assert.equal(engine.triageCalls, 1);
  assert.equal(engine.deepCalls, 1);
  assert.match(String(api.comments[0]?.body), /grom:specification:v2/u);
  assert.match(String(api.comments[0]?.body), /\*\*State:\*\* `needs_human`/u);
  const firstRevisionBody = String(api.comments[0]?.body);

  api.comments.push({
    id: 8001,
    body: "Use the existing durable Issue publication path.",
    user: { login: "maintainer" },
  });
  const reply = {
    action: "created",
    issue: { number: 7 },
    comment: { id: 8001, body: "Use the existing durable Issue publication path." },
    repository: { name: "grom", owner: { login: "acme" } },
  };
  repository.recordDelivery(
    {
      id: "delivery-human-specification-answer",
      githubDeliveryId: "github-human-specification-answer",
      installationId: "10001",
      repositoryId: "20002",
      eventName: "issue_comment",
      action: "created",
      subjectNumber: 7,
      subjectType: "issue",
      actorId: "9001",
      actorLogin: "maintainer",
      payload: reply,
      payloadDigest: digestJson(reply),
      receivedAtMs: 2,
    },
    {
      id: "route-human-specification-answer",
      deliveryId: "delivery-human-specification-answer",
      installationId: "10001",
      repositoryId: "20002",
      subjectType: "issue",
      subjectNumber: 7,
      commentId: "8001",
      actorId: "9001",
      actorLogin: "maintainer",
      rawCommandDigest: digestJson(reply.comment.body),
      route: "triage",
      createdAtMs: 2,
    },
  );
  repository.authorizeCommandRoute({
    deliveryId: "delivery-human-specification-answer",
    authorization: "allowed",
    permission: "write",
    authorizedAtMs: 2,
  });

  await processor.processPending();
  await processor.processPending();

  assert.equal(engine.triageCalls, 2);
  assert.equal(engine.deepCalls, 2);
  assert.equal(api.posts, 2);
  assert.equal(api.patches, 2);
  assert.equal(
    api.comments.filter(({ body }) => String(body).includes("grom:issue-analysis:v1")).length,
    2,
  );
  assert.equal(api.comments[0]?.body, firstRevisionBody);
  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.deepEqual(
    database.prepare("SELECT revision FROM issue_specifications ORDER BY revision").pluck().all(),
    [1, 2],
  );
});

test("Russian issue flow accepts English typed analysis and specification", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-live-triage-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const api = new FakeIssueApi();
  api.labelFailures = 2;
  const engine = new EnglishOutputTriageEngine();
  const completed: string[] = [];
  const processor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine,
    knownSecrets: [],
    instanceConfig: {
      version: 1,
      output: {
        language: "ru",
        visualStyle: "restrained",
        acknowledgementReaction: "eyes",
      },
      triage: {
        enabled: true,
        budgets: {
          deep: {
            timeoutMs: 300_000,
            maxWeightedTokens: 512_000,
            maxOutputBytes: 131_072,
          },
        },
      },
    },
    onCompleted: ({ runId }) => completed.push(runId),
  });

  const payload = {
    action: "opened",
    issue: { number: 7 },
    repository: { name: "grom", owner: { login: "acme" } },
  };
  repository.recordDelivery({
    id: "delivery-opened",
    githubDeliveryId: "github-opened",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "opened",
    subjectNumber: 7,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 1,
  });
  await processor.processPending();
  assert.equal(engine.calls, 1);
  assert.equal(api.posts, 1);
  assert.equal(api.reactions.length, 1);
  assert.equal(api.comments.length, 1);
  assert.match(String(api.comments[0]?.body), /<!-- grom:issue-analysis:v1/);
  assert.match(String(api.comments[0]?.body), /<!-- grom:specification:v2/);
  assert.match(String(api.comments[0]?.body), /# Спецификация GROM, ревизия 1/);
  assert.match(String(api.comments[0]?.body), /Durable issue analysis/u);
  assert.match(String(api.comments[0]?.body), /Implement durable issue analysis/u);
  const firstRevisionBody = String(api.comments[0]?.body);
  assert.equal(api.labelAdds, 0);
  assert.equal(api.labelAttempts, 0);

  const duplicate = repository.recordDelivery({
    id: "delivery-redelivery",
    githubDeliveryId: "github-opened",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "opened",
    subjectNumber: 7,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 2,
  });
  assert.deepEqual(duplicate, {
    disposition: "duplicate",
    duplicateOfDeliveryId: "delivery-opened",
  });
  await processor.processPending();
  assert.equal(engine.calls, 1);
  assert.equal(api.posts, 1);
  assert.equal(api.reactions.length, 1);

  const sameRevisionPayload = { action: "edited", issue: { number: 7 } };
  repository.recordDelivery({
    id: "delivery-same-published-revision",
    githubDeliveryId: "github-same-published-revision",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "edited",
    subjectNumber: 7,
    payload: sameRevisionPayload,
    payloadDigest: digestJson(sameRevisionPayload),
    receivedAtMs: 2,
  });
  await processor.processPending();
  assert.equal(engine.calls, 1);
  assert.equal(api.posts, 1);

  const reusePayload = {
    action: "created",
    comment: { id: 8001, body: "/grom triage" },
    issue: { number: 7 },
    repository: { name: "grom", owner: { login: "acme" } },
  };
  repository.recordDelivery(
    {
      id: "delivery-manual-reuse",
      githubDeliveryId: "github-manual-reuse",
      installationId: "10001",
      repositoryId: "20002",
      eventName: "issue_comment",
      action: "created",
      subjectNumber: 7,
      subjectType: "issue",
      actorId: "30",
      actorLogin: "operator",
      payload: reusePayload,
      payloadDigest: digestJson(reusePayload),
      receivedAtMs: 3,
    },
    {
      id: "route-manual-reuse",
      deliveryId: "delivery-manual-reuse",
      installationId: "10001",
      repositoryId: "20002",
      subjectType: "issue",
      subjectNumber: 7,
      commentId: "8001",
      actorId: "30",
      actorLogin: "operator",
      rawCommandDigest: digestJson("/grom triage"),
      route: "triage",
      createdAtMs: 3,
    },
  );
  repository.authorizeCommandRoute({
    deliveryId: "delivery-manual-reuse",
    authorization: "allowed",
    permission: "write",
    authorizedAtMs: 3,
  });
  await processor.processPending();
  assert.equal(engine.calls, 1);
  assert.equal(api.posts, 2);
  assert.match(String(api.comments[1]?.body), /already completed this task/u);
  assert.match(String(api.comments[1]?.body), /issuecomment-7001/u);

  api.baseSha = "b".repeat(40);
  const baseOnlyPayload = { action: "edited", issue: { number: 7 } };
  repository.recordDelivery({
    id: "delivery-base-only",
    githubDeliveryId: "github-base-only",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "edited",
    subjectNumber: 7,
    payload: baseOnlyPayload,
    payloadDigest: digestJson(baseOnlyPayload),
    receivedAtMs: 4,
  });
  await processor.processPending();
  // A base-only change leaves the issue revision intact, so the delivery reuses the canonical
  // artifact.
  assert.equal(engine.calls, 1);
  assert.equal(api.posts, 2);

  api.issueBody = "Plan issue triage. Now with an updated body.";
  const editedPayload = { action: "edited", issue: { number: 7 } };
  repository.recordDelivery({
    id: "delivery-edited",
    githubDeliveryId: "github-edited",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "edited",
    subjectNumber: 7,
    payload: editedPayload,
    payloadDigest: digestJson(editedPayload),
    receivedAtMs: 4,
  });
  await processor.processPending();
  assert.equal(engine.calls, 2);
  assert.equal(api.posts, 3);
  assert.equal(api.patches, 2);
  assert.equal(api.labelAdds, 0);
  assert.equal(api.comments.length, 3);
  assert.equal(api.comments[0]?.body, firstRevisionBody);
  assert.equal(completed.length, 2);

  api.issueState = "closed";
  const closedPayload = { action: "closed", issue: { number: 7 } };
  repository.recordDelivery({
    id: "delivery-closed",
    githubDeliveryId: "github-closed",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "closed",
    subjectNumber: 7,
    payload: closedPayload,
    payloadDigest: digestJson(closedPayload),
    receivedAtMs: 5,
  });
  await processor.processPending();
  assert.equal(engine.calls, 2);

  api.baseSha = "c".repeat(40);
  api.issueState = "open";
  api.issueBody = "Plan issue triage. Reopened with a refined body.";
  const reopenedPayload = { action: "reopened", issue: { number: 7 } };
  repository.recordDelivery({
    id: "delivery-reopened",
    githubDeliveryId: "github-reopened",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "reopened",
    subjectNumber: 7,
    payload: reopenedPayload,
    payloadDigest: digestJson(reopenedPayload),
    receivedAtMs: 6,
  });
  await processor.processPending();
  assert.equal(engine.calls, 3);
  assert.equal(api.posts, 4);
  assert.equal(api.patches, 3);
  assert.equal(api.labelAdds, 0);
  assert.equal(api.comments.length, 4);
  assert.equal(api.comments[0]?.body, firstRevisionBody);
  assert.equal(completed.length, 3);

  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.equal(
    database
      .prepare("SELECT COUNT(*) FROM runs WHERE workflow = 'issue_triage' AND state = 'completed'")
      .pluck()
      .get(),
    3,
  );
  assert.equal(
    database
      .prepare("SELECT COUNT(*) FROM issue_specifications WHERE state = 'current'")
      .pluck()
      .get(),
    1,
  );
  assert.equal(
    database
      .prepare("SELECT COUNT(*) FROM publication_outbox WHERE state = 'delivered'")
      .pluck()
      .get(),
    3,
  );
  assert.deepEqual(
    database.prepare("SELECT revision FROM issue_specifications ORDER BY revision").pluck().all(),
    [1, 2, 3],
  );
});

test("historical revision reuse restores its durable comment and specification", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-relationship-revision-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const api = new FakeIssueApi();
  const engine = new ConfiguredBudgetTriageEngine();
  const processor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine,
    knownSecrets: [],
  });
  const opened = {
    action: "opened",
    issue: { number: 7 },
    repository: { name: "grom", owner: { login: "acme" } },
  };
  repository.recordDelivery({
    id: "delivery-before-relationship",
    githubDeliveryId: "github-before-relationship",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "opened",
    subjectNumber: 7,
    payload: opened,
    payloadDigest: digestJson(opened),
    receivedAtMs: 1,
  });

  await processor.processPending();

  assert.equal(engine.triageCalls, 1);
  assert.equal(engine.deepCalls, 1);
  assert.equal(api.comments.length, 1);
  const firstCommentId = api.comments[0]?.id;
  const firstBody = String(api.comments[0]?.body);

  api.subIssueNumber = 9;
  const relationship = {
    action: "sub_issue_added",
    issue: { number: 7 },
    sub_issue: { number: 9 },
    repository: { name: "grom", owner: { login: "acme" } },
  };
  repository.recordDelivery({
    id: "delivery-relationship-added",
    githubDeliveryId: "github-relationship-added",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "sub_issues",
    action: "sub_issue_added",
    subjectNumber: 7,
    subjectType: "issue",
    payload: relationship,
    payloadDigest: digestJson(relationship),
    receivedAtMs: 2,
  });

  await processor.processPending();

  assert.equal(engine.triageCalls, 2);
  assert.equal(engine.deepCalls, 2);
  assert.equal(api.comments.length, 2);
  assert.equal(api.comments[0]?.id, firstCommentId);
  assert.equal(String(api.comments[0]?.body), firstBody);
  assert.match(String(api.comments[1]?.body), /grom:specification:v2 issue=7 revision=2/u);

  api.subIssueNumber = null;
  const removal = {
    action: "sub_issue_removed",
    issue: { number: 7 },
    sub_issue: { number: 9 },
    repository: { name: "grom", owner: { login: "acme" } },
  };
  repository.recordDelivery({
    id: "delivery-relationship-removed",
    githubDeliveryId: "github-relationship-removed",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "sub_issues",
    action: "sub_issue_removed",
    subjectNumber: 7,
    subjectType: "issue",
    payload: removal,
    payloadDigest: digestJson(removal),
    receivedAtMs: 3,
  });

  await processor.processPending();

  assert.equal(engine.triageCalls, 2);
  assert.equal(engine.deepCalls, 2);
  assert.equal(api.comments.length, 2);
  assert.equal(api.comments[0]?.id, firstCommentId);
  assert.equal(String(api.comments[0]?.body), firstBody);
  const restoredSpecification = repository.getCurrentIssueSpecification({
    installationId: "10001",
    repositoryId: "20002",
    issueNumber: 7,
  });
  assert.ok(restoredSpecification);
  assert.equal(restoredSpecification.revision, 1);
  assert.equal(restoredSpecification.readiness, "DECISION_REQUIRED");

  repository.recordDelivery({
    id: "delivery-relationship-state-unchanged",
    githubDeliveryId: "github-relationship-state-unchanged",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "sub_issues",
    action: "sub_issue_removed",
    subjectNumber: 7,
    subjectType: "issue",
    payload: removal,
    payloadDigest: digestJson(removal),
    receivedAtMs: 4,
  });

  await processor.processPending();

  assert.equal(engine.triageCalls, 2);
  assert.equal(engine.deepCalls, 2);
  assert.equal(api.comments.length, 2);
  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.equal(
    database
      .prepare("SELECT COUNT(*) FROM runs WHERE workflow = 'issue_triage' AND state = 'completed'")
      .pluck()
      .get(),
    2,
  );
  assert.deepEqual(
    database.prepare("SELECT revision FROM issue_specifications ORDER BY revision").pluck().all(),
    [1, 2],
  );
  assert.deepEqual(
    database
      .prepare(
        `SELECT state, github_artifact_id AS githubArtifactId
        FROM publications WHERE kind = 'issue_comment' ORDER BY created_at_ms`,
      )
      .all(),
    [
      { state: "active", githubArtifactId: "7001" },
      { state: "superseded", githubArtifactId: "7002" },
    ],
  );
  assert.deepEqual(
    database.prepare("SELECT revision, state FROM issue_specifications ORDER BY revision").all(),
    [
      { revision: 1, state: "current" },
      { revision: 2, state: "stale" },
    ],
  );
});

test("returning to an earlier revision with a specification does not count as a specification failure", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-relationship-revision-reason-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const api = new FakeIssueApi();
  const engine = new ConfiguredBudgetTriageEngine();
  const processor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine,
    knownSecrets: [],
  });
  const opened = {
    action: "opened",
    issue: { number: 7 },
    repository: { name: "grom", owner: { login: "acme" } },
  };
  repository.recordDelivery({
    id: "delivery-before-relationship",
    githubDeliveryId: "github-before-relationship",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "opened",
    subjectNumber: 7,
    payload: opened,
    payloadDigest: digestJson(opened),
    receivedAtMs: 1,
  });

  await processor.processPending();

  assert.equal(engine.triageCalls, 1);
  assert.equal(engine.deepCalls, 1);
  assert.equal(api.comments.length, 1);
  const firstCommentId = api.comments[0]?.id;
  const firstBody = String(api.comments[0]?.body);

  api.subIssueNumber = 9;
  const relationship = {
    action: "sub_issue_added",
    issue: { number: 7 },
    sub_issue: { number: 9 },
    repository: { name: "grom", owner: { login: "acme" } },
  };
  repository.recordDelivery({
    id: "delivery-relationship-added",
    githubDeliveryId: "github-relationship-added",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "sub_issues",
    action: "sub_issue_added",
    subjectNumber: 7,
    subjectType: "issue",
    payload: relationship,
    payloadDigest: digestJson(relationship),
    receivedAtMs: 2,
  });

  await processor.processPending();

  assert.equal(engine.triageCalls, 2);
  assert.equal(engine.deepCalls, 2);
  assert.equal(api.comments.length, 2);
  assert.equal(api.comments[0]?.id, firstCommentId);
  assert.equal(String(api.comments[0]?.body), firstBody);
  assert.match(String(api.comments[1]?.body), /grom:specification:v2 issue=7 revision=2/u);

  api.subIssueNumber = null;
  const removal = {
    action: "sub_issue_removed",
    issue: { number: 7 },
    sub_issue: { number: 9 },
    repository: { name: "grom", owner: { login: "acme" } },
  };
  repository.recordDelivery({
    id: "delivery-relationship-removed",
    githubDeliveryId: "github-relationship-removed",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "sub_issues",
    action: "sub_issue_removed",
    subjectNumber: 7,
    subjectType: "issue",
    payload: removal,
    payloadDigest: digestJson(removal),
    receivedAtMs: 3,
  });

  await processor.processPending();

  assert.equal(engine.triageCalls, 2);
  assert.equal(engine.deepCalls, 2);
  assert.equal(api.comments.length, 2);
  assert.equal(api.comments[0]?.id, firstCommentId);
  assert.equal(String(api.comments[0]?.body), firstBody);
  const restoredSpecification = repository.getCurrentIssueSpecification({
    installationId: "10001",
    repositoryId: "20002",
    issueNumber: 7,
  });
  assert.ok(restoredSpecification);
  assert.equal(restoredSpecification.revision, 1);
  assert.equal(restoredSpecification.readiness, "DECISION_REQUIRED");
  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.equal(
    database
      .prepare("SELECT reason_code FROM deliveries WHERE id = 'delivery-relationship-removed'")
      .pluck()
      .get(),
    "revision_already_published",
  );
});

test("manual triage does not repeat a failed specification on the same semantic revision", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-specification-manual-rerun-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const api = new FakeIssueApi();
  const engine = new FailOnceSpecificationEngine();
  const errors: unknown[] = [];
  const processor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine,
    knownSecrets: [],
    instanceConfig: {
      version: 1,
      output: {
        language: "ru",
        visualStyle: "restrained",
        acknowledgementReaction: "eyes",
      },
    },
    onError: (error) => errors.push(error),
  });
  const opened = {
    action: "opened",
    issue: { number: 7 },
    repository: { name: "grom", owner: { login: "acme" } },
  };
  repository.recordDelivery({
    id: "delivery-failed-specification",
    githubDeliveryId: "github-failed-specification",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "opened",
    subjectNumber: 7,
    payload: opened,
    payloadDigest: digestJson(opened),
    receivedAtMs: 1,
  });
  await processor.processPending();

  const manual = {
    action: "created",
    issue: { number: 7 },
    comment: { id: 8001, body: "/grom triage" },
    repository: { name: "grom", owner: { login: "acme" } },
  };
  repository.recordDelivery(
    {
      id: "delivery-manual-specification-rerun",
      githubDeliveryId: "github-manual-specification-rerun",
      installationId: "10001",
      repositoryId: "20002",
      eventName: "issue_comment",
      action: "created",
      subjectNumber: 7,
      subjectType: "issue",
      payload: manual,
      payloadDigest: digestJson(manual),
      receivedAtMs: 2,
    },
    {
      id: "route-manual-specification-rerun",
      deliveryId: "delivery-manual-specification-rerun",
      installationId: "10001",
      repositoryId: "20002",
      subjectType: "issue",
      subjectNumber: 7,
      commentId: "8001",
      actorId: "9001",
      actorLogin: "maintainer",
      rawCommandDigest: digestJson("/grom triage"),
      route: "triage",
      createdAtMs: 2,
    },
  );
  repository.authorizeCommandRoute({
    deliveryId: "delivery-manual-specification-rerun",
    authorization: "allowed",
    permission: "admin",
    authorizedAtMs: 2,
  });
  const rerunProcessor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine,
    knownSecrets: [],
    instanceConfig: {
      version: 1,
      output: {
        language: "ru",
        visualStyle: "restrained",
        acknowledgementReaction: "eyes",
      },
    },
    onError: (error) => errors.push(error),
  });
  await rerunProcessor.processPending();

  assert.equal(
    engine.calls,
    1,
    errors.map((error) => (error instanceof Error ? error.message : String(error))).join("; "),
  );
  assert.deepEqual(
    errors.map((error) => (error instanceof Error ? error.message : String(error))),
    ["engine adapter failed"],
  );
  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.deepEqual(
    database
      .prepare("SELECT state FROM runs WHERE workflow = 'issue_triage' ORDER BY created_at_ms, id")
      .pluck()
      .all(),
    ["failed"],
  );
  assert.equal(
    database
      .prepare("SELECT COUNT(*) FROM issue_specifications WHERE state = 'current'")
      .pluck()
      .get(),
    0,
  );
});

test("manual triage after a failed specification does not mark the issue complete", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-specification-missing-receipt-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const api = new FakeIssueApi();
  const engine = new FailOnceSpecificationEngine();
  const errors: unknown[] = [];
  const processor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine,
    knownSecrets: [],
    instanceConfig: {
      version: 1,
      output: {
        language: "ru",
        visualStyle: "restrained",
        acknowledgementReaction: "eyes",
      },
    },
    onError: (error) => errors.push(error),
  });
  const opened = {
    action: "opened",
    issue: { number: 7 },
    repository: { name: "grom", owner: { login: "acme" } },
  };
  repository.recordDelivery({
    id: "delivery-missing-specification",
    githubDeliveryId: "github-missing-specification",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "opened",
    subjectNumber: 7,
    payload: opened,
    payloadDigest: digestJson(opened),
    receivedAtMs: 1,
  });
  await processor.processPending();

  const manual = {
    action: "created",
    issue: { number: 7 },
    comment: { id: 8002, body: "/grom triage" },
    repository: { name: "grom", owner: { login: "acme" } },
  };
  repository.recordDelivery(
    {
      id: "delivery-manual-missing-specification",
      githubDeliveryId: "github-manual-missing-specification",
      installationId: "10001",
      repositoryId: "20002",
      eventName: "issue_comment",
      action: "created",
      subjectNumber: 7,
      subjectType: "issue",
      payload: manual,
      payloadDigest: digestJson(manual),
      receivedAtMs: 2,
    },
    {
      id: "route-manual-missing-specification",
      deliveryId: "delivery-manual-missing-specification",
      installationId: "10001",
      repositoryId: "20002",
      subjectType: "issue",
      subjectNumber: 7,
      commentId: "8002",
      actorId: "9001",
      actorLogin: "maintainer",
      rawCommandDigest: digestJson("/grom triage"),
      route: "triage",
      createdAtMs: 2,
    },
  );
  repository.authorizeCommandRoute({
    deliveryId: "delivery-manual-missing-specification",
    authorization: "allowed",
    permission: "admin",
    authorizedAtMs: 2,
  });
  const rerunProcessor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine,
    knownSecrets: [],
    instanceConfig: {
      version: 1,
      output: {
        language: "ru",
        visualStyle: "restrained",
        acknowledgementReaction: "eyes",
      },
    },
    onError: (error) => errors.push(error),
  });
  await rerunProcessor.processPending();

  assert.equal(engine.calls, 1);
  const receipt = String(api.comments.at(-1)?.body);
  assert.match(receipt, /GROM rejected the command/u);
  assert.match(receipt, /specification_not_repeated/u);
  assert.match(receipt, /Edit the issue description/u);
  assert.doesNotMatch(receipt, /already completed/u);
});

test("edited issue preserves a lost superseded specification comment", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-specification-superseded-recovery-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  t.after(() => repository.close());
  const api = new FakeIssueApi();
  api.loseNextPatchResponse = true;
  const engine = new FakeTriageEngine();
  const processor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine,
    knownSecrets: [],
    instanceConfig: {
      version: 1,
      output: {
        language: "ru",
        visualStyle: "restrained",
        acknowledgementReaction: "eyes",
      },
    },
    onError: () => undefined,
  });
  const opened = { action: "opened", issue: { number: 7 } };
  repository.recordDelivery({
    id: "delivery-lost-revision-one",
    githubDeliveryId: "github-lost-revision-one",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "opened",
    subjectNumber: 7,
    payload: opened,
    payloadDigest: digestJson(opened),
    receivedAtMs: 1,
  });
  await processor.processPending();
  assert.equal(api.posts, 1);
  assert.equal(api.comments.length, 1);
  const firstRevisionBody = String(api.comments[0]?.body);

  api.issueBody = "Plan edited issue triage requirements.";
  const edited = { action: "edited", issue: { number: 7 } };
  repository.recordDelivery({
    id: "delivery-revision-two",
    githubDeliveryId: "github-revision-two",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "edited",
    subjectNumber: 7,
    payload: edited,
    payloadDigest: digestJson(edited),
    receivedAtMs: 2,
  });
  await processor.processPending();

  assert.equal(engine.calls, 2);
  assert.equal(api.posts, 2);
  assert.equal(api.patches, 2);
  assert.equal(api.comments.length, 2);
  assert.equal(api.comments[0]?.body, firstRevisionBody);
});

test("edited issue fences a new specification while predecessor publication is unresolved", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-specification-predecessor-fence-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  t.after(() => repository.close());
  const api = new FakeIssueApi();
  api.loseNextPatchResponse = true;
  const engine = new FakeTriageEngine();
  const processor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine,
    knownSecrets: [],
    instanceConfig: {
      version: 1,
      output: {
        language: "ru",
        visualStyle: "restrained",
        acknowledgementReaction: "eyes",
      },
    },
    onError: () => undefined,
  });
  const opened = { action: "opened", issue: { number: 7 } };
  repository.recordDelivery({
    id: "delivery-unresolved-revision-one",
    githubDeliveryId: "github-unresolved-revision-one",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "opened",
    subjectNumber: 7,
    payload: opened,
    payloadDigest: digestJson(opened),
    receivedAtMs: 1,
  });
  await processor.processPending();
  assert.equal(engine.calls, 1);

  api.issueBody = "Plan edited issue triage requirements.";
  api.failNextCommentRead = true;
  const edited = { action: "edited", issue: { number: 7 } };
  repository.recordDelivery({
    id: "delivery-unresolved-revision-two",
    githubDeliveryId: "github-unresolved-revision-two",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "edited",
    subjectNumber: 7,
    payload: edited,
    payloadDigest: digestJson(edited),
    receivedAtMs: 2,
  });
  await processor.processPending();

  assert.equal(engine.calls, 1);
  assert.equal(api.patches, 1);
  assert.equal(
    api.comments.filter(({ body }) => String(body).includes("grom:specification:v2")).length,
    1,
  );
});

test("startup resumes a durable ready triage result without repeating analysis", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-specification-intent-recovery-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  t.after(() => repository.close());
  const deliveryId = "delivery-ready-before-crash";
  const runId = `live-triage-${deliveryId}`;
  const payload = { action: "opened", issue: { number: 7 } };
  repository.recordDelivery({
    id: deliveryId,
    githubDeliveryId: "github-ready-before-crash",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "opened",
    subjectNumber: 7,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 1,
  });
  const analysis = {
    schema_version: "issue-analysis.v1" as const,
    disposition: "ready_for_specification" as const,
    title: "GROM analysis",
    summary: "Verified existing path.",
    direction: ["Use the durable mechanism."],
    evidence_refs: ["src/live-issue-triage-processor.ts"],
    unknowns: [],
    metadata: { labels: [], size: "small" },
  };
  const targetRevisionDigest = digestJson({
    version: "issue-conversation-revision.v4",
    installationId: "10001",
    repositoryId: "20002",
    issueNumber: 7,
    title: "Add durable triage",
    body: "Plan issue triage.",
    state: "open",
    comments: [],
  });
  const analysisBody = renderIssueAnalysis(
    restoreIssueAnalysis({
      value: analysis,
      identity: {
        installationId: "10001",
        repositoryId: "20002",
        issueNumber: 7,
        runId,
        baseSha: "a".repeat(40),
        policyHash: issueTriagePolicyHash,
        configurationHash: digestJson({ workflow: "issue_triage", configuration: "default.v1" }),
      },
      knownSecrets: [],
    }),
    {
      language: "en",
      revisionDigest: targetRevisionDigest,
      sizeResult: { status: "applied", option: "small" },
    },
  ).body;
  repository.saveIssueAnalysisResult({
    id: `${runId}:issue-analysis`,
    deliveryId,
    runId,
    installationId: "10001",
    repositoryId: "20002",
    issueNumber: 7,
    baseSha: "a".repeat(40),
    targetRevisionDigest,
    policyHash: issueTriagePolicyHash,
    configurationHash: digestJson({ workflow: "issue_triage", configuration: "default.v1" }),
    disposition: "ready_for_specification",
    specificationRequired: true,
    duplicateEvidence: [],
    duplicateEvidenceRetrievedAtMs: 3,
    projectSizeResult: { status: "applied", option: "small" },
    payload: analysis,
    body: analysisBody,
    bodyDigest: digestJson(analysisBody),
    responseDigest: digestJson(analysis),
    invocationId: `${runId}:invocation:1`,
    weightedTokens: 100,
    toolCalls: 22,
    atMs: 4,
  });

  const engine = new FakeTriageEngine();
  const api = new FakeIssueApi();
  api.duplicateTitle = true;
  api.comments.push({
    id: 7001,
    body: analysisBody,
    user: { login: "grom-app[bot]" },
  });
  const processor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine,
    knownSecrets: [],
  });
  await processor.processPending();

  assert.equal(engine.calls, 1);
  assert.equal(engine.triageCalls, 0);
  assert.equal(api.duplicateSearches, 0);
  assert.equal(api.posts, 0);
  assert.equal(api.patches, 1);
  assert.equal(api.comments.length, 1);
  assert.equal(repository.getIssueAnalysisResultByDelivery(deliveryId)?.runId, runId);
  assert.equal(repository.listPendingIssueDeliveries(10).length, 0);
  const commentBody = api.comments[0]?.body;
  assert.ok(typeof commentBody === "string");
  assert.match(commentBody, /# GROM analysis/);
  assert.match(commentBody, /## ProjectV2 Size\nResult: applied; value: small/);
});

function seedDurableAnalysis(
  repository: CoordinatorRepository,
  deliveryId: string,
  storedEvidence: readonly DuplicateEvidence[],
): { runId: string; analysisBody: string } {
  const runId = `live-triage-${deliveryId}`;
  const payload = { action: "opened", issue: { number: 7 } };
  repository.recordDelivery({
    id: deliveryId,
    githubDeliveryId: `github-${deliveryId}`,
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "opened",
    subjectNumber: 7,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 1,
  });
  const analysis = {
    schema_version: "issue-analysis.v1" as const,
    disposition: "ready_for_specification" as const,
    title: "GROM analysis",
    summary: "Verified existing path.",
    direction: ["Use the durable mechanism."],
    evidence_refs: ["src/live-issue-triage-processor.ts"],
    unknowns: [],
    metadata: { labels: [], size: "small" },
  };
  const targetRevisionDigest = digestJson({
    version: "issue-conversation-revision.v4",
    installationId: "10001",
    repositoryId: "20002",
    issueNumber: 7,
    title: "Add durable triage",
    body: "Plan issue triage.",
    state: "open",
    comments: [],
  });
  const identity = {
    installationId: "10001",
    repositoryId: "20002",
    issueNumber: 7,
    runId,
    baseSha: "a".repeat(40),
    policyHash: issueTriagePolicyHash,
    configurationHash: digestJson({ workflow: "issue_triage", configuration: "default.v1" }),
  };
  const analysisBody = renderIssueAnalysis(
    restoreIssueAnalysis({ value: analysis, identity, knownSecrets: [] }),
    {
      language: "en",
      revisionDigest: targetRevisionDigest,
      ...(storedEvidence.length === 0 ? {} : { coordinatorDecision: duplicateDecision }),
      sizeResult: { status: "applied", option: "small" },
    },
  ).body;
  repository.saveIssueAnalysisResult({
    id: `${runId}:issue-analysis`,
    deliveryId,
    ...identity,
    targetRevisionDigest,
    disposition: "ready_for_specification",
    specificationRequired: storedEvidence.length === 0,
    duplicateEvidence: storedEvidence,
    duplicateEvidenceRetrievedAtMs: 3,
    projectSizeResult: { status: "applied", option: "small" },
    payload: analysis,
    body: analysisBody,
    bodyDigest: digestJson(analysisBody),
    responseDigest: digestJson(analysis),
    invocationId: `${runId}:invocation:1`,
    weightedTokens: 100,
    toolCalls: 22,
    atMs: 4,
  });
  return { runId, analysisBody };
}

async function replayLegacyAnalysis(
  t: TestContext,
  deliveryId: string,
  options: {
    duplicateTitle: boolean;
    storedEvidence: readonly DuplicateEvidence[];
    published: boolean;
  },
): Promise<{
  runId: string;
  engine: FakeTriageEngine;
  api: FakeIssueApi;
  database: Database.Database;
}> {
  const directory = mkdtempSync(join(tmpdir(), "grom-legacy-ready-replay-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const { runId, analysisBody } = seedDurableAnalysis(
    repository,
    deliveryId,
    options.storedEvidence,
  );
  const legacy = new Database(databasePath);
  legacy
    .prepare(
      "UPDATE issue_analysis_results SET duplicate_evidence_json = NULL, duplicate_evidence_retrieved_at_ms = NULL",
    )
    .run();
  legacy.close();
  const engine = new FakeTriageEngine();
  const api = new FakeIssueApi();
  api.duplicateTitle = options.duplicateTitle;
  if (options.published) {
    api.comments.push({ id: 7001, body: analysisBody, user: { login: "grom-app[bot]" } });
  }
  const processor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine,
    knownSecrets: [],
  });
  await processor.processPending();
  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  return { runId, engine, api, database };
}

test("legacy ready analysis without stored evidence stops before Specification once a duplicate exists", async (t) => {
  const { runId, engine, api, database } = await replayLegacyAnalysis(
    t,
    "delivery-legacy-ready-duplicate",
    { duplicateTitle: true, storedEvidence: [], published: true },
  );

  assert.equal(api.duplicateSearches, 1);
  assert.equal(engine.triageCalls, 0);
  assert.equal(engine.calls, 0);
  assert.equal(api.posts, 0);
  assert.equal(api.patches, 0);
  assert.equal(
    database.prepare("SELECT state FROM runs WHERE id = ?").pluck().get(runId),
    "failed",
  );
  assert.deepEqual(
    database.prepare("SELECT state, terminal_reason AS reason FROM admission_batches").get(),
    { state: "terminal", reason: "triage_analysis_not_authoritative" },
  );
});

test("legacy ready analysis without stored evidence reaches Specification after an empty search", async (t) => {
  const { runId, engine, api, database } = await replayLegacyAnalysis(
    t,
    "delivery-legacy-ready-clean",
    { duplicateTitle: false, storedEvidence: [], published: true },
  );

  assert.equal(api.duplicateSearches, 1);
  assert.equal(engine.triageCalls, 0);
  assert.equal(engine.calls, 1);
  assert.equal(
    database.prepare("SELECT state FROM runs WHERE id = ?").pluck().get(runId),
    "completed",
  );
});

test("legacy analysis that once saw a duplicate is not republished after an empty search", async (t) => {
  const { engine, api, database } = await replayLegacyAnalysis(
    t,
    "delivery-legacy-duplicate-gone",
    {
      duplicateTitle: false,
      storedEvidence: [{ issue_number: 6, match: "exact_title" }],
      published: false,
    },
  );

  assert.equal(api.duplicateSearches, 1);
  assert.equal(engine.triageCalls, 0);
  assert.equal(engine.calls, 0);
  assert.equal(api.posts, 0);
  assert.deepEqual(
    database.prepare("SELECT state, terminal_reason AS reason FROM admission_batches").get(),
    { state: "terminal", reason: "triage_analysis_not_authoritative" },
  );
});

test("stored analysis whose specification flag contradicts its evidence is rejected on read", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-contradictory-analysis-flag-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const deliveryId = "delivery-contradictory-flag";
  seedDurableAnalysis(repository, deliveryId, []);
  const database = new Database(databasePath);
  database.prepare("UPDATE issue_analysis_results SET specification_required = 0").run();
  database.close();

  assert.throws(
    () => repository.getIssueAnalysisResultByDelivery(deliveryId),
    /persisted issue analysis result is invalid/,
  );
});

async function crashAfterAcceptedAnalysis(
  t: TestContext,
  deliveryId: string,
  recoveredOptions: Partial<ConstructorParameters<typeof LiveIssueTriageProcessor>[0]> = {},
  record: (repository: Awaited<ReturnType<typeof openCoordinatorRepository>>) => void = (
    repository,
  ) => {
    const payload = { action: "opened", issue: { number: 7 } };
    repository.recordDelivery({
      id: deliveryId,
      githubDeliveryId: `github-${deliveryId}`,
      installationId: "10001",
      repositoryId: "20002",
      eventName: "issues",
      action: "opened",
      subjectNumber: 7,
      payload,
      payloadDigest: digestJson(payload),
      receivedAtMs: 1,
    });
  },
) {
  const directory = mkdtempSync(join(tmpdir(), "grom-accepted-before-save-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  record(repository);
  const api = new FakeIssueApi();
  api.projectEnabled = true;
  api.appliedMetadataFields = ["size"];
  api.projectSizeValue = null;
  api.hangProjectMutation = true;
  const engine = new FakeTriageEngine();
  const durableEngine = new QuotaAwareEngine({ delegate: engine, repository });
  const crashed = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine: durableEngine,
    knownSecrets: [],
  });
  void crashed.processPending();
  await Promise.race([
    api.projectMutationStarted,
    delay(5_000).then(() => {
      throw new Error("project mutation was not reached");
    }),
  ]);
  assert.equal(engine.triageCalls, 1);
  assert.equal(api.duplicateSearches, 1);
  assert.equal(repository.listRecoverableIssueAnalysisDeliveries().length, 1);
  api.hangProjectMutation = false;
  const recovered = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine: durableEngine,
    knownSecrets: [],
    ...recoveredOptions,
  });
  return { repository, api, engine, databasePath, recovered };
}

test("recovery of an accepted Issue analysis reuses the duplicate evidence pinned before inference", async (t) => {
  const deliveryId = "delivery-accepted-before-save";
  const { repository, api, engine, recovered } = await crashAfterAcceptedAnalysis(t, deliveryId);

  api.duplicateTitle = true;
  await recovered.processPending();

  assert.equal(api.duplicateSearches, 1);
  assert.equal(engine.triageCalls, 1);
  assert.equal(engine.calls, 1);
  const stored = repository.getIssueAnalysisResultByDelivery(deliveryId);
  assert.deepEqual(stored?.duplicateEvidence, []);
  assert.equal(stored?.specificationRequired, true);
});

test("legacy validating run without pinned duplicate evidence ends before a second search", async (t) => {
  const deliveryId = "delivery-legacy-validating-run";
  const { repository, api, engine, databasePath, recovered } = await crashAfterAcceptedAnalysis(
    t,
    deliveryId,
  );
  const database = new Database(databasePath);
  t.after(() => database.close());
  database
    .prepare(
      "UPDATE runs SET duplicate_evidence_json = NULL, duplicate_evidence_retrieved_at_ms = NULL WHERE id = ?",
    )
    .run(`live-triage-${deliveryId}`);

  await recovered.processPending();

  assert.equal(api.duplicateSearches, 1);
  assert.equal(engine.triageCalls, 1);
  assert.equal(engine.calls, 0);
  assert.equal(api.posts, 0);
  assert.equal(repository.getIssueAnalysisResultByDelivery(deliveryId), null);
  assert.deepEqual(
    database.prepare("SELECT state, terminal_reason AS reason FROM admission_batches").get(),
    { state: "terminal", reason: "triage_analysis_not_authoritative" },
  );
});

test("a validating recovery run finds the issue closed and terminates without an exception", async (t) => {
  // A fixed clock guarantees updated_at_ms >= created_at_ms even when the real clock moves
  // backward.
  const deliveryId = "delivery-recovery-issue-closed";
  const recoveryErrors: unknown[] = [];
  const { api, databasePath, recovered } = await crashAfterAcceptedAnalysis(t, deliveryId, {
    onError: (error) => recoveryErrors.push(error),
  });
  // The old process's monotonic clock can be a few milliseconds ahead of the replacement process's
  // clock. Backdate created_at_ms to make recovery deterministic.
  const setup = new Database(databasePath);
  setup
    .prepare("UPDATE runs SET created_at_ms = 1000, updated_at_ms = 1000 WHERE id = ?")
    .run(`live-triage-${deliveryId}`);
  setup.close();
  // The issue closed during restart. Its recovery delivery is already admitted, so the
  // pending-delivery decision path cannot close it.
  api.issueState = "closed";

  await recovered.processPending();

  assert.deepEqual(recoveryErrors, []);
  assert.equal(api.posts, 0);
  assert.equal(
    api.comments.some(({ body }) => /⚠️/u.test(String(body))),
    false,
  );
  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.deepEqual(
    database.prepare("SELECT state, terminal_reason AS reason FROM admission_batches").get(),
    { state: "terminal", reason: "issue_closed" },
  );
  assert.equal(database.prepare("SELECT COUNT(*) FROM run_status_comments").pluck().get(), 0);
  assert.equal(
    database
      .prepare("SELECT state FROM runs WHERE id = ?")
      .pluck()
      .get(`live-triage-${deliveryId}`),
    "superseded",
  );
});

test("a recovered /grom triage run on a closed issue receives a cancellation receipt", async (t) => {
  const deliveryId = "delivery-command";
  const recoveryErrors: unknown[] = [];
  const { api, databasePath, recovered } = await crashAfterAcceptedAnalysis(
    t,
    deliveryId,
    { onError: (error) => recoveryErrors.push(error) },
    (repository) => recordManualTriage(repository, deliveryId, 1),
  );
  const setup = new Database(databasePath);
  setup
    .prepare("UPDATE runs SET created_at_ms = 1000, updated_at_ms = 1000 WHERE id = ?")
    .run(`live-triage-${deliveryId}`);
  setup.close();
  api.issueState = "closed";

  await recovered.processPending();

  assert.deepEqual(recoveryErrors, []);
  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.deepEqual(batchStates(database), [{ state: "terminal", reason: "issue_closed" }]);
  assert.deepEqual(
    runStatusRows(database),
    cancelledCommandReceipt(`live-triage-${deliveryId}`, "planned"),
  );
});

test("a recovered reply batched with a command receives a receipt on a closed issue", async (t) => {
  const deliveryId = "delivery-reply";
  const recoveryErrors: unknown[] = [];
  const { api, databasePath, recovered } = await crashAfterAcceptedAnalysis(
    t,
    deliveryId,
    { onError: (error) => recoveryErrors.push(error) },
    (repository) => {
      recordManualTriage(repository, "delivery-command", 1);
      recordAutoTriageReply(repository, deliveryId, 2, "Clarification: iOS only.");
    },
  );
  const setup = new Database(databasePath);
  setup
    .prepare("UPDATE runs SET created_at_ms = 1000, updated_at_ms = 1000 WHERE id = ?")
    .run(`live-triage-${deliveryId}`);
  setup.close();
  api.issueState = "closed";

  await recovered.processPending();

  assert.deepEqual(recoveryErrors, []);
  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.deepEqual(batchStates(database), [{ state: "terminal", reason: "issue_closed" }]);
  assert.deepEqual(runStatusRows(database), [
    {
      statusKey: "command:delivery-reply",
      runId: "live-triage-delivery-reply",
      state: "planned",
      outcome: "cancelled",
      reason: "issue_closed",
    },
  ]);
});

test("startup publishes a durable terminal Issue analysis without repeating inference", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-analysis-publication-recovery-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  t.after(() => repository.close());
  const deliveryId = "delivery-analysis-before-crash";
  const runId = `live-triage-${deliveryId}`;
  const payload = { action: "opened", issue: { number: 7 } };
  repository.recordDelivery({
    id: deliveryId,
    githubDeliveryId: "github-analysis-before-crash",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "opened",
    subjectNumber: 7,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 1,
  });
  const value = {
    schema_version: "issue-analysis.v1" as const,
    disposition: "no_action" as const,
    title: "No change required",
    summary: "The current behavior already satisfies the request.",
    direction: [],
    evidence_refs: ["src/live-issue-triage-processor.ts"],
    unknowns: [],
    metadata: { labels: [] },
  };
  const identity = {
    installationId: "10001",
    repositoryId: "20002",
    issueNumber: 7,
    runId,
    baseSha: "a".repeat(40),
    policyHash: issueTriagePolicyHash,
    configurationHash: digestJson({ workflow: "issue_triage", configuration: "default.v1" }),
  };
  const targetRevisionDigest = digestJson({
    version: "issue-conversation-revision.v4",
    installationId: "10001",
    repositoryId: "20002",
    issueNumber: 7,
    title: "Add durable triage",
    body: "Plan issue triage.",
    state: "open",
    comments: [],
  });
  const analysis = restoreIssueAnalysis({ value, identity, knownSecrets: [] });
  const plan = renderIssueAnalysis(analysis, {
    language: "en",
    revisionDigest: targetRevisionDigest,
  });
  repository.saveIssueAnalysisResult({
    id: `${runId}:issue-analysis`,
    deliveryId,
    runId,
    installationId: identity.installationId,
    repositoryId: identity.repositoryId,
    issueNumber: identity.issueNumber,
    baseSha: identity.baseSha,
    targetRevisionDigest,
    policyHash: identity.policyHash,
    configurationHash: identity.configurationHash,
    disposition: value.disposition,
    specificationRequired: false,
    duplicateEvidence: [],
    duplicateEvidenceRetrievedAtMs: 3,
    payload: value,
    body: plan.body,
    bodyDigest: digestJson(plan.body),
    responseDigest: digestJson(value),
    invocationId: `${runId}:invocation:1`,
    weightedTokens: 100,
    toolCalls: 22,
    atMs: 4,
  });

  const engine = new FakeTriageEngine();
  const api = new FakeIssueApi();
  const processor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine,
    knownSecrets: [],
  });
  await processor.processPending();

  assert.equal(engine.triageCalls, 0);
  assert.equal(engine.calls, 0);
  assert.equal(api.comments.length, 1);
  assert.equal(api.comments[0]?.body, plan.body);
  assert.equal(repository.listPendingIssueDeliveries(10).length, 0);
  assert.equal(repository.getIssueAnalysisResultByDelivery(deliveryId)?.runId, runId);
});

test("issue closed after triage is rechecked before specification inference", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-triage-close-after-preflight-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const api = new FakeIssueApi();
  const engine = new ClosingAfterTriageEngine(api);
  const payload = {
    action: "opened",
    issue: { number: 7 },
    repository: { name: "grom", owner: { login: "acme" } },
  };
  repository.recordDelivery({
    id: "delivery-close-after-preflight",
    githubDeliveryId: "github-close-after-preflight",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "opened",
    subjectNumber: 7,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 1,
  });
  const errors: unknown[] = [];
  const processor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine,
    knownSecrets: [],
    onError: (error) => errors.push(error),
  });
  await processor.processPending();
  assert.equal(engine.calls, 1);
  assert.equal(api.posts, 0);
  assert.deepEqual(errors, []);
  const database = new Database(databasePath, { readonly: true });
  try {
    assert.deepEqual(
      database.prepare("SELECT state, terminal_reason AS reason FROM admission_batches").get(),
      { state: "terminal", reason: "issue_closed" },
    );
    assert.deepEqual(database.prepare("SELECT state, reason_code AS reason FROM runs").get(), {
      state: "superseded",
      reason: "target_ineligible",
    });
    assert.equal(database.prepare("SELECT COUNT(*) FROM run_status_comments").pluck().get(), 0);
  } finally {
    database.close();
  }
});

test("/grom triage receives a cancellation receipt when the issue closes after analysis", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-triage-command-close-after-analysis-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const api = new FakeIssueApi();
  const engine = new ClosingAfterTriageEngine(api);
  recordManualTriage(repository, "delivery-command", 1);
  const errors: unknown[] = [];
  const processor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine,
    knownSecrets: [],
    onError: (error) => errors.push(error),
  });
  await processor.processPending();
  assert.equal(engine.calls, 1);
  assert.deepEqual(errors, []);
  const database = new Database(databasePath, { readonly: true });
  try {
    assert.deepEqual(batchStates(database), [{ state: "terminal", reason: "issue_closed" }]);
    assert.deepEqual(
      runStatusRows(database),
      cancelledCommandReceipt("live-triage-delivery-command", "planned"),
    );
  } finally {
    database.close();
  }
});

test("a command batched with a later reply gets one receipt when the issue closes after analysis", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-triage-command-reply-close-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const api = new FakeIssueApi();
  const engine = new ClosingAfterTriageEngine(api);
  recordManualTriage(repository, "delivery-command", 1);
  recordAutoTriageReply(repository, "delivery-reply", 2, "Clarification: iOS only.");
  const errors: unknown[] = [];
  const processor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine,
    knownSecrets: [],
    onError: (error) => errors.push(error),
  });
  await processor.processPending();
  assert.equal(engine.calls, 1);
  assert.deepEqual(errors, []);
  const database = new Database(databasePath, { readonly: true });
  try {
    assert.deepEqual(batchStates(database), [{ state: "terminal", reason: "issue_closed" }]);
    assert.deepEqual(runStatusRows(database), [
      {
        statusKey: "command:delivery-reply",
        runId: "live-triage-delivery-reply",
        state: "planned",
        outcome: "cancelled",
        reason: "issue_closed",
      },
    ]);
  } finally {
    database.close();
  }
});

class ClosingDuringContextIssueApi extends FakeIssueApi {
  override async request(
    method: "GET" | "POST" | "PATCH",
    path: string,
    body?: unknown,
  ): Promise<unknown> {
    const result = await super.request(method, path, body);
    if (method === "GET" && path === "/repos/acme/grom/issues/7") this.issueState = "closed";
    return result;
  }
}

test("issue closed while its context is built ends the run quietly before inference", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-triage-close-during-context-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const api = new ClosingDuringContextIssueApi();
  const engine = new FakeTriageEngine();
  const payload = {
    action: "opened",
    issue: { number: 7 },
    repository: { name: "grom", owner: { login: "acme" } },
  };
  repository.recordDelivery({
    id: "delivery-close-during-context",
    githubDeliveryId: "github-close-during-context",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "opened",
    subjectNumber: 7,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 1,
  });
  const errors: unknown[] = [];
  const processor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine,
    knownSecrets: [],
    onError: (error) => errors.push(error),
  });
  await processor.processPending();
  assert.equal(engine.calls, 0);
  assert.equal(api.posts, 0);
  assert.deepEqual(errors, []);
  const database = new Database(databasePath, { readonly: true });
  try {
    assert.deepEqual(
      database.prepare("SELECT state, terminal_reason AS reason FROM admission_batches").get(),
      { state: "terminal", reason: "issue_closed" },
    );
    assert.equal(database.prepare("SELECT COUNT(*) FROM run_status_comments").pluck().get(), 0);
  } finally {
    database.close();
  }
});

test("/grom triage receives a rejection receipt when the issue closes during context assembly", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-triage-command-close-during-context-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const api = new ClosingDuringContextIssueApi();
  const engine = new FakeTriageEngine();
  recordManualTriage(repository, "delivery-command", 1);
  const errors: unknown[] = [];
  const processor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine,
    knownSecrets: [],
    onError: (error) => errors.push(error),
  });
  await processor.processPending();
  assert.equal(engine.calls, 0);
  assert.deepEqual(errors, []);
  const database = new Database(databasePath, { readonly: true });
  try {
    assert.deepEqual(batchStates(database), [{ state: "terminal", reason: "issue_closed" }]);
    // The batch is still awaiting admission, so the command receives the batch rejection receipt
    // only.
    assert.deepEqual(runStatusRows(database), [
      {
        statusKey: "command:delivery-command",
        runId: "request-delivery-command",
        state: "active",
        outcome: "rejected",
        reason: "issue_closed",
      },
    ]);
  } finally {
    database.close();
  }
});

test("repository tree prefetch cannot block agentic Issue analysis", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-triage-context-failure-fence-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const api = new FakeIssueApi();
  api.invalidateTreeAndEdit = true;
  const engine = new FakeTriageEngine();
  const payload = {
    action: "opened",
    issue: { number: 7 },
    repository: { name: "grom", owner: { login: "acme" } },
  };
  repository.recordDelivery({
    id: "delivery-context-failure-fence",
    githubDeliveryId: "github-context-failure-fence",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "opened",
    subjectNumber: 7,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 1,
  });
  const processor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine,
    knownSecrets: [],
    onError: () => undefined,
  });

  await processor.processPending();

  assert.equal(engine.calls, 1);
  assert.equal(api.comments.length, 1);
  const database = new Database(databasePath, { readonly: true });
  try {
    assert.equal(database.prepare("SELECT COUNT(*) FROM run_status_comments").pluck().get(), 0);
  } finally {
    database.close();
  }
});

test("failed triage analysis is durably fenced and never retried automatically", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-preflight-failure-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const engine = new FailingTriageEngine();
  const api = new FakeIssueApi();
  const errors: unknown[] = [];
  const processor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine,
    knownSecrets: [],
    onError: (error) => errors.push(error),
  });
  const payload = {
    action: "opened",
    issue: { number: 7 },
    repository: { name: "grom", owner: { login: "acme" } },
  };
  repository.recordDelivery({
    id: "delivery-preflight-failure",
    githubDeliveryId: "github-preflight-failure",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "opened",
    subjectNumber: 7,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 1,
  });
  await processor.processPending();
  await processor.processPending();
  assert.equal(engine.calls, 1);
  assert.equal(api.reactions.length, 1);
  assert.equal(errors.length, 1);
  assert.equal(api.comments.length, 1);
  assert.match(String(api.comments[0]?.body), /process_failed/u);
  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.deepEqual(database.prepare("SELECT state, reason_code AS reasonCode FROM runs").get(), {
    state: "failed",
    reasonCode: "inference_failed",
  });
  assert.deepEqual(
    database.prepare("SELECT disposition, reason_code AS reasonCode FROM deliveries").get(),
    { disposition: "admitted", reasonCode: null },
  );
});

test("invalid triage output reports its validation stage without model prose", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-triage-validation-stage-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  t.after(() => repository.close());
  const api = new FakeIssueApi();
  const events: Array<{ event: string; reasonCode?: string; phase?: string }> = [];
  const processor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine: new InvalidTriageEngine(),
    knownSecrets: [],
    onAdmission: (event) => events.push(event),
  });
  const payload = {
    action: "opened",
    issue: { number: 7 },
    repository: { name: "grom", owner: { login: "acme" } },
  };
  repository.recordDelivery({
    id: "delivery-invalid-triage",
    githubDeliveryId: "github-invalid-triage",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "opened",
    subjectNumber: 7,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 1,
  });

  await processor.processPending();

  assert.deepEqual(
    events
      .filter(({ event }) => event === "inference.validation_failed")
      .map(({ event, reasonCode, phase }) => ({ event, reasonCode, phase })),
    [{ event: "inference.validation_failed", reasonCode: "schema", phase: "analysis" }],
  );
  assert.equal(JSON.stringify(events).includes("schema_version"), false);
});

test("provider router validates the delegated identity for analysis and specification", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-triage-delegated-identity-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  t.after(() => repository.close());
  const api = new FakeIssueApi();
  const engine = new DelegatingTriageEngine();
  const processor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine,
    knownSecrets: [],
  });
  const payload = {
    action: "opened",
    issue: { number: 7 },
    repository: { name: "grom", owner: { login: "acme" } },
  };
  repository.recordDelivery({
    id: "delivery-delegated-identity",
    githubDeliveryId: "github-delegated-identity",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "opened",
    subjectNumber: 7,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 1,
  });

  await processor.processPending();

  assert.equal(engine.triageCalls, 1);
  assert.equal(engine.calls, 1);
  assert.equal(api.comments.length, 1);
  assert.match(String(api.comments[0]?.body), /grom:issue-analysis:v1/u);
  assert.match(String(api.comments[0]?.body), /grom:specification:v2/u);
});

test("terminal failure advances the next issue in the same drain", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-triage-failure-advances-lane-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const engine = new FailThenCompleteTriageEngine();
  const api = new FakeIssueApi();
  const successorPayload = {
    action: "edited",
    issue: { number: 7 },
    repository: { name: "grom", owner: { login: "acme" } },
  };
  const processor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine,
    knownSecrets: [],
    onError: () => undefined,
    onFailed: () => {
      repository.recordDelivery({
        id: "delivery-lane-successor",
        githubDeliveryId: "github-lane-successor",
        installationId: "10001",
        repositoryId: "20002",
        eventName: "issues",
        action: "edited",
        subjectNumber: 7,
        payload: successorPayload,
        payloadDigest: digestJson(successorPayload),
        receivedAtMs: 2,
      });
    },
  });
  const payload = {
    action: "opened",
    issue: { number: 7 },
    repository: { name: "grom", owner: { login: "acme" } },
  };
  repository.recordDelivery({
    id: "delivery-lane-failure",
    githubDeliveryId: "github-lane-failure",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "opened",
    subjectNumber: 7,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 1,
  });

  await processor.processPending();

  assert.equal(engine.calls, 2, JSON.stringify(repository.listPendingIssueDeliveries(10)));
  assert.equal(repository.listPendingIssueDeliveries(10).length, 0);
  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.deepEqual(
    database.prepare("SELECT state FROM admission_batches ORDER BY created_at_ms").pluck().all(),
    ["terminal", "terminal"],
  );
});

test("post-inference specification failure terminalizes its durable run", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-specification-invalid-output-terminal-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const api = new FakeIssueApi();
  const processor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine: new InvalidSpecificationEngine(),
    knownSecrets: [],
    onError: () => undefined,
  });
  const payload = {
    action: "opened",
    issue: { number: 7 },
    repository: { name: "grom", owner: { login: "acme" } },
  };
  repository.recordDelivery({
    id: "delivery-invalid-specification",
    githubDeliveryId: "github-invalid-specification",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "opened",
    subjectNumber: 7,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 1,
  });

  await processor.processPending();

  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.deepEqual(database.prepare("SELECT state, reason_code AS reasonCode FROM runs").get(), {
    state: "failed",
    reasonCode: "invalid_model_output",
  });
  const canonical = api.comments.filter(({ body }) =>
    String(body).includes("grom:issue-analysis:v1"),
  );
  assert.equal(canonical.length, 1);
  assert.doesNotMatch(String(canonical[0]?.body), /grom:specification:v2/u);
});

test("stale specification keeps durable analysis and ends the run terminally", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-specification-stale-analysis-visible-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const api = new FakeIssueApi();
  const engine = new StaleSpecificationEngine(api);
  const processor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine,
    knownSecrets: [],
    onError: () => undefined,
  });
  const payload = {
    action: "opened",
    issue: { number: 7 },
    repository: { name: "grom", owner: { login: "acme" } },
  };
  repository.recordDelivery({
    id: "delivery-stale-specification",
    githubDeliveryId: "github-stale-specification",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "opened",
    subjectNumber: 7,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 1,
  });

  await processor.processPending();

  const canonical = api.comments.filter(({ body }) =>
    String(body).includes("grom:issue-analysis:v1"),
  );
  // The issue edit creates a new revision that requires a real delivery. The current run ends and
  // retains its durable analysis without copying the delivery.
  assert.equal(canonical.length, 1);
  assert.doesNotMatch(String(canonical[0]?.body), /grom:specification:v2/u);
  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.equal(
    database.prepare("SELECT COUNT(*) FROM runs WHERE state = 'failed'").pluck().get(),
    0,
  );
  assert.equal(database.prepare("SELECT COUNT(*) FROM deliveries").pluck().get(), 1);
  assert.deepEqual(database.prepare("SELECT state, reason_code FROM runs").all(), [
    { state: "superseded", reason_code: "stale_revision" },
  ]);
  // The new delivery owns the public status. An event-triggered run never issues a command receipt.
  assert.equal(database.prepare("SELECT COUNT(*) FROM run_status_comments").pluck().get(), 0);
  assert.equal(
    api.comments.some(({ body }) => String(body).includes("grom:run-status:v")),
    false,
  );
});

test("stale specification on a command mints exactly one cancelled receipt", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-specification-stale-command-receipt-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const api = new FakeIssueApi();
  const engine = new StaleSpecificationEngine(api);
  const errors: unknown[] = [];
  const processor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine,
    knownSecrets: [],
    onError: (error) => errors.push(error),
  });
  const payload = {
    action: "created",
    issue: { number: 7 },
    comment: { id: 8001, body: "/grom triage" },
    repository: { name: "grom", owner: { login: "acme" } },
  };
  repository.recordDelivery(
    {
      id: "delivery-stale-command",
      githubDeliveryId: "github-stale-command",
      installationId: "10001",
      repositoryId: "20002",
      eventName: "issue_comment",
      action: "created",
      subjectNumber: 7,
      subjectType: "issue",
      actorId: "30",
      actorLogin: "operator",
      payload,
      payloadDigest: digestJson(payload),
      receivedAtMs: 1,
    },
    {
      id: "route-stale-command",
      deliveryId: "delivery-stale-command",
      installationId: "10001",
      repositoryId: "20002",
      subjectType: "issue",
      subjectNumber: 7,
      commentId: "8001",
      actorId: "30",
      actorLogin: "operator",
      rawCommandDigest: digestJson("/grom triage"),
      route: "triage",
      createdAtMs: 1,
    },
  );
  repository.authorizeCommandRoute({
    deliveryId: "delivery-stale-command",
    authorization: "allowed",
    permission: "write",
    authorizedAtMs: 1,
  });

  await processor.processPending();
  await processor.processPending();

  assert.deepEqual(errors, []);
  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.deepEqual(database.prepare("SELECT state, reason_code FROM runs").all(), [
    { state: "superseded", reason_code: "stale_revision" },
  ]);
  assert.deepEqual(
    database
      .prepare(
        `SELECT status_key, run_id, outcome, failure_reason, state
         FROM run_status_comments`,
      )
      .all(),
    [
      {
        status_key: "command:delivery-stale-command",
        run_id: "request-delivery-stale-command",
        outcome: "cancelled",
        failure_reason: "stale_revision",
        state: "active",
      },
    ],
  );
  const receipts = api.comments.filter(({ body }) => String(body).includes("grom:run-status:v"));
  assert.equal(receipts.length, 1);
  assert.match(String(receipts[0]?.body), /GROM cancelled the task/u);
  assert.match(String(receipts[0]?.body), /stale_revision/u);
});

test("a stale command whose receipt cannot be planned keeps its run and outbox unrejected", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-specification-stale-command-atomic-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const api = new FakeIssueApi();
  const errors: unknown[] = [];
  const processor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine: new StaleSpecificationEngine(api),
    knownSecrets: [],
    onError: (error) => errors.push(error),
  });
  const payload = {
    action: "created",
    issue: { number: 7 },
    comment: { id: 8001, body: "/grom triage" },
    repository: { name: "grom", owner: { login: "acme" } },
  };
  repository.recordDelivery(
    {
      id: "delivery-stale-command",
      githubDeliveryId: "github-stale-command",
      installationId: "10001",
      repositoryId: "20002",
      eventName: "issue_comment",
      action: "created",
      subjectNumber: 7,
      subjectType: "issue",
      actorId: "30",
      actorLogin: "operator",
      payload,
      payloadDigest: digestJson(payload),
      receivedAtMs: 1,
    },
    {
      id: "route-stale-command",
      deliveryId: "delivery-stale-command",
      installationId: "10001",
      repositoryId: "20002",
      subjectType: "issue",
      subjectNumber: 7,
      commentId: "8001",
      actorId: "30",
      actorLogin: "operator",
      rawCommandDigest: digestJson("/grom triage"),
      route: "triage",
      createdAtMs: 1,
    },
  );
  repository.authorizeCommandRoute({
    deliveryId: "delivery-stale-command",
    authorization: "allowed",
    permission: "write",
    authorizedAtMs: 1,
  });
  repository.planRunStatusComment({
    installationId: "10001",
    repositoryId: "20002",
    subjectType: "issue",
    subjectNumber: 7,
    identity: { kind: "command", deliveryId: "delivery-stale-command" },
    runId: "foreign-run",
    failureReason: "foreign",
    usageStatus: "not_started",
    bodyDigest: digestJson("foreign"),
    leaseOwner: "run-status:foreign",
    leaseToken: "foreign-token",
    leaseExpiresAtMs: Date.now() + 3_600_000,
    atMs: Date.now(),
  });

  await processor.processPending();
  await processor.processPending();

  assert.deepEqual(errors, []);
  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.deepEqual(database.prepare("SELECT state, reason_code FROM runs").all(), [
    { state: "publishing", reason_code: null },
  ]);
  assert.deepEqual(database.prepare("SELECT state FROM publication_outbox").pluck().all(), [
    "leased",
  ]);
  assert.deepEqual(database.prepare("SELECT state FROM admission_batches").pluck().all(), [
    "admitted",
  ]);
  assert.deepEqual(
    database.prepare("SELECT status_key, run_id, state FROM run_status_comments").all(),
    [{ status_key: "command:delivery-stale-command", run_id: "foreign-run", state: "planned" }],
  );
});

test("analysis and specification receive the configured 30-minute deep deadline", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-preflight-configured-budget-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const engine = new ConfiguredBudgetTriageEngine();
  const api = new FakeIssueApi();
  const budgetEvents: Array<{
    workflow?: "issue_triage" | "issue_specification";
    timeoutMs?: number;
    maxWeightedTokens?: number | "unlimited";
  }> = [];
  const processor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine,
    knownSecrets: [],
    onAdmission: (event) => {
      if (event.event === "inference.budget_resolved") budgetEvents.push(event);
    },
    instanceConfig: {
      version: 1,
      triage: {
        enabled: true,
        budgets: {
          deep: {
            timeoutMs: 1_800_000,
            maxWeightedTokens: 512_000,
            maxOutputBytes: 131_072,
          },
        },
      },
    },
  });
  const payload = {
    action: "opened",
    issue: { number: 7 },
    repository: { name: "grom", owner: { login: "acme" } },
  };
  repository.recordDelivery({
    id: "delivery-configured-preflight-budget",
    githubDeliveryId: "github-configured-preflight-budget",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "opened",
    subjectNumber: 7,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 1,
  });

  await processor.processPending();

  assert.equal(engine.triageCalls, 1);
  assert.equal(engine.deepCalls, 1);
  assert.equal(engine.deadlineWindowsMs.length, 2);
  for (const deadlineWindowMs of engine.deadlineWindowsMs) {
    assert.ok(
      deadlineWindowMs > 1_790_000 && deadlineWindowMs <= 1_801_000,
      String(deadlineWindowMs),
    );
  }
  assert.equal(api.posts, 1);
  assert.deepEqual(
    budgetEvents.map(({ workflow, timeoutMs, maxWeightedTokens }) => ({
      workflow,
      timeoutMs,
      maxWeightedTokens,
    })),
    [
      { workflow: "issue_triage", timeoutMs: 1_800_000, maxWeightedTokens: 512_000 },
      { workflow: "issue_specification", timeoutMs: 1_800_000, maxWeightedTokens: 512_000 },
    ],
  );
  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.equal(
    database.prepare("SELECT weighted_tokens FROM issue_analysis_results").pluck().get(),
    15_623,
  );
});

test("bounded title match stops deep triage for human duplicate confirmation", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-duplicate-preflight-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const api = new FakeIssueApi();
  api.duplicateTitle = true;
  const engine = new FakeTriageEngine();
  const payload = { action: "opened", issue: { number: 7 } };
  repository.recordDelivery({
    id: "delivery-duplicate-candidate",
    githubDeliveryId: "github-duplicate-candidate",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "opened",
    subjectNumber: 7,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 1,
  });
  const processor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine,
    knownSecrets: [],
  });

  await processor.processPending();
  assert.equal(engine.calls, 0);
  assert.equal(engine.triageCalls, 1);
  assert.equal(api.comments.length, 1);
  assert.match(String(api.comments[0]?.body), /human must confirm canonical issue identity/);
});

test("model preflight cannot discard coordinator duplicate evidence", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-model-duplicate-preflight-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const api = new FakeIssueApi();
  api.duplicateTitle = true;
  const engine = new ReadyTriageEngine();
  const payload = { action: "opened", issue: { number: 7 } };
  repository.recordDelivery({
    id: "delivery-model-duplicate",
    githubDeliveryId: "github-model-duplicate",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "opened",
    subjectNumber: 7,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 1,
  });
  const processor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine,
    knownSecrets: [],
  });

  await processor.processPending();
  assert.equal(engine.calls, 1);
  assert.match(String(api.comments[0]?.body), /human must confirm canonical issue identity/);
});

test("all metadata changes are recorded as context and start no analysis", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-metadata-event-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const engine = new FakeTriageEngine();
  const processor = new LiveIssueTriageProcessor({
    repository,
    api: new FakeIssueApi(),
    appSlug: "grom-app",
    engine,
    knownSecrets: [],
  });
  for (const [id, action] of [
    ["delivery-assigned", "assigned"],
    ["delivery-unassigned", "unassigned"],
    ["delivery-labeled", "labeled"],
    ["delivery-unlabeled", "unlabeled"],
    ["delivery-milestoned", "milestoned"],
    ["delivery-demilestoned", "demilestoned"],
  ] as const) {
    const payload = { action, issue: { number: 7 } };
    repository.recordDelivery({
      id,
      githubDeliveryId: `github-${id}`,
      installationId: "10001",
      repositoryId: "20002",
      eventName: "issues",
      action,
      subjectNumber: 7,
      payload,
      payloadDigest: digestJson(payload),
      receivedAtMs: 1,
    });
  }

  await processor.processPending();

  assert.equal(engine.calls, 0);
  assert.equal(engine.triageCalls, 0);
  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.equal(database.prepare("SELECT COUNT(*) FROM runs").pluck().get(), 0);
  assert.equal(database.prepare("SELECT COUNT(*) FROM deliveries").pluck().get(), 6);
});

test("delivery arriving inside debounce joins one triage batch and one model call", {
  timeout: 10_000,
}, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-triage-debounce-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_757_800_000_000 });
  const receivedAtMs = Date.now();
  const firstPayload = { action: "opened", issue: { number: 7 } };
  repository.recordDelivery({
    id: "delivery-first",
    githubDeliveryId: "github-delivery-first",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "opened",
    subjectNumber: 7,
    payload: firstPayload,
    payloadDigest: digestJson(firstPayload),
    receivedAtMs,
  });
  const engine = new FakeTriageEngine();
  const batches: { event: string; batchId: string | undefined; batchSize: number | undefined }[] =
    [];
  const opened = Promise.withResolvers<void>();
  const processor = new LiveIssueTriageProcessor({
    repository,
    api: new FakeIssueApi(),
    appSlug: "grom-app",
    engine,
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
  const secondPayload = { action: "edited", issue: { number: 7 } };
  repository.recordDelivery({
    id: "delivery-second",
    githubDeliveryId: "github-delivery-second",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "edited",
    subjectNumber: 7,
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

test("delivery for another issue does not close the open debounce window early", {
  timeout: 10_000,
}, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-triage-debounce-other-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  t.after(() => repository.close());
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_757_800_000_000 });
  const startedAtMs = Date.now();
  const record = (subjectNumber: number, receivedAtMs: number) => {
    const payload = { action: "opened", issue: { number: subjectNumber } };
    repository.recordDelivery({
      id: `delivery-${subjectNumber}`,
      githubDeliveryId: `github-delivery-${subjectNumber}`,
      installationId: "10001",
      repositoryId: "20002",
      eventName: "issues",
      action: "opened",
      subjectNumber,
      payload,
      payloadDigest: digestJson(payload),
      receivedAtMs,
    });
  };
  record(7, startedAtMs);
  const batches: { event: string; batchSize: number | undefined; atMs: number }[] = [];
  const opened = Promise.withResolvers<void>();
  const processor = new LiveIssueTriageProcessor({
    repository,
    api: new FakeIssueApi(),
    appSlug: "grom-app",
    engine: new FakeTriageEngine(),
    knownSecrets: [],
    debounceMs: 30,
    // The API fixture serves only the first issue. The second issue just wakes the drain.
    onError: () => undefined,
    onAdmission: ({ event, delivery, batchSize }) => {
      if (!event.startsWith("batch.")) return;
      if (delivery.subjectNumber !== 7) {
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
  record(8, startedAtMs + 5);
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

test("superseded triage records a terminal outcome in the durable log without a synthetic delivery", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-triage-orphan-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  t.after(() => repository.close());
  const api = new FakeIssueApi();
  const engine = new BlockingTriageEngine();
  const errors: unknown[] = [];
  const unreported: Record<string, unknown>[] = [];
  const processor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine,
    knownSecrets: [],
    onError: (error) => errors.push(error),
    onUnreportedTerminal: (result) => unreported.push(result),
  });
  const openedPayload = {
    action: "opened",
    issue: { number: 7 },
    repository: { name: "grom", owner: { login: "acme" } },
  };
  repository.recordDelivery({
    id: "delivery-opened",
    githubDeliveryId: "github-delivery-opened",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "opened",
    subjectNumber: 7,
    payload: openedPayload,
    payloadDigest: digestJson(openedPayload),
    receivedAtMs: 1,
  });
  const draining = processor.processPending();
  await engine.started;
  const supersedingPayload = {
    action: "edited",
    issue: { number: 7 },
    repository: { name: "grom", owner: { login: "acme" } },
  };
  repository.recordDelivery({
    id: "delivery-edited",
    githubDeliveryId: "github-delivery-edited",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "edited",
    subjectNumber: 7,
    payload: supersedingPayload,
    payloadDigest: digestJson(supersedingPayload),
    receivedAtMs: 2,
  });
  void processor.processPending();
  // The new delivery disappears before the drain claims it. The superseded run stays terminal in
  // the durable log without a synthetic report or delivery.
  repository.decideDelivery({
    deliveryId: "delivery-edited",
    disposition: "ignored",
    reasonCode: "triage_superseded",
  });
  engine.release();
  await draining;
  await processor.waitForIdle();

  assert.deepEqual(errors, []);
  const database = new Database(join(directory, "grom.sqlite"), { readonly: true });
  t.after(() => database.close());
  assert.deepEqual(
    database
      .prepare("SELECT state, reason_code FROM runs WHERE delivery_id = 'delivery-opened'")
      .all(),
    [{ state: "superseded", reason_code: "stale_base" }],
  );
  assert.deepEqual(unreported, [
    {
      deliveryId: "delivery-opened",
      runId: "live-triage-delivery-opened",
      repositoryId: "20002",
      subjectNumber: 7,
      state: "superseded",
      reasonCode: "stale_base",
    },
  ]);
  assert.equal(database.prepare("SELECT COUNT(*) FROM deliveries").pluck().get(), 2);
});

test("admitting a new delivery logs the triage run it supersedes", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-triage-inherited-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  t.after(() => repository.close());
  // The previous processor stopped before reporting its run. Admitting the next delivery supersedes
  // that run and must account for its terminal outcome.
  const orphanPayload = {
    action: "opened",
    issue: { number: 7 },
    repository: { name: "grom", owner: { login: "acme" } },
  };
  repository.recordDelivery({
    id: "delivery-orphan",
    githubDeliveryId: "github-delivery-orphan",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "opened",
    subjectNumber: 7,
    payload: orphanPayload,
    payloadDigest: digestJson(orphanPayload),
    receivedAtMs: 1,
  });
  repository.upsertAdmissionBatch({
    proposedBatchId: "batch-orphan",
    eventId: "batch-orphan:opened",
    deliveryIds: ["delivery-orphan"],
    selectedDeliveryId: "delivery-orphan",
    workflow: "issue_triage",
    debounceMs: 1,
    maxDebounceMs: 1,
    manualSettleMs: 1,
    atMs: 1,
  });
  repository.admitSubjectBatch({
    admissionBatchId: "batch-orphan",
    deliveryId: "delivery-orphan",
    coalescedDeliveryIds: [],
    debounceKey: "triage:10001:20002:7",
    supersedeReason: "stale_base",
    atMs: 2,
    run: {
      id: "live-triage-delivery-orphan",
      workflow: "issue_triage",
      baseSha: "a".repeat(40),
      headSha: null,
      mergeBaseSha: null,
      policyHash: digestJson({ policy: "interrupted" }),
      configurationHash: digestJson({ configuration: "interrupted" }),
      idempotencyKey: "triage:10001:20002:7:interrupted",
      budgets: {},
      maxAttempts: 1,
      maxRetryBackoffMs: 0,
      contextManifestDigest: digestJson({ context: "interrupted" }),
      availableAtMs: 2,
      createdAtMs: 2,
    },
  });
  const heirPayload = {
    action: "edited",
    issue: { number: 7 },
    repository: { name: "grom", owner: { login: "acme" } },
  };
  repository.recordDelivery({
    id: "delivery-heir",
    githubDeliveryId: "github-delivery-heir",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "edited",
    subjectNumber: 7,
    payload: heirPayload,
    payloadDigest: digestJson(heirPayload),
    receivedAtMs: 10,
  });
  const api = new FakeIssueApi();
  const unreported: Record<string, unknown>[] = [];
  const errors: unknown[] = [];
  const processor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine: new DispositionTriageEngine("needs_human"),
    knownSecrets: [],
    onError: (error) => errors.push(error),
    onUnreportedTerminal: (result) => unreported.push(result),
  });

  await processor.processPending();
  await processor.waitForIdle();

  assert.deepEqual(errors, []);
  const database = new Database(join(directory, "grom.sqlite"), { readonly: true });
  t.after(() => database.close());
  assert.deepEqual(
    database.prepare("SELECT id, state, reason_code AS reasonCode FROM runs").all(),
    [
      { id: "live-triage-delivery-orphan", state: "superseded", reasonCode: "stale_base" },
      { id: "live-triage-delivery-heir", state: "completed", reasonCode: null },
    ],
  );
  assert.deepEqual(unreported, [
    {
      runId: "live-triage-delivery-orphan",
      repositoryId: "20002",
      subjectNumber: 7,
      state: "superseded",
      reasonCode: "stale_base",
    },
  ]);
});

test("a run's own batched delivery cannot supersede it", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-triage-batch-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  t.after(() => repository.close());
  const api = new FakeIssueApi();
  const engine = new BlockingTriageEngine();
  const errors: unknown[] = [];
  const processor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine,
    knownSecrets: [],
    onError: (error) => errors.push(error),
  });
  // Both deliveries enter one batch and stay pending until admitSubjectBatch runs after the model
  // call.
  for (const [index, action] of ["opened", "edited"].entries()) {
    const payload = {
      action,
      issue: { number: 7 },
      repository: { name: "grom", owner: { login: "acme" } },
    };
    repository.recordDelivery({
      id: `delivery-${action}`,
      githubDeliveryId: `github-delivery-${action}`,
      installationId: "10001",
      repositoryId: "20002",
      eventName: "issues",
      action,
      subjectNumber: 7,
      payload,
      payloadDigest: digestJson(payload),
      receivedAtMs: index + 1,
    });
  }
  const draining = processor.processPending();
  await engine.started;
  // A webhook for another issue wakes the processor. The current batch is still pending and must be
  // excluded from supersession to avoid self-cancellation.
  void processor.processPending();
  engine.release();
  await draining;
  await processor.waitForIdle();

  assert.deepEqual(errors, []);
  assert.equal(
    api.comments.filter((comment) =>
      /triage_superseded_without_successor/u.test(String(comment.body)),
    ).length,
    0,
  );
  assert.equal(api.comments.length, 1);
  // A cancelled run cannot reach specification publication, so publication confirms that its own
  // batched delivery did not cancel it.
  assert.match(String(api.comments[0]?.body), /<!-- grom:specification:v2/u);
});

function recordManualTriage(
  repository: Awaited<ReturnType<typeof openCoordinatorRepository>>,
  id: string,
  receivedAtMs: number,
): void {
  const payload = {
    action: "created",
    issue: { number: 7 },
    comment: { id: 8001, body: "/grom triage" },
    repository: { name: "grom", owner: { login: "acme" } },
  };
  repository.recordDelivery(
    {
      id,
      githubDeliveryId: `github-${id}`,
      installationId: "10001",
      repositoryId: "20002",
      eventName: "issue_comment",
      action: "created",
      subjectNumber: 7,
      subjectType: "issue",
      actorId: "30",
      actorLogin: "operator",
      payload,
      payloadDigest: digestJson(payload),
      receivedAtMs,
    },
    {
      id: `route-${id}`,
      deliveryId: id,
      installationId: "10001",
      repositoryId: "20002",
      subjectType: "issue",
      subjectNumber: 7,
      commentId: "8001",
      actorId: "30",
      actorLogin: "operator",
      rawCommandDigest: digestJson("/grom triage"),
      route: "triage",
      createdAtMs: receivedAtMs,
    },
  );
  repository.authorizeCommandRoute({
    deliveryId: id,
    authorization: "allowed",
    permission: "write",
    authorizedAtMs: receivedAtMs,
  });
}

// The webhook also routes plain replies during needs_clarification through the triage queue when
// they lack explicit /grom syntax.
function recordAutoTriageReply(
  repository: Awaited<ReturnType<typeof openCoordinatorRepository>>,
  id: string,
  receivedAtMs: number,
  body: string,
): void {
  const payload = {
    action: "created",
    issue: { number: 7 },
    comment: { id: 8001, body },
    repository: { name: "grom", owner: { login: "acme" } },
  };
  repository.recordDelivery(
    {
      id,
      githubDeliveryId: `github-${id}`,
      installationId: "10001",
      repositoryId: "20002",
      eventName: "issue_comment",
      action: "created",
      subjectNumber: 7,
      subjectType: "issue",
      actorId: "30",
      actorLogin: "operator",
      payload,
      payloadDigest: digestJson(payload),
      receivedAtMs,
    },
    {
      id: `route-${id}`,
      deliveryId: id,
      installationId: "10001",
      repositoryId: "20002",
      subjectType: "issue",
      subjectNumber: 7,
      commentId: "8001",
      actorId: "30",
      actorLogin: "operator",
      rawCommandDigest: digestJson(body),
      route: "triage",
      createdAtMs: receivedAtMs,
    },
  );
  repository.authorizeCommandRoute({
    deliveryId: id,
    authorization: "allowed",
    permission: "write",
    authorizedAtMs: receivedAtMs,
  });
}

test("a command batched with issue closure receives a rejection receipt", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-triage-closed-command-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const api = new FakeIssueApi();
  api.issueState = "closed";
  const engine = new FakeTriageEngine(null);
  const errors: unknown[] = [];
  const processor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine,
    knownSecrets: [],
    onError: (error) => errors.push(error),
  });
  recordManualTriage(repository, "delivery-command", 1);
  const closedPayload = {
    action: "closed",
    issue: { number: 7 },
    repository: { name: "grom", owner: { login: "acme" } },
  };
  repository.recordDelivery({
    id: "delivery-closed",
    githubDeliveryId: "github-delivery-closed",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "closed",
    subjectNumber: 7,
    payload: closedPayload,
    payloadDigest: digestJson(closedPayload),
    receivedAtMs: 2,
  });

  await processor.processPending();
  await processor.waitForIdle();

  assert.deepEqual(errors, []);
  assert.equal(engine.calls, 0);
  const receipt = api.comments.find((comment) =>
    String(comment.body).includes("rejected the command"),
  );
  assert.ok(receipt, JSON.stringify(api.comments));
  assert.match(String(receipt.body), /`issue_closed`/u);
  assert.match(String(receipt.body), /grom:run-status:v2/u);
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
      .prepare("SELECT COUNT(*) FROM deliveries WHERE reason_code = 'issue_closed'")
      .pluck()
      .get(),
    2,
  );
});

test("a plain comment on a closed issue records issue_closed without posting a warning", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-triage-closed-plain-comment-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const api = new FakeIssueApi();
  api.issueState = "closed";
  const engine = new FakeTriageEngine(null);
  const errors: unknown[] = [];
  const processor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine,
    knownSecrets: [],
    onError: (error) => errors.push(error),
  });
  // listPendingIssueDeliveries filters issue_comment by command_routes. A plain reply during
  // needs_clarification still needs an authorized triage route.
  recordAutoTriageReply(
    repository,
    "delivery-plain-comment",
    1,
    "Thanks, we will handle it separately.",
  );

  await processor.processPending();
  await processor.waitForIdle();

  assert.deepEqual(errors, []);
  assert.equal(engine.triageCalls, 0);
  assert.equal(api.comments.length, 0, JSON.stringify(api.comments));
  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.equal(
    database
      .prepare("SELECT reason_code FROM deliveries WHERE id = 'delivery-plain-comment'")
      .pluck()
      .get(),
    "issue_closed",
  );
  assert.equal(database.prepare("SELECT COUNT(*) FROM run_status_comments").pluck().get(), 0);
});

test("issues.edited on a closed issue records issue_closed without posting a warning", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-triage-closed-edited-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const api = new FakeIssueApi();
  api.issueState = "closed";
  const engine = new FakeTriageEngine(null);
  const errors: unknown[] = [];
  const processor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine,
    knownSecrets: [],
    onError: (error) => errors.push(error),
  });
  const payload = {
    action: "edited",
    issue: { number: 7 },
    repository: { name: "grom", owner: { login: "acme" } },
  };
  repository.recordDelivery({
    id: "delivery-edited-closed",
    githubDeliveryId: "github-delivery-edited-closed",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "edited",
    subjectNumber: 7,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 1,
  });

  await processor.processPending();
  await processor.waitForIdle();

  assert.deepEqual(errors, []);
  assert.equal(engine.triageCalls, 0);
  assert.equal(api.comments.length, 0, JSON.stringify(api.comments));
  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.equal(
    database
      .prepare("SELECT reason_code FROM deliveries WHERE id = 'delivery-edited-closed'")
      .pluck()
      .get(),
    "issue_closed",
  );
  assert.equal(database.prepare("SELECT COUNT(*) FROM run_status_comments").pluck().get(), 0);
});

test("sub_issues.parent_issue_added on a closed issue silently records issue_closed", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-triage-closed-sub-issue-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const api = new FakeIssueApi();
  api.issueState = "closed";
  const engine = new FakeTriageEngine(null);
  const errors: unknown[] = [];
  const processor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine,
    knownSecrets: [],
    onError: (error) => errors.push(error),
  });
  const payload = {
    action: "parent_issue_added",
    parent_issue: { number: 7 },
    sub_issue: { number: 9 },
    repository: { name: "grom", owner: { login: "acme" } },
  };
  repository.recordDelivery({
    id: "delivery-sub-issue-closed",
    githubDeliveryId: "github-delivery-sub-issue-closed",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "sub_issues",
    action: "parent_issue_added",
    subjectNumber: 7,
    subjectType: "issue",
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 1,
  });

  await processor.processPending();
  await processor.waitForIdle();

  assert.deepEqual(errors, []);
  assert.equal(engine.triageCalls, 0);
  assert.equal(api.comments.length, 0, JSON.stringify(api.comments));
  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.equal(
    database
      .prepare("SELECT reason_code FROM deliveries WHERE id = 'delivery-sub-issue-closed'")
      .pluck()
      .get(),
    "issue_closed",
  );
  assert.equal(database.prepare("SELECT COUNT(*) FROM run_status_comments").pluck().get(), 0);
});

test("/grom triage on an already closed issue receives a rejection receipt without a warning", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-triage-closed-command-alone-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const api = new FakeIssueApi();
  api.issueState = "closed";
  const engine = new FakeTriageEngine(null);
  const errors: unknown[] = [];
  const processor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine,
    knownSecrets: [],
    onError: (error) => errors.push(error),
  });
  recordManualTriage(repository, "delivery-command-alone", 1);

  await processor.processPending();
  await processor.waitForIdle();

  assert.deepEqual(errors, []);
  assert.equal(engine.triageCalls, 0);
  // A command against a closed issue should use the same rejection wording as target_ineligible.
  const receipt = api.comments.find((comment) =>
    String(comment.body).includes("rejected the command"),
  );
  assert.ok(receipt, JSON.stringify(api.comments));
  assert.match(String(receipt.body), /`issue_closed`/u);
  assert.equal(
    api.comments.some((comment) => String(comment.body).includes("could not complete")),
    false,
  );
  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.deepEqual(
    database
      .prepare("SELECT status_key AS statusKey, state, outcome FROM run_status_comments")
      .all(),
    [{ statusKey: "command:delivery-command-alone", state: "active", outcome: "rejected" }],
  );
});

test("a new delivery superseding a command run schedules a cancellation receipt", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-triage-superseded-command-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const api = new FakeIssueApi();
  const engine = new BlockingTriageEngine();
  const errors: unknown[] = [];
  const processor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine,
    knownSecrets: [],
    onError: (error) => errors.push(error),
  });
  recordManualTriage(repository, "delivery-command", 1);
  const draining = processor.processPending();
  await engine.started;
  const editedPayload = {
    action: "edited",
    issue: { number: 7 },
    repository: { name: "grom", owner: { login: "acme" } },
  };
  repository.recordDelivery({
    id: "delivery-edited",
    githubDeliveryId: "github-delivery-edited",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "edited",
    subjectNumber: 7,
    payload: editedPayload,
    payloadDigest: digestJson(editedPayload),
    receivedAtMs: 2,
  });
  void processor.processPending();
  repository.decideDelivery({
    deliveryId: "delivery-edited",
    disposition: "ignored",
    reasonCode: "triage_superseded",
  });
  engine.release();
  await draining;
  await processor.waitForIdle();

  assert.deepEqual(errors, []);
  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.deepEqual(
    database
      .prepare("SELECT state, reason_code FROM runs WHERE delivery_id = 'delivery-command'")
      .all(),
    [{ state: "superseded", reason_code: "stale_base" }],
  );
  assert.deepEqual(
    database
      .prepare(
        "SELECT status_key AS statusKey, state, outcome, failure_reason AS reason FROM run_status_comments",
      )
      .all(),
    [
      {
        statusKey: "command:delivery-command",
        state: "planned",
        outcome: "cancelled",
        reason: "stale_base",
      },
    ],
  );
});

class PullRequestIssueApi extends FakeIssueApi {
  numberIsPullRequest = false;

  override async request(
    method: "GET" | "POST" | "PATCH",
    path: string,
    body?: unknown,
  ): Promise<unknown> {
    const value = await super.request(method, path, body);
    if (this.numberIsPullRequest && method === "GET" && path === "/repos/acme/grom/issues/7") {
      return { ...(value as Record<string, unknown>), pull_request: { url: "pull/7" } };
    }
    return value;
  }
}

// The run waits in the model while interrupt changes GitHub and enqueues a delivery.
async function interruptActiveTriage(
  t: TestContext,
  input: {
    readonly start: (repository: Awaited<ReturnType<typeof openCoordinatorRepository>>) => string;
    readonly interrupt: (
      repository: Awaited<ReturnType<typeof openCoordinatorRepository>>,
      api: PullRequestIssueApi,
    ) => void;
  },
) {
  const directory = mkdtempSync(join(tmpdir(), "grom-triage-active-interrupted-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const api = new PullRequestIssueApi();
  const engine = new BlockingTriageEngine();
  const errors: unknown[] = [];
  const terminalReports: string[] = [];
  const statusPublications: Record<string, unknown>[] = [];
  const processor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine,
    knownSecrets: [],
    onError: (error) => errors.push(error),
    onUnreportedTerminal: (result) => terminalReports.push(result.runId),
    onFailed: (result) => {
      if (result.runState !== null && terminalRunStates.has(result.runState.state)) {
        terminalReports.push(result.runId);
      }
    },
    onStatusPublication: (result) => statusPublications.push(result),
  });
  const runId = `live-triage-${input.start(repository)}`;
  const draining = processor.processPending();
  await engine.started;
  input.interrupt(repository, api);
  void processor.processPending();
  // Let the asynchronous join reach GitHub observation before releasing the model.
  await delay(50);
  engine.release();
  await draining;
  await processor.waitForIdle();
  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  return { api, database, errors, repository, runId, statusPublications, terminalReports };
}

function recordOpenedIssue(
  repository: Awaited<ReturnType<typeof openCoordinatorRepository>>,
): string {
  const payload = {
    action: "opened",
    issue: { number: 7 },
    repository: { name: "grom", owner: { login: "acme" } },
  };
  repository.recordDelivery({
    id: "delivery-opened",
    githubDeliveryId: "github-delivery-opened",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "opened",
    subjectNumber: 7,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 1,
  });
  return "delivery-opened";
}

function recordIssueClosed(
  repository: Awaited<ReturnType<typeof openCoordinatorRepository>>,
  receivedAtMs: number,
): void {
  const payload = {
    action: "closed",
    issue: { number: 7 },
    repository: { name: "grom", owner: { login: "acme" } },
  };
  repository.recordDelivery({
    id: "delivery-closed",
    githubDeliveryId: "github-delivery-closed",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "closed",
    subjectNumber: 7,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs,
  });
}

function runStatusRows(database: Database.Database): unknown[] {
  return database
    .prepare(
      `SELECT status_key AS statusKey, run_id AS runId, state, outcome,
        failure_reason AS reason FROM run_status_comments ORDER BY status_key`,
    )
    .all();
}

function batchStates(database: Database.Database): unknown[] {
  return database
    .prepare(
      "SELECT state, terminal_reason AS reason FROM admission_batches ORDER BY created_at_ms",
    )
    .all();
}

function runState(database: Database.Database, runId: string): RunState {
  return database.prepare("SELECT state FROM runs WHERE id = ?").pluck().get(runId) as RunState;
}

function cancelledCommandReceipt(runId: string, state = "active"): unknown[] {
  return [
    {
      statusKey: "command:delivery-command",
      runId,
      state,
      outcome: "cancelled",
      reason: "issue_closed",
    },
  ];
}

test("issues.closed during /grom triage cancels the command with a receipt and no failure warning", async (t) => {
  const { api, database, errors, repository, runId, statusPublications, terminalReports } =
    await interruptActiveTriage(t, {
      start: (repository) => {
        recordManualTriage(repository, "delivery-command", 1);
        return "delivery-command";
      },
      interrupt: (repository, api) => {
        api.issueState = "closed";
        recordIssueClosed(repository, 2);
      },
    });

  assert.deepEqual(errors, []);
  assert.deepEqual(
    database.prepare("SELECT state, reason_code AS reason FROM runs WHERE id = ?").all(runId),
    [{ state: "superseded", reason: "target_ineligible" }],
  );
  assert.deepEqual(runStatusRows(database), cancelledCommandReceipt(runId, "planned"));
  await new GitHubRunStatusCommentPublisher({
    api,
    repository,
    appSlug: "grom-app",
  }).recoverInterrupted();
  assert.deepEqual(runStatusRows(database), cancelledCommandReceipt(runId));
  assert.deepEqual(statusPublications, []);
  assert.equal(api.comments.length, 1, JSON.stringify(api.comments));
  assert.match(String(api.comments[0]?.body), /GROM cancelled the task/u);
  assert.match(String(api.comments[0]?.body), /reopen it and repeat the command/u);
  assert.deepEqual(terminalReports, [runId]);
  assert.equal(
    database
      .prepare("SELECT reason_code FROM deliveries WHERE id = 'delivery-closed'")
      .pluck()
      .get(),
    "issue_closed",
  );
});

test("issues.closed cancels a run for a plain reply without publishing a status", async (t) => {
  const { api, database, errors, runId, statusPublications, terminalReports } =
    await interruptActiveTriage(t, {
      start: (repository) => {
        recordAutoTriageReply(repository, "delivery-reply", 1, "Clarification: iOS only.");
        return "delivery-reply";
      },
      interrupt: (repository, api) => {
        api.issueState = "closed";
        recordIssueClosed(repository, 2);
      },
    });

  assert.deepEqual(errors, []);
  assert.deepEqual(
    database.prepare("SELECT state, reason_code AS reason FROM runs WHERE id = ?").all(runId),
    [{ state: "superseded", reason: "target_ineligible" }],
  );
  assert.deepEqual(runStatusRows(database), []);
  assert.deepEqual(statusPublications, []);
  assert.equal(api.comments.length, 0, JSON.stringify(api.comments));
  assert.deepEqual(terminalReports, [runId]);
});

test("a reply on a closed issue during /grom triage cancels the command with a receipt", async (t) => {
  const { api, database, errors, repository, runId, statusPublications, terminalReports } =
    await interruptActiveTriage(t, {
      start: (repository) => {
        recordManualTriage(repository, "delivery-command", 1);
        return "delivery-command";
      },
      interrupt: (repository, api) => {
        api.issueState = "closed";
        recordAutoTriageReply(repository, "delivery-plain-comment", 2, "Closed as duplicate.");
      },
    });

  assert.deepEqual(errors, []);
  assert.ok(terminalRunStates.has(runState(database, runId)), runState(database, runId));
  assert.deepEqual(runStatusRows(database), cancelledCommandReceipt(runId, "planned"));
  await new GitHubRunStatusCommentPublisher({
    api,
    repository,
    appSlug: "grom-app",
  }).recoverInterrupted();
  assert.deepEqual(runStatusRows(database), cancelledCommandReceipt(runId));
  assert.deepEqual(statusPublications, []);
  assert.equal(api.comments.length, 1, JSON.stringify(api.comments));
  assert.match(String(api.comments[0]?.body), /GROM cancelled the task/u);
  assert.equal(
    database
      .prepare("SELECT reason_code FROM deliveries WHERE id = 'delivery-plain-comment'")
      .pluck()
      .get(),
    "issue_closed",
  );
  assert.deepEqual(terminalReports, [runId]);
  assert.deepEqual(batchStates(database), [{ state: "terminal", reason: "issue_closed" }]);
});

test("/grom triage on a closed issue cancels an active run without publishing a subject status", async (t) => {
  const { api, database, errors, runId, statusPublications, terminalReports } =
    await interruptActiveTriage(t, {
      start: recordOpenedIssue,
      interrupt: (repository, api) => {
        api.issueState = "closed";
        recordManualTriage(repository, "delivery-command", 2);
      },
    });

  assert.deepEqual(errors, []);
  assert.ok(terminalRunStates.has(runState(database, runId)), runState(database, runId));
  assert.deepEqual(runStatusRows(database), [
    {
      statusKey: "command:delivery-command",
      runId: "request-delivery-command",
      state: "active",
      outcome: "rejected",
      reason: "issue_closed",
    },
  ]);
  assert.deepEqual(statusPublications, []);
  assert.equal(api.comments.length, 1, JSON.stringify(api.comments));
  assert.match(String(api.comments[0]?.body), /`issue_closed`/u);
  assert.deepEqual(terminalReports, [runId]);
  assert.deepEqual(batchStates(database), [{ state: "terminal", reason: "issue_closed" }]);
});

test("a plain comment on a closed issue silently cancels an active run", async (t) => {
  const { api, database, errors, runId, statusPublications, terminalReports } =
    await interruptActiveTriage(t, {
      start: recordOpenedIssue,
      interrupt: (repository, api) => {
        api.issueState = "closed";
        recordAutoTriageReply(repository, "delivery-plain-comment", 2, "Closed as duplicate.");
      },
    });

  assert.deepEqual(errors, []);
  assert.ok(terminalRunStates.has(runState(database, runId)), runState(database, runId));
  assert.deepEqual(runStatusRows(database), []);
  assert.deepEqual(statusPublications, []);
  assert.equal(api.comments.length, 0, JSON.stringify(api.comments));
  assert.equal(
    database
      .prepare("SELECT reason_code FROM deliveries WHERE id = 'delivery-plain-comment'")
      .pluck()
      .get(),
    "issue_closed",
  );
  assert.deepEqual(terminalReports, [runId]);
  assert.deepEqual(batchStates(database), [{ state: "terminal", reason: "issue_closed" }]);
});

test("a subject number that belongs to a PR still gets a rejection during an active run", async (t) => {
  const { api, database, errors, runId, statusPublications, terminalReports } =
    await interruptActiveTriage(t, {
      start: recordOpenedIssue,
      interrupt: (repository, api) => {
        api.numberIsPullRequest = true;
        recordManualTriage(repository, "delivery-command", 2);
      },
    });

  assert.deepEqual(
    errors.map((error) => (error as { code?: unknown }).code),
    ["target_ineligible"],
  );
  assert.deepEqual(runStatusRows(database), [
    {
      statusKey: "command:delivery-command",
      runId: "request-delivery-command",
      state: "active",
      outcome: "rejected",
      reason: "target_ineligible",
    },
    {
      statusKey: "subject",
      runId,
      state: "publish_failed",
      outcome: "failed",
      reason: "target_ineligible",
    },
  ]);
  assert.deepEqual(
    statusPublications.map(({ runId: statusRunId, state }) => ({ runId: statusRunId, state })),
    [{ runId, state: "publish_failed" }],
  );
  assert.equal(api.comments.length, 1, JSON.stringify(api.comments));
  assert.match(String(api.comments[0]?.body), /`target_ineligible`/u);
  assert.ok(terminalRunStates.has(runState(database, runId)), runState(database, runId));
  assert.deepEqual(terminalReports, [runId]);
  assert.deepEqual(batchStates(database), [{ state: "terminal", reason: "target_ineligible" }]);
});

class AnalysisPostFailingIssueApi extends FakeIssueApi {
  override async request(
    method: "GET" | "POST" | "PATCH",
    path: string,
    body?: unknown,
  ): Promise<unknown> {
    if (
      method === "POST" &&
      path === "/repos/acme/grom/issues/7/comments" &&
      /grom:issue-analysis:v1/u.test(String((body as { body?: unknown }).body))
    ) {
      throw new Error("simulated GitHub outage during analysis publication");
    }
    return super.request(method, path, body);
  }
}

async function failedRunReport(
  t: TestContext,
  api: FakeIssueApi,
  engine: EngineAdapter<EngineRequest>,
): Promise<
  readonly {
    readonly runId: string;
    readonly runState: { readonly state: string; readonly reasonCode: string | null } | null;
  }[]
> {
  const directory = mkdtempSync(join(tmpdir(), "grom-triage-failure-report-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  t.after(() => repository.close());
  const failures: Array<{
    readonly runId: string;
    readonly runState: { readonly state: string; readonly reasonCode: string | null } | null;
  }> = [];
  const processor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine,
    knownSecrets: [],
    onError: () => undefined,
    onFailed: (result) => failures.push({ runId: result.runId, runState: result.runState }),
  });
  const payload = {
    action: "opened",
    issue: { number: 7 },
    repository: { name: "grom", owner: { login: "acme" } },
  };
  repository.recordDelivery({
    id: "delivery-report",
    githubDeliveryId: "github-report",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "opened",
    subjectNumber: 7,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 1,
  });
  await processor.processPending();
  return failures;
}

test("a failure after publishing began reports the run state it left behind", async (t) => {
  assert.deepEqual(
    await failedRunReport(
      t,
      new AnalysisPostFailingIssueApi(),
      new DispositionTriageEngine("needs_human"),
    ),
    [
      {
        runId: "live-triage-delivery-report",
        runState: { state: "failed", reasonCode: "publication_failed" },
      },
    ],
  );
});

test("a failure terminalized by the coordinator reports the executed terminal transition", async (t) => {
  assert.deepEqual(await failedRunReport(t, new FakeIssueApi(), new FailingTriageEngine()), [
    {
      runId: "live-triage-delivery-report",
      runState: { state: "failed", reasonCode: "inference_failed" },
    },
  ]);
});

test("the run state is read only after the failure notice is published", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-triage-failure-read-order-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  t.after(() => repository.close());
  const api = new AnalysisPostFailingIssueApi();
  const noticePublishedAtRead: boolean[] = [];
  const observedRepository = new Proxy(repository, {
    get(target, property) {
      if (property === "getRunState") {
        return (runId: string) => {
          noticePublishedAtRead.push(
            api.comments.some(({ body }) => String(body).includes("grom:run-status:v1")),
          );
          return target.getRunState(runId);
        };
      }
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const processor = new LiveIssueTriageProcessor({
    repository: observedRepository,
    api,
    appSlug: "grom-app",
    engine: new DispositionTriageEngine("needs_human"),
    knownSecrets: [],
    onError: () => undefined,
  });
  const payload = {
    action: "opened",
    issue: { number: 7 },
    repository: { name: "grom", owner: { login: "acme" } },
  };
  repository.recordDelivery({
    id: "delivery-read-order",
    githubDeliveryId: "github-read-order",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "opened",
    subjectNumber: 7,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 1,
  });
  await processor.processPending();

  assert.deepEqual(noticePublishedAtRead, [true]);
});

class TwoSubjectIssueApi extends FakeIssueApi {
  failNextAnalysisPost = false;
  beforeAnalysisPostFailure: () => void = () => undefined;

  override async request(
    method: "GET" | "POST" | "PATCH",
    path: string,
    body?: unknown,
  ): Promise<unknown> {
    if (
      this.failNextAnalysisPost &&
      method === "POST" &&
      path === "/repos/acme/grom/issues/7/comments" &&
      /grom:issue-analysis:v1/u.test(String((body as { body?: unknown }).body))
    ) {
      this.failNextAnalysisPost = false;
      this.beforeAnalysisPostFailure();
      throw new Error("simulated GitHub outage during analysis publication");
    }
    const secondSubject = /^\/repos\/acme\/grom\/issues\/8(?=[/?]|$)/u.test(path);
    const result = await super.request(
      method,
      secondSubject ? path.replace("/issues/8", "/issues/7") : path,
      body,
    );
    if (secondSubject && method === "GET" && path === "/repos/acme/grom/issues/8") {
      return { ...(result as Record<string, unknown>), number: 8, node_id: "I_issue8" };
    }
    return result;
  }
}

test("startup recovery terminalizes a changed missing analysis and continues the drain", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-triage-recovery-changed-analysis-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  t.mock.timers.enable({ apis: ["Date"], now: 1_757_800_000_000 });
  const api = new TwoSubjectIssueApi();
  api.failNextAnalysisPost = true;
  // The lease expires during the POST, leaving startup recovery to determine the outcome.
  api.beforeAnalysisPostFailure = () => t.mock.timers.tick(61_000);
  const initialFailures: unknown[] = [];
  const initialErrors: unknown[] = [];
  const initialProcessor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine: new DispositionTriageEngine("needs_human"),
    knownSecrets: [],
    onFailed: (failure) => initialFailures.push(failure.error),
    onError: (error) => initialErrors.push(error),
  });
  const firstPayload = {
    action: "opened",
    issue: { number: 7 },
    repository: { name: "grom", owner: { login: "acme" } },
  };
  repository.recordDelivery({
    id: "delivery-recovery-changed-analysis",
    githubDeliveryId: "github-recovery-changed-analysis",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "opened",
    subjectNumber: 7,
    payload: firstPayload,
    payloadDigest: digestJson(firstPayload),
    receivedAtMs: 1,
  });

  await initialProcessor.processPending();

  assert.equal(initialFailures.length, 1);
  assert.equal(initialErrors.length, 1);
  assert.equal(
    api.comments.some(({ body }) => /grom:issue-analysis:v1/u.test(String(body))),
    false,
  );
  const pending = new Database(databasePath, { readonly: true });
  assert.deepEqual(pending.prepare("SELECT state, reason_code AS reasonCode FROM runs").get(), {
    state: "publishing",
    reasonCode: null,
  });
  assert.deepEqual(pending.prepare("SELECT state, attempt_count FROM publication_outbox").all(), [
    { state: "leased", attempt_count: 1 },
  ]);
  pending.close();

  t.mock.timers.tick(61_000);
  api.issueBody = "Requirements changed while the publication was interrupted.";
  const secondPayload = {
    action: "opened",
    issue: { number: 8 },
    repository: { name: "grom", owner: { login: "acme" } },
  };
  repository.recordDelivery({
    id: "delivery-after-recovery",
    githubDeliveryId: "github-after-recovery",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "opened",
    subjectNumber: 8,
    payload: secondPayload,
    payloadDigest: digestJson(secondPayload),
    receivedAtMs: 2,
  });
  const recoveryEngine = new DispositionTriageEngine("needs_human");
  const recoveryErrors: unknown[] = [];
  const recoveredProcessor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine: recoveryEngine,
    knownSecrets: [],
    onCompleted: () => undefined,
    onError: (error) => recoveryErrors.push(error),
  });

  await recoveredProcessor.processPending();

  assert.deepEqual(recoveryErrors, []);
  assert.equal(recoveryEngine.triageCalls, 1);
  assert.equal(api.posts, 2);
  const observer = new Database(databasePath, { readonly: true });
  t.after(() => observer.close());
  assert.deepEqual(
    observer
      .prepare("SELECT id, state, reason_code AS reasonCode FROM runs ORDER BY created_at_ms")
      .all(),
    [
      {
        id: "live-triage-delivery-recovery-changed-analysis",
        state: "failed",
        reasonCode: "publication_failed",
      },
      { id: "live-triage-delivery-after-recovery", state: "completed", reasonCode: null },
    ],
  );
  assert.equal(
    observer
      .prepare(
        `SELECT COUNT(*) FROM publication_outbox
        WHERE run_id = ? AND state IN ('pending', 'leased', 'retryable_failed')`,
      )
      .pluck()
      .get("live-triage-delivery-recovery-changed-analysis"),
    0,
  );
});

test("analysis publication claims its own outbox row while a foreign row waits in the queue", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-triage-outbox-ownership-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  t.mock.timers.enable({ apis: ["Date"], now: 1_757_800_000_000 });
  const api = new TwoSubjectIssueApi();
  api.failNextAnalysisPost = true;
  const engine = new DispositionTriageEngine("needs_human");
  const failedRunIds: string[] = [];
  const errors: unknown[] = [];
  const secondPayload = {
    action: "opened",
    issue: { number: 8 },
    repository: { name: "grom", owner: { login: "acme" } },
  };
  const processor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine,
    knownSecrets: [],
    onError: (error) => errors.push(error),
    onFailed: (result) => {
      failedRunIds.push(result.runId);
      if (result.runId !== "live-triage-delivery-outbox-first") return;
      // The failed run's lease expires before the next subject is admitted in the same drain.
      t.mock.timers.tick(61_000);
      repository.recordDelivery({
        id: "delivery-outbox-second",
        githubDeliveryId: "github-outbox-second",
        installationId: "10001",
        repositoryId: "20002",
        eventName: "issues",
        action: "opened",
        subjectNumber: 8,
        payload: secondPayload,
        payloadDigest: digestJson(secondPayload),
        receivedAtMs: 2,
      });
    },
  });
  const firstPayload = {
    action: "opened",
    issue: { number: 7 },
    repository: { name: "grom", owner: { login: "acme" } },
  };
  repository.recordDelivery({
    id: "delivery-outbox-first",
    githubDeliveryId: "github-outbox-first",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "opened",
    subjectNumber: 7,
    payload: firstPayload,
    payloadDigest: digestJson(firstPayload),
    receivedAtMs: 1,
  });

  await processor.processPending();

  assert.deepEqual(
    failedRunIds,
    ["live-triage-delivery-outbox-first"],
    JSON.stringify(errors.map((error) => String(error))),
  );
  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  const outboxRows = (): readonly unknown[] =>
    database
      .prepare(
        `SELECT run_id AS runId, state, attempt_count AS attempts
        FROM publication_outbox ORDER BY created_at_ms, id`,
      )
      .all();
  assert.deepEqual(outboxRows(), [
    { runId: "live-triage-delivery-outbox-first", state: "terminal_failed", attempts: 1 },
    { runId: "live-triage-delivery-outbox-second", state: "delivered", attempts: 1 },
  ]);
  assert.deepEqual(
    database
      .prepare("SELECT id, state FROM runs WHERE workflow = 'issue_triage' ORDER BY created_at_ms")
      .all(),
    [
      { id: "live-triage-delivery-outbox-first", state: "failed" },
      { id: "live-triage-delivery-outbox-second", state: "completed" },
    ],
  );

  // The failed attempt already recorded its outcome, so the next drain leaves the row alone.
  await processor.processPending();

  assert.deepEqual(outboxRows(), [
    { runId: "live-triage-delivery-outbox-first", state: "terminal_failed", attempts: 1 },
    { runId: "live-triage-delivery-outbox-second", state: "delivered", attempts: 1 },
  ]);
  assert.deepEqual(failedRunIds, ["live-triage-delivery-outbox-first"]);
});

// Each failing GitHub call advances the clock by stepMs to exercise the lease budget as well as the
// retry count.
class OutageIssueApi extends FakeIssueApi {
  outageMutations = 0;
  outageStatus = 503;

  constructor(private readonly advance: (ms: number) => void) {
    super();
  }

  override async request(
    method: "GET" | "POST" | "PATCH",
    path: string,
    body?: unknown,
  ): Promise<unknown> {
    const mutation =
      (method === "POST" && path === "/repos/acme/grom/issues/7/comments") ||
      (method === "PATCH" && /^\/repos\/acme\/grom\/issues\/comments\/[1-9][0-9]*$/u.test(path));
    if (mutation && this.outageMutations > 0) {
      this.outageMutations -= 1;
      if (method === "POST") this.posts += 1;
      else this.patches += 1;
      this.advance(25_000);
      throw new GitHubRestError(this.outageStatus);
    }
    return super.request(method, path, body);
  }
}

async function runOutageTriage(
  t: TestContext,
  input: {
    readonly name: string;
    readonly maxModelAttempts: number;
    readonly outageMutations: number;
    readonly outageStatus?: number;
    readonly specification?: boolean;
  },
): Promise<{
  readonly api: OutageIssueApi;
  readonly engine: FakeTriageEngine;
  readonly database: Database.Database;
  readonly failures: unknown[];
}> {
  const directory = mkdtempSync(join(tmpdir(), `grom-${input.name}-`));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  t.mock.timers.enable({ apis: ["Date"], now: 1_757_800_000_000 });
  const api = new OutageIssueApi((ms) => t.mock.timers.tick(ms));
  api.outageMutations = input.outageMutations;
  if (input.outageStatus !== undefined) api.outageStatus = input.outageStatus;
  const engine =
    input.specification === true
      ? new AnalysisFirstTriageEngine(api)
      : new DispositionTriageEngine("needs_human");
  if (input.specification === true) {
    // Pre-specification analysis publishes without an outbox. The simulated failure starts at
    // specification publication.
    api.outageMutations = 0;
  }
  const failures: unknown[] = [];
  const processor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine,
    knownSecrets: [],
    instanceConfig: {
      version: 1,
      admission: { ...defaultGromConfig.admission, maxModelAttempts: input.maxModelAttempts },
    },
    onFailed: (failure) => failures.push(failure.error),
  });
  const payload = {
    action: "opened",
    issue: { number: 7 },
    repository: { name: "grom", owner: { login: "acme" } },
  };
  repository.recordDelivery({
    id: `delivery-${input.name}`,
    githubDeliveryId: `github-${input.name}`,
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "opened",
    subjectNumber: 7,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 1,
  });
  if (input.specification === true) {
    const spec = engine as AnalysisFirstTriageEngine;
    const execute = spec.execute.bind(spec);
    spec.execute = async (request) => {
      if (request.workflow === "issue_specification") api.outageMutations = input.outageMutations;
      return execute(request);
    };
  }

  await processor.processPending();

  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  return { api, engine, database, failures };
}

function outboxOutcome(database: Database.Database): unknown {
  return database
    .prepare(
      `SELECT outbox.state, outbox.attempt_count AS attempts, outbox.last_error AS lastError,
        run.state AS runState, run.reason_code AS runReason
      FROM publication_outbox AS outbox JOIN runs AS run ON run.id = outbox.run_id`,
    )
    .all();
}

test("a GitHub outage beyond one attempt window leaves the accepted analysis for the next attempt in the same run", async (t) => {
  const { api, engine, database, failures } = await runOutageTriage(t, {
    name: "outage-longer-than-lease",
    maxModelAttempts: 3,
    outageMutations: 4,
  });

  // Two failed calls in each of two attempts exceed the 60-second lease. The third attempt
  // publishes without new inference.
  assert.equal(engine.triageCalls, 1);
  assert.equal(api.posts, 5);
  assert.equal(api.comments.length, 1);
  assert.match(String(api.comments[0]?.body), /grom:issue-analysis:v1/u);
  assert.deepEqual(failures, []);
  assert.deepEqual(outboxOutcome(database), [
    {
      state: "delivered",
      attempts: 3,
      lastError: "github_http_503",
      runState: "completed",
      runReason: null,
    },
  ]);
});

test("a GitHub outage that exhausts all attempts records the actual terminal failure code", async (t) => {
  const { api, engine, database, failures } = await runOutageTriage(t, {
    name: "outage-exhausts-budget",
    maxModelAttempts: 2,
    outageMutations: 4,
  });

  assert.equal(engine.triageCalls, 1);
  assert.equal(api.posts - api.comments.length, 4);
  assert.equal(
    api.comments.some(({ body }) => /grom:issue-analysis:v1/u.test(String(body))),
    false,
  );
  assert.equal(failures.length, 1);
  assert.deepEqual(outboxOutcome(database), [
    {
      state: "terminal_failed",
      attempts: 2,
      lastError: "github_http_503",
      runState: "failed",
      runReason: "publication_failed",
    },
  ]);
});

test("a nonretryable GitHub failure immediately records its actual terminal code", async (t) => {
  const { api, database, failures } = await runOutageTriage(t, {
    name: "outage-not-retryable",
    maxModelAttempts: 3,
    outageMutations: 1,
    outageStatus: 422,
  });

  assert.equal(api.posts - api.comments.length, 1);
  assert.equal(failures.length, 1);
  assert.deepEqual(outboxOutcome(database), [
    {
      state: "terminal_failed",
      attempts: 1,
      lastError: "github_http_422",
      runState: "failed",
      runReason: "publication_failed",
    },
  ]);
});

test("specification publication uses the remaining attempt budget to deliver the accepted result", async (t) => {
  const { api, database, failures } = await runOutageTriage(t, {
    name: "specification-outage",
    maxModelAttempts: 2,
    outageMutations: 2,
    specification: true,
  });

  assert.equal(api.posts, 1);
  assert.equal(api.patches, 3);
  assert.equal(api.comments.length, 1);
  assert.match(String(api.comments[0]?.body), /grom:specification:v2/u);
  assert.deepEqual(failures, []);
  assert.deepEqual(outboxOutcome(database), [
    {
      state: "delivered",
      attempts: 2,
      lastError: "github_http_503",
      runState: "completed",
      runReason: null,
    },
  ]);
});

class PublicationObservationIssueApi extends FakeIssueApi {
  issueReadFailures: unknown[] = [];

  override async request(
    method: "GET" | "POST" | "PATCH",
    path: string,
    body?: unknown,
  ): Promise<unknown> {
    if (
      this.issueReadFailures.length > 0 &&
      method === "GET" &&
      path === "/repos/acme/grom/issues/7"
    ) {
      throw this.issueReadFailures.shift();
    }
    return super.request(method, path, body);
  }
}

async function runAnalysisPublication(
  t: TestContext,
  input: {
    readonly name: string;
    readonly api: FakeIssueApi;
    readonly maxModelAttempts: number;
    readonly afterCommit: () => void;
  },
): Promise<{
  readonly database: Database.Database;
  readonly errors: unknown[];
  readonly failures: unknown[];
}> {
  const directory = mkdtempSync(join(tmpdir(), `grom-${input.name}-`));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const committingRepository = new Proxy(repository, {
    get(target, property) {
      if (property === "commitIssueTriagePublication") {
        return (...args: Parameters<typeof target.commitIssueTriagePublication>) => {
          const committed = target.commitIssueTriagePublication(...args);
          input.afterCommit();
          return committed;
        };
      }
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const errors: unknown[] = [];
  const failures: unknown[] = [];
  const processor = new LiveIssueTriageProcessor({
    repository: committingRepository,
    api: input.api,
    appSlug: "grom-app",
    engine: new DispositionTriageEngine("needs_human"),
    knownSecrets: [],
    instanceConfig: {
      version: 1,
      admission: { ...defaultGromConfig.admission, maxModelAttempts: input.maxModelAttempts },
    },
    onError: (error) => errors.push(error),
    onFailed: (failure) => failures.push(failure.error),
  });
  const payload = {
    action: "opened",
    issue: { number: 7 },
    repository: { name: "grom", owner: { login: "acme" } },
  };
  repository.recordDelivery({
    id: `delivery-${input.name}`,
    githubDeliveryId: `github-${input.name}`,
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "opened",
    subjectNumber: 7,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 1,
  });

  await processor.processPending();

  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  return { database, errors, failures };
}

for (const [name, failure] of [
  ["observation-fetch-failed", new TypeError("fetch failed")],
  ["observation-forbidden", new GitHubRestError(403)],
] as const) {
  test(`a pre-publication observation failure (${name}) uses the authority budget without consuming an attempt`, async (t) => {
    const api = new PublicationObservationIssueApi();
    const { database, failures } = await runAnalysisPublication(t, {
      name,
      api,
      maxModelAttempts: 2,
      afterCommit: () => {
        api.issueReadFailures = [failure];
      },
    });

    assert.deepEqual(failures, []);
    assert.equal(api.comments.length, 1);
    assert.match(String(api.comments[0]?.body), /grom:issue-analysis:v1/u);
    assert.deepEqual(
      database
        .prepare(
          `SELECT outbox.state, outbox.attempt_count AS attempts,
            outbox.authority_failure_count AS authorityFailures, run.state AS runState
          FROM publication_outbox AS outbox JOIN runs AS run ON run.id = outbox.run_id`,
        )
        .all(),
      [{ state: "delivered", attempts: 1, authorityFailures: 1, runState: "completed" }],
    );
  });
}

test("exhausting the authority observation budget degrades the run as in TrustedPublicationWorker", async (t) => {
  const api = new PublicationObservationIssueApi();
  const { database } = await runAnalysisPublication(t, {
    name: "observation-exhausts-authority",
    api,
    maxModelAttempts: 2,
    afterCommit: () => {
      api.issueReadFailures = [new GitHubRestError(503), new GitHubRestError(503)];
    },
  });

  assert.equal(
    api.comments.some(({ body }) => /grom:issue-analysis:v1/u.test(String(body))),
    false,
  );
  assert.deepEqual(outboxOutcome(database), [
    {
      state: "terminal_failed",
      attempts: 1,
      lastError: "authority_unavailable:github_http_503",
      runState: "degraded",
      runReason: "provider_unavailable",
    },
  ]);
});

test("a 403 while publishing analysis is retried on the next attempt", async (t) => {
  const { api, database, failures } = await runOutageTriage(t, {
    name: "publish-forbidden",
    maxModelAttempts: 2,
    outageMutations: 1,
    outageStatus: 403,
  });

  assert.deepEqual(failures, []);
  assert.equal(api.comments.length, 1);
  assert.deepEqual(outboxOutcome(database), [
    {
      state: "delivered",
      attempts: 2,
      lastError: "github_http_403",
      runState: "completed",
      runReason: null,
    },
  ]);
});

class AmbiguousPostIssueApi extends FakeIssueApi {
  failAfterCreate = false;

  override async request(
    method: "GET" | "POST" | "PATCH",
    path: string,
    body?: unknown,
  ): Promise<unknown> {
    const result = await super.request(method, path, body);
    if (
      this.failAfterCreate &&
      method === "POST" &&
      path === "/repos/acme/grom/issues/7/comments"
    ) {
      this.failAfterCreate = false;
      throw new TypeError("fetch failed");
    }
    return result;
  }
}

test("a lost response after comment creation on the last attempt is reconciled with GitHub", async (t) => {
  const api = new AmbiguousPostIssueApi();
  const { database, failures } = await runAnalysisPublication(t, {
    name: "ambiguous-post",
    api,
    maxModelAttempts: 1,
    afterCommit: () => {
      api.failAfterCreate = true;
    },
  });

  assert.deepEqual(failures, []);
  assert.equal(api.comments.length, 1);
  assert.match(String(api.comments[0]?.body), /grom:issue-analysis:v1/u);
  assert.deepEqual(outboxOutcome(database), [
    { state: "delivered", attempts: 1, lastError: null, runState: "completed", runReason: null },
  ]);
});

test("editing an issue before analysis publication rejects publication as stale_revision", async (t) => {
  const api = new FakeIssueApi();
  const { database, errors } = await runAnalysisPublication(t, {
    name: "analysis-stale-revision",
    api,
    maxModelAttempts: 2,
    afterCommit: () => {
      api.issueBody = "Requirements changed while the model was thinking.";
    },
  });

  assert.equal(
    api.comments.some(({ body }) => /grom:issue-analysis:v1/u.test(String(body))),
    false,
  );
  assert.deepEqual(
    errors.filter((error) => String(error).includes("conflicts with durable state")),
    [],
  );
  assert.deepEqual(outboxOutcome(database), [
    {
      state: "terminal_failed",
      attempts: 1,
      lastError: "stale_revision",
      runState: "superseded",
      runReason: "stale_revision",
    },
  ]);
  assert.equal(
    database.prepare("SELECT DISTINCT state FROM admission_batches").pluck().get(),
    "terminal",
  );
});

class LeaseLosingIssueApi extends FakeIssueApi {
  loseLeaseOnNextPost = false;

  constructor(private readonly advance: (ms: number) => void) {
    super();
  }

  override async request(
    method: "GET" | "POST" | "PATCH",
    path: string,
    body?: unknown,
  ): Promise<unknown> {
    if (
      this.loseLeaseOnNextPost &&
      method === "POST" &&
      path === "/repos/acme/grom/issues/7/comments"
    ) {
      this.loseLeaseOnNextPost = false;
      this.posts += 1;
      this.advance(61_000);
      throw new GitHubRestError(503);
    }
    return super.request(method, path, body);
  }
}

test("a base-only change does not cause startup triage recovery to reject issue_comment", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-triage-recovery-base-shift-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  t.mock.timers.enable({ apis: ["Date"], now: 1_757_800_000_000 });
  const api = new LeaseLosingIssueApi((ms) => t.mock.timers.tick(ms));
  api.loseLeaseOnNextPost = true;
  const instanceConfig = {
    version: 1 as const,
    admission: { ...defaultGromConfig.admission, maxModelAttempts: 2 },
  };
  const processor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine: new DispositionTriageEngine("needs_human"),
    knownSecrets: [],
    instanceConfig,
    onError: () => undefined,
  });
  const payload = {
    action: "opened",
    issue: { number: 7 },
    repository: { name: "grom", owner: { login: "acme" } },
  };
  repository.recordDelivery({
    id: "delivery-recovery-base-shift",
    githubDeliveryId: "github-recovery-base-shift",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "opened",
    subjectNumber: 7,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 1,
  });

  await processor.processPending();

  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  const outcome = () =>
    database
      .prepare(
        `SELECT outbox.state, outbox.attempt_count AS attempts, outbox.last_error AS lastError,
          run.state AS runState, run.reason_code AS runReason
        FROM publication_outbox AS outbox JOIN runs AS run ON run.id = outbox.run_id`,
      )
      .all();
  // The attempt outlives its lease and leaves the outcome for startup recovery.
  assert.deepEqual(outcome(), [
    { state: "leased", attempts: 1, lastError: null, runState: "publishing", runReason: null },
  ]);

  // The issue base records the exact revision inspected for provenance and does not determine
  // authority.
  api.baseSha = "d".repeat(40);
  t.mock.timers.tick(61_000);
  await new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine: new DispositionTriageEngine("needs_human"),
    knownSecrets: [],
    instanceConfig,
    onError: () => undefined,
  }).processPending();

  assert.deepEqual(outcome(), [
    { state: "delivered", attempts: 2, lastError: null, runState: "completed", runReason: null },
  ]);
  assert.equal(
    api.comments.some(({ body }) => /grom:issue-analysis:v1/u.test(String(body))),
    true,
  );
});

class PromptRecordingTriageEngine extends FakeTriageEngine {
  readonly prompts = new Map<string, Record<string, unknown>>();

  override async execute(request: EngineRequest): Promise<EngineAdapterResult> {
    this.prompts.set(
      request.workflow,
      JSON.parse(request.prompt.content) as Record<string, unknown>,
    );
    return super.execute(request);
  }
}

// Consent rules in AGENTS.md must not require people to reconfirm approval. Both issue prompts
// carry the conversation policy.
test("Issue analysis and specification prompts carry the human conversation policy", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-issue-conversation-policy-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const repository = await openCoordinatorRepository(join(directory, "grom.sqlite"));
  t.after(() => repository.close());
  const api = new FakeIssueApi();
  const engine = new PromptRecordingTriageEngine();
  const processor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine,
    knownSecrets: [],
    instanceConfig: { version: 1 },
    onError: (error) => {
      throw error;
    },
  });
  const opened = { action: "opened", issue: { number: 7 } };
  repository.recordDelivery({
    id: "delivery-conversation-policy",
    githubDeliveryId: "github-conversation-policy",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "opened",
    subjectNumber: 7,
    payload: opened,
    payloadDigest: digestJson(opened),
    receivedAtMs: 1,
  });
  await processor.processPending();

  assert.equal(engine.calls, 1);
  assert.equal(engine.prompts.get("issue_triage")?.conversation_policy, issueConversationPolicy);
  assert.equal(
    engine.prompts.get("issue_specification")?.conversation_policy,
    issueConversationPolicy,
  );
});

test("disabling triage in .grom/grom.yaml suppresses events and replies while commands receive a receipt", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-triage-disabled-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const api = new FakeIssueApi();
  api.repositoryConfig = "version: 1\ntriage:\n  enabled: false\n";
  const engine = new FakeTriageEngine();
  const errors: unknown[] = [];
  const processor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine,
    knownSecrets: [],
    instanceConfig: { version: 1 },
    onError: (error) => errors.push(error),
  });
  const coordinates = { name: "grom", owner: { login: "acme" } };
  const opened = { action: "opened", issue: { number: 7 }, repository: coordinates };
  repository.recordDelivery({
    id: "delivery-opened",
    githubDeliveryId: "github-delivery-opened",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "opened",
    subjectNumber: 7,
    payload: opened,
    payloadDigest: digestJson(opened),
    receivedAtMs: 1,
  });
  const comment = (id: string, commentId: number, body: string, receivedAtMs: number) => {
    const payload = {
      action: "created",
      issue: { number: 7 },
      comment: { id: commentId, body },
      repository: coordinates,
    };
    repository.recordDelivery(
      {
        id,
        githubDeliveryId: `github-${id}`,
        installationId: "10001",
        repositoryId: "20002",
        eventName: "issue_comment",
        action: "created",
        subjectNumber: 7,
        subjectType: "issue",
        payload,
        payloadDigest: digestJson(payload),
        receivedAtMs,
      },
      {
        id: `route-${id}`,
        deliveryId: id,
        installationId: "10001",
        repositoryId: "20002",
        subjectType: "issue",
        subjectNumber: 7,
        commentId: String(commentId),
        actorId: "9001",
        actorLogin: "maintainer",
        rawCommandDigest: digestJson(body),
        route: "triage",
        createdAtMs: receivedAtMs,
      },
    );
    repository.authorizeCommandRoute({
      deliveryId: id,
      authorization: "allowed",
      permission: "admin",
      authorizedAtMs: receivedAtMs,
    });
  };
  await processor.processPending();
  comment("delivery-reply", 8002, "Clarification: export only.", 2);
  await processor.processPending();
  await processor.waitForIdle();

  assert.deepEqual(errors, []);
  assert.deepEqual([api.comments.length, api.reactions.length], [0, 0]);

  comment("delivery-command", 8003, "/grom triage", 3);
  await processor.processPending();
  await processor.waitForIdle();

  assert.deepEqual(errors, []);
  assert.deepEqual([engine.calls, engine.triageCalls, api.reactions.length], [0, 0, 0]);
  assert.equal(api.comments.length, 1);
  assert.match(String(api.comments[0]?.body), /GROM rejected the command/u);
  assert.match(String(api.comments[0]?.body), /`triage_disabled`/u);
  assert.match(String(api.comments[0]?.body), /`triage\.enabled`/u);
  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  assert.deepEqual(
    database
      .prepare(
        "SELECT id, disposition, reason_code AS reasonCode FROM deliveries ORDER BY received_at_ms",
      )
      .all(),
    [
      { id: "delivery-opened", disposition: "ignored", reasonCode: "triage_disabled" },
      { id: "delivery-reply", disposition: "ignored", reasonCode: "triage_disabled" },
      { id: "delivery-command", disposition: "ignored", reasonCode: "triage_disabled" },
    ],
  );
  assert.equal(database.prepare("SELECT COUNT(*) FROM runs").pluck().get(), 0);
});

test("repository labels paginate past 100 labels into the triage project vocabulary", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-paginated-repo-labels-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const baseApi = new FakeIssueApi();
  baseApi.projectEnabled = true;
  baseApi.appliedMetadataFields = ["labels", "size"];
  const api: GitHubReviewContextApi = {
    requestText: (path, accept, maxBytes) => baseApi.requestText(path, accept, maxBytes),
    requestGraphql: (query) => baseApi.requestGraphql(query),
    async request(method, path, body) {
      if (method === "DELETE" || method === "PUT") throw new Error(`unexpected ${method}`);
      if (method === "GET" && path === "/repos/acme/grom/labels?per_page=100") {
        return Array.from({ length: 100 }, (_, i) => ({
          id: 9000 + i,
          name: `label-${String(i).padStart(3, "0")}`,
        }));
      }
      if (method === "GET" && path === "/repos/acme/grom/labels?per_page=100&page=2") {
        return [
          { id: 9100, name: "label-100" },
          { id: 9101, name: "label-101" },
        ];
      }
      return baseApi.request(method, path, body);
    },
  };
  let capturedPrompt = "";
  class CapturePromptEngine extends DispositionTriageEngine {
    override async execute(request: EngineRequest): Promise<EngineAdapterResult> {
      if (request.workflow === "issue_triage") capturedPrompt = request.prompt.content;
      return super.execute(request);
    }
  }
  const engine = new CapturePromptEngine("needs_human");
  const errors: unknown[] = [];
  const processor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine,
    knownSecrets: [],
    onError: (error) => errors.push(error),
  });
  const payload = { action: "opened", issue: { number: 7 } };
  repository.recordDelivery({
    id: "delivery-paginated-labels",
    githubDeliveryId: "github-paginated-labels",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "opened",
    subjectNumber: 7,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 1,
  });

  await processor.processPending();

  assert.deepEqual(errors, []);
  const parsedPrompt = JSON.parse(capturedPrompt) as {
    readonly project_metadata_vocabulary?: { readonly labels?: readonly string[] };
  };
  const vocabularyLabels = parsedPrompt.project_metadata_vocabulary?.labels ?? [];
  assert.equal(vocabularyLabels.length, 102);
  assert.ok(vocabularyLabels.includes("label-101"));
});

test("Cyrillic issue analysis comments exceeding 64 KiB UTF-8 bytes but within 65,536 chars publish cleanly", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-cyrillic-limit-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const api = new FakeIssueApi();
  const cyrillicSummary = "б".repeat(50_000);
  class CyrillicTriageEngine extends DispositionTriageEngine {
    override async execute(request: EngineRequest): Promise<EngineAdapterResult> {
      const result = await super.execute(request);
      if (request.workflow !== "issue_triage") return result;
      const rawOutput = {
        ...(result.rawOutput as Record<string, unknown>),
        summary: cyrillicSummary,
      };
      return triageResult(this.descriptor, rawOutput);
    }
  }
  const engine = new CyrillicTriageEngine("needs_human");
  const errors: unknown[] = [];
  const processor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine,
    knownSecrets: [],
    onError: (error) => errors.push(error),
  });
  const payload = { action: "opened", issue: { number: 7 } };
  repository.recordDelivery({
    id: "delivery-cyrillic-ok",
    githubDeliveryId: "github-cyrillic-ok",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "opened",
    subjectNumber: 7,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 1,
  });

  await processor.processPending();

  assert.deepEqual(errors, []);
  assert.equal(api.comments.length, 1);
  const publishedBody = String(api.comments[0]?.body);
  assert.ok(Buffer.byteLength(publishedBody) > 64 * 1024);
  assert.ok(publishedBody.length <= 65_536);
});

test("specification overflow preserves full draft before transitioning run to failed", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-spec-overflow-draft-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "grom.sqlite");
  const repository = await openCoordinatorRepository(databasePath);
  t.after(() => repository.close());
  const api = new FakeIssueApi();
  const oversizedText = "x".repeat(66_000);
  class OversizedSpecEngine extends DispositionTriageEngine {
    override async execute(request: EngineRequest): Promise<EngineAdapterResult> {
      const result = await super.execute(request);
      if (request.workflow !== "issue_specification") return result;
      const rawOutput = {
        ...(result.rawOutput as Record<string, unknown>),
        goal: oversizedText,
      };
      return { ...result, responseDigest: digestJson(rawOutput), rawOutput };
    }
  }
  const engine = new OversizedSpecEngine("ready_for_specification");
  const errors: unknown[] = [];
  const processor = new LiveIssueTriageProcessor({
    repository,
    api,
    appSlug: "grom-app",
    engine,
    knownSecrets: [],
    onError: (error) => errors.push(error),
  });
  const payload = { action: "opened", issue: { number: 7 } };
  repository.recordDelivery({
    id: "delivery-spec-overflow",
    githubDeliveryId: "github-spec-overflow",
    installationId: "10001",
    repositoryId: "20002",
    eventName: "issues",
    action: "opened",
    subjectNumber: 7,
    payload,
    payloadDigest: digestJson(payload),
    receivedAtMs: 1,
  });

  await processor.processPending();

  assert.equal(errors.length, 1);
  assert.equal((errors[0] as { code?: string })?.code, "publication_output_too_large");

  const database = new Database(databasePath, { readonly: true });
  t.after(() => database.close());
  const runRow = database
    .prepare("SELECT state, reason_code AS reasonCode FROM runs LIMIT 1")
    .get() as { state: string; reasonCode: string };
  assert.deepEqual(runRow, { state: "failed", reasonCode: "internal_error" });

  const specRow = database
    .prepare("SELECT state, payload_json AS payloadJson FROM issue_specifications LIMIT 1")
    .get() as { state: string; payloadJson: string } | undefined;
  assert.ok(specRow);
  assert.equal(specRow.state, "current");
  assert.equal((JSON.parse(specRow.payloadJson) as { goal: string }).goal, oversizedText);
});
