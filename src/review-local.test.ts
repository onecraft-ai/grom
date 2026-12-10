import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  ftruncateSync,
  openSync,
  closeSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { crc32, deflateSync } from "node:zlib";
import Ajv2020Module from "ajv/dist/2020.js";
import { maxAnalysisWorkspaceBytes } from "./analysis-container.js";
import {
  digestJson,
  type EngineAdapter,
  type EngineAdapterResult,
  type EngineDescriptor,
  EngineExecutionError,
  engineAdapterProtocolVersion,
  type ReviewEngineRequest,
  reviewContractVersion,
  reviewSchemaId,
} from "./engines/contract.js";
import {
  assertClaudeImageRuntime,
  type createLocalReviewAdapter,
  type resolveDigestPinnedImage,
} from "./engines/local-review-engine.js";
import { createLocalSyntheticSnapshot } from "./git-review-source.js";
import {
  fixtureEngineIdentity,
  fixtureEvidenceId,
  fixtureReviewFinding,
  fixtureReviewOutput,
} from "./review-delivery.test-helper.js";
import {
  parseReviewLocalArguments,
  type ReviewLocalDependencies,
  type ReviewLocalOptions,
  runReviewLocal,
} from "./review-local.js";
import { GROM_VERSION } from "./version.js";

// Git snapshots are created under GROM_HOST_STATE_PATH from the process environment, so the whole
// file shares one isolated state root that every test asserts is empty afterwards.
const stateRoot = mkdtempSync(join(tmpdir(), "grom-review-local-state-"));
process.env.GROM_HOST_STATE_PATH = stateRoot;
test.after(() => rmSync(stateRoot, { recursive: true, force: true }));

const validateLocalReview = new Ajv2020Module.default({ allErrors: true, strict: true }).compile(
  JSON.parse(
    readFileSync(new URL("../schemas/local-review.v1.schema.json", import.meta.url), "utf8"),
  ),
);

function assertFailedJsonOutput(
  stdout: string,
  stderr: string,
  expectedCode: string,
  expectedMessage: RegExp,
): Record<string, unknown> {
  assert.doesNotMatch(stderr, /review-local failure-json:/u);
  assert.match(stderr, /review-local failed:/u);
  const parsed = JSON.parse(stdout) as Record<string, unknown>;
  assert.equal(validateLocalReview(parsed), true, JSON.stringify(validateLocalReview.errors));
  assert.equal(parsed.schemaVersion, "local-review.v1");
  assert.equal(parsed.status, "failed");
  assert.equal(parsed.code, expectedCode);
  assert.match(String(parsed.message), expectedMessage);
  assert.equal(stdout.includes(credentialValue), false);
  return parsed;
}
const imageId = `sha256:${"a".repeat(64)}`;
const credentialValue = "sk-review-local-test-credential-0123456789";
const intentReason = "Local CLI review has no GitHub pull request body or linked issue context.";
const omissionReason =
  "Local CLI review ran without GitHub pull request metadata, linked issues, or conversation threads.";

const descriptor: EngineDescriptor = Object.freeze({
  protocolVersion: engineAdapterProtocolVersion,
  ...fixtureEngineIdentity,
  workflows: Object.freeze(["pull_request_review"] as const),
  outputSchemaIds: Object.freeze([reviewSchemaId] as const),
  requiredEnvironmentNames: Object.freeze([]),
  reviewProtocol: "repo_tools_v1",
});

class InProcessReviewAdapter implements EngineAdapter {
  readonly descriptor = descriptor;
  readonly requests: ReviewEngineRequest[] = [];
  readonly #output: (request: ReviewEngineRequest) => unknown;
  readonly #failure: Error | undefined;

  constructor(output: (request: ReviewEngineRequest) => unknown, failure?: Error) {
    this.#output = output;
    this.#failure = failure;
  }

  async execute(request: ReviewEngineRequest): Promise<EngineAdapterResult> {
    this.requests.push(request);
    if (this.#failure !== undefined) throw this.#failure;
    const rawOutput = this.#output(request);
    const toolTrace = [
      {
        ordinal: 0,
        callId: "call-1",
        tool: "repo_read" as const,
        argumentsDigest: digestJson({ path: "src/publisher.ts" }),
        responseDigest: digestJson({ path: "src/publisher.ts" }),
        success: true,
      },
    ];
    return {
      protocolVersion: engineAdapterProtocolVersion,
      workflow: request.workflow,
      outputContractVersion: reviewContractVersion,
      outputSchemaId: reviewSchemaId,
      engine: {
        adapterId: descriptor.adapterId,
        adapterVersion: descriptor.adapterVersion,
        model: descriptor.model,
        credentialMode: descriptor.credentialMode,
        effort: "low",
        quotaVisibility: descriptor.quotaVisibility,
      },
      usage: {
        weightedTokens: 1234,
        toolCalls: toolTrace.length,
        costMicrounits: 0,
        outputTokens: 56,
      },
      responseDigest: digestJson(rawOutput),
      rawOutput,
      evidenceObservations: [
        {
          runId: request.runId,
          headSha: request.headSha,
          evidenceId: fixtureEvidenceId,
          provenanceClass: "repository_observation",
          source: `repo:${request.headSha}:src/publisher.ts`,
          contentDigest: digestJson({ evidence: fixtureEvidenceId }),
          support: "supports",
          retrievedAtMs: 1,
          verifierId: "grom-repository-tool-broker",
          verifierVersion: "1",
        },
      ],
      toolTrace,
      toolTraceDigest: digestJson(toolTrace),
      analysisCondition: "complete",
      providerPromptDigest: request.prompt.digest,
    };
  }
}

const git = (cwd: string, args: readonly string[]): string =>
  execFileSync(
    "git",
    [
      "-c",
      "user.name=GROM Test",
      "-c",
      "user.email=grom-test@example.com",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "core.hooksPath=/dev/null",
      ...args,
    ],
    { cwd, encoding: "utf8" },
  );

function createRepository(): string {
  const repository = mkdtempSync(join(tmpdir(), "grom-review-local-repo-"));
  git(repository, ["init", "-q", "-b", "main"]);
  mkdirSync(join(repository, "src"));
  const lines = Array.from(
    { length: 24 },
    (_unused, index) => `export const line${index + 1} = 1;`,
  );
  writeFileSync(join(repository, "src", "publisher.ts"), `${lines.join("\n")}\n`);
  git(repository, ["add", "."]);
  git(repository, ["commit", "-q", "-m", "base"]);
  lines[11] = "export const line12 = await publishBeforeOutbox();";
  writeFileSync(join(repository, "src", "publisher.ts"), `${lines.join("\n")}\n`);
  git(repository, ["commit", "-q", "-am", "head"]);
  return repository;
}

const repositoryRoot = createRepository();
test.after(() => rmSync(repositoryRoot, { recursive: true, force: true }));

function diffFinding(request: ReviewEngineRequest): Record<string, unknown> {
  return {
    ...fixtureReviewFinding(request, "Publishing before the outbox write loses the row"),
    location: { type: "diff", path: "src/publisher.ts", side: "RIGHT", line: 12 },
  };
}

function cleanOutput(request: ReviewEngineRequest): Record<string, unknown> {
  return { ...fixtureReviewOutput(request, []), conclusion: "CLEAN", risk: "low" };
}

interface Harness {
  readonly adapter: InProcessReviewAdapter;
  readonly stdout: string[];
  readonly stderr: string[];
  readonly stateRoots: string[];
  readonly cleaned: { count: number };
  readonly imageRequests: Parameters<typeof resolveDigestPinnedImage>[0][];
  readonly runtimeChecks: Parameters<typeof assertClaudeImageRuntime>[0][];
  readonly adapterInputs: Parameters<typeof createLocalReviewAdapter>[0][];
  readonly dependencies: ReviewLocalDependencies;
}

function harness(
  adapter: InProcessReviewAdapter,
  environment: Readonly<Record<string, string>> = {},
): Harness {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const stateRoots: string[] = [];
  const cleaned = { count: 0 };
  const imageRequests: Parameters<typeof resolveDigestPinnedImage>[0][] = [];
  const runtimeChecks: Parameters<typeof assertClaudeImageRuntime>[0][] = [];
  const adapterInputs: Parameters<typeof createLocalReviewAdapter>[0][] = [];
  let clock = 1_000;
  return {
    adapter,
    stdout,
    stderr,
    stateRoots,
    cleaned,
    imageRequests,
    runtimeChecks,
    adapterInputs,
    dependencies: {
      environment: {
        GROM_HOST_STATE_PATH: stateRoot,
        OPENAI_API_KEY: credentialValue,
        ...environment,
      },
      cwd: repositoryRoot,
      now: () => {
        clock += 250;
        return clock;
      },
      resolveImage: (input) => {
        imageRequests.push(input);
        return imageId;
      },
      assertImageRuntime: (input) => {
        runtimeChecks.push(input);
      },
      sweepLocalContainers: () => 0,
      createAdapter: async (input) => {
        adapterInputs.push(input);
        stateRoots.push(input.stateRoot);
        return {
          adapter,
          toolCallCounts: () => ({ repo_read: 2, repo_diff: 1, repo_search: 0, repo_shell: 1 }),
          cleanup: () => {
            cleaned.count += 1;
          },
        };
      },
    },
  };
}

async function run(
  h: Harness,
  overrides: Partial<ReviewLocalOptions> = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const options: ReviewLocalOptions = {
    base: "HEAD~1",
    head: "HEAD",
    engine: "codex",
    format: "markdown",
    pull: false,
    repository: { owner: "acme", name: "service" },
    ...overrides,
  };
  return await runWithOptions(h, options);
}

async function runWithOptions(h: Harness, options: ReviewLocalOptions) {
  const code = await runReviewLocal(
    options,
    { stdout: (text) => h.stdout.push(text), stderr: (text) => h.stderr.push(text) },
    h.dependencies,
  );
  return { code, stdout: h.stdout.join(""), stderr: h.stderr.join("") };
}

function assertStateRemoved(h: Harness): void {
  for (const path of h.stateRoots) assert.equal(existsSync(path), false, path);
  for (const parent of ["operator", "snapshots"]) {
    const path = join(stateRoot, parent);
    assert.deepEqual(existsSync(path) ? readdirSync(path) : [], [], parent);
  }
}

test("argument parsing applies defaults and accepts both flag forms in any position", () => {
  assert.deepEqual(parseReviewLocalArguments(["main", "feature"]), {
    base: "main",
    head: "feature",
    format: "markdown",
    pull: false,
    repository: { owner: "local", name: "repository" },
  });
  const expected: ReviewLocalOptions = {
    base: "HEAD~1",
    head: "HEAD",
    repoRoot: "/repo",
    engine: "claude",
    credential: "gateway",
    model: "model-x",
    effort: "low",
    config: "/srv/grom/config/grom.yaml",
    priorReview: "/tmp/previous.json",
    format: "json",
    image: "grom-claude:local",
    computeImage: `repo@sha256:${"b".repeat(64)}`,
    pull: true,
    repository: { owner: "acme", name: "service" },
  };
  const pairs: readonly [string, string][] = [
    ["--repo-root", "/repo"],
    ["--engine", "claude"],
    ["--credential", "gateway"],
    ["--model", "model-x"],
    ["--effort", "low"],
    ["--config", "/srv/grom/config/grom.yaml"],
    ["--prior-review", "/tmp/previous.json"],
    ["--format", "json"],
    ["--image", "grom-claude:local"],
    ["--compute-image", `repo@sha256:${"b".repeat(64)}`],
    ["--repository", "acme/service"],
  ];
  const separate = pairs.flat();
  const joined = pairs.map(([flag, value]) => `${flag}=${value}`);
  for (const argv of [
    ["HEAD~1", "HEAD", ...separate, "--pull"],
    ["HEAD~1", "--head", "HEAD", ...separate, "--pull"],
    ["HEAD~1", "--head=HEAD", ...joined, "--pull"],
    [...joined, "--pull", "HEAD~1", "HEAD"],
    [...separate.slice(0, 6), "HEAD~1", "--pull", ...joined.slice(3), "HEAD"],
  ]) {
    assert.deepEqual(parseReviewLocalArguments(argv), expected, argv.join(" "));
  }
});

test("argument parsing reports help and rejects every usage error class", () => {
  assert.equal(parseReviewLocalArguments(["--help"]), "help");
  assert.equal(parseReviewLocalArguments(["main", "-h"]), "help");
  assert.equal(parseReviewLocalArguments(["--unknown", "x", "--help"]), "help");
  for (const argv of [
    [],
    ["main"],
    ["main", "feature", "extra"],
    ["main", "feature", "--head", "other"],
    ["main", "--staged", "--staged"],
    ["main", "--staged=true"],
    ["main", "--working-tree", "--working-tree"],
    ["main", "--working-tree=true"],
    ["main", "--working-tree", "--include-untracked", "--include-untracked"],
    ["main", "--working-tree", "--include-untracked=true"],
    ["main", ""],
    ["main", "feature", "--unknown", "value"],
    ["main", "feature", "--unknown=value"],
    ["main", "feature", "-x"],
    ["main", "feature", "--model"],
    ["main", "feature", "--prior-review"],
    ["main", "feature", "--model="],
    ["main", "feature", "--model", ""],
    ["main", "feature", "--model", "--pull"],
    ["main", "feature", "--model", "a", "--model", "b"],
    ["main", "feature", "--model=a", "--model", "b"],
    ["main", "feature", "--pull", "--pull"],
    ["main", "feature", "--pull=yes"],
    ["main", "feature", "--engine", "gemini"],
    ["main", "feature", "--credential=token"],
    ["main", "feature", "--effort", "minimal"],
    ["main", "feature", "--format", "yaml"],
    ["main", "feature", "--repository", "acme"],
    ["main", "feature", "--repository", "acme/service/extra"],
    ["main", "feature", "--repository", "/service"],
    ["main", "feature", "--lock-wait", "-1"],
    ["main", "feature", "--lock-wait", "abc"],
    ["main", "feature", "--memory-mb", "128"],
    ["main", "feature", "--memory-mb", "999999999"],
    ["main", "feature", "--cpus", "0"],
    ["main", "feature", "--cpus", "0x2"],
    ["main", "feature", "--cpus", "1e-2"],
    ["main", "feature", "--pids-limit", "0"],
    ["main", "feature", "--language", "fr"],
  ]) {
    assert.equal(parseReviewLocalArguments(argv), null, JSON.stringify(argv));
  }
});

test("staged local review uses a shallow linked worktree's split index without changing the checkout", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "grom-review-local-staged-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const origin = join(root, "origin");
  const repository = join(root, "repository");
  const worktree = join(root, "worktree");
  git(root, ["init", "-q", "-b", "main", origin]);
  writeFileSync(join(origin, "mixed.txt"), "base\n");
  writeFileSync(join(origin, "other.txt"), "tracked\n");
  git(origin, ["add", "."]);
  git(origin, ["commit", "-q", "-m", "initial"]);
  git(origin, ["commit", "-q", "--allow-empty", "-m", "base"]);
  git(root, ["clone", "-q", "--depth=1", `file://${origin}`, repository]);
  git(repository, ["worktree", "add", "-qb", "feature", worktree]);
  const parentSha = git(worktree, ["rev-parse", "HEAD"]).trim();
  const headRef = git(worktree, ["symbolic-ref", "HEAD"]);
  const refs = git(worktree, ["show-ref"]);
  writeFileSync(join(worktree, "mixed.txt"), "staged edit\n");
  writeFileSync(join(worktree, "added.txt"), "staged new file\n");
  git(worktree, ["add", "mixed.txt", "added.txt"]);
  git(worktree, ["update-index", "--split-index"]);
  const indexPath = git(worktree, [
    "rev-parse",
    "--path-format=absolute",
    "--git-path",
    "index",
  ]).trim();
  const indexBefore = readFileSync(indexPath);
  const workingFiles = {
    "mixed.txt": "staged edit\nunstaged edit in same file\n",
    "other.txt": "unstaged edit in other file\n",
    "added.txt": "unstaged replacement of staged addition\n",
    "untracked.txt": "untracked file\n",
  };
  for (const [path, content] of Object.entries(workingFiles)) {
    writeFileSync(join(worktree, path), content);
  }
  const sourceObjects = git(repository, ["count-objects", "-v"]);
  const seen: { headSha: string; treeSha: string }[] = [];
  for (const format of ["markdown", "json"]) {
    const h = harness(
      new InProcessReviewAdapter((request) => {
        const { path, controllerRepositoryPath, reviewArtifacts } = request.snapshot;
        assert.ok(controllerRepositoryPath && reviewArtifacts);
        assert.equal(readFileSync(join(path, "mixed.txt"), "utf8"), "staged edit\n");
        assert.equal(readFileSync(join(path, "added.txt"), "utf8"), "staged new file\n");
        assert.equal(readFileSync(join(path, "other.txt"), "utf8"), "tracked\n");
        assert.equal(existsSync(join(path, "untracked.txt")), false);
        assert.equal(
          git(controllerRepositoryPath, ["rev-parse", `${request.headSha}^1`]).trim(),
          parentSha,
        );
        const treeSha = git(controllerRepositoryPath, [
          "rev-parse",
          `${request.headSha}^{tree}`,
        ]).trim();
        seen.push({ headSha: request.headSha, treeSha });
        assert.deepEqual(
          reviewArtifacts.inventory.map(({ path }) => path),
          ["added.txt", "mixed.txt"],
        );
        const diff = readFileSync(reviewArtifacts.path, "utf8");
        assert.match(diff, /^\+staged edit$/mu);
        assert.match(diff, /^\+staged new file$/mu);
        assert.doesNotMatch(diff, /unstaged|untracked|other\.txt/u);
        return {
          ...cleanOutput(request),
          overview: {
            purpose: "Review the staged edits.",
            changes: [],
            files: [{ path: "mixed.txt", role: "A file with staged and unstaged edits." }],
          },
          coverage: {
            status: "complete",
            context_manifest_digest: request.contextManifestDigest,
            inventory_digest: reviewArtifacts.inventoryDigest,
            reviewed: { count: 2, digest: digestJson(["added.txt", "mixed.txt"]) },
            omitted: { count: 0, digest: digestJson([]) },
          },
        };
      }),
    );
    const options = parseReviewLocalArguments([
      "HEAD",
      "--staged",
      "--repo-root",
      worktree,
      "--format",
      format,
    ]);
    assert.ok(options && options !== "help");
    const result = await runWithOptions(h, options);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(h.adapter.requests.length, 1);
    if (format === "json") {
      const doc = JSON.parse(result.stdout) as Record<string, unknown>;
      const schema = JSON.parse(
        readFileSync(new URL("../schemas/local-review.v1.schema.json", import.meta.url), "utf8"),
      );
      const validate = new Ajv2020Module.default({ allErrors: true, strict: true }).compile(schema);
      assert.equal(validate(doc), true, JSON.stringify(validate.errors));
      assert.equal(doc.headKind, "staged");
      assert.deepEqual(doc.syntheticSnapshot, { parentSha, treeSha: seen[0]?.treeSha });
      assert.equal(doc.headSha, seen[0]?.headSha);
      assert.equal(doc.mergeBaseSha, parentSha);
      assert.equal(typeof doc.markdown, "string");
      assert.match(doc.markdown as string, /synthetic snapshot of the staged Git index/u);
    } else {
      assert.match(result.stdout, /synthetic snapshot of the staged Git index/u);
    }
    assertStateRemoved(h);
    assert.equal(git(worktree, ["rev-parse", "HEAD"]).trim(), parentSha);
    assert.equal(git(worktree, ["symbolic-ref", "HEAD"]), headRef);
    assert.equal(git(worktree, ["show-ref"]), refs);
    assert.deepEqual(readFileSync(indexPath), indexBefore);
    assert.equal(git(repository, ["count-objects", "-v"]), sourceObjects);
    for (const [path, content] of Object.entries(workingFiles)) {
      assert.equal(readFileSync(join(worktree, path), "utf8"), content);
    }
  }
  assert.deepEqual(seen[0], seen[1]);
});

test("--staged rejects both the explicit and positional head before setup", async () => {
  for (const args of [["--head", "HEAD"], ["HEAD"]]) {
    const h = harness(new InProcessReviewAdapter(cleanOutput));
    const options = parseReviewLocalArguments(["HEAD", "--staged", ...args, "--format=json"]);
    assert.ok(options && options !== "help");
    const result = await runWithOptions(h, options);
    assert.equal(result.code, 1);
    assertFailedJsonOutput(
      result.stdout,
      result.stderr,
      "local_review_failed",
      /--staged is mutually exclusive with --head/u,
    );
    assert.match(result.stderr, /review-local failed: --staged is mutually exclusive with --head/u);
    assert.equal(h.imageRequests.length, 0);
    assertStateRemoved(h);
  }
});

test("--staged rejects an empty index diff even when the base differs from HEAD", async () => {
  const h = harness(new InProcessReviewAdapter(cleanOutput));
  const options = parseReviewLocalArguments(["HEAD~1", "--staged", "--format=json"]);
  assert.ok(options && options !== "help");
  const result = await runWithOptions(h, options);
  assert.equal(result.code, 1);
  assertFailedJsonOutput(
    result.stdout,
    result.stderr,
    "local_review_failed",
    /--staged found no staged changes relative to HEAD/u,
  );
  assert.match(
    result.stderr,
    /review-local failed: --staged found no staged changes relative to HEAD/u,
  );
  assert.equal(h.imageRequests.length, 0);
  assertStateRemoved(h);
});

test("working-tree snapshots include tracked on-disk changes and opt in to non-ignored untracked files", async (t) => {
  const repository = createRepository();
  t.after(() => rmSync(repository, { recursive: true, force: true }));
  const parentDirectory = mkdtempSync(join(tmpdir(), "grom-working-tree-"));
  t.after(() => rmSync(parentDirectory, { recursive: true, force: true }));
  const worktree = join(parentDirectory, "checkout");
  git(repository, ["worktree", "add", "-qb", "feature", worktree]);
  const files = {
    "modified.txt": "original\n",
    "deleted.txt": "to be removed\n",
    "reverted.txt": "original\n",
    "assumed.txt": "original\n",
    ".gitignore": "*.ignored\n",
  };
  for (const [path, content] of Object.entries(files)) writeFileSync(join(worktree, path), content);
  git(worktree, ["add", "."]);
  git(worktree, ["commit", "-qm", "Add tracked files"]);
  const excludePath = git(worktree, [
    "rev-parse",
    "--path-format=absolute",
    "--git-path",
    "info/exclude",
  ]).trim();
  writeFileSync(excludePath, "*.local\n");
  writeFileSync(join(worktree, "modified.txt"), "staged edit\n");
  writeFileSync(join(worktree, "added.txt"), "staged addition\n");
  writeFileSync(join(worktree, "reverted.txt"), "staged edit to be reverted\n");
  git(worktree, ["add", "modified.txt", "added.txt", "reverted.txt"]);
  git(worktree, ["update-index", "--assume-unchanged", "assumed.txt"]);
  git(worktree, ["update-index", "--split-index"]);
  const workingFiles = {
    "modified.txt": "working edit\n",
    "added.txt": "working version of staged addition\n",
    "reverted.txt": files["reverted.txt"],
    "assumed.txt": "working edit despite assume-unchanged\n",
    "-untracked file.txt": "untracked\n",
    "untracked.ignored": "ignored by .gitignore\n",
    "untracked.local": "ignored by info/exclude\n",
  };
  for (const [path, content] of Object.entries(workingFiles)) {
    writeFileSync(join(worktree, path), content);
  }
  rmSync(join(worktree, "deleted.txt"));
  const parentSha = git(worktree, ["rev-parse", "HEAD"]).trim();
  const headRef = git(worktree, ["symbolic-ref", "HEAD"]);
  const refs = git(worktree, ["show-ref"]);
  const sourceObjects = git(repository, ["count-objects", "-v"]);
  const indexPath = git(worktree, [
    "rev-parse",
    "--path-format=absolute",
    "--git-path",
    "index",
  ]).trim();
  const index = readFileSync(indexPath);
  const seen: string[] = [];
  for (const [includeUntracked, format] of [
    [false, "json"],
    [true, "json"],
    [true, "markdown"],
  ] as const) {
    const expectedPaths = [
      ...(includeUntracked ? ["-untracked file.txt"] : []),
      "added.txt",
      "assumed.txt",
      "deleted.txt",
      "modified.txt",
    ];
    let treeSha: string | undefined;
    const h = harness(
      new InProcessReviewAdapter((request) => {
        const { path, controllerRepositoryPath, reviewArtifacts } = request.snapshot;
        assert.ok(controllerRepositoryPath && reviewArtifacts);
        for (const name of ["deleted.txt", "untracked.ignored", "untracked.local"]) {
          assert.equal(existsSync(join(path, name)), false, name);
        }
        for (const name of ["modified.txt", "added.txt", "reverted.txt", "assumed.txt"] as const) {
          assert.equal(readFileSync(join(path, name), "utf8"), workingFiles[name]);
        }
        assert.equal(existsSync(join(path, "-untracked file.txt")), includeUntracked);
        if (includeUntracked) {
          assert.equal(readFileSync(join(path, "-untracked file.txt"), "utf8"), "untracked\n");
        }
        treeSha = git(controllerRepositoryPath, ["rev-parse", `${request.headSha}^{tree}`]).trim();
        assert.equal(
          git(controllerRepositoryPath, ["rev-parse", `${request.headSha}^1`]).trim(),
          parentSha,
        );
        assert.deepEqual(
          reviewArtifacts.inventory.map(({ path }) => path),
          expectedPaths,
        );
        const diff = readFileSync(reviewArtifacts.path, "utf8");
        assert.match(diff, /^\+working edit$/mu);
        assert.match(diff, /^-to be removed$/mu);
        assert.doesNotMatch(diff, /^\+staged (edit|addition)$|untracked\.(ignored|local)/mu);
        return {
          ...cleanOutput(request),
          overview: {
            purpose: "Review the working tree.",
            changes: [],
            files: [{ path: "modified.txt", role: "A modified tracked file." }],
          },
          coverage: {
            status: "complete",
            context_manifest_digest: request.contextManifestDigest,
            inventory_digest: reviewArtifacts.inventoryDigest,
            reviewed: { count: expectedPaths.length, digest: digestJson(expectedPaths) },
            omitted: { count: 0, digest: digestJson([]) },
          },
        };
      }),
    );
    const options = parseReviewLocalArguments([
      "HEAD",
      "--working-tree",
      "--repo-root",
      worktree,
      `--format=${format}`,
      ...(includeUntracked ? ["--include-untracked"] : []),
    ]);
    assert.ok(options && options !== "help");
    const result = await runWithOptions(h, options);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(h.adapter.requests.length, 1);
    const request = h.adapter.requests[0];
    assert.ok(request);
    if (format === "json") {
      const doc = JSON.parse(result.stdout);
      assert.equal(doc.headKind, "working_tree");
      assert.deepEqual(doc.syntheticSnapshot, { parentSha, treeSha });
      assert.equal(doc.headSha, request.headSha);
      assert.equal(doc.mergeBaseSha, parentSha);
      assert.match(doc.markdown, /synthetic snapshot of the working tree/u);
    } else {
      assert.match(result.stdout, /synthetic snapshot of the working tree/u);
    }
    seen.push(request.headSha);
    assertStateRemoved(h);
    assert.equal(git(worktree, ["rev-parse", "HEAD"]).trim(), parentSha);
    assert.equal(git(worktree, ["symbolic-ref", "HEAD"]), headRef);
    assert.equal(git(worktree, ["show-ref"]), refs);
    assert.equal(git(repository, ["count-objects", "-v"]), sourceObjects);
    assert.deepEqual(readFileSync(indexPath), index);
    assert.equal(existsSync(join(worktree, "deleted.txt")), false);
    for (const [path, content] of Object.entries(workingFiles)) {
      assert.equal(readFileSync(join(worktree, path), "utf8"), content);
    }
  }
  assert.notEqual(seen[0], seen[1]);
  assert.equal(seen[1], seen[2]);
});

test("working-tree snapshots detect racy edits with the same mtime and size", async (t) => {
  const repository = createRepository();
  t.after(() => rmSync(repository, { recursive: true, force: true }));
  git(repository, ["config", "core.trustctime", "false"]);
  const file = join(repository, "racy.txt");
  const timestamp = new Date("2020-01-01T00:00:00Z");
  writeFileSync(file, "old\n");
  utimesSync(file, timestamp, timestamp);
  git(repository, ["add", "racy.txt"]);
  git(repository, ["commit", "-qm", "Add file with cached stat data"]);
  // Repeat with a rewritten split index and another entry whose assume-unchanged bit is cleared.
  for (const splitIndex of [false, true]) {
    if (splitIndex) {
      git(repository, ["update-index", "--assume-unchanged", "src/publisher.ts"]);
      git(repository, ["update-index", "--split-index"]);
    }
    const index = join(repository, ".git", "index");
    utimesSync(index, timestamp, timestamp);
    writeFileSync(file, "new\n");
    utimesSync(file, timestamp, timestamp);
    assert.equal(git(repository, ["ls-files", "--modified", "-z"]), "racy.txt\0");

    const snapshot = await createLocalSyntheticSnapshot({
      repositoryPath: repository,
      parentSha: git(repository, ["rev-parse", "HEAD"]).trim(),
      workingTree: { includeUntracked: false },
      signal: t.signal,
    });
    t.after(() => snapshot?.dispose());
    assert.ok(snapshot);
    assert.equal(
      git(repository, [
        `--git-dir=${snapshot.repositoryPath}`,
        "show",
        `${snapshot.headSha}:racy.txt`,
      ]),
      "new\n",
    );
    snapshot.dispose();
    writeFileSync(file, "old\n");
    utimesSync(file, timestamp, timestamp);
  }
});

test("working-tree snapshots capture tracked relative symlinks inside the checkout", async (t) => {
  const repository = createRepository();
  t.after(() => rmSync(repository, { recursive: true, force: true }));
  const linkPath = "src/link";
  writeFileSync(join(repository, "target.txt"), "target\n");
  symlinkSync("publisher.ts", join(repository, linkPath));
  git(repository, ["add", linkPath, "target.txt"]);
  git(repository, ["commit", "-qm", "Add a relative symlink"]);
  rmSync(join(repository, linkPath));
  symlinkSync("../target.txt", join(repository, linkPath));

  const snapshot = await createLocalSyntheticSnapshot({
    repositoryPath: repository,
    parentSha: git(repository, ["rev-parse", "HEAD"]).trim(),
    workingTree: { includeUntracked: false },
    signal: t.signal,
  });
  t.after(() => snapshot?.dispose());
  assert.ok(snapshot);
  const snapshotGitDir = `--git-dir=${snapshot.repositoryPath}`;
  assert.match(
    git(repository, [snapshotGitDir, "ls-tree", snapshot.headSha, linkPath]),
    /^120000 /u,
  );
  assert.equal(
    git(repository, [snapshotGitDir, "show", `${snapshot.headSha}:${linkPath}`]),
    "../target.txt",
  );
});

test("working-tree flag conflicts fail before setup", async () => {
  for (const [args, message] of [
    [["--working-tree", "--staged"], /--working-tree is mutually exclusive/u],
    [["--working-tree", "--head", "HEAD"], /--working-tree is mutually exclusive/u],
    [["--working-tree", "HEAD"], /--working-tree is mutually exclusive/u],
    [["--include-untracked", "HEAD"], /--include-untracked requires --working-tree/u],
    [["--include-untracked", "--staged"], /--include-untracked requires --working-tree/u],
    [["--include-untracked"], /--include-untracked requires --working-tree/u],
  ] as const) {
    const options = parseReviewLocalArguments(["HEAD", ...args, "--format=json"]);
    assert.ok(options && options !== "help");
    const h = harness(new InProcessReviewAdapter(cleanOutput));
    const result = await runWithOptions(h, options);
    assert.equal(result.code, 1);
    assertFailedJsonOutput(result.stdout, result.stderr, "local_review_failed", message);
    assert.match(result.stderr, message);
    assert.equal(h.imageRequests.length, 0);
    assertStateRemoved(h);
  }
});

test("working-tree mode compares against HEAD even with a different review base and ignored files", async (t) => {
  const repository = createRepository();
  t.after(() => rmSync(repository, { recursive: true, force: true }));
  const tracked = join(repository, "src", "publisher.ts");
  const headContent = readFileSync(tracked);
  writeFileSync(tracked, "staged change\n");
  git(repository, ["add", "src/publisher.ts"]);
  writeFileSync(tracked, headContent);
  writeFileSync(join(repository, ".git", "info", "exclude"), "ignored.txt\n");
  writeFileSync(join(repository, "ignored.txt"), "ignored\n");
  for (const includeUntracked of [false, true]) {
    if (!includeUntracked) writeFileSync(join(repository, "untracked.txt"), "untracked\n");
    else rmSync(join(repository, "untracked.txt"));
    const h = harness(new InProcessReviewAdapter(cleanOutput));
    const options = parseReviewLocalArguments([
      "HEAD~1",
      "--working-tree",
      "--repo-root",
      repository,
      "--format=json",
      ...(includeUntracked ? ["--include-untracked"] : []),
    ]);
    assert.ok(options && options !== "help");
    const result = await runWithOptions(h, options);
    assert.equal(result.code, 1);
    assertFailedJsonOutput(
      result.stdout,
      result.stderr,
      "local_review_failed",
      /--working-tree found no working-tree changes relative to HEAD/u,
    );
    assert.match(result.stderr, /--working-tree found no working-tree changes relative to HEAD/u);
    assert.equal(h.imageRequests.length, 0);
    assertStateRemoved(h);
  }
});

test("including untracked files can supply the only difference from HEAD", async (t) => {
  const repository = createRepository();
  t.after(() => rmSync(repository, { recursive: true, force: true }));
  writeFileSync(join(repository, "new.txt"), "new content\n");
  const h = harness(
    new InProcessReviewAdapter((request) => {
      const { path, reviewArtifacts } = request.snapshot;
      assert.equal(readFileSync(join(path, "new.txt"), "utf8"), "new content\n");
      assert.deepEqual(
        reviewArtifacts.inventory.map(({ path }) => path),
        ["new.txt"],
      );
      return {
        ...cleanOutput(request),
        overview: {
          purpose: "Review the new file.",
          changes: [],
          files: [{ path: "new.txt", role: "A new file." }],
        },
        coverage: {
          status: "complete",
          context_manifest_digest: request.contextManifestDigest,
          inventory_digest: reviewArtifacts.inventoryDigest,
          reviewed: { count: 1, digest: digestJson(["new.txt"]) },
          omitted: { count: 0, digest: digestJson([]) },
        },
      };
    }),
  );
  const options = parseReviewLocalArguments([
    "HEAD",
    "--working-tree",
    "--include-untracked",
    "--repo-root",
    repository,
  ]);
  assert.ok(options && options !== "help");
  const result = await runWithOptions(h, options);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(h.adapter.requests.length, 1);
  assertStateRemoved(h);
});

test("working-tree snapshots reject unsafe entries, known credentials and oversized files", async (t) => {
  for (const [kind, message] of [
    ["symlink", /unsupported entry|broken symlink/u],
    ["secret", /contains controller credential material/u],
    ["oversize", /exceeds the review workspace capacity/u],
  ] as const) {
    for (const tracked of [false, true]) {
      const repository = createRepository();
      t.after(() => rmSync(repository, { recursive: true, force: true }));
      const path = join(repository, tracked ? "src/publisher.ts" : "untracked.txt");
      if (kind === "symlink") {
        rmSync(path, { force: true });
        symlinkSync("/outside-checkout", path);
      } else {
        writeFileSync(path, kind === "secret" ? credentialValue : "");
        if (kind === "oversize") truncateSync(path, maxAnalysisWorkspaceBytes + 1);
      }
      const h = harness(new InProcessReviewAdapter(cleanOutput));
      const options = parseReviewLocalArguments([
        "HEAD",
        "--working-tree",
        "--repo-root",
        repository,
        "--format=json",
        ...(tracked ? [] : ["--include-untracked"]),
      ]);
      assert.ok(options && options !== "help");
      const result = await runWithOptions(h, options);
      assert.equal(result.code, 1);
      assertFailedJsonOutput(result.stdout, result.stderr, "workspace_content_rejected", message);
      assert.match(result.stderr, message);
      assert.equal(result.stderr.includes(credentialValue), false);
      assert.equal(h.adapter.requests.length, 0);
      assertStateRemoved(h);
    }
  }
});

test("a local review prints Markdown with the plan body and the local run footer", async () => {
  const h = harness(
    new InProcessReviewAdapter((request) => fixtureReviewOutput(request, [diffFinding(request)])),
  );
  const result = await run(h, { effort: "low" });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(h.adapter.requests.length, 1);
  assert.match(result.stdout, /\n## Inline findings\n\n### `src\/publisher\.ts:12` \(RIGHT\)\n/u);
  assert.match(result.stdout, /\n---\n\n## Local run\n\n- Verdict: CHANGES_REQUIRED\n/u);
  assert.match(result.stdout, /\n- Reasons: /u);
  assert.match(
    result.stdout,
    /\n- Revision: [0-9a-f]{40}\.\.[0-9a-f]{40} \(merge base [0-9a-f]{40}\)\n/u,
  );
  assert.equal(h.adapterInputs[0]?.effort, "low");
  assert.match(result.stdout, /\n- Engine: codex, deterministic-fixture, low, none\n/u);
  assert.match(
    result.stdout,
    new RegExp(`\\n- Images: provider ${imageId}, compute ${imageId}\\n`, "u"),
  );
  assert.match(result.stdout, /\n- Tool calls: 4 \(repo_read 2, repo_diff 1, repo_shell 1\)\n/u);
  assert.match(result.stdout, /\n- Duration: (?:\d+m )?\d+s \(\d+ ms\)\n/u);
  assert.match(result.stdout, /\n- Tokens: weighted 1234, output 56\n/u);
  assert.match(result.stdout, /\n- Cost: unmeasured \(per-token provider billing\)\n/u);
  assert.ok(result.stdout.includes(intentReason));
  assert.ok(result.stdout.includes(`github_pull_request_context (${omissionReason})`));
  assert.doesNotMatch(result.stdout, /- Passes:/u);
  assert.doesNotMatch(result.stdout, /review-local:|https:\/\/github\.com/u);
  assert.match(result.stderr, /^review-local: /mu);
  assert.equal(h.cleaned.count, 1);
  assertStateRemoved(h);
});

test("JSON output is one document with every frozen key and no published confidence", async () => {
  const h = harness(
    new InProcessReviewAdapter((request) => fixtureReviewOutput(request, [diffFinding(request)])),
  );
  const result = await run(h, { format: "json" });
  assert.equal(result.code, 0, result.stderr);
  const document = JSON.parse(result.stdout) as Record<string, unknown>;
  assert.equal(validateLocalReview(document), true, JSON.stringify(validateLocalReview.errors));
  assert.deepEqual(Object.keys(document), [
    "schemaVersion",
    "round",
    "headKind",
    "verdict",
    "reasonCodes",
    "repository",
    "baseSha",
    "headSha",
    "mergeBaseSha",
    "policyHash",
    "configurationHash",
    "engine",
    "usage",
    "toolCalls",
    "durationMs",
    "passes",
    "context",
    "findings",
    "suppressedFindings",
    "carriedPriorFindings",
    "delta",
    "inlineComments",
    "markdown",
    "diagnostics",
  ]);
  assert.equal(document.schemaVersion, "local-review.v1");
  assert.equal(document.round, 1);
  assert.equal(document.headKind, "commit");
  const validFixture = JSON.parse(
    readFileSync(new URL("../fixtures/local-review/valid/minimal.json", import.meta.url), "utf8"),
  );
  const invalidFixture = JSON.parse(
    readFileSync(
      new URL("../fixtures/local-review/invalid/bad-schema.json", import.meta.url),
      "utf8",
    ),
  );
  assert.equal(validateLocalReview(validFixture), true, JSON.stringify(validateLocalReview.errors));
  assert.equal(validateLocalReview(invalidFixture), false);
  const workingTreeFixture = JSON.parse(
    readFileSync(
      new URL("../fixtures/local-review/valid/working-tree.json", import.meta.url),
      "utf8",
    ),
  );
  for (const headKind of ["staged", "working_tree"]) {
    assert.equal(validateLocalReview({ ...workingTreeFixture, headKind }), true);
  }
  assert.equal(validateLocalReview({ ...workingTreeFixture, headKind: "commit" }), false);
  assert.equal(validateLocalReview({ ...validFixture, headKind: "staged" }), false);
  const missingSnapshot = JSON.parse(
    readFileSync(
      new URL(
        "../fixtures/local-review/invalid/working-tree-without-snapshot.json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  assert.equal(validateLocalReview(missingSnapshot), false);
  const request = h.adapter.requests[0];
  assert.ok(request !== undefined);
  assert.equal(document.verdict, "CHANGES_REQUIRED");
  assert.equal(document.repository, "acme/service");
  assert.equal(document.headSha, request.headSha);
  assert.equal(document.mergeBaseSha, request.mergeBaseSha);
  assert.deepEqual(document.engine, {
    provider: "codex",
    adapterId: "fixture",
    model: "deterministic-fixture",
    effort: "low",
    credentialMode: "none",
    providerImage: imageId,
    computeImage: imageId,
  });
  // The adapter reports costMicrounits 0; an unmeasured cost must not read as a free run.
  assert.deepEqual(document.usage, {
    weightedTokens: 1234,
    toolCalls: 1,
    outputTokens: 56,
    costMicrounits: null,
    costMeasured: false,
  });
  assert.deepEqual(document.toolCalls, {
    total: 4,
    byTool: { repo_read: 2, repo_diff: 1, repo_shell: 1 },
  });
  assert.ok(typeof document.durationMs === "number" && document.durationMs > 0);
  assert.deepEqual(document.passes, { configured: 1, executed: 1 });
  const context = document.context as {
    intent: unknown;
    omissions: readonly { subject: string }[];
  };
  assert.deepEqual(context.intent, { status: "missing", reason: intentReason });
  assert.deepEqual(
    context.omissions.filter(({ subject }) => subject === "github_pull_request_context"),
    [{ subject: "github_pull_request_context", reason: omissionReason, material: false }],
  );
  const findings = document.findings as readonly Record<string, unknown>[];
  assert.equal(findings.length, 1);
  assert.equal(findings[0]?.title, "Publishing before the outbox write loses the row");
  assert.equal(JSON.stringify(document.findings).includes("confidence"), false);
  assert.deepEqual(document.suppressedFindings, []);
  const inline = document.inlineComments as readonly Record<string, unknown>[];
  assert.deepEqual(
    inline.map(({ path, line, side }) => ({ path, line, side })),
    [{ path: "src/publisher.ts", line: 12, side: "RIGHT" }],
  );
  assert.ok(String(document.markdown).includes("## Local run"));
  assert.equal(result.stdout.includes("review-local:"), false);
  assertStateRemoved(h);
});

test("the engine request carries honest local context without a fabricated pull request", async () => {
  const h = harness(new InProcessReviewAdapter(cleanOutput));
  const result = await run(h);
  assert.equal(result.code, 0, result.stderr);
  const request = h.adapter.requests[0];
  assert.ok(request !== undefined);
  const manifest = request.contextManifest as {
    target: { number: number; title: string; body: string };
    intent: unknown;
    omissions: readonly { subject: string; reason: string; material: boolean }[];
    sources: readonly { provenance: { provider: string } }[];
  };
  assert.equal(manifest.target.number, 1);
  assert.equal(manifest.target.title, `Local review of ${request.headSha}`);
  assert.equal(manifest.target.body, "");
  assert.deepEqual(manifest.intent, { status: "missing", reason: intentReason });
  assert.ok(
    manifest.omissions.some(
      ({ subject, reason, material }) =>
        subject === "github_pull_request_context" && reason === omissionReason && !material,
    ),
  );
  assert.equal(
    manifest.sources.some(({ provenance }) => provenance.provider === "github"),
    false,
  );
  const serialized = JSON.stringify(request);
  assert.equal(serialized.includes("Local semantic review."), false);
  assert.equal(request.prompt.content.includes("Local semantic review."), false);
  assert.equal(request.outputLanguage, "en");
  assert.equal(request.budgets.maxCostMicrounits, 0);
  assert.match(result.stdout, /- Verdict: CLEAN\n/u);
  assertStateRemoved(h);
});

test("an unresolvable revision fails before any engine work and leaves stdout empty", async () => {
  const h = harness(new InProcessReviewAdapter(cleanOutput));
  const result = await run(h, { base: "does-not-exist" });
  assert.equal(result.code, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /review-local failed: revision "does-not-exist" does not resolve/u);
  assert.equal(h.adapter.requests.length, 0);
  assertStateRemoved(h);
});

test("an engine failure ends the run with its failure code and still cleans up", async () => {
  const h = harness(
    new InProcessReviewAdapter(
      cleanOutput,
      new EngineExecutionError("provider is unreachable", "provider_unavailable"),
    ),
  );
  const result = await run(h);
  assert.equal(result.code, 1);
  assert.equal(result.stdout, "");
  assert.match(
    result.stderr,
    /review-local failed: engine failure provider_unavailable: .*provider is unreachable/u,
  );
  assert.equal(h.adapter.requests.length, 1);
  assert.equal(h.cleaned.count, 1);
  assertStateRemoved(h);
});

test("invalid model output is a technical failure without a fallback", async () => {
  const h = harness(new InProcessReviewAdapter(() => ({ schema_version: "review.v5" })));
  const result = await run(h, { format: "json" });
  assert.equal(result.code, 1);
  assertFailedJsonOutput(
    result.stdout,
    result.stderr,
    "invalid_model_output",
    /invalid_model_output: review validation failed/u,
  );
  assert.match(
    result.stderr,
    /review-local failed: invalid_model_output: review validation failed/u,
  );
  assert.equal(h.adapter.requests.length, 1);
  assertStateRemoved(h);
});

test("a known credential in model output is refused and never printed", async () => {
  const h = harness(
    new InProcessReviewAdapter((request) => ({
      ...cleanOutput(request),
      summary: `Leaked ${credentialValue}`,
    })),
  );
  const result = await run(h);
  assert.equal(result.code, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /review-local failed: invalid_model_output/u);
  assert.equal(result.stderr.includes(credentialValue), false);
  assertStateRemoved(h);
});

test("a finding the coordinator rejects is quarantined in both formats, not listed as a finding", async () => {
  const offDiffTitle = "The first export is never imported";
  const output = (request: ReviewEngineRequest) =>
    fixtureReviewOutput(request, [
      diffFinding(request),
      {
        ...fixtureReviewFinding(request, offDiffTitle),
        // Line 1 lies outside the only hunk, so the typed diff location fails validation.
        location: { type: "diff", path: "src/publisher.ts", side: "RIGHT", line: 1 },
      },
    ]);
  const json = harness(new InProcessReviewAdapter(output));
  const jsonResult = await run(json, { format: "json" });
  assert.equal(jsonResult.code, 0, jsonResult.stderr);
  const document = JSON.parse(jsonResult.stdout) as {
    readonly verdict: string;
    readonly reasonCodes: readonly string[];
    readonly findings: readonly { readonly title: string }[];
    readonly suppressedFindings: readonly {
      readonly reason: string;
      readonly finding: Record<string, unknown>;
    }[];
    readonly inlineComments: readonly { readonly line: number }[];
  };
  assert.equal(document.verdict, "INSUFFICIENT_EVIDENCE");
  assert.ok(document.reasonCodes.includes("rejected_candidate"));
  assert.deepEqual(
    document.findings.map(({ title }) => title),
    ["Publishing before the outbox write loses the row"],
  );
  assert.deepEqual(
    document.suppressedFindings.map(({ reason, finding }) => ({ reason, title: finding.title })),
    [{ reason: "rejected_candidate", title: offDiffTitle }],
  );
  assert.equal("confidence" in (document.suppressedFindings[0]?.finding ?? {}), false);
  assert.deepEqual(
    document.inlineComments.map(({ line }) => line),
    [12],
  );
  const markdown = harness(new InProcessReviewAdapter(output));
  const markdownResult = await run(markdown);
  assert.equal(markdownResult.code, 0, markdownResult.stderr);
  const quarantine = markdownResult.stdout.indexOf(
    "quarantined: typed location or evidence failed validation",
  );
  assert.ok(quarantine >= 0, markdownResult.stdout);
  assert.ok(markdownResult.stdout.lastIndexOf(offDiffTitle, quarantine) >= 0);
  assertStateRemoved(markdown);
});

test("a credential held only by an exact-base instruction file stops the run before inference", async () => {
  const baseOnlyCredential = "sk-ant-review-local-base-only-credential-0123456789";
  const repository = mkdtempSync(join(tmpdir(), "grom-review-local-base-secret-"));
  try {
    git(repository, ["init", "-q", "-b", "main"]);
    writeFileSync(
      join(repository, "AGENTS.md"),
      `# Rules\n\nUse the key ${baseOnlyCredential} for the sandbox.\n`,
    );
    writeFileSync(join(repository, "main.ts"), "export const value = 1;\n");
    git(repository, ["add", "."]);
    git(repository, ["commit", "-q", "-m", "base"]);
    writeFileSync(join(repository, "AGENTS.md"), "# Rules\n\nAsk for a sandbox key.\n");
    writeFileSync(join(repository, "main.ts"), "export const value = 2;\n");
    git(repository, ["commit", "-q", "-am", "head"]);
    const h = harness(new InProcessReviewAdapter(cleanOutput), {
      ANTHROPIC_API_KEY: baseOnlyCredential,
    });
    const result = await run(h, { repoRoot: repository });
    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    assert.match(
      result.stderr,
      /review-local failed: the prepared review input contains a known credential value\n/u,
    );
    assert.equal(result.stderr.includes(baseOnlyCredential), false);
    // Neither credential state nor a provider adapter exists when the input is refused.
    assert.deepEqual(h.stateRoots, []);
    assert.equal(h.adapter.requests.length, 0);
    assertStateRemoved(h);
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test("a credential deleted from a source file in the diff stops the run before inference", async () => {
  const deletedCredential = "sk-ant-review-local-deleted-diff-credential-0123456789";
  const repository = mkdtempSync(join(tmpdir(), "grom-review-local-diff-secret-"));
  try {
    git(repository, ["init", "-q", "-b", "main"]);
    writeFileSync(
      join(repository, "config.ts"),
      `export const sandboxKey = ${JSON.stringify(deletedCredential)};\n`,
    );
    git(repository, ["add", "."]);
    git(repository, ["commit", "-q", "-m", "base"]);
    writeFileSync(join(repository, "config.ts"), 'export const sandboxKey = "redacted";\n');
    git(repository, ["commit", "-q", "-am", "head"]);
    const h = harness(new InProcessReviewAdapter(cleanOutput), {
      ANTHROPIC_API_KEY: deletedCredential,
    });
    const result = await run(h, { repoRoot: repository });
    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    assert.match(
      result.stderr,
      /review-local failed: the prepared review input contains a known credential value\n/u,
    );
    assert.equal(result.stderr.includes(deletedCredential), false);
    assert.deepEqual(h.stateRoots, []);
    assert.equal(h.adapter.requests.length, 0);
    assertStateRemoved(h);
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test("revision lookup in a partial clone never reaches the promisor remote", async () => {
  const root = mkdtempSync(join(tmpdir(), "grom-review-local-promisor-"));
  try {
    const repository = join(root, "repository");
    const marker = join(root, "remote-contacted");
    const remoteHelper = join(root, "remote.sh");
    mkdirSync(repository);
    git(repository, ["init", "-q", "-b", "main"]);
    writeFileSync(join(repository, "main.ts"), "export const value = 1;\n");
    git(repository, ["add", "."]);
    git(repository, ["commit", "-q", "-m", "base"]);
    writeFileSync(remoteHelper, `#!/bin/sh\ntouch "${marker}"\n`);
    chmodSync(remoteHelper, 0o755);
    // A promisor remote whose transport leaves a marker whenever Git tries to contact it.
    for (const [key, value] of [
      ["remote.origin.url", `ext::${remoteHelper}`],
      ["remote.origin.promisor", "true"],
      ["remote.origin.partialclonefilter", "blob:none"],
      ["extensions.partialClone", "origin"],
      ["protocol.ext.allow", "always"],
    ] as const) {
      git(repository, ["config", key, value]);
    }
    const missing = "1".repeat(40);
    const lookup = ["rev-parse", "--verify", "--quiet", `${missing}^{commit}`];
    // Control: without the local guard the same lookup does contact the promisor remote.
    assert.throws(() => execFileSync("git", lookup, { cwd: repository, stdio: "ignore" }));
    assert.equal(existsSync(marker), true, "an unguarded lookup lazy-fetches from the promisor");
    rmSync(marker);
    const h = harness(new InProcessReviewAdapter(cleanOutput));
    const result = await run(h, { repoRoot: repository, base: missing });
    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /review-local failed: revision "1{40}" does not resolve/u);
    assert.equal(existsSync(marker), false, "the guarded lookup contacted the promisor remote");
    assert.equal(h.adapter.requests.length, 0);
    assertStateRemoved(h);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("configured multiple passes still execute exactly one pass and disclose it", async () => {
  const configDirectory = mkdtempSync(join(tmpdir(), "grom-review-local-config-"));
  try {
    const configPath = join(configDirectory, "grom.yaml");
    writeFileSync(configPath, "version: 1\nreview:\n  passes: 2\n");
    const markdown = harness(new InProcessReviewAdapter(cleanOutput));
    const markdownResult = await run(markdown, { config: configPath });
    assert.equal(markdownResult.code, 0, markdownResult.stderr);
    assert.equal(markdown.adapter.requests.length, 1);
    assert.equal(markdown.adapter.requests[0]?.reviewPass, undefined);
    assert.match(markdownResult.stdout, /\n- Passes: configured 2, executed 1\n/u);
    assert.match(markdownResult.stderr, /review\.passes is 2; review-local executes exactly one/u);
    const json = harness(new InProcessReviewAdapter(cleanOutput));
    const jsonResult = await run(json, { config: configPath, format: "json" });
    assert.equal(jsonResult.code, 0, jsonResult.stderr);
    assert.equal(json.adapter.requests.length, 1);
    assert.deepEqual(JSON.parse(jsonResult.stdout).passes, { configured: 2, executed: 1 });
    assertStateRemoved(json);
  } finally {
    rmSync(configDirectory, { recursive: true, force: true });
  }
});

test("incomplete coverage yields INSUFFICIENT_EVIDENCE in both formats with exit code 0", async () => {
  const incomplete = (request: ReviewEngineRequest) => {
    const output = cleanOutput(request);
    const coverage = output.coverage as Record<string, unknown>;
    return {
      ...output,
      conclusion: "INSUFFICIENT_EVIDENCE",
      risk: "medium",
      coverage: { ...coverage, status: "partial" },
    };
  };
  const markdown = harness(new InProcessReviewAdapter(incomplete));
  const markdownResult = await run(markdown);
  assert.equal(markdownResult.code, 0, markdownResult.stderr);
  assert.match(markdownResult.stdout, /\n- Verdict: INSUFFICIENT_EVIDENCE\n/u);
  const json = harness(new InProcessReviewAdapter(incomplete));
  const jsonResult = await run(json, { format: "json" });
  assert.equal(jsonResult.code, 0, jsonResult.stderr);
  assert.equal(JSON.parse(jsonResult.stdout).verdict, "INSUFFICIENT_EVIDENCE");
  assertStateRemoved(json);
});

const configRoot = mkdtempSync(join(tmpdir(), "grom-review-local-runtime-"));
test.after(() => rmSync(configRoot, { recursive: true, force: true }));
let configCount = 0;

function instanceConfigFile(claude: readonly string[]): string {
  configCount += 1;
  const path = join(configRoot, `grom-${String(configCount)}.yaml`);
  writeFileSync(
    path,
    [
      "version: 1",
      "engine:",
      "  providers:",
      "    claude:",
      ...claude.map((l) => `      ${l}`),
    ].join("\n"),
  );
  return path;
}

const gatewayEnvironment = {
  ANTHROPIC_BASE_URL: "https://gateway.example.invalid",
  ANTHROPIC_CUSTOM_HEADERS: "x-api-key: sk-review-local-gateway-header-0123456789",
};

test("a messages_api instance config selects the published image, its label check, and its credential", async () => {
  const config = instanceConfigFile(["credential: gateway", "runtime: messages_api"]);
  const h = harness(new InProcessReviewAdapter(cleanOutput), gatewayEnvironment);
  const result = await run(h, { engine: "claude", config });
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(
    h.imageRequests.map(({ defaultTag, runtime }) => ({ defaultTag, runtime })),
    [
      {
        defaultTag: `ghcr.io/onecraft-ai/grom-claude-messages:${GROM_VERSION}`,
        runtime: "messages_api",
      },
    ],
  );
  assert.deepEqual(h.runtimeChecks, [{ image: imageId, runtime: "messages_api" }]);
  assert.deepEqual(
    h.adapterInputs.map(({ provider, credential, runtime }) => ({ provider, credential, runtime })),
    [{ provider: "claude", credential: "gateway", runtime: "messages_api" }],
  );
  assertStateRemoved(h);
});

test("--credential overrides the instance config credential", async () => {
  const config = instanceConfigFile(["credential: gateway", "runtime: messages_api"]);
  const h = harness(new InProcessReviewAdapter(cleanOutput), {
    ANTHROPIC_API_KEY: credentialValue,
  });
  const result = await run(h, { engine: "claude", credential: "api_key", config });
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(
    h.adapterInputs.map(({ credential, runtime }) => ({ credential, runtime })),
    [{ credential: "api_key", runtime: "messages_api" }],
  );
  assertStateRemoved(h);
});

test("a messages_api subscription fails before any image is resolved", async () => {
  const home = join(configRoot, "claude-home");
  mkdirSync(home, { mode: 0o700 });
  const configured = harness(new InProcessReviewAdapter(cleanOutput), { GROM_CLAUDE_HOME: home });
  const fromConfig = await run(configured, {
    engine: "claude",
    config: instanceConfigFile(["credential: subscription", "runtime: messages_api"]),
  });
  assert.equal(fromConfig.code, 1);
  assert.match(
    fromConfig.stderr,
    /review-local failed: .*\/engine\/providers\/claude\/runtime messages_api does not support the subscription credential/u,
  );
  const overridden = harness(new InProcessReviewAdapter(cleanOutput), { GROM_CLAUDE_HOME: home });
  const fromFlag = await run(overridden, {
    engine: "claude",
    credential: "subscription",
    config: instanceConfigFile(["credential: api_key", "runtime: messages_api"]),
  });
  assert.equal(fromFlag.code, 1);
  assert.match(
    fromFlag.stderr,
    /review-local failed: The Claude messages_api runtime does not support --credential subscription/u,
  );
  for (const h of [configured, overridden]) {
    assert.equal(h.stdout.join(""), "");
    assert.deepEqual(h.imageRequests, []);
    assert.deepEqual(h.adapterInputs, []);
    assertStateRemoved(h);
  }
});

test("a Claude image whose label does not fit the runtime stops the run before the adapter", async () => {
  const config = instanceConfigFile(["credential: api_key", "runtime: messages_api"]);
  const h = harness(new InProcessReviewAdapter(cleanOutput), {
    ANTHROPIC_API_KEY: credentialValue,
  });
  const dockerCalls: (readonly string[])[] = [];
  const result = await runReviewLocal(
    {
      base: "HEAD~1",
      head: "HEAD",
      engine: "claude",
      config,
      format: "markdown",
      pull: false,
      repository: { owner: "acme", name: "service" },
    },
    { stdout: (text) => h.stdout.push(text), stderr: (text) => h.stderr.push(text) },
    {
      ...h.dependencies,
      assertImageRuntime: (input) =>
        assertClaudeImageRuntime({
          ...input,
          docker: (args) => {
            dockerCalls.push(args);
            return { status: 0, stdout: "null\n", stderr: "" };
          },
        }),
    },
  );
  assert.equal(result, 1);
  assert.equal(h.stdout.join(""), "");
  assert.match(
    h.stderr.join(""),
    /review-local failed: Image sha256:a{64}: The Claude messages_api runtime requires an image labelled org\.onecraft-ai\.grom\.claude-runtime=messages_api/u,
  );
  assert.deepEqual(dockerCalls, [
    ["image", "inspect", "--format", "{{json .Config.Labels}}", imageId],
  ]);
  assert.deepEqual(h.adapterInputs, []);
  assertStateRemoved(h);
});

test("an agent_sdk Claude run keeps the local image and the API-key default", async () => {
  const h = harness(new InProcessReviewAdapter(cleanOutput), {
    ANTHROPIC_API_KEY: credentialValue,
  });
  const result = await run(h, { engine: "claude" });
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(
    h.imageRequests.map(({ defaultTag, runtime }) => ({ defaultTag, runtime })),
    [{ defaultTag: `grom-claude:${GROM_VERSION}`, runtime: "agent_sdk" }],
  );
  assert.deepEqual(h.runtimeChecks, [{ image: imageId, runtime: "agent_sdk" }]);
  assert.deepEqual(
    h.adapterInputs.map(({ credential, runtime }) => ({ credential, runtime })),
    [{ credential: "api_key", runtime: "agent_sdk" }],
  );
  assertStateRemoved(h);
});

test("a Codex run neither label-checks its image nor passes a Claude runtime to it", async () => {
  const config = instanceConfigFile(["credential: api_key", "runtime: messages_api"]);
  const h = harness(new InProcessReviewAdapter(cleanOutput));
  const result = await run(h, { config, computeImage: `repo@sha256:${"b".repeat(64)}` });
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(
    h.imageRequests.map(({ defaultTag, runtime }) => ({ defaultTag, runtime })),
    [
      { defaultTag: `ghcr.io/onecraft-ai/grom-codex:${GROM_VERSION}`, runtime: undefined },
      { defaultTag: `ghcr.io/onecraft-ai/grom-codex:${GROM_VERSION}`, runtime: undefined },
    ],
  );
  assert.deepEqual(h.runtimeChecks, []);
  assertStateRemoved(h);
});

test("review-local ignores subscription credential from --config unless --credential subscription is explicit", async () => {
  configCount += 1;
  const codexSubConfig = join(configRoot, `grom-codex-${String(configCount)}.yaml`);
  writeFileSync(
    codexSubConfig,
    "version: 1\nengine:\n  providers:\n    codex:\n      credential: subscription\n",
  );
  const hDefault = harness(new InProcessReviewAdapter(cleanOutput));
  const defaultResult = await run(hDefault, { engine: "codex", config: codexSubConfig });
  assert.equal(defaultResult.code, 0, defaultResult.stderr);
  assert.deepEqual(
    hDefault.adapterInputs.map(({ provider, credential }) => ({ provider, credential })),
    [{ provider: "codex", credential: "api_key" }],
  );
  assertStateRemoved(hDefault);

  const codexHome = join(configRoot, "codex-home");
  mkdirSync(codexHome, { mode: 0o700 });
  writeFileSync(join(codexHome, "auth.json"), "{}\n", { mode: 0o600 });
  const hExplicit = harness(new InProcessReviewAdapter(cleanOutput), {
    GROM_LOCAL_CODEX_PROFILE: codexHome,
  });
  const explicitResult = await run(hExplicit, {
    engine: "codex",
    credential: "subscription",
    config: codexSubConfig,
  });
  assert.deepEqual(explicitResult.code, 0, explicitResult.stderr);
  assert.deepEqual(
    hExplicit.adapterInputs.map(({ provider, credential }) => ({ provider, credential })),
    [{ provider: "codex", credential: "subscription" }],
  );
  assertStateRemoved(hExplicit);
});

test("detached git worktree runs cleanly without exposing .git or common object store", async () => {
  const worktreePath = join(tmpdir(), `grom-detached-wt-${Date.now().toString(36)}`);
  execFileSync("git", ["worktree", "add", "--detach", worktreePath, "HEAD"], {
    cwd: repositoryRoot,
    stdio: "ignore",
  });
  try {
    const h = harness(new InProcessReviewAdapter(cleanOutput));
    const observedFiles: string[] = [];
    const originalExecute = h.adapter.execute.bind(h.adapter);
    const wrappedAdapter: EngineAdapter = {
      descriptor: h.adapter.descriptor,
      execute: async (request) => {
        observedFiles.push(...readdirSync(request.snapshot.path));
        return await originalExecute(request);
      },
    };
    const result = await runReviewLocal(
      {
        base: "HEAD~1",
        head: "HEAD",
        repoRoot: worktreePath,
        format: "json",
        pull: false,
        repository: { owner: "acme", name: "service" },
      },
      {
        stdout: (text) => h.stdout.push(text),
        stderr: (text) => h.stderr.push(text),
      },
      h.dependencies.createAdapter === undefined
        ? h.dependencies
        : {
            ...h.dependencies,
            createAdapter: async (input) => {
              const created = await h.dependencies.createAdapter?.(input);
              if (created === undefined) throw new Error("expected createAdapter");
              return { ...created, adapter: wrappedAdapter };
            },
          },
    );
    assert.equal(result, 0, h.stderr.join(""));
    assert.equal(observedFiles.includes(".git"), false);
    const doc = JSON.parse(h.stdout.join("")) as { schemaVersion: string; headKind: string };
    assert.equal(doc.schemaVersion, "local-review.v1");
    assert.equal(doc.headKind, "commit");
    assertStateRemoved(h);
  } finally {
    execFileSync("git", ["worktree", "remove", "--force", worktreePath], {
      cwd: repositoryRoot,
      stdio: "ignore",
    });
  }
});

test("review.enabled: false in .grom/grom.yaml does not block review-local, and sandbox/language flags flow through", async () => {
  const repo = mkdtempSync(join(tmpdir(), "grom-review-local-cfg-"));
  try {
    const git = (args: readonly string[]) =>
      execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
    git(["init", "-b", "main"]);
    git(["config", "user.name", "Tester"]);
    git(["config", "user.email", "tester@example.com"]);
    mkdirSync(join(repo, ".grom"));
    mkdirSync(join(repo, "src"));
    writeFileSync(join(repo, ".grom/grom.yaml"), "version: 1\nreview:\n  enabled: false\n");
    writeFileSync(join(repo, "src/publisher.ts"), "export const x = 1;\n");
    git(["add", "."]);
    git(["commit", "-m", "base"]);
    writeFileSync(join(repo, "src/publisher.ts"), "export const x = 2;\n");
    git(["add", "."]);
    git(["commit", "-m", "head"]);

    const h = harness(new InProcessReviewAdapter(cleanOutput));
    const result = await runReviewLocal(
      {
        base: "HEAD~1",
        head: "HEAD",
        repoRoot: repo,
        format: "json",
        language: "ru",
        memoryMb: 768,
        cpus: 2,
        pidsLimit: 256,
        pull: false,
        repository: { owner: "acme", name: "service" },
      },
      {
        stdout: (text) => h.stdout.push(text),
        stderr: (text) => h.stderr.push(text),
      },
      h.dependencies,
    );
    assert.equal(result, 0, h.stderr.join(""));
    assert.equal(h.adapter.requests[0]?.outputLanguage, "ru");
    assert.equal(h.adapterInputs[0]?.sandboxResources?.memoryBytes, 768 * 1024 * 1024);
    assert.equal(h.adapterInputs[0]?.sandboxResources?.cpus, 2);
    assert.equal(h.adapterInputs[0]?.sandboxResources?.pidsLimit, 256);
    assertStateRemoved(h);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("symlinked .grom/grom.yaml on base and absolute symlinks in workspace are rejected", async () => {
  const repo = mkdtempSync(join(tmpdir(), "grom-review-local-symlink-"));
  try {
    const git = (args: readonly string[]) =>
      execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
    git(["init", "-b", "main"]);
    git(["config", "user.name", "Tester"]);
    git(["config", "user.email", "tester@example.com"]);
    mkdirSync(join(repo, ".grom"));
    writeFileSync(join(repo, "real.yaml"), "version: 1\n");
    symlinkSync("../real.yaml", join(repo, ".grom/grom.yaml"));
    git(["add", "."]);
    git(["commit", "-m", "base"]);
    writeFileSync(join(repo, "app.ts"), "export const x = 1;\n");
    git(["add", "."]);
    git(["commit", "-m", "head"]);

    const h1 = harness(new InProcessReviewAdapter(cleanOutput));
    const res1 = await runReviewLocal(
      {
        base: "HEAD~1",
        head: "HEAD",
        repoRoot: repo,
        format: "json",
        pull: false,
        repository: { owner: "acme", name: "service" },
      },
      {
        stdout: (text) => h1.stdout.push(text),
        stderr: (text) => h1.stderr.push(text),
      },
      h1.dependencies,
    );
    assert.equal(res1, 1);
    assertFailedJsonOutput(
      h1.stdout.join(""),
      h1.stderr.join(""),
      "local_review_failed",
      /\.grom\/grom\.yaml must be a regular exact-base file/u,
    );
    assert.match(h1.stderr.join(""), /\.grom\/grom\.yaml must be a regular exact-base file/u);

    // Test absolute symlink in head on a separate commit from a clean base.
    const absRepo = mkdtempSync(join(tmpdir(), "grom-review-local-abs-"));
    try {
      const gitAbs = (args: readonly string[]) =>
        execFileSync("git", args, { cwd: absRepo, encoding: "utf8" }).trim();
      gitAbs(["init", "-b", "main"]);
      gitAbs(["config", "user.name", "Tester"]);
      gitAbs(["config", "user.email", "tester@example.com"]);
      writeFileSync(join(absRepo, "app.ts"), "export const x = 1;\n");
      gitAbs(["add", "."]);
      gitAbs(["commit", "-m", "base"]);
      symlinkSync("/etc/hosts", join(absRepo, "abs-link"));
      gitAbs(["add", "."]);
      gitAbs(["commit", "-m", "head-abs"]);

      const h2 = harness(new InProcessReviewAdapter(cleanOutput));
      const res2 = await runReviewLocal(
        {
          base: "HEAD~1",
          head: "HEAD",
          repoRoot: absRepo,
          format: "markdown",
          pull: false,
          repository: { owner: "acme", name: "service" },
        },
        {
          stdout: (text) => h2.stdout.push(text),
          stderr: (text) => h2.stderr.push(text),
        },
        h2.dependencies,
      );
      assert.equal(res2, 1);
      assert.match(h2.stderr.join(""), /unsafe symlink: abs-link/u);
    } finally {
      rmSync(absRepo, { recursive: true, force: true });
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

function artifactPng(width = 1, height = 1, text?: string): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
    const bytes = Buffer.alloc(12 + data.length);
    bytes.writeUInt32BE(data.length);
    bytes.write(type, 4);
    data.copy(bytes, 8);
    bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
    return bytes;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", ihdr),
    ...(text === undefined ? [] : [chunk("tEXt", Buffer.from(`Comment\0${text}`))]),
    chunk("IDAT", deflateSync(Buffer.from([0, 0]))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

test("--artifact accepts repeated flags and snapshots only their PNGs outside the checkout", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "grom-artifact-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const png = artifactPng();
  const named = `${credentialValue}.png`;
  writeFileSync(join(cwd, "first.png"), png);
  writeFileSync(join(cwd, named), png);
  const parsed = parseReviewLocalArguments([
    "HEAD~1",
    "--artifact",
    "first.png",
    "HEAD",
    `--artifact=${named}`,
  ]);
  assert.ok(parsed !== "help" && parsed !== null);
  assert.deepEqual(parsed.artifactPaths, ["first.png", named]);
  assert.equal(parseReviewLocalArguments(["HEAD~1", "HEAD", "--artifact"]), null);
  const h = harness(new InProcessReviewAdapter(cleanOutput));
  const result = await runReviewLocal(
    { ...parsed, repoRoot: repositoryRoot, format: "json" },
    { stdout: (line) => h.stdout.push(line), stderr: (line) => h.stderr.push(line) },
    { ...h.dependencies, cwd },
  );
  assert.equal(result, 0, h.stderr.join(""));
  const attachments = h.adapterInputs[0]?.operatorArtifacts;
  assert.equal(attachments?.length, 2);
  assert.deepEqual(
    attachments?.map(({ id, name, width, height, image }) => ({
      id,
      name,
      width,
      height,
      image,
    })),
    [
      {
        id: "artifact-1",
        name: "first.png",
        width: 1,
        height: 1,
        image: { mimeType: "image/png", data: png.toString("base64") },
      },
      {
        id: "artifact-2",
        name: "[REDACTED].png",
        width: 1,
        height: 1,
        image: { mimeType: "image/png", data: png.toString("base64") },
      },
    ],
  );
  for (const output of [
    JSON.stringify(h.adapter.requests[0]),
    h.stdout.join(""),
    h.stderr.join(""),
  ]) {
    assert.ok(!output.includes(png.toString("base64")));
    assert.ok(!output.includes(credentialValue));
  }
  assertStateRemoved(h);
});

test("--artifact rejects invalid paths, PNGs, limits and byte-visible credentials before provider work", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "grom-artifact-invalid-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const valid = artifactPng();
  const corrupt = Buffer.from(valid);
  corrupt.writeUInt8(corrupt.readUInt8(corrupt.length - 1) ^ 1, corrupt.length - 1);
  const cases: { paths: string[]; diagnostic: RegExp }[] = [
    { paths: [dir], diagnostic: /not a regular file/u },
    { paths: [join(dir, "absent")], diagnostic: /cannot be read/u },
    { paths: Array.from({ length: 21 }, () => "unused.png"), diagnostic: /at most 20/u },
  ];
  for (const [name, bytes, diagnostic] of [
    ["fake.png", Buffer.from("not an image"), /not a PNG/u],
    ["short.png", valid.subarray(0, 24), /complete IHDR/u],
    [
      "no-image.png",
      Buffer.concat([valid.subarray(0, 33), valid.subarray(-12)]),
      /invalid PNG chunks/u,
    ],
    ["corrupt.png", corrupt, /invalid PNG chunks/u],
    ["zero.png", artifactPng(0), /dimensions outside/u],
    ["wide.png", artifactPng(8001), /dimensions outside/u],
    ["tall.png", artifactPng(1, 8001), /dimensions outside/u],
    ["credential.png", artifactPng(1, 1, credentialValue), /contains a credential value/u],
    [`${credentialValue}-invalid.png`, Buffer.alloc(0), /not a PNG/u],
  ] as const) {
    const path = join(dir, name);
    writeFileSync(path, bytes);
    cases.push({ paths: [path], diagnostic });
  }
  const large = join(dir, "large.png");
  const fd = openSync(large, "w");
  ftruncateSync(fd, 3_750_001);
  closeSync(fd);
  cases.push({ paths: [large], diagnostic: /size limit/u });
  const padded = join(dir, "padded.png");
  const paddingSize = 3_750_000 - artifactPng(1, 1, "").length;
  writeFileSync(padded, artifactPng(1, 1, "x".repeat(paddingSize)));
  cases.push({
    paths: Array.from({ length: 5 }, () => padded),
    diagnostic: /total PNG size limit of 16 MiB/u,
  });
  if (process.platform !== "win32") {
    const fifo = join(dir, "fifo");
    execFileSync("mkfifo", [fifo]);
    cases.push({ paths: [fifo], diagnostic: /not a regular file/u });
  }
  for (const { paths, diagnostic } of cases) {
    const h = harness(new InProcessReviewAdapter(cleanOutput));
    const result = await run(h, { artifactPaths: paths, format: "json" });
    assert.equal(result.code, 1);
    assertFailedJsonOutput(result.stdout, result.stderr, "local_review_failed", diagnostic);
    assert.match(result.stderr, diagnostic);
    assert.ok(!result.stderr.includes(credentialValue));
    assert.deepEqual(h.imageRequests, []);
    assert.deepEqual(h.adapter.requests, []);
  }
});

test("a provider diagnostic echoing an attached PNG is redacted", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "grom-artifact-diagnostic-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const path = join(dir, "screen.png");
  const png = artifactPng();
  writeFileSync(path, png);
  const data = png.toString("base64");
  const h = harness(
    new InProcessReviewAdapter(
      cleanOutput,
      new EngineExecutionError(
        "provider failed",
        "process_failed",
        null,
        `data:image/png;base64,${data}`,
      ),
    ),
  );
  const result = await run(h, { artifactPaths: [path] });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /data:image\/png;base64,\[redacted\]/u);
  assert.ok(!result.stderr.includes(data));
});

test("local rounds replay typed findings from JSON while inspecting the full merge-base diff", async () => {
  const repository = createRepository();
  const inputs = mkdtempSync(join(tmpdir(), "grom-local-review-rounds-"));
  try {
    const base = git(repository, ["rev-parse", "HEAD~1"]).trim();
    writeFileSync(join(repository, "src", "other.ts"), "export const retryLimit = 1;\n");
    git(repository, ["add", "."]);
    git(repository, ["commit", "-qm", "add another reviewed file"]);
    const firstHead = git(repository, ["rev-parse", "HEAD"]).trim();
    const r1Path = join(inputs, "round-1.json");
    const r2Path = join(inputs, "round-2.json");

    const stillOpen = (request: ReviewEngineRequest) => ({
      ...diffFinding(request),
      category: "reliability",
      title: "Retry state remains incomplete",
    });
    const first = harness(
      new InProcessReviewAdapter((request) =>
        fixtureReviewOutput(request, [
          diffFinding(request),
          stillOpen(request),
          { ...diffFinding(request), category: "testing", title: "Overstated test gap" },
          { ...diffFinding(request), category: "documentation", title: "Unexamined documentation" },
        ]),
      ),
    );
    const options = { base, repoRoot: repository, format: "json" as const };
    const r1 = await run(first, options);
    assert.equal(r1.code, 0, r1.stderr);
    const firstDocument = JSON.parse(r1.stdout);
    assert.match(firstDocument.markdown, /\*\*Round:\*\* #1/u);
    assert.equal(firstDocument.delta, null);
    const [fixed, open, withdrawn, unexamined] = firstDocument.findings.map(
      ({ fingerprint }: { fingerprint: string }) => fingerprint,
    );
    assert.equal(new Set([fixed, open, withdrawn, unexamined]).size, 4);
    // Older v1 output had no per-finding fingerprint. It must yield the same coordinator key.
    delete firstDocument.findings[0].fingerprint;
    writeFileSync(r1Path, JSON.stringify(firstDocument));

    const publisher = join(repository, "src", "publisher.ts");
    writeFileSync(
      publisher,
      readFileSync(publisher, "utf8").replace("publishBeforeOutbox()", "publishWithOutbox()"),
    );
    git(repository, ["commit", "-qam", "fix the outbox ordering"]);
    const secondHead = git(repository, ["rev-parse", "HEAD"]).trim();
    const r2Output = (request: ReviewEngineRequest) => ({
      ...fixtureReviewOutput(request, [
        stillOpen(request),
        {
          ...diffFinding(request),
          title: "Retry limit can drop a pending attempt",
          location: { type: "diff", path: "src/other.ts", side: "RIGHT", line: 1 },
        },
      ]),
      prior_finding_statuses: [
        { fingerprint: fixed, status: "fixed", evidence: diffFinding(request).evidence },
        { fingerprint: open, status: "still_open" },
        { fingerprint: withdrawn, status: "withdrawn", reason: "The test exercises the branch." },
        { fingerprint: unexamined, status: "not_examined" },
      ],
    });
    const second = harness(new InProcessReviewAdapter(r2Output));
    const r2 = await run(second, { ...options, priorReview: r1Path });
    assert.equal(r2.code, 0, r2.stderr);
    const secondDocument = JSON.parse(r2.stdout);
    assert.equal(
      validateLocalReview(secondDocument),
      true,
      JSON.stringify(validateLocalReview.errors),
    );
    assert.equal(secondDocument.round, 2);
    assert.equal(secondDocument.headSha, secondHead);
    assert.equal(secondDocument.delta.priorHeadSha, firstHead);
    assert.equal(secondDocument.delta.closed, 3);
    assert.equal(secondDocument.delta.open, 1);
    assert.equal(secondDocument.delta.previouslyMissed, 1);
    assert.equal(secondDocument.delta.degradedReason, undefined);
    assert.deepEqual(secondDocument.delta.priorFindingStatuses, [
      { fingerprint: fixed, status: "fixed" },
      { fingerprint: open, status: "still_open" },
      { fingerprint: withdrawn, status: "withdrawn", reason: "The test exercises the branch." },
      { fingerprint: unexamined, status: "not_examined" },
    ]);
    assert.deepEqual(
      secondDocument.carriedPriorFindings.map(
        ({ fingerprint }: { fingerprint: string }) => fingerprint,
      ),
      [unexamined],
    );
    assert.match(secondDocument.markdown, /\*\*Round:\*\* #2/u);
    assert.match(secondDocument.markdown, /What changed since the previous run/u);
    assert.match(secondDocument.markdown, /Closed 3 · Open 1 · Previously missed 1/u);
    assert.match(
      secondDocument.markdown,
      /withdrawn by the model\. The test exercises the branch\./u,
    );
    assert.match(secondDocument.markdown, /not examined in this run/u);

    const r2Request = second.adapter.requests[0];
    assert.ok(r2Request);
    assert.equal(r2Request.mergeBaseSha, base);
    assert.deepEqual(
      r2Request.snapshot.reviewArtifacts.inventory.map(({ path }) => path),
      ["src/other.ts", "src/publisher.ts"],
    );
    const r2Prompt = JSON.parse(r2Request.prompt.content);
    assert.equal(r2Prompt.local_review_round, 2);
    assert.deepEqual(
      r2Prompt.prior_findings.map(
        ({
          fingerprint,
          point_unchanged_since_prior_head,
        }: {
          fingerprint: string;
          point_unchanged_since_prior_head: boolean;
        }) => [fingerprint, point_unchanged_since_prior_head],
      ),
      [
        [fixed, false],
        [open, false],
        [withdrawn, false],
        [unexamined, false],
      ],
    );
    assert.equal(r2Prompt.pull_request.body, "");
    const manifest = r2Request.contextManifest as {
      sources: readonly { kind: string; trust: string; provenance: { provider: string } }[];
    };
    const priorSource = manifest.sources.find(({ kind }) => kind === "operator_prior_review");
    assert.equal(priorSource?.trust, "untrusted");
    assert.equal(priorSource?.provenance.provider, "operator_input");
    writeFileSync(r2Path, r2.stdout);

    for (const [entry, reason, expectedStatus] of [
      [
        { fingerprint: digestJson("never supplied"), status: "still_open" },
        "unknown_fingerprint",
        null,
      ],
      [{ fingerprint: fixed, status: "fixed" }, "fixed_without_evidence", "not_examined"],
      [
        {
          fingerprint: fixed,
          status: "fixed",
          evidence: [
            {
              provenance_class: "repository_observation",
              source: "src/publisher.ts",
              claim: "The issue has been fixed.",
              content_digest: digestJson("never observed"),
            },
          ],
        },
        "fixed_evidence_untrusted",
        "not_examined",
      ],
      [{ fingerprint: withdrawn, status: "withdrawn" }, "withdrawn_without_reason", "not_examined"],
    ] as const) {
      const degraded = harness(
        new InProcessReviewAdapter((request) => ({
          ...cleanOutput(request),
          prior_finding_statuses: [entry],
        })),
      );
      const result = await run(degraded, { ...options, priorReview: r1Path });
      assert.equal(result.code, 0, result.stderr);
      assert.ok(result.stderr.includes(`prior_finding_status.degraded (${reason})`), result.stderr);
      const doc = JSON.parse(result.stdout);
      if (expectedStatus === null) {
        assert.ok(
          doc.delta.priorFindingStatuses.every(
            ({ fingerprint }: { fingerprint: string }) => fingerprint !== entry.fingerprint,
          ),
        );
      } else {
        const updated = doc.delta.priorFindingStatuses.find(
          ({ fingerprint }: { fingerprint: string }) => fingerprint === entry.fingerprint,
        );
        assert.equal(updated?.status, expectedStatus);
      }
      assertStateRemoved(degraded);
    }

    const markdown = await run(harness(new InProcessReviewAdapter(r2Output)), {
      ...options,
      priorReview: r1Path,
      format: "markdown",
    });
    assert.equal(markdown.code, 0, markdown.stderr);
    const runMarker = /<!-- grom:review:v1 review-local-[a-z0-9-]+ -->/u;
    assert.equal(
      markdown.stdout.replace(runMarker, ""),
      `${String(secondDocument.markdown).replace(runMarker, "")}\n`,
    );

    writeFileSync(join(repository, "src", "other.ts"), "export const retryLimit = 2;\n");
    git(repository, ["commit", "-qam", "raise the retry limit"]);
    const third = harness(
      new InProcessReviewAdapter((request) =>
        fixtureReviewOutput(request, [
          {
            ...diffFinding(request),
            title: "A distinct ordering issue at the former outbox location",
            location: { type: "file", path: "src/publisher.ts", line: 13 },
          },
        ]),
      ),
    );
    const r3 = await run(third, { ...options, priorReview: r2Path });
    assert.equal(r3.code, 0, r3.stderr);
    const thirdDocument = JSON.parse(r3.stdout);
    assert.equal(
      validateLocalReview(thirdDocument),
      true,
      JSON.stringify(validateLocalReview.errors),
    );
    assert.equal(thirdDocument.round, 3);
    assert.equal(thirdDocument.delta.priorHeadSha, secondHead);
    assert.equal(
      thirdDocument.delta.previouslyMissed,
      0,
      "R1 already displayed this category in this file",
    );
    assert.match(thirdDocument.markdown, /\*\*Round:\*\* #3/u);
    const r3Request = third.adapter.requests[0];
    assert.ok(r3Request);
    const r3Prompt = JSON.parse(r3Request.prompt.content);
    assert.deepEqual(
      r3Prompt.prior_findings.map(({ fingerprint }: { fingerprint: string }) => fingerprint),
      [
        ...secondDocument.findings.map(({ fingerprint }: { fingerprint: string }) => fingerprint),
        unexamined,
      ],
    );
    assert.ok(
      thirdDocument.delta.priorFindingStatuses.every(
        ({ status }: { status: string }) => status === "not_examined",
      ),
    );
    for (const h of [first, second, third]) assertStateRemoved(h);
  } finally {
    rmSync(repository, { recursive: true, force: true });
    rmSync(inputs, { recursive: true, force: true });
  }
});

test("an unreachable prior head keeps the full review and leaves missed attribution unavailable", async () => {
  const inputs = mkdtempSync(join(tmpdir(), "grom-local-review-unreachable-"));
  try {
    const path = join(inputs, "prior.json");
    const baseSha = git(repositoryRoot, ["rev-parse", "HEAD~1"]).trim();
    const headSha = "f".repeat(40);
    writeFileSync(
      path,
      JSON.stringify({
        schemaVersion: "local-review.v1",
        repository: "acme/service",
        baseSha,
        headSha,
        round: 1,
        findings: [
          {
            fingerprint: digestJson("old finding"),
            category: "testing",
            title: "Old finding",
            claim: "A claim that still needs examination.",
            location: { type: "file", path: "src/publisher.ts", line: 12 },
          },
        ],
      }),
    );
    const h = harness(
      new InProcessReviewAdapter((request) => fixtureReviewOutput(request, [diffFinding(request)])),
    );
    const result = await run(h, { priorReview: path, format: "json" });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /delta\.degraded \(prior_head_unreachable\)/u);
    const output = JSON.parse(result.stdout);
    assert.equal(output.round, 2);
    assert.equal(output.delta.priorHeadSha, headSha);
    assert.equal(output.delta.degradedReason, "prior_head_unreachable");
    assert.equal(output.delta.previouslyMissed, 0);
    assert.equal(output.delta.open, 1);
    assert.match(output.markdown, /Closed 1 · Open 1 · Previously missed 0/u);
    const request = h.adapter.requests[0];
    assert.ok(request);
    assert.equal(request.mergeBaseSha, baseSha);
    assert.deepEqual(
      request.snapshot.reviewArtifacts.inventory.map(({ path }) => path),
      ["src/publisher.ts"],
    );
    assert.equal(
      JSON.parse(request.prompt.content).prior_findings[0].point_unchanged_since_prior_head,
      null,
    );
    assertStateRemoved(h);
  } finally {
    rmSync(inputs, { recursive: true, force: true });
  }
});

test("invalid prior reviews fail cleanly before images or inference", {
  timeout: 5000,
}, async () => {
  const inputs = mkdtempSync(join(tmpdir(), "grom-local-review-invalid-"));
  try {
    const path = join(inputs, "prior.json");
    const fifo = join(inputs, "pipe");
    execFileSync("mkfifo", [fifo]);
    const fixture = JSON.parse(
      readFileSync(new URL("../fixtures/local-review/valid/minimal.json", import.meta.url), "utf8"),
    );
    const envelope = {
      ...fixture,
      repository: "acme/service",
      baseSha: git(repositoryRoot, ["rev-parse", "HEAD~1"]).trim(),
    };
    for (const [contents, reason] of [
      ["{ broken", /not valid JSON/u],
      [JSON.stringify({ ...envelope, headSha: "--wrong" }), /does not match local-review\.v1/u],
      [JSON.stringify({ ...envelope, round: Number.MAX_SAFE_INTEGER }), /incremented safely/u],
      [
        JSON.stringify({ ...envelope, repository: "other/service" }),
        /repository mismatch: expected acme\/service, got other\/service/u,
      ],
      [
        JSON.stringify({
          ...envelope,
          findings: [
            {
              severity: "low",
              actionability: "informational",
              category: "testing",
              title: "Test",
              body: "Claim",
              location: {},
            },
          ],
        }),
        /invalid finding location/u,
      ],
      [
        JSON.stringify({
          schemaVersion: "local-review.v1",
          status: "failed",
          code: "test",
          message: "Failed",
          phaseTimingsMs: envelope.diagnostics.phaseTimingsMs,
        }),
        /must be a successful review/u,
      ],
      ["directory", /not a regular file/u],
      ["fifo", /not a regular file/u],
    ] as const) {
      writeFileSync(path, contents);
      const h = harness(new InProcessReviewAdapter(cleanOutput));
      const result = await run(h, {
        priorReview: contents === "directory" ? inputs : contents === "fifo" ? fifo : path,
        format: "json",
      });
      assert.equal(result.code, 1, result.stderr);
      assertFailedJsonOutput(result.stdout, result.stderr, "local_review_failed", reason);
      assert.match(result.stderr, reason);
      assert.equal(h.imageRequests.length, 0);
      assert.equal(h.adapter.requests.length, 0);
    }

    // Round-trip safety: a failed --format json stdout envelope cannot seed --prior-review.
    const failedRun = await run(
      harness(new InProcessReviewAdapter(() => ({ schema_version: "review.v5" }))),
      {
        format: "json",
      },
    );
    assert.equal(failedRun.code, 1);
    assertFailedJsonOutput(
      failedRun.stdout,
      failedRun.stderr,
      "invalid_model_output",
      /review validation failed/u,
    );
    const failedFile = join(inputs, "failed-round.json");
    writeFileSync(failedFile, failedRun.stdout);
    const followUp = await run(harness(new InProcessReviewAdapter(cleanOutput)), {
      priorReview: failedFile,
      format: "json",
    });
    assert.equal(followUp.code, 1);
    assertFailedJsonOutput(
      followUp.stdout,
      followUp.stderr,
      "local_review_failed",
      /must be a successful review/u,
    );
    // Empty error message/code still satisfy local-review.v1 minLength constraints.
    const emptyErrorHarness = harness(new InProcessReviewAdapter(cleanOutput));
    const emptyErrorCode = await runReviewLocal(
      {
        base: "HEAD~1",
        head: "HEAD",
        repoRoot: repositoryRoot,
        format: "json",
        pull: false,
        repository: { owner: "acme", name: "service" },
      },
      {
        stdout: (text) => emptyErrorHarness.stdout.push(text),
        stderr: (text) => emptyErrorHarness.stderr.push(text),
      },
      {
        ...emptyErrorHarness.dependencies,
        sweepLocalContainers: () => {
          throw Object.assign(new Error(), { code: "" });
        },
      },
    );
    assert.equal(emptyErrorCode, 1);
    assertFailedJsonOutput(
      emptyErrorHarness.stdout.join(""),
      emptyErrorHarness.stderr.join(""),
      "local_review_failed",
      /unknown error/u,
    );
  } finally {
    rmSync(inputs, { recursive: true, force: true });
  }
});

test("--prior-review succeeds across base movement (rebase or merge main) and records priorBaseSha and baseChanged", async () => {
  const repository = mkdtempSync(join(tmpdir(), "grom-local-review-rebase-repo-"));
  const inputs = mkdtempSync(join(tmpdir(), "grom-local-review-rebase-inputs-"));
  try {
    git(repository, ["init", "-q", "-b", "main"]);
    git(repository, ["config", "user.email", "test@example.com"]);
    git(repository, ["config", "user.name", "Test User"]);
    mkdirSync(join(repository, "src"), { recursive: true });
    writeFileSync(join(repository, "src/a.ts"), "export const a = 1;\n");
    writeFileSync(join(repository, "src/b.ts"), "export const b = 1;\n");
    git(repository, ["add", "."]);
    git(repository, ["commit", "-q", "-m", "initial main"]);
    const base1 = git(repository, ["rev-parse", "HEAD"]).trim();

    git(repository, ["checkout", "-q", "-b", "feature"]);
    writeFileSync(join(repository, "src/a.ts"), "export const a = 2;\n");
    git(repository, ["add", "src/a.ts"]);
    git(repository, ["commit", "-q", "-m", "feature commit"]);
    const head1 = git(repository, ["rev-parse", "HEAD"]).trim();

    const taskPath = join(inputs, "task.md");
    writeFileSync(taskPath, "Guard a.ts.\n");

    const r1Harness = harness(
      new InProcessReviewAdapter((request) => {
        const base = fixtureReviewOutput(request, [
          {
            severity: "medium",
            actionability: "required",
            category: "correctness",
            title: "Missing guard in a.ts",
            body: "a.ts needs a guard.",
            confidence: 0.9,
            location: { type: "file", path: "src/a.ts", line: 1 },
            evidence: [
              {
                provenance_class: "repository_observation",
                claim: "a.ts lacks a guard.",
                source: "src/a.ts:1",
                content_digest: digestJson({ evidence: request.runId }),
              },
            ],
          },
        ]);
        const overview = base.overview as Record<string, unknown>;
        return {
          ...base,
          overview: { ...overview, files: [{ path: "src/a.ts", role: "Updated a." }] },
        };
      }),
    );
    const r1 = await run(r1Harness, {
      repoRoot: repository,
      base: base1,
      head: head1,
      taskFile: taskPath,
      format: "json",
    });
    assert.equal(r1.code, 0, r1.stderr);
    const r1Path = join(inputs, "r1.json");
    writeFileSync(r1Path, r1.stdout);

    // Advance base (simulating another PR landing on main) and rebase/update feature onto base2.
    git(repository, ["checkout", "-q", "main"]);
    writeFileSync(join(repository, "src/b.ts"), "export const b = 2;\n");
    git(repository, ["add", "src/b.ts"]);
    git(repository, ["commit", "-q", "-m", "main moved"]);
    const base2 = git(repository, ["rev-parse", "HEAD"]).trim();

    git(repository, ["checkout", "-q", "feature"]);
    git(repository, ["merge", "-q", "-m", "merge main", "main"]);
    writeFileSync(join(repository, "src/a.ts"), "export const a = 3;\n");
    git(repository, ["add", "src/a.ts"]);
    git(repository, ["commit", "-q", "-m", "follow-up fix"]);
    const head2 = git(repository, ["rev-parse", "HEAD"]).trim();

    const r2Harness = harness(
      new InProcessReviewAdapter((request) => {
        const base = cleanOutput(request);
        const overview = base.overview as Record<string, unknown>;
        return {
          ...base,
          overview: { ...overview, files: [{ path: "src/a.ts", role: "Updated a." }] },
          prior_finding_statuses: [
            {
              fingerprint: JSON.parse(r1.stdout).findings[0].fingerprint,
              status: "fixed",
              reason: "Guarded in follow-up commit.",
              evidence: [
                {
                  provenance_class: "repository_observation",
                  claim: "a.ts now has the guard.",
                  source: "src/a.ts:1",
                  content_digest: digestJson({ evidence: request.runId }),
                },
              ],
            },
          ],
        };
      }),
    );
    const r2 = await run(r2Harness, {
      repoRoot: repository,
      base: base2,
      head: head2,
      taskFile: taskPath,
      priorReview: r1Path,
      format: "json",
    });
    assert.equal(r2.code, 0, r2.stderr);
    assert.match(r2.stderr, new RegExp(`prior base moved \\(${base1} -> ${base2}\\)`, "u"));
    const r2Doc = JSON.parse(r2.stdout);
    assert.equal(r2Doc.round, 2);
    assert.equal(r2Doc.baseSha, base2);
    assert.equal(r2Doc.delta.priorBaseSha, base1);
    assert.equal(r2Doc.delta.baseChanged, true);
    assert.equal(r2Doc.delta.priorHeadSha, head1);
    assert.equal(r2Doc.delta.closed, 1);
    assert.equal(r2Doc.delta.open, 0);
    const r2Prompt = JSON.parse(r2Harness.adapter.requests[0]?.prompt.content ?? "{}");
    assert.match(
      String(r2Prompt.prior_findings_policy),
      /The base commit moved since the prior run/u,
    );
    assert.equal(r2Prompt.prior_findings?.[0]?.id, "P1");
    assertStateRemoved(r1Harness);
    assertStateRemoved(r2Harness);
  } finally {
    rmSync(repository, { recursive: true, force: true });
    rmSync(inputs, { recursive: true, force: true });
  }
});
