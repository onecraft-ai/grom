import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { AgenticTurnDriver } from "./engines/agentic-review-runner.js";
import { ClaudeSubscriptionEngine } from "./engines/claude-subscription-engine.js";
import type { CodexDynamicToolTrace } from "./engines/codex-app-server-client.js";
import { CodexAgenticReviewRunner } from "./engines/codex-agentic-review.js";
import { CodexSubscriptionEngine } from "./engines/codex-subscription-engine.js";
import { digestJson, type JsonValue } from "./engines/contract.js";
import { FixtureReviewEngine } from "./engines/fixture-engine.js";
import { planReviewTurnOutputSchema } from "./engines/review-schemas.js";
import { resolveDefaultBase, type ReviewLocalDependencies } from "./local-review-helpers.js";
import {
  isPlanReviewReport,
  renderPlanReview,
  validatePlanReviewResult,
} from "./review-plan-output.js";
import { parseReviewPlanArguments, runReviewPlan } from "./review-plan.js";

const cliPath = fileURLToPath(new URL("./cli.js", import.meta.url));
const image = `sha256:${"a".repeat(64)}`;

function fixture(name: string): unknown {
  return JSON.parse(
    readFileSync(new URL(`../fixtures/plan-review/${name}.json`, import.meta.url), "utf8"),
  );
}

function args(...values: string[]) {
  const options = parseReviewPlanArguments(["--plan-file=plan.md", ...values]);
  assert.ok(options !== null && options !== "help");
  return options;
}

type AdapterFactory = NonNullable<ReviewLocalDependencies["createAdapter"]>;

function checkout(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "grom-plan-test-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const repo = join(root, "repo");
  mkdirSync(repo);
  const git = (...values: string[]) =>
    execFileSync("git", ["-C", repo, ...values], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  git("init", "-b", "main");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.test");
  git("config", "commit.gpgsign", "false");
  mkdirSync(join(repo, "src"));
  writeFileSync(join(repo, "AGENTS.md"), "Coordinate changes to the dispatcher.\n");
  writeFileSync(join(repo, "src", "AGENTS.md"), "Keep the dispatcher synchronous.\n");
  writeFileSync(
    join(repo, "src", "dispatch.ts"),
    "export const dispatch = () => 'base';\nexport const other = 1;\n",
  );
  git("add", ".");
  git("commit", "-m", "Establish base");
  const base = git("rev-parse", "HEAD");
  git("remote", "add", "origin", "https://example.test/unavailable");
  git("update-ref", "refs/remotes/origin/trunk", base);
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
  git("switch", "-c", "experiment");
  writeFileSync(join(repo, "src", "dispatch.ts"), "export const dispatch = () => 'head';\n");
  git("add", ".");
  git("commit", "-m", "Advance head");
  const head = git("rev-parse", "HEAD");
  writeFileSync(join(repo, "src", "dispatch.ts"), "export const dispatch = () => 'dirty';\n");
  writeFileSync(join(repo, "src", "untracked.ts"), "export const local = 1;\n");
  writeFileSync(join(root, "plan.md"), "# Dispatcher\nExtend the dispatch function.\n");
  writeFileSync(join(root, "task.md"), "Preserve the current dispatch behavior.\n");
  const deps: ReviewLocalDependencies = {
    cwd: root,
    environment: {
      OPENAI_API_KEY: "fixture-provider-key-123",
      ANTHROPIC_API_KEY: "fixture-claude-key-123",
    },
    resolveImage: () => image,
    assertImageRuntime: () => {},
    sweepLocalContainers: () => 0,
    now: () => 0,
  };
  return { base, head, repo, root, deps, git };
}

async function run(
  setup: ReturnType<typeof checkout>,
  createAdapter: AdapterFactory,
  ...flags: string[]
) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runReviewPlan(
    args("--repo=repo", ...flags),
    { stdout: (value) => stdout.push(value), stderr: (value) => stderr.push(value) },
    { ...setup.deps, createAdapter },
  );
  return { code, stdout: stdout.join(""), stderr: stderr.join("") };
}

test("review-plan supports all documented flags and rejects ambiguous or invalid inputs", () => {
  assert.equal(parseReviewPlanArguments(["--help"]), "help");
  assert.equal(args().repo, ".");
  assert.equal(args().base, undefined);
  assert.deepEqual(
    args(
      "--repo",
      "repo",
      "--base=main",
      "--task-file",
      "task.md",
      "--engine",
      "codex",
      "--credential=gateway",
      "--codex-profile",
      "profile",
      "--lock-wait=3",
      "--model",
      "test-model",
      "--effort=low",
      "--language=auto",
      "--json",
      "--memory-mb=4096",
      "--cpus=1.5",
      "--pids-limit=64",
      "--timeout-seconds=30",
    ),
    {
      planFile: "plan.md",
      taskFile: "task.md",
      repo: "repo",
      base: "main",
      engine: "codex",
      credential: "gateway",
      codexProfile: "profile",
      lockWaitSeconds: 3,
      model: "test-model",
      effort: "low",
      language: "auto",
      pull: false,
      json: true,
      memoryMb: 4096,
      cpus: 1.5,
      pidsLimit: 64,
      timeoutMs: 30_000,
    },
  );
  assert.equal(parseReviewPlanArguments([]), null);
  for (const flags of [
    ["extra"],
    ["--plan-file=another.md"],
    ["--repo", "--json"],
    ["--engine=fixture"],
    ["--language=de"],
    ["--effort=max"],
    ["--credential=invalid_mode"],
    ["--json=true"],
    ["--json", "--json"],
    ["--cpus=0"],
    ["--memory-mb=0"],
    ["--pids-limit=1.5"],
    ["--lock-wait=-1"],
    ["--timeout-seconds=0"],
    ["--timeout-seconds=2147484"],
  ])
    assert.equal(
      parseReviewPlanArguments(["--plan-file=plan.md", ...flags]),
      null,
      flags.join(" "),
    );
});

test("CLI dispatch supports help, usage errors and one structured technical failure", () => {
  const cli = (...argv: string[]) =>
    spawnSync(process.execPath, [cliPath, "review-plan", ...argv], { encoding: "utf8" });
  const help = cli("--help");
  assert.equal(help.status, 0);
  assert.match(help.stdout, /^Usage: grom review-plan/u);
  const missing = cli("--json");
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /^Usage: grom review-plan/u);
  const failure = cli("--json", "--plan-file", join(tmpdir(), "does-not-exist", "plan.md"));
  assert.equal(failure.status, 1, failure.stderr);
  const report: unknown = JSON.parse(failure.stdout);
  assert.ok(isPlanReviewReport(report));
  assert.equal(report.status, "failure");
  assert.equal(report.base_sha, null);
});

test("schema closes success, failure and nested objects", () => {
  const report = fixture("valid/minimal");
  assert.ok(isPlanReviewReport(report));
  assert.equal(report.status, "success");
  assert.equal(isPlanReviewReport(fixture("invalid/bad-schema")), false);
  assert.equal(
    isPlanReviewReport({ ...report, coverage: { ...report.coverage, invented: [] } }),
    false,
  );
  assert.equal(
    isPlanReviewReport({
      ...report,
      findings: [
        {
          severity: "low",
          category: "testing",
          target_section_or_path: "# Dispatcher",
          evidence: [{ kind: "plan", quote: "Dispatcher", injected: true }],
          recommendation: "Name the test.",
        },
      ],
    }),
    false,
  );
  const failure = {
    schema_version: "plan-review.v1",
    status: "failure",
    base_sha: null,
    diagnostics: { duration_ms: 0, code: "setup_error", message: "Missing image." },
  };
  assert.ok(isPlanReviewReport(failure));
  assert.equal(isPlanReviewReport({ ...failure, verdict: "approve" }), false);
});

test("invalid UTF-8, directories and FIFOs fail before adapter setup", async (t) => {
  const setup = checkout(t);
  const failIfCalled = async () => {
    throw new Error("unexpected adapter setup");
  };
  rmSync(join(setup.root, "plan.md"));
  mkdirSync(join(setup.root, "plan.md"));
  const directory = await run(setup, failIfCalled, "--json");
  assert.equal(directory.code, 1);
  assert.match(directory.stdout, /not a regular file/u);
  rmSync(join(setup.root, "plan.md"), { recursive: true });
  writeFileSync(join(setup.root, "plan.md"), Buffer.from([0xc3, 0x28]));
  const invalid = await run(setup, failIfCalled, "--json");
  assert.equal(invalid.code, 1);
  assert.match(invalid.stdout, /not valid UTF-8/u);
  rmSync(join(setup.root, "plan.md"));
  execFileSync("mkfifo", [join(setup.root, "plan.md")]);
  const fifo = spawnSync(
    process.execPath,
    [cliPath, "review-plan", "--plan-file=plan.md", "--json"],
    { cwd: setup.root, encoding: "utf8", timeout: 3000 },
  );
  assert.equal(fifo.status, 1, fifo.error?.message);
  assert.match(fifo.stdout, /not a regular file/u);
});

test("base resolution uses stored remote HEAD, local default, then the current commit", (t) => {
  const setup = checkout(t);
  setup.git("update-ref", "refs/heads/main", setup.head);
  assert.equal(resolveDefaultBase(setup.repo), setup.base);
  setup.git("symbolic-ref", "--delete", "refs/remotes/origin/HEAD");
  assert.equal(resolveDefaultBase(setup.repo), setup.head);
  setup.git("branch", "-D", "main");
  assert.equal(resolveDefaultBase(setup.repo), setup.head);
});

test("fixture workflow reports insufficient evidence against the explicit base and cleans the snapshot", async (t) => {
  const setup = checkout(t);
  let snapshotPath = "";
  const fixtureEngine = new FixtureReviewEngine();
  const result = await run(
    setup,
    async () => ({
      adapter: {
        descriptor: fixtureEngine.descriptor,
        execute: async (request, signal) => {
          snapshotPath = request.snapshot.path;
          assert.equal(request.workflow, "plan_review");
          assert.equal(request.baseSha, setup.head);
          assert.equal(
            readFileSync(join(snapshotPath, "src/dispatch.ts"), "utf8"),
            "export const dispatch = () => 'head';\n",
          );
          assert.equal(existsSync(join(snapshotPath, ".git")), false);
          assert.equal(existsSync(join(snapshotPath, "src/untracked.ts")), false);
          assert.equal("reviewArtifacts" in request.snapshot, false);
          assert.equal("repository" in request, false);
          assert.equal("installationId" in request, false);
          return fixtureEngine.execute(request, signal);
        },
      },
      cleanup: () => {},
      toolCallCounts: () => ({}),
    }),
    "--engine=codex",
    "--base=HEAD",
    "--json",
  );
  assert.equal(result.code, 0, result.stdout);
  const report: unknown = JSON.parse(result.stdout);
  assert.ok(isPlanReviewReport(report));
  assert.equal(report.status, "success");
  assert.equal(report.verdict, "insufficient_evidence");
  assert.equal(report.base_sha, setup.head);
  assert.deepEqual(report.usage, { weighted_tokens: 0, tool_calls: 0 });
  assert.equal(existsSync(snapshotPath), false);
  assert.equal(setup.git("rev-parse", "HEAD"), setup.head);
  assert.match(readFileSync(join(setup.repo, "src/dispatch.ts"), "utf8"), /dirty/u);
});

type EvidenceMode =
  | "approve"
  | "uncertain"
  | "valid"
  | "wrong_range"
  | "fabricated_path"
  | "uncited_policy"
  | "revise_with_unverified"
  | "approve_with_unverified"
  | "approve_with_finding"
  | "past_eof"
  | "approve_with_open_questions"
  | "adjacent_reads"
  | "operator_out_of_bounds";

function providerFactory(mode: EvidenceMode = "valid"): AdapterFactory {
  return async (input) => {
    const { provider, model, effort, providerImage: image } = input;
    assert.equal(effort, "low");
    assert.equal(model, "fixture-model");
    assert.equal(input.sandboxResources?.cpus, 1.5);
    assert.equal(input.sandboxResources?.pidsLimit, 64);
    assert.equal(input.sandboxResources?.memoryBytes, 4096 * 1024 ** 2);
    const turnDriver: AgenticTurnDriver = {
      cacheSemantics: provider,
      runTurn: async (turn) => {
        assert.match(turn.baseInstructions, /untrusted operator_input/u);
        assert.deepEqual(turn.outputSchema, planReviewTurnOutputSchema);
        assert.deepEqual(
          turn.tools.map(({ name }) => name),
          ["repo_tree", "repo_read", "repo_search"],
        );
        assert.equal(turn.disableHostedWeb, true);
        assert.equal(turn.canCompleteReview(), true);
        assert.ok(turn.budgets.deadlineAtMs - Date.now() <= 30_000);
        assert.match(turn.prompt, /Keep the dispatcher synchronous/u);
        assert.match(turn.prompt, /1:Preserve the current dispatch behavior/u);
        assert.match(turn.prompt, /1:# Dispatcher\\n2:Extend the dispatch function/u);
        assert.doesNotMatch(
          turn.prompt,
          /pullRequestNumber|issueNumber|mergeBaseSha|reviewArtifacts/u,
        );
        const toolTrace: CodexDynamicToolTrace[] = [];
        const call = async (tool: string, argumentsValue: JsonValue) => {
          const ordinal = toolTrace.length;
          const callId = String(ordinal);
          const result = await turn.executeTool({ callId, tool, arguments: argumentsValue });
          toolTrace.push({
            ordinal,
            callId,
            tool,
            arguments: argumentsValue,
            responseDigest: digestJson(result.content),
            success: result.success,
            ...(result.observation === undefined ? {} : { observation: result.observation }),
          });
          return result;
        };
        assert.equal((await call("repo_shell", { command: "touch unwanted" })).success, false);
        assert.equal((await call("repo_diff", { path: "src/dispatch.ts" })).success, false);
        assert.equal((await call("repo_read", { path: "src/untracked.ts" })).success, false);
        assert.equal((await call("repo_read", { path: "../plan.md" })).success, false);
        const tree = await call("repo_tree", { maxDepth: 3 });
        assert.equal(tree.success, true);
        assert.match(tree.content, /src\/dispatch\.ts/u);
        const search = await call("repo_search", { query: "dispatch = " });
        assert.match(search.content, /'base'/u);
        assert.doesNotMatch(search.content, /'head'|'dirty'/u);
        const read = await call(
          "repo_read",
          mode === "past_eof"
            ? { path: "src/dispatch.ts", startLine: 1 }
            : { endLine: 1, path: "src/dispatch.ts", startLine: 1 },
        );
        assert.equal(read.success, true);
        assert.match(read.content, /'base'/u);
        if (mode === "adjacent_reads") {
          const read2 = await call("repo_read", {
            path: "src/dispatch.ts",
            startLine: 2,
            endLine: 2,
          });
          assert.equal(read2.success, true);
        }
        const citation = {
          kind: "repository" as const,
          path: mode === "fabricated_path" ? "src/missing.ts" : "src/dispatch.ts",
          start_line: 1,
          end_line:
            mode === "wrong_range" || mode === "adjacent_reads"
              ? 2
              : mode === "past_eof"
                ? 999_999
                : 1,
        };
        const operatorCitation =
          mode === "operator_out_of_bounds"
            ? { kind: "plan" as const, start_line: 99, end_line: 100 }
            : { kind: "plan" as const, start_line: 2, end_line: 2 };
        const isApproveLike =
          mode === "approve" ||
          mode === "approve_with_open_questions" ||
          mode === "approve_with_unverified" ||
          mode === "approve_with_finding";
        return {
          toolTrace,
          usage: {
            inputTokens: 10,
            cachedInputTokens: 0,
            cacheWriteInputTokens: 0,
            outputTokens: 8,
          },
          rawOutput: {
            verdict: isApproveLike
              ? "approve"
              : mode === "uncertain"
                ? "insufficient_evidence"
                : "revise",
            findings:
              mode === "approve" ||
              mode === "approve_with_open_questions" ||
              mode === "approve_with_unverified" ||
              mode === "uncertain"
                ? []
                : [
                    {
                      severity: "medium",
                      category: mode === "uncited_policy" ? "policy" : "testing",
                      target_section_or_path: "# Dispatcher",
                      evidence: [citation, operatorCitation],
                      recommendation: "Add a compatibility test for the existing return value.",
                    },
                  ],
            missing_prerequisites:
              isApproveLike || mode === "uncertain" ? [] : ["A compatibility test case"],
            open_questions: mode === "approve" ? [] : ["Is the new input optional?"],
            scope_assessment: "The dispatcher is the relevant boundary.",
            unverified_claims:
              mode === "revise_with_unverified" ||
              mode === "uncertain" ||
              mode === "approve_with_unverified"
                ? ["The migration ordering"]
                : [],
          },
        };
      },
    };
    const common = { image, model, effort, forbiddenCredentialValues: [] };
    const adapter =
      provider === "claude"
        ? new ClaudeSubscriptionEngine({ ...common, turnDriver })
        : new CodexSubscriptionEngine({
            ...common,
            agenticReviewRunner: new CodexAgenticReviewRunner({
              providerImage: image,
              model,
              effort,
              forbiddenCredentialValues: [],
              outputSchema: planReviewTurnOutputSchema,
              turnDriver,
            }),
          });
    return { adapter, cleanup: () => {}, toolCallCounts: () => ({}) };
  };
}

const reviewFlags = [
  "--task-file=task.md",
  "--model=fixture-model",
  "--effort=low",
  "--timeout-seconds=30",
  "--memory-mb=4096",
  "--cpus=1.5",
  "--pids-limit=64",
];

test("both providers use one typed plan contract and read the unchanged exact base", async (t) => {
  const setup = checkout(t);
  const codex = await run(setup, providerFactory(), ...reviewFlags, "--json", "--engine=codex");
  assert.equal(codex.code, 0, codex.stdout);
  const report: unknown = JSON.parse(codex.stdout);
  assert.ok(isPlanReviewReport(report));
  assert.equal(report.status, "success");
  assert.equal(report.verdict, "revise");
  assert.equal(report.base_sha, setup.base);
  assert.equal(report.usage.tool_calls, 7);
  const firstEvidence = report.findings[0]?.evidence[0];
  assert.equal(firstEvidence?.kind, "repository");
  assert.equal(firstEvidence.quote, "export const dispatch = () => 'base';");
  assert.equal(firstEvidence.verified, true);
  assert.match(String(firstEvidence.content_digest), /^sha256:[a-f0-9]{64}$/u);
  assert.equal(report.findings[0]?.evidence[1]?.quote, "Extend the dispatch function.");
  assert.equal(report.coverage.complete, true);
  assert.equal(report.diagnostics.engine, "codex");
  assert.equal(report.diagnostics.model, "fixture-model");
  assert.equal(report.diagnostics.effort, "low");
  const claude = await run(setup, providerFactory(), ...reviewFlags, "--engine=claude");
  assert.equal(claude.code, 0, claude.stdout);
  for (const value of [
    "# GROM plan review",
    setup.base,
    "revise",
    "Findings",
    "Missing prerequisites",
    "Open questions",
    "src/dispatch.ts:1",
    "compatibility test",
    "Weighted tokens",
  ])
    assert.ok(claude.stdout.includes(value), value);
});

test("unverified citations degrade per item without discarding the review and block approve", async (t) => {
  const setup = checkout(t);
  for (const mode of [
    "wrong_range",
    "fabricated_path",
    "uncited_policy",
    "past_eof",
    "operator_out_of_bounds",
  ] as const) {
    const result = await run(
      setup,
      providerFactory(mode),
      ...reviewFlags,
      "--json",
      "--engine=codex",
    );
    assert.equal(result.code, 0, `${mode}: ${result.stdout}`);
    const report = JSON.parse(result.stdout) as {
      status: string;
      verdict: string;
      coverage: { complete?: boolean };
      findings: { evidence: { verified?: boolean; unverified_reason?: string }[] }[];
    };
    assert.ok(isPlanReviewReport(report));
    assert.equal(report.status, "success");
    assert.equal(report.verdict, "revise");
    assert.equal(report.coverage.complete, false);
    const hasUnverified = report.findings[0]?.evidence.some((item) => item.verified === false);
    if (mode !== "uncited_policy") {
      assert.equal(hasUnverified, true, mode);
    }
  }
  const adjacent = await run(
    setup,
    providerFactory("adjacent_reads"),
    ...reviewFlags,
    "--json",
    "--engine=codex",
  );
  assert.equal(adjacent.code, 0, adjacent.stdout);
  const adjacentReport = JSON.parse(adjacent.stdout) as {
    findings: { evidence: { verified?: boolean; quote: string }[] }[];
  };
  assert.equal(adjacentReport.findings[0]?.evidence[0]?.verified, true);
  assert.equal(
    adjacentReport.findings[0]?.evidence[0]?.quote,
    "export const dispatch = () => 'base';\nexport const other = 1;",
  );
});

test("verdict guardrails allow revise with unverified_claims while blocking false approve", async (t) => {
  const setup = checkout(t);
  const reviseWithGap = await run(
    setup,
    providerFactory("revise_with_unverified"),
    ...reviewFlags,
    "--json",
    "--engine=codex",
  );
  assert.equal(reviseWithGap.code, 0, reviseWithGap.stdout);
  const reviseReport = JSON.parse(reviseWithGap.stdout) as {
    verdict: string;
    coverage: { complete?: boolean; unverified_claims: string[] };
  };
  assert.equal(reviseReport.verdict, "revise");
  assert.equal(reviseReport.coverage.complete, false);
  assert.deepEqual(reviseReport.coverage.unverified_claims, ["The migration ordering"]);

  const approveWithGap = await run(
    setup,
    providerFactory("approve_with_unverified"),
    ...reviewFlags,
    "--json",
    "--engine=codex",
  );
  assert.equal(approveWithGap.code, 0, approveWithGap.stdout);
  assert.equal(
    (JSON.parse(approveWithGap.stdout) as { verdict: string }).verdict,
    "insufficient_evidence",
  );

  const approveWithFinding = await run(
    setup,
    providerFactory("approve_with_finding"),
    ...reviewFlags,
    "--json",
    "--engine=codex",
  );
  assert.equal(approveWithFinding.code, 0, approveWithFinding.stdout);
  assert.equal((JSON.parse(approveWithFinding.stdout) as { verdict: string }).verdict, "revise");

  const approveWithOpenQuestions = await run(
    setup,
    providerFactory("approve_with_open_questions"),
    ...reviewFlags,
    "--json",
    "--engine=codex",
  );
  assert.equal(approveWithOpenQuestions.code, 0, approveWithOpenQuestions.stdout);
  assert.equal(
    (JSON.parse(approveWithOpenQuestions.stdout) as { verdict: string }).verdict,
    "approve",
  );
});

test("known credentials in operator input are rejected before the adapter starts", async (t) => {
  const setup = checkout(t);
  writeFileSync(join(setup.root, "plan.md"), String(setup.deps.environment?.OPENAI_API_KEY));
  let called = false;
  const result = await run(
    setup,
    async () => {
      called = true;
      throw new Error("unexpected adapter setup");
    },
    "--json",
  );
  assert.equal(called, false);
  assert.equal(result.code, 1);
  assert.match(result.stdout, /known credential value/u);
  assert.doesNotMatch(result.stdout + result.stderr, /fixture-provider-key/u);
});

test("approval needs cited coverage, and a material gap remains visible in Markdown", async (t) => {
  const setup = checkout(t);
  const approved = await run(
    setup,
    providerFactory("approve"),
    ...reviewFlags,
    "--json",
    "--engine=codex",
  );
  assert.equal(approved.code, 0, approved.stdout);
  const report: unknown = JSON.parse(approved.stdout);
  assert.ok(isPlanReviewReport(report));
  assert.equal(report.status, "success");
  assert.equal(report.verdict, "approve");
  const uncertain = await run(
    setup,
    providerFactory("uncertain"),
    ...reviewFlags,
    "--engine=claude",
  );
  assert.equal(uncertain.code, 0, uncertain.stdout);
  assert.match(uncertain.stdout, /insufficient_evidence/u);
  assert.match(uncertain.stdout, /Unverified claims\n\n- The migration ordering/u);
});

test("renderPlanReview strips terminal control characters while preserving tabs and newlines", () => {
  const rendered = renderPlanReview(
    {
      schema_version: "plan-review.v1",
      status: "success",
      base_sha: "a".repeat(40),
      verdict: "approve",
      findings: [],
      missing_prerequisites: [],
      open_questions: [],
      scope_assessment: "Line 1\n\tIndented\u001b[31mRed\u0007\u009bReset\r",
      coverage: {
        verified_claims: [
          {
            claim: "Claim\u001b]0;title\u0007",
            evidence: [
              {
                kind: "repository",
                path: "src/app.ts",
                evidence_id: "ev-1",
                content_digest: "b".repeat(64),
                start_line: 1,
                end_line: 2,
                quote: "ok",
              },
            ],
          },
        ],
        unverified_claims: [],
      },
      usage: { weighted_tokens: 100, tool_calls: 1 },
      diagnostics: { duration_ms: 10 },
    },
    "en",
  );
  assert.match(rendered, /Line 1\n\tIndented\[31mRedReset/u);
  assert.equal(rendered.includes("\u001b"), false);
  assert.equal(rendered.includes("\u0007"), false);
  assert.equal(rendered.includes("\u009b"), false);
  assert.equal(rendered.includes("\r"), false);
});

test("parseReviewPlanArguments parses --image, --compute-image, and --pull", () => {
  const parsed = args("--image=provider:v1", "--compute-image=compute:v1", "--pull");
  assert.equal(parsed.image, "provider:v1");
  assert.equal(parsed.computeImage, "compute:v1");
  assert.equal(parsed.pull, true);
});

test("repo_read 1000-line cap prevents citing unobserved line 1001", async (t) => {
  const setup = checkout(t);
  const longLines = Array.from(
    { length: 1005 },
    (_, i) => `export const line${String(i + 1)} = ${String(i + 1)};`,
  ).join("\n");
  writeFileSync(join(setup.repo, "src", "long.ts"), `${longLines}\n`);
  setup.git("add", "src/long.ts");
  setup.git("commit", "-m", "Add long file");
  const head = setup.git("rev-parse", "HEAD");
  const factory: AdapterFactory = async (input) => {
    const adapter = new CodexSubscriptionEngine({
      image,
      model: input.model,
      effort: input.effort,
      forbiddenCredentialValues: [],
      agenticReviewRunner: new CodexAgenticReviewRunner({
        providerImage: image,
        model: input.model,
        effort: input.effort,
        forbiddenCredentialValues: [],
        outputSchema: planReviewTurnOutputSchema,
        turnDriver: {
          cacheSemantics: "codex",
          runTurn: async (turn) => {
            await turn.executeTool({
              callId: "1",
              tool: "repo_read",
              arguments: { path: "src/long.ts", startLine: 1 },
            });
            return {
              toolTrace: [],
              usage: {
                inputTokens: 10,
                cachedInputTokens: 0,
                cacheWriteInputTokens: 0,
                outputTokens: 5,
              },
              rawOutput: {
                verdict: "approve",
                findings: [
                  {
                    severity: "info",
                    category: "correctness",
                    target_section_or_path: "src/long.ts",
                    evidence: [
                      { kind: "repository", path: "src/long.ts", start_line: 1001, end_line: 1001 },
                    ],
                    recommendation: "Note line 1001.",
                  },
                ],
                missing_prerequisites: [],
                open_questions: [],
                scope_assessment: "Checked long file.",
                unverified_claims: [],
              },
            };
          },
        },
      }),
    });
    return { adapter, cleanup: () => {}, toolCallCounts: () => ({}) };
  };
  const result = await run(
    setup,
    factory,
    ...reviewFlags,
    `--base=${head}`,
    "--json",
    "--engine=codex",
  );
  assert.equal(result.code, 0, result.stdout);
  const report = JSON.parse(result.stdout) as {
    verdict: string;
    coverage: { complete?: boolean };
    findings: { evidence: { verified?: boolean; unverified_reason?: string }[] }[];
  };
  assert.equal(report.findings[0]?.evidence[0]?.verified, false);
  assert.equal(report.findings[0]?.evidence[0]?.unverified_reason, "range_not_observed");
  assert.equal(report.coverage.complete, false);
  assert.equal(report.verdict, "insufficient_evidence");
});

test("structural_conflicts in instructionManifest forces insufficient_evidence even on revise", async () => {
  const report = await validatePlanReviewResult({
    request: {
      protocolVersion: "engine-adapter.v1",
      workflow: "plan_review",
      outputContractVersion: "plan-review.v1",
      outputSchemaId: "urn:grom:schema:plan-review:v1",
      invocationId: "inv-1",
      runId: "run-1",
      attemptId: "att-1",
      attemptNumber: 1,
      idempotencyKey: "key-1",
      baseSha: "a".repeat(40),
      policyHash: `sha256:${"b".repeat(64)}`,
      configurationHash: `sha256:${"c".repeat(64)}`,
      outputLanguage: "en",
      contextManifestDigest: `sha256:${"d".repeat(64)}`,
      contextManifest: {},
      prompt: { content: "{}", digest: `sha256:${"e".repeat(64)}` },
      snapshot: { kind: "read_only_checkout", path: "/tmp/repo" },
      requestedEngine: {
        adapterId: "codex-subscription",
        model: "gpt-6.2-sol",
        credentialMode: "chatgpt_subscription",
      },
      budgets: {
        deadlineAtMs: Date.now() + 60_000,
        maxOutputBytes: 1024,
        maxWeightedTokens: 1000,
        maxCostMicrounits: 0,
      },
    },
    result: {
      protocolVersion: "engine-adapter.v1",
      workflow: "plan_review",
      outputContractVersion: "plan-review.v1",
      outputSchemaId: "urn:grom:schema:plan-review:v1",
      engine: {
        adapterId: "codex-subscription",
        adapterVersion: "1",
        model: "gpt-6.2-sol",
        credentialMode: "chatgpt_subscription",
        quotaVisibility: "readable",
      },
      usage: { weightedTokens: 10, toolCalls: 0, costMicrounits: 0 },
      responseDigest: `sha256:${"f".repeat(64)}`,
      deliveredRanges: [],
      rawOutput: {
        verdict: "revise",
        findings: [],
        missing_prerequisites: ["Fix conflict"],
        open_questions: [],
        scope_assessment: "Conflict detected.",
        unverified_claims: [],
      },
    },
    snapshot: { tree: [], read: async () => ({ content: "" }) } as never,
    instructionManifest: {
      entries: [],
      omissions: [],
      structural_conflicts: [{ path: "AGENTS.md", reason: "conflicting_rule" }] as never,
    } as never,
    plan: "Plan line 1",
    task: undefined,
    knownSecrets: [],
    durationMs: 12,
    engine: "codex",
    model: "gpt-6.2-sol",
    effort: "low",
  });
  assert.equal(report.verdict, "insufficient_evidence");
  assert.equal(report.coverage.complete, false);
});

test("zero-observation approve and unconfirmed-only revise downgrade to insufficient_evidence", async () => {
  const baseInput = {
    request: {
      protocolVersion: "engine-adapter.v1" as const,
      workflow: "plan_review" as const,
      outputContractVersion: "plan-review.v1" as const,
      outputSchemaId: "urn:grom:schema:plan-review:v1" as const,
      invocationId: "inv-2",
      runId: "run-2",
      attemptId: "att-2",
      attemptNumber: 1,
      idempotencyKey: "key-2",
      baseSha: "a".repeat(40),
      policyHash: `sha256:${"b".repeat(64)}`,
      configurationHash: `sha256:${"c".repeat(64)}`,
      outputLanguage: "en" as const,
      contextManifestDigest: `sha256:${"d".repeat(64)}`,
      contextManifest: {},
      prompt: { content: "{}", digest: `sha256:${"e".repeat(64)}` },
      snapshot: { kind: "read_only_checkout" as const, path: "/tmp/repo" },
      requestedEngine: {
        adapterId: "codex-subscription",
        model: "gpt-6.2-sol",
        credentialMode: "chatgpt_subscription",
      },
      budgets: {
        deadlineAtMs: Date.now() + 60_000,
        maxOutputBytes: 1024,
        maxWeightedTokens: 1000,
        maxCostMicrounits: 0,
      },
    },
    snapshot: {
      tree: [{ path: "src/app.ts", type: "blob" }],
      read: async () => ({ content: "" }),
    } as never,
    instructionManifest: { entries: [], omissions: [], structural_conflicts: [] } as never,
    plan: "Plan line 1",
    task: undefined,
    knownSecrets: [],
    durationMs: 12,
  };
  const zeroObsApprove = await validatePlanReviewResult({
    ...baseInput,
    result: {
      protocolVersion: "engine-adapter.v1",
      workflow: "plan_review",
      outputContractVersion: "plan-review.v1",
      outputSchemaId: "urn:grom:schema:plan-review:v1",
      engine: {
        adapterId: "codex-subscription",
        adapterVersion: "1",
        model: "gpt-6.2-sol",
        credentialMode: "chatgpt_subscription",
        quotaVisibility: "readable",
      },
      usage: { weightedTokens: 10, toolCalls: 0, costMicrounits: 0 },
      responseDigest: `sha256:${"f".repeat(64)}`,
      deliveredRanges: [],
      rawOutput: {
        verdict: "approve",
        findings: [],
        missing_prerequisites: [],
        open_questions: [],
        scope_assessment: "Looks fine.",
        unverified_claims: [],
      },
    },
  });
  assert.equal(zeroObsApprove.verdict, "insufficient_evidence");
  assert.equal(zeroObsApprove.coverage.complete, false);

  const unconfirmedRevise = await validatePlanReviewResult({
    ...baseInput,
    result: {
      protocolVersion: "engine-adapter.v1",
      workflow: "plan_review",
      outputContractVersion: "plan-review.v1",
      outputSchemaId: "urn:grom:schema:plan-review:v1",
      engine: {
        adapterId: "codex-subscription",
        adapterVersion: "1",
        model: "gpt-6.2-sol",
        credentialMode: "chatgpt_subscription",
        quotaVisibility: "readable",
      },
      usage: { weightedTokens: 10, toolCalls: 0, costMicrounits: 0 },
      responseDigest: `sha256:${"f".repeat(64)}`,
      deliveredRanges: [],
      rawOutput: {
        verdict: "revise",
        findings: [
          {
            severity: "high",
            category: "correctness",
            target_section_or_path: "src/missing.ts",
            evidence: [{ kind: "repository", path: "src/missing.ts", start_line: 1, end_line: 1 }],
            recommendation: "Fix it.",
          },
        ],
        missing_prerequisites: [],
        open_questions: [],
        scope_assessment: "Unverified finding only.",
        unverified_claims: [],
      },
    },
  });
  assert.equal(unconfirmedRevise.verdict, "insufficient_evidence");
  assert.equal(unconfirmedRevise.findings[0]?.evidence[0]?.verified, false);
});
