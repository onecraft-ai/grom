import assert from "node:assert/strict";
import test from "node:test";
import {
  GitHubRepositorySnapshot,
  resolveGitHubRepositoryConfig,
  resolveGitHubRepositoryEnvironment,
  resolveRepositoryEnvironment,
} from "./github-repository-snapshot.js";
import type { GitHubRestApi } from "./github-publication.js";
import { GitHubRestError } from "./github-publication.js";

function snapshotApi(files: ReadonlyMap<string, string>, visited?: string[]): GitHubRestApi {
  const shaByPath = new Map(
    [...files.keys()].map((path, index) => [path, (index + 1).toString(16).padStart(40, "0")]),
  );
  return {
    async request(_method, path) {
      visited?.push(path);
      if (path.includes("/git/trees/")) {
        return {
          truncated: false,
          tree: [...files.keys()].map((filePath) => ({
            path: filePath,
            type: "blob",
            mode: "100644",
            sha: shaByPath.get(filePath),
          })),
        };
      }
      const encodedPath = path.split("/contents/")[1]?.split("?", 1)[0] ?? "";
      const filePath = encodedPath.split("/").map(decodeURIComponent).join("/");
      const content = files.get(filePath);
      if (content === undefined) throw new Error(`unexpected path ${path}`);
      return {
        type: "file",
        encoding: "base64",
        content: Buffer.from(content).toString("base64"),
        sha: shaByPath.get(filePath),
      };
    },
  };
}

test("repository environment reads configuration and conventional instructions from the exact base SHA", async () => {
  const baseSha = "a".repeat(40);
  const files = new Map([
    [".grom/grom.yaml", "version: 1\noutput:\n  language: ru\n"],
    ["AGENTS.md", "Review rules are described in docs/RULES.md."],
    ["docs/RULES.md", "No stale publication."],
    [".grom/prompts/review.md", "Focus on invariants."],
    [".grom/sources.md", "# Sources\n\n- https://nodejs.org/docs/latest-v24.x/api/\n"],
    ["package.json", '{"dependencies":{"small":"1.0.0"}}'],
    ["package-lock.json", "x".repeat(70 * 1024)],
    ["src/triage.ts", "export const triage = true;"],
  ]);
  const paths: string[] = [];
  const environment = await resolveGitHubRepositoryEnvironment({
    api: snapshotApi(files, paths),
    owner: "acme",
    name: "grom",
    baseSha,
  });
  assert.equal(environment.config.output.language, "ru");
  assert.deepEqual(
    environment.instructionManifest.entries.map(({ path }) => path),
    ["AGENTS.md"],
  );
  assert.equal(environment.promptOverrides.review, "Focus on invariants.");
  assert.match(environment.sourcesAdvisory ?? "", /nodejs\.org/u);
  assert.deepEqual(
    environment.contextFiles.map(({ path }) => path),
    ["package.json"],
  );
  assert.deepEqual(environment.contextOmissions, [
    {
      subject: "package-lock.json",
      reason: "Skipped because the 64 KiB supplemental repository context budget was exhausted.",
      material: false,
    },
  ]);
  assert.ok(paths.every((path) => path.includes(baseSha) || path.includes(`ref=${baseSha}`)));
});

test("optional source guide rejects symlinks and loads files over 64 KiB cleanly", async () => {
  const baseSha = "a".repeat(40);
  const entry = {
    path: ".grom/sources.md",
    type: "blob" as const,
    sha: "b".repeat(40),
    mode: "120000" as const,
  };
  await assert.rejects(
    resolveRepositoryEnvironment({
      snapshot: {
        baseSha,
        tree: [entry],
        async read() {
          return { blobSha: entry.sha, content: "../outside" };
        },
      },
    }),
    /regular exact-base file/u,
  );
  const largeSources = "x".repeat(64 * 1024 + 512);
  const largePrompt = "p".repeat(64 * 1024 + 512);
  const largeTemplate = "t".repeat(64 * 1024 + 512);
  const largeLockfile = "l".repeat(70 * 1024);
  const environment = await resolveRepositoryEnvironment({
    snapshot: {
      baseSha,
      tree: [
        { ...entry, mode: "100644" as const },
        { path: ".grom/prompts/review.md", type: "blob", sha: "c".repeat(40), mode: "100644" },
        { path: ".grom/templates/review.md", type: "blob", sha: "d".repeat(40), mode: "100644" },
        { path: "package-lock.json", type: "blob", sha: "e".repeat(40), mode: "100644" },
      ],
      async read(path) {
        if (path === ".grom/sources.md") return { blobSha: entry.sha, content: largeSources };
        if (path === ".grom/prompts/review.md") {
          return { blobSha: "c".repeat(40), content: largePrompt };
        }
        if (path === ".grom/templates/review.md") {
          return { blobSha: "d".repeat(40), content: largeTemplate };
        }
        return { blobSha: "e".repeat(40), content: largeLockfile };
      },
    },
    maxContextBytes: "unlimited",
  });
  assert.equal(environment.sourcesAdvisory, largeSources);
  assert.equal(environment.promptOverrides.review, largePrompt);
  assert.equal(environment.templateOverrides.review, largeTemplate);
  assert.deepEqual(
    environment.contextFiles.map(({ path }) => path),
    ["package-lock.json"],
  );
  assert.deepEqual(environment.contextOmissions, []);
});

test("truncated recursive trees are rebuilt from exact subtree SHAs", async () => {
  const baseSha = "a".repeat(40);
  const rootSha = "b".repeat(40);
  const docsSha = "c".repeat(40);
  const nestedSha = "d".repeat(40);
  const packageSha = "e".repeat(40);
  const readmeSha = "f".repeat(40);
  const rulesSha = "1".repeat(40);
  const responses = new Map<string, unknown>([
    [
      `/repos/acme/grom/git/trees/${baseSha}?recursive=1`,
      { sha: rootSha, truncated: true, tree: [] },
    ],
    [
      `/repos/acme/grom/git/trees/${rootSha}`,
      {
        sha: rootSha,
        truncated: false,
        tree: [
          { path: "docs", type: "tree", mode: "040000", sha: docsSha },
          { path: "package.json", type: "blob", mode: "100644", sha: packageSha },
        ],
      },
    ],
    [
      `/repos/acme/grom/git/trees/${docsSha}?recursive=1`,
      { sha: docsSha, truncated: true, tree: [] },
    ],
    [
      `/repos/acme/grom/git/trees/${docsSha}`,
      {
        sha: docsSha,
        truncated: false,
        tree: [
          { path: "nested", type: "tree", mode: "040000", sha: nestedSha },
          { path: "README.md", type: "blob", mode: "100644", sha: readmeSha },
        ],
      },
    ],
    [
      `/repos/acme/grom/git/trees/${nestedSha}?recursive=1`,
      {
        sha: nestedSha,
        truncated: false,
        tree: [{ path: "RULES.md", type: "blob", mode: "100644", sha: rulesSha }],
      },
    ],
  ]);
  const visited: string[] = [];
  const api: GitHubRestApi = {
    async request(method, path) {
      assert.equal(method, "GET");
      visited.push(path);
      const response = responses.get(path);
      if (response === undefined) throw new Error(`unexpected path ${path}`);
      return response;
    },
  };

  const snapshot = await GitHubRepositorySnapshot.create({
    api,
    owner: "acme",
    name: "grom",
    baseSha,
  });

  assert.deepEqual(
    snapshot.tree.map(({ path }) => path),
    ["docs", "docs/nested", "docs/nested/RULES.md", "docs/README.md", "package.json"],
  );
  assert.deepEqual(visited, [...responses.keys()]);
});

test("subtree traversal rejects a response for a different tree SHA", async () => {
  const baseSha = "a".repeat(40);
  const rootSha = "b".repeat(40);
  const api: GitHubRestApi = {
    async request(_method, path) {
      if (path.endsWith(`${baseSha}?recursive=1`)) {
        return { sha: rootSha, truncated: true, tree: [] };
      }
      return { sha: "c".repeat(40), truncated: false, tree: [] };
    },
  };

  await assert.rejects(
    GitHubRepositorySnapshot.create({ api, owner: "acme", name: "grom", baseSha }),
    /repository tree SHA changed/u,
  );
});

test("exact-base workflow switches are read without a tree or a checkout", async () => {
  const baseSha = "a".repeat(40);
  const visited: string[] = [];
  const api = (file: unknown): GitHubRestApi => ({
    async request(_method, path) {
      visited.push(path);
      if (file === undefined) throw new GitHubRestError(404);
      return file;
    },
  });
  const resolve = (file: unknown) =>
    resolveGitHubRepositoryConfig({
      api: api(file),
      owner: "acme",
      name: "grom",
      baseSha,
      instanceConfig: { version: 1 },
    });

  const disabled = await resolve({
    type: "file",
    encoding: "base64",
    content: Buffer.from("version: 1\ntriage:\n  enabled: false\n").toString("base64"),
    sha: "1".repeat(40),
  });
  const absent = await resolve(undefined);
  // As with a tree snapshot, a directory cannot serve as the configuration file.
  const directory = await resolve([{ type: "file", path: ".grom/grom.yaml/nested" }]);

  assert.deepEqual([disabled.review.enabled, disabled.triage.enabled], [true, false]);
  assert.deepEqual([absent.review.enabled, absent.triage.enabled], [true, true]);
  assert.deepEqual([directory.review.enabled, directory.triage.enabled], [true, true]);
  assert.deepEqual(
    visited,
    Array(3).fill(`/repos/acme/grom/contents/.grom/grom.yaml?ref=${baseSha}`),
  );
  await assert.rejects(
    resolveGitHubRepositoryConfig({
      api: {
        async request() {
          throw new GitHubRestError(503);
        },
      },
      owner: "acme",
      name: "grom",
      baseSha,
      instanceConfig: { version: 1 },
    }),
    GitHubRestError,
  );
});
