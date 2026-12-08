import assert from "node:assert/strict";
import test from "node:test";
import type { JsonValue } from "./engines/contract.js";
import { GitHubRestError } from "./github-publication.js";
import {
  addProjectContextToGitHubTriageContext,
  addSourcesAdvisoryToGitHubTriageContext,
  buildGitHubTriageContext,
  GitHubTriageContextError,
  type GitHubTriageApi,
  issueConversationPolicy,
  issueSpecificationPromptContent,
  observeGitHubIssue,
} from "./github-triage-context.js";
import { matchesContextManifestV1 } from "./review-validation.js";

test("issue authority and triage context include labels, assignees and milestone deterministically", async () => {
  const api: GitHubTriageApi = {
    async request(_method, path) {
      if (path === "/repositories/7") {
        return {
          id: 7,
          name: "grom",
          default_branch: "main",
          owner: { login: "acme" },
        };
      }
      if (path === "/repos/acme/grom/issues/3") {
        return {
          number: 3,
          state: "open",
          title: "Add report",
          body: "A report is needed.",
          labels: [{ name: "planning" }, { name: "P1" }],
          assignees: [{ login: "developer" }],
          milestone: { number: 2, title: "Pilot" },
        };
      }
      if (path === "/repos/acme/grom/issues/3/parent") {
        throw new GitHubRestError(404);
      }
      if (
        path === "/repos/acme/grom/issues/3/sub_issues?per_page=100&page=1" ||
        path === "/repos/acme/grom/issues/3/dependencies/blocked_by?per_page=100&page=1" ||
        path === "/repos/acme/grom/issues/3/dependencies/blocking?per_page=100&page=1"
      ) {
        return [];
      }
      if (path === "/repos/acme/grom/branches/main") {
        return { commit: { sha: "a".repeat(40) } };
      }
      if (path === "/repos/acme/grom/issues/3/comments?per_page=100&page=1") {
        return [
          {
            id: 11,
            body: "Human clarification.",
            updated_at: "2026-08-22T00:00:00Z",
            user: { login: "developer" },
          },
          {
            id: 12,
            body: `Previous analysis\n<!-- grom:issue-analysis:v1 installation=5 repository=7 issue=3 revision=sha256:${"d".repeat(64)} -->`,
            updated_at: "2026-08-22T00:01:00Z",
            user: { login: "grom-dev[bot]" },
          },
        ];
      }
      throw new Error(`unexpected request ${path}`);
    },
    async requestText() {
      return JSON.stringify({ tree: [{ path: "README.md" }, { path: "src/index.ts" }] });
    },
  };
  const observed = await observeGitHubIssue(api, {
    installationId: "5",
    repositoryId: "7",
    subjectNumber: 3,
    policyHash: `sha256:${"b".repeat(64)}`,
    configurationHash: `sha256:${"c".repeat(64)}`,
    appSlug: "grom-dev",
  });
  assert.deepEqual(observed.labels, ["P1", "planning"]);
  assert.deepEqual(observed.assignees, ["developer"]);
  assert.deepEqual(observed.milestone, { number: 2, title: "Pilot" });
  assert.equal(observed.comments.length, 1);
  assert.equal(observed.priorGromComments.length, 1);
  assert.deepEqual(observed.publishedRevisionDigests, [`sha256:${"d".repeat(64)}`]);
  const context = await buildGitHubTriageContext({
    api,
    observed,
    runId: "run-1",
    retrievedAtMs: 0,
  });
  assert.equal(matchesContextManifestV1(context.contextManifest), true);
  const prompt = JSON.parse(context.promptContent) as {
    issue: {
      labels: string[];
      assignees: string[];
      milestone: unknown;
      prior_grom_comments: unknown[];
      relationships: unknown;
    };
  };
  assert.deepEqual(prompt.issue.labels, ["P1", "planning"]);
  assert.deepEqual(prompt.issue.assignees, ["developer"]);
  assert.deepEqual(prompt.issue.milestone, { number: 2, title: "Pilot" });
  assert.equal(prompt.issue.prior_grom_comments.length, 1);
  assert.deepEqual(prompt.issue.relationships, {
    parent: null,
    sub_issues: [],
    blocked_by: [],
    blocking: [],
    availability: { sub_issues: true, blocked_by: true, blocking: true },
  });
});

test("issue relationships are deterministic semantic context while empty state stays compatible", async () => {
  let relatedNumber: number | null = null;
  let relatedTitle = "Related issue";
  let relatedState: "open" | "closed" = "open";
  let relatedRepositoryUrl = "https://api.github.com/repos/acme/other";
  let listsAvailable = true;
  const api: GitHubTriageApi = {
    async request(_method, path) {
      if (path === "/repositories/7") {
        return {
          id: 7,
          name: "grom",
          default_branch: "main",
          owner: { login: "acme" },
        };
      }
      if (path === "/repos/acme/grom/issues/3") {
        return {
          number: 3,
          state: "open",
          title: "Add report",
          body: "A report is needed.",
          labels: [],
          assignees: [],
          milestone: null,
        };
      }
      if (path === "/repos/acme/grom/branches/main") {
        return { commit: { sha: "a".repeat(40) } };
      }
      if (path === "/repos/acme/grom/issues/3/comments?per_page=100&page=1") return [];
      if (path === "/repos/acme/grom/issues/3/parent") throw new GitHubRestError(404);
      if (path === "/repos/acme/grom/issues/3/sub_issues?per_page=100&page=1") {
        if (!listsAvailable) throw new GitHubRestError(410);
        return relatedNumber === null
          ? []
          : [
              {
                id: 100 + relatedNumber,
                repository_url: relatedRepositoryUrl,
                number: relatedNumber,
                title: `${relatedTitle} ${String(relatedNumber)}`,
                state: relatedState,
              },
            ];
      }
      if (
        path === "/repos/acme/grom/issues/3/dependencies/blocked_by?per_page=100&page=1" ||
        path === "/repos/acme/grom/issues/3/dependencies/blocking?per_page=100&page=1"
      ) {
        if (!listsAvailable) throw new GitHubRestError(404);
        return [];
      }
      throw new Error(`unexpected request ${path}`);
    },
    async requestText() {
      return "";
    },
  };
  const observe = () =>
    observeGitHubIssue(api, {
      installationId: "5",
      repositoryId: "7",
      subjectNumber: 3,
      policyHash: `sha256:${"b".repeat(64)}`,
      configurationHash: `sha256:${"c".repeat(64)}`,
      appSlug: "grom-dev",
    });
  const empty = await observe();
  relatedNumber = 9;
  const first = await observe();
  const repeated = await observe();
  relatedTitle = "Renamed issue";
  relatedState = "closed";
  const descriptiveChange = await observe();
  relatedNumber = 10;
  const changed = await observe();
  relatedNumber = null;
  const restored = await observe();
  listsAvailable = false;
  const unavailable = await observe();

  assert.notEqual(first.observation.targetRevisionDigest, empty.observation.targetRevisionDigest);
  assert.equal(repeated.observation.targetRevisionDigest, first.observation.targetRevisionDigest);
  assert.equal(
    descriptiveChange.observation.targetRevisionDigest,
    first.observation.targetRevisionDigest,
  );
  assert.notEqual(changed.observation.targetRevisionDigest, first.observation.targetRevisionDigest);
  assert.equal(restored.observation.targetRevisionDigest, empty.observation.targetRevisionDigest);
  assert.notEqual(
    unavailable.observation.targetRevisionDigest,
    empty.observation.targetRevisionDigest,
  );
  const unavailableContext = await buildGitHubTriageContext({
    api,
    observed: unavailable,
    runId: "run-unavailable-relationships",
    retrievedAtMs: 0,
  });
  const unavailablePrompt = JSON.parse(unavailableContext.promptContent) as {
    issue: { relationships: { availability: Record<string, boolean> } };
  };
  assert.deepEqual(unavailablePrompt.issue.relationships.availability, {
    sub_issues: false,
    blocked_by: false,
    blocking: false,
  });
  const context = await buildGitHubTriageContext({
    api,
    observed: first,
    runId: "run-relationships",
    retrievedAtMs: 0,
  });
  const prompt = JSON.parse(context.promptContent) as {
    issue: { relationships: Record<string, unknown> };
  };
  assert.deepEqual(prompt.issue.relationships, {
    parent: null,
    sub_issues: [
      {
        id: "109",
        repository: "acme/other",
        number: 9,
        title: "Related issue 9",
        state: "open",
      },
    ],
    blocked_by: [],
    blocking: [],
    availability: { sub_issues: true, blocked_by: true, blocking: true },
  });

  listsAvailable = true;
  relatedNumber = 9;
  relatedRepositoryUrl = "://invalid";
  await assert.rejects(observe(), GitHubTriageContextError);
});

test("project context adds board state and semantic vocabulary to the triage prompt", () => {
  const context = {
    contextManifest: { sources: [], selection: {}, omissions: [] } as unknown as JsonValue,
    promptContent: JSON.stringify({ instruction: "triage" }),
  };
  const enriched = addProjectContextToGitHubTriageContext(context, {
    projectKey: "service",
    item: { values: { priority: "p1" }, unmapped: { Size: "M" } },
    vocabulary: { labels: ["bug"], fields: { priority: ["p0", "p1", "p2"] } },
  });
  const prompt = JSON.parse(enriched.promptContent) as Record<string, unknown>;
  assert.deepEqual(prompt.project_state, {
    project_key: "service",
    on_board: true,
    values: { priority: "p1" },
    unmapped: { Size: "M" },
  });
  assert.deepEqual(prompt.project_metadata_vocabulary, {
    labels: ["bug"],
    fields: { priority: ["p0", "p1", "p2"] },
  });
  assert.equal(prompt.instruction, "triage");
});

test("issue observation paginates >100 labels and preserves >100 assignees", async () => {
  const page1Labels = Array.from({ length: 100 }, (_, i) => ({
    name: `label-${String(i).padStart(3, "0")}`,
  }));
  const page2Labels = [{ name: "label-100" }, { name: "label-101" }];
  const allAssignees = Array.from({ length: 105 }, (_, i) => ({
    login: `user-${String(i).padStart(3, "0")}`,
  }));
  const api: GitHubTriageApi = {
    async request(_method, path) {
      if (path === "/repositories/7") {
        return { id: 7, name: "grom", default_branch: "main", owner: { login: "acme" } };
      }
      if (path === "/repos/acme/grom/issues/3") {
        return {
          number: 3,
          state: "open",
          title: "Many labels",
          body: "Body",
          labels: page1Labels,
          assignees: allAssignees,
        };
      }
      if (path === "/repos/acme/grom/issues/3/labels?per_page=100&page=1") {
        return page1Labels;
      }
      if (path === "/repos/acme/grom/issues/3/labels?per_page=100&page=2") {
        return page2Labels;
      }
      if (path === "/repos/acme/grom/issues/3/parent") {
        throw new GitHubRestError(404);
      }
      if (
        path === "/repos/acme/grom/issues/3/sub_issues?per_page=100&page=1" ||
        path === "/repos/acme/grom/issues/3/dependencies/blocked_by?per_page=100&page=1" ||
        path === "/repos/acme/grom/issues/3/dependencies/blocking?per_page=100&page=1"
      ) {
        return [];
      }
      if (path === "/repos/acme/grom/branches/main") {
        return { commit: { sha: "a".repeat(40) } };
      }
      throw new Error(`unexpected request ${path}`);
    },
    async requestText() {
      throw new Error("unexpected requestText");
    },
  };

  const observed = await observeGitHubIssue(api, {
    installationId: "5",
    repositoryId: "7",
    subjectNumber: 3,
    policyHash: `sha256:${"b".repeat(64)}`,
    configurationHash: `sha256:${"c".repeat(64)}`,
  });
  assert.equal(observed.labels.length, 102);
  assert.ok(observed.labels.includes("label-101"));
  assert.equal(observed.assignees.length, 105);
  assert.ok(observed.assignees.includes("user-104"));
});

test("issue absent from the board is stated instead of omitted", () => {
  const enriched = addProjectContextToGitHubTriageContext(
    {
      contextManifest: { sources: [], selection: {}, omissions: [] } as unknown as JsonValue,
      promptContent: JSON.stringify({ instruction: "triage" }),
    },
    {
      projectKey: "service",
      item: null,
      vocabulary: { labels: [], fields: {} },
    },
  );
  const prompt = JSON.parse(enriched.promptContent) as Record<string, unknown>;
  assert.deepEqual(prompt.project_state, { project_key: "service", on_board: false });
});

test("source advisory can enrich Issue analysis without repository configuration", () => {
  const enriched = addSourcesAdvisoryToGitHubTriageContext(
    { promptContent: JSON.stringify({ instruction: "triage" }) },
    "- Node: https://nodejs.org/api/",
  );
  const prompt = JSON.parse(enriched.promptContent) as Record<string, unknown>;
  assert.equal(prompt.sources_advisory, "- Node: https://nodejs.org/api/");
  assert.equal(prompt.instruction, "triage");
});

test("issue observation paginates >100 labels and preserves >100 assignees", async () => {
  const page1Labels = Array.from({ length: 100 }, (_, i) => ({
    name: `label-${String(i).padStart(3, "0")}`,
  }));
  const page2Labels = [{ name: "label-100" }, { name: "label-101" }];
  const allAssignees = Array.from({ length: 105 }, (_, i) => ({
    login: `user-${String(i).padStart(3, "0")}`,
  }));
  const api: GitHubTriageApi = {
    async request(_method, path) {
      if (path === "/repositories/7") {
        return { id: 7, name: "grom", default_branch: "main", owner: { login: "acme" } };
      }
      if (path === "/repos/acme/grom/issues/3") {
        return {
          number: 3,
          state: "open",
          title: "Many labels",
          body: "Body",
          labels: page1Labels,
          assignees: allAssignees,
        };
      }
      if (path === "/repos/acme/grom/issues/3/labels?per_page=100&page=1") {
        return page1Labels;
      }
      if (path === "/repos/acme/grom/issues/3/labels?per_page=100&page=2") {
        return page2Labels;
      }
      if (path === "/repos/acme/grom/issues/3/parent") {
        throw new GitHubRestError(404);
      }
      if (
        path === "/repos/acme/grom/issues/3/sub_issues?per_page=100&page=1" ||
        path === "/repos/acme/grom/issues/3/dependencies/blocked_by?per_page=100&page=1" ||
        path === "/repos/acme/grom/issues/3/dependencies/blocking?per_page=100&page=1"
      ) {
        return [];
      }
      if (path === "/repos/acme/grom/branches/main") {
        return { commit: { sha: "a".repeat(40) } };
      }
      throw new Error(`unexpected request ${path}`);
    },
    async requestText() {
      throw new Error("unexpected requestText");
    },
  };

  const observed = await observeGitHubIssue(api, {
    installationId: "5",
    repositoryId: "7",
    subjectNumber: 3,
    policyHash: `sha256:${"b".repeat(64)}`,
    configurationHash: `sha256:${"c".repeat(64)}`,
  });
  assert.equal(observed.labels.length, 102);
  assert.ok(observed.labels.includes("label-101"));
  assert.equal(observed.assignees.length, 105);
  assert.ok(observed.assignees.includes("user-104"));
});

// Issue closure is reversible and gets its own code. A PR number or a subject number mismatch still
// yields stale_target.
test("a closed issue observes issue_closed while a PR number or a number mismatch stay stale_target", async () => {
  let issueState: "open" | "closed" = "closed";
  let issueNumber = 3;
  let hasPullRequestFlag = false;
  const api: GitHubTriageApi = {
    async request(_method, path) {
      if (path === "/repositories/7") {
        return { id: 7, name: "grom", default_branch: "main", owner: { login: "acme" } };
      }
      if (path === "/repos/acme/grom/issues/3") {
        return {
          number: issueNumber,
          state: issueState,
          title: "Add report",
          body: "A report is needed.",
          ...(hasPullRequestFlag ? { pull_request: { url: "https://example.invalid" } } : {}),
        };
      }
      if (path === "/repos/acme/grom/issues/3/parent") {
        throw new GitHubRestError(404);
      }
      if (
        path === "/repos/acme/grom/issues/3/sub_issues?per_page=100&page=1" ||
        path === "/repos/acme/grom/issues/3/dependencies/blocked_by?per_page=100&page=1" ||
        path === "/repos/acme/grom/issues/3/dependencies/blocking?per_page=100&page=1"
      ) {
        return [];
      }
      if (path === "/repos/acme/grom/branches/main") {
        return { commit: { sha: "a".repeat(40) } };
      }
      throw new Error(`unexpected request ${path}`);
    },
    async requestText() {
      throw new Error("unexpected requestText");
    },
  };
  const observe = () =>
    observeGitHubIssue(api, {
      installationId: "5",
      repositoryId: "7",
      subjectNumber: 3,
      policyHash: `sha256:${"b".repeat(64)}`,
      configurationHash: `sha256:${"c".repeat(64)}`,
    });

  await assert.rejects(observe(), (error: unknown) => {
    assert.ok(error instanceof GitHubTriageContextError);
    assert.equal(error.code, "issue_closed");
    return true;
  });

  hasPullRequestFlag = true;
  issueState = "open";
  await assert.rejects(observe(), (error: unknown) => {
    assert.ok(error instanceof GitHubTriageContextError);
    assert.equal(error.code, "stale_target");
    return true;
  });

  hasPullRequestFlag = false;
  issueNumber = 4;
  await assert.rejects(observe(), (error: unknown) => {
    assert.ok(error instanceof GitHubTriageContextError);
    assert.equal(error.code, "stale_target");
    return true;
  });

  issueNumber = 3;
  issueState = "open";
  const observed = await observe();
  assert.equal(observed.title, "Add report");
});

// Repository consent rules apply to the agent. A specification override replaces the assignment
// while preserving the agent's role in the conversation.
test("specification prompt keeps the conversation policy when the repository overrides its instruction", () => {
  const defaults = JSON.parse(
    issueSpecificationPromptContent({ instructionOverride: undefined, sourcesAdvisory: undefined }),
  ) as Record<string, unknown>;
  assert.match(String(defaults.instruction), /issue-specification\.v2/u);
  assert.equal(defaults.conversation_policy, issueConversationPolicy);
  assert.equal(defaults.sources_advisory, null);

  const overridden = JSON.parse(
    issueSpecificationPromptContent({
      instructionOverride: "Specification following team rules.",
      sourcesAdvisory: "- Node: https://nodejs.org/api/",
    }),
  ) as Record<string, unknown>;
  assert.equal(overridden.instruction, "Specification following team rules.");
  assert.equal(overridden.conversation_policy, issueConversationPolicy);
  assert.equal(overridden.sources_advisory, "- Node: https://nodejs.org/api/");
});
