import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { digestJson } from "./engines/contract.js";
import { normalizedFindingFingerprint } from "./finding-fingerprint.js";
import type { ReviewFindingV5 } from "./review-validation.js";

test("specification stand builds the production-shaped exact-base context without inference", () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-specification-stand-"));
  try {
    const repository = join(directory, "repository");
    execFileSync("git", ["init", "--quiet", repository]);
    execFileSync("git", ["config", "user.email", "stand@example.invalid"], { cwd: repository });
    execFileSync("git", ["config", "user.name", "Stand fixture"], { cwd: repository });
    writeFileSync(join(repository, "README.md"), "# Exact-base fixture\n");
    execFileSync("git", ["add", "README.md"], { cwd: repository });
    execFileSync("git", ["commit", "--quiet", "--no-gpg-sign", "-m", "fixture"], {
      cwd: repository,
      env: {
        ...process.env,
        GIT_AUTHOR_DATE: "2026-09-14T00:00:00Z",
        GIT_COMMITTER_DATE: "2026-09-14T00:00:00Z",
      },
    });
    const revision = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: repository,
      encoding: "utf8",
    }).trim();
    const inputPath = join(directory, "issue.json");
    const issue = {
      number: 1036,
      title: "Make status transitions atomic",
      body: "Specify the exact-base implementation plan.",
      state: "open",
      labels: ["enhancement"],
      assignees: [],
      milestone: null,
      relationships: {
        parent: null,
        sub_issues: [],
        blocked_by: [],
        blocking: [],
        availability: { sub_issues: true, blocked_by: true, blocking: true },
      },
      comments: [],
      prior_grom_comments: [],
    };
    const targetRevisionDigest = digestJson({
      version: "issue-conversation-revision.v4",
      installationId: "10",
      repositoryId: "20",
      issueNumber: issue.number,
      title: issue.title,
      body: issue.body,
      state: "open",
      comments: [],
    });
    const input = {
      schema_version: "stand-issue-specification-case.v1",
      installation_id: "10",
      repository: {
        id: "20",
        owner: "example",
        name: "repository",
        default_branch: "main",
      },
      expected_base_sha: revision,
      target_revision_digest: targetRevisionDigest,
      context_retrieved_at: "2026-09-14T00:00:00Z",
      production_run_id: "live-triage-production-fixture",
      prior_subject_state: null,
      duplicate_evidence: {
        retrieved_at: "2026-09-14T00:00:01Z",
        items: [],
      },
      expected_context_manifest_digest:
        "sha256:a4b95ec5d3ad244ba6c3485b7d2dae4967ed9b17e6e019df109b745672c51161",
      specification_revision: 3,
      issue,
      issue_analysis: {
        schema_version: "issue-analysis.v1",
        disposition: "ready_for_specification",
        title: "Atomic status transitions",
        summary: "The repository needs one atomic transition boundary.",
        direction: ["Trace every writer of the changed state."],
        evidence_refs: ["README.md"],
        unknowns: [],
        metadata: { labels: ["enhancement"], size: null },
      },
    };
    const runContext = (candidate: Record<string, unknown>) => {
      writeFileSync(inputPath, JSON.stringify(candidate));
      return spawnSync(
        process.execPath,
        [
          "scripts/local-stand.mjs",
          revision,
          `--repo-root=${repository}`,
          `--issue-input=${inputPath}`,
          "--stage=context",
        ],
        { cwd: resolve("."), encoding: "utf8" },
      );
    };
    const sealedInput = input;
    const result = runContext(sealedInput);

    assert.equal(result.status, 0, result.stderr);
    const output = result.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.equal(output.length, 2);
    assert.deepEqual(output[0], {
      stage: "source",
      repository: "example/repository",
      baseSha: revision,
      headSha: revision,
      mergeBaseSha: revision,
      changedFiles: 0,
      inventoryDigest: "sha256:4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945",
      diffBytes: 0,
      diffDigest: "sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      omissions: [],
    });
    assert.equal(output[1]?.stage, "context");
    assert.equal(output[1]?.workflow, "issue_specification");
    assert.equal(output[1]?.repository, "example/repository");
    assert.equal(output[1]?.issueNumber, 1036);
    assert.equal(output[1]?.baseSha, revision);
    assert.equal(output[1]?.targetRevisionDigest, targetRevisionDigest);
    assert.deepEqual(output[1]?.instructionPaths, ["README.md"]);

    const repeated = spawnSync(
      process.execPath,
      [
        "scripts/local-stand.mjs",
        revision,
        `--repo-root=${repository}`,
        `--issue-input=${inputPath}`,
        "--stage=context",
      ],
      { cwd: resolve("."), encoding: "utf8" },
    );
    assert.equal(repeated.status, 0, repeated.stderr);
    const repeatedOutput = repeated.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.equal(repeatedOutput[1]?.manifestDigest, output[1]?.manifestDigest);

    writeFileSync(
      inputPath,
      JSON.stringify({ ...sealedInput, target_revision_typo: targetRevisionDigest }),
    );
    const unknown = spawnSync(
      process.execPath,
      [
        "scripts/local-stand.mjs",
        revision,
        `--repo-root=${repository}`,
        `--issue-input=${inputPath}`,
        "--stage=context",
      ],
      { cwd: resolve("."), encoding: "utf8" },
    );
    assert.equal(unknown.status, 2);
    assert.match(unknown.stderr, /target_revision_typo is not allowed/);

    const { target_revision_digest: _digest, ...missingDigest } = sealedInput;
    writeFileSync(inputPath, JSON.stringify(missingDigest));
    const missing = spawnSync(
      process.execPath,
      [
        "scripts/local-stand.mjs",
        revision,
        `--repo-root=${repository}`,
        `--issue-input=${inputPath}`,
        "--stage=context",
      ],
      { cwd: resolve("."), encoding: "utf8" },
    );
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /target_revision_digest is required/);

    const scalarPriorState = runContext({ ...sealedInput, prior_subject_state: "ready" });
    assert.equal(scalarPriorState.status, 2);
    assert.match(scalarPriorState.stderr, /prior_subject_state must be an object/);

    const duplicateCandidate = runContext({
      ...sealedInput,
      duplicate_evidence: {
        ...sealedInput.duplicate_evidence,
        items: [{ issue_number: 1000, match: "exact_title" }],
      },
    });
    assert.equal(duplicateCandidate.status, 2);
    assert.match(duplicateCandidate.stderr, /must be empty for a production Specification run/);

    const projectPromptInjection = runContext({ ...sealedInput, project_context: null });
    assert.equal(projectPromptInjection.status, 2);
    assert.match(projectPromptInjection.stderr, /project_context is not allowed/);

    const unsortedLabels = runContext({
      ...sealedInput,
      issue: { ...issue, labels: ["z", "a"] },
    });
    assert.equal(unsortedLabels.status, 2);
    assert.match(unsortedLabels.stderr, /issue.labels must use production lexical order/);

    const unavailableRelationships = runContext({
      ...sealedInput,
      issue: {
        ...issue,
        relationships: {
          ...issue.relationships,
          sub_issues: [
            {
              id: "31",
              repository: "example/repository",
              number: 1001,
              title: "Hidden sub-issue",
              state: "open",
            },
          ],
          availability: { ...issue.relationships.availability, sub_issues: false },
        },
      },
    });
    assert.equal(unavailableRelationships.status, 2);
    assert.match(unavailableRelationships.stderr, /sub_issues must be empty when unavailable/);

    const relationships = {
      ...issue.relationships,
      parent: {
        id: "30",
        repository: "example/repository",
        number: 1000,
        title: "Parent issue",
        state: "open",
      },
    };
    const relationshipDigest = digestJson({
      version: "issue-conversation-revision.v5",
      installationId: "10",
      repositoryId: "20",
      issueNumber: issue.number,
      title: issue.title,
      body: issue.body,
      state: "open",
      comments: [],
      relationships: {
        parent: { id: "30", repository: "example/repository", number: 1000 },
        subIssues: [],
        blockedBy: [],
        blocking: [],
        availability: { subIssues: true, blockedBy: true, blocking: true },
      },
    });
    const relatedInput = {
      ...sealedInput,
      target_revision_digest: relationshipDigest,
      issue: { ...issue, relationships },
      expected_context_manifest_digest: null,
    };
    const related = runContext(relatedInput);
    assert.equal(related.status, 0, related.stderr);
    const relatedOutput = related.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.equal(relatedOutput[1]?.targetRevisionDigest, relationshipDigest);

    const unsealedInput = { ...sealedInput, expected_context_manifest_digest: null };
    const unsealed = runContext(unsealedInput);
    assert.equal(unsealed.status, 0, unsealed.stderr);
    const unsealedOutput = unsealed.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.equal(unsealedOutput[1]?.manifestDigest, sealedInput.expected_context_manifest_digest);

    writeFileSync(inputPath, JSON.stringify(unsealedInput));
    const unsealedSpecification = spawnSync(
      process.execPath,
      [
        "scripts/local-stand.mjs",
        revision,
        `--repo-root=${repository}`,
        `--issue-input=${inputPath}`,
        "--stage=specification",
      ],
      { cwd: resolve("."), encoding: "utf8" },
    );
    assert.equal(unsealedSpecification.status, 2);
    assert.match(unsealedSpecification.stderr, /expected_context_manifest_digest is required/);

    const wrongRun = runContext({ ...sealedInput, production_run_id: "stand-specification" });
    assert.equal(wrongRun.status, 2);
    assert.match(wrongRun.stderr, /issue input expected context manifest/);

    writeFileSync(inputPath, JSON.stringify({ ...sealedInput, expected_base_sha: "0".repeat(40) }));
    const stale = spawnSync(
      process.execPath,
      [
        "scripts/local-stand.mjs",
        revision,
        `--repo-root=${repository}`,
        `--issue-input=${inputPath}`,
        "--stage=context",
      ],
      { cwd: resolve("."), encoding: "utf8" },
    );
    assert.equal(stale.status, 2);
    assert.match(stale.stderr, /issue input expected base/);

    writeFileSync(inputPath, JSON.stringify(sealedInput));
    const snapshotPath = join(directory, "occupied-snapshot.json");
    writeFileSync(snapshotPath, "occupied");
    const occupied = spawnSync(
      process.execPath,
      [
        "scripts/local-stand.mjs",
        revision,
        `--repo-root=${repository}`,
        `--issue-input=${inputPath}`,
        "--stage=specification",
        `--snapshot-output=${snapshotPath}`,
      ],
      { cwd: resolve("."), encoding: "utf8" },
    );
    assert.equal(occupied.status, 2);
    assert.match(occupied.stderr, /snapshot output cannot be reserved/);
    assert.equal(readFileSync(snapshotPath, "utf8"), "occupied");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the stand supplies previous findings to a repeated review using production identity rules", () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-prior-stand-"));
  try {
    const repository = join(directory, "repository");
    execFileSync("git", ["init", "--quiet", repository]);
    execFileSync("git", ["config", "user.email", "stand@example.invalid"], { cwd: repository });
    execFileSync("git", ["config", "user.name", "Stand fixture"], { cwd: repository });
    const commit = (files: Record<string, string>) => {
      for (const [path, content] of Object.entries(files)) {
        writeFileSync(join(repository, path), content);
      }
      execFileSync("git", ["add", "."], { cwd: repository });
      execFileSync("git", ["commit", "--quiet", "--no-gpg-sign", "-m", "fixture"], {
        cwd: repository,
      });
      return execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: repository,
        encoding: "utf8",
      }).trim();
    };
    // Without -z, Git quotes non-ASCII paths and the changed file can appear untouched.
    const changed = "изменён.ts";
    const base = commit({ [changed]: "export const a = 1;\n", "b.ts": "export const b = 1;\n" });
    const priorHead = commit({
      [changed]: "export const a = 2;\n",
      "b.ts": "export const b = 2;\n",
    });
    const head = commit({ [changed]: "export const a = 3;\n" });
    const finding = (path: string): ReviewFindingV5 => ({
      severity: "high",
      actionability: "required",
      category: "correctness",
      title: `Defect in ${path}`,
      body: `The value in ${path} is wrong.`,
      location: { type: "file", path, line: 1 },
      confidence: 0.9,
    });
    const snapshotPath = join(directory, "prior.json");
    writeFileSync(
      snapshotPath,
      JSON.stringify({
        review: { head_sha: priorHead, findings: [finding(changed), finding("b.ts")] },
        observations: [],
      }),
    );
    const contextArgs = [
      "scripts/local-stand.mjs",
      base,
      head,
      `--repo-root=${repository}`,
      "--repository=example/repository",
      "--stage=context",
      `--prior-from=${snapshotPath}`,
    ];
    const run = spawnSync(process.execPath, contextArgs, { cwd: resolve("."), encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    const context = run.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>)[1];
    const fingerprint = (path: string) =>
      normalizedFindingFingerprint({
        installationId: "1",
        repositoryId: "1",
        subjectNumber: 1,
        finding: finding(path),
      });
    assert.deepEqual(context?.priorFindings, [
      { fingerprint: fingerprint(changed), point_unchanged_since_prior_head: false },
      { fingerprint: fingerprint("b.ts"), point_unchanged_since_prior_head: true },
    ]);

    writeFileSync(
      snapshotPath,
      JSON.stringify({ review: { head_sha: "f".repeat(40), findings: [finding("b.ts")] } }),
    );
    const unreachable = spawnSync(process.execPath, contextArgs, {
      cwd: resolve("."),
      encoding: "utf8",
    });
    assert.equal(unreachable.status, 0, unreachable.stderr);
    assert.deepEqual(
      (JSON.parse(unreachable.stdout.trim().split("\n")[1] ?? "{}") as Record<string, unknown>)
        .priorFindings,
      [{ fingerprint: fingerprint("b.ts"), point_unchanged_since_prior_head: null }],
    );

    writeFileSync(snapshotPath, JSON.stringify({ review: { findings: [] } }));
    const malformed = spawnSync(
      process.execPath,
      [
        "scripts/local-stand.mjs",
        base,
        head,
        `--repo-root=${repository}`,
        "--stage=context",
        `--prior-from=${snapshotPath}`,
      ],
      { cwd: resolve("."), encoding: "utf8" },
    );
    assert.equal(malformed.status, 2);
    assert.match(malformed.stderr, /--prior-from must be a stand snapshot/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("analysis stand builds the production triage context and keeps its case closed", () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-analysis-stand-"));
  try {
    const repository = join(directory, "repository");
    execFileSync("git", ["init", "--quiet", repository]);
    execFileSync("git", ["config", "user.email", "stand@example.invalid"], { cwd: repository });
    execFileSync("git", ["config", "user.name", "Stand fixture"], { cwd: repository });
    writeFileSync(join(repository, "AGENTS.md"), "# Rules\n");
    execFileSync("git", ["add", "AGENTS.md"], { cwd: repository });
    execFileSync("git", ["commit", "--quiet", "--no-gpg-sign", "-m", "fixture"], {
      cwd: repository,
      env: {
        ...process.env,
        GIT_AUTHOR_DATE: "2026-10-07T00:00:00Z",
        GIT_COMMITTER_DATE: "2026-10-07T00:00:00Z",
      },
    });
    const revision = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: repository,
      encoding: "utf8",
    }).trim();
    const comments = [
      {
        id: "41",
        author: "maintainer",
        body: "Approved",
        updated_at: "2026-10-07T00:01:00Z",
      },
    ];
    const issue = {
      number: 1246,
      title: "Confirm launching the feature branch on staging",
      body: "The run starts only after operation approval.",
      state: "open",
      labels: ["chore"],
      assignees: ["maintainer"],
      milestone: null,
      relationships: {
        parent: null,
        sub_issues: [],
        blocked_by: [],
        blocking: [],
        availability: { sub_issues: true, blocked_by: true, blocking: true },
      },
      comments,
      prior_grom_comments: [],
    };
    const targetRevisionDigest = digestJson({
      version: "issue-conversation-revision.v4",
      installationId: "10",
      repositoryId: "20",
      issueNumber: issue.number,
      title: issue.title,
      body: issue.body,
      state: "open",
      comments: [
        { id: "41", author: "maintainer", body: "Approved", updatedAt: "2026-10-07T00:01:00Z" },
      ],
    });
    const inputPath = join(directory, "issue.json");
    const unsealed = {
      schema_version: "stand-issue-analysis-case.v1",
      installation_id: "10",
      repository: { id: "20", owner: "example", name: "repository", default_branch: "main" },
      expected_base_sha: revision,
      target_revision_digest: targetRevisionDigest,
      context_retrieved_at: "2026-10-07T00:02:00Z",
      production_run_id: "live-triage-production-fixture",
      prior_subject_state: null,
      duplicate_evidence: { retrieved_at: "2026-10-07T00:02:01Z", items: [] },
      expected_context_manifest_digest: null,
      issue,
    };
    const run = (
      candidate: Record<string, unknown>,
      stage: string,
      environment: Record<string, string> = {},
      extraArguments: readonly string[] = [],
    ) => {
      writeFileSync(inputPath, JSON.stringify(candidate));
      return spawnSync(
        process.execPath,
        [
          "scripts/local-stand.mjs",
          revision,
          `--repo-root=${repository}`,
          `--issue-input=${inputPath}`,
          `--stage=${stage}`,
          ...extraArguments,
        ],
        { cwd: resolve("."), encoding: "utf8", env: { ...process.env, ...environment } },
      );
    };
    const lines = (stdout: string) =>
      stdout
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);

    const context = run(unsealed, "context");
    assert.equal(context.status, 0, context.stderr);
    const output = lines(context.stdout);
    assert.equal(output.length, 2);
    assert.equal(output[1]?.stage, "context");
    assert.equal(output[1]?.workflow, "issue_triage");
    assert.equal(output[1]?.issueNumber, 1246);
    assert.equal(output[1]?.targetRevisionDigest, targetRevisionDigest);
    assert.deepEqual(output[1]?.instructionPaths, ["AGENTS.md"]);
    assert.match(String(output[1]?.manifestDigest), /^sha256:[a-f0-9]{64}$/u);
    assert.match(String(output[1]?.promptDigest), /^sha256:[a-f0-9]{64}$/u);

    const unsealedAnalysis = run(unsealed, "analysis");
    assert.equal(unsealedAnalysis.status, 2);
    assert.match(
      unsealedAnalysis.stderr,
      /expected_context_manifest_digest is required before --stage=analysis/,
    );

    const sealed = { ...unsealed, expected_context_manifest_digest: output[1]?.manifestDigest };
    const repeated = run(sealed, "context");
    assert.equal(repeated.status, 0, repeated.stderr);
    assert.equal(lines(repeated.stdout)[1]?.manifestDigest, output[1]?.manifestDigest);

    const wrongRun = run({ ...sealed, production_run_id: "stand-analysis" }, "context");
    assert.equal(wrongRun.status, 2);
    assert.match(wrongRun.stderr, /issue input expected context manifest/);

    const specificationField = run({ ...sealed, specification_revision: 1 }, "context");
    assert.equal(specificationField.status, 2);
    assert.match(specificationField.stderr, /specification_revision is not allowed/);

    const asSpecification = run(sealed, "specification");
    assert.equal(asSpecification.status, 2);
    assert.match(asSpecification.stderr, /specification stage requires/);

    const unknownCredential = run(sealed, "context", { GROM_STAND_CODEX_CREDENTIAL: "gateway" });
    assert.equal(unknownCredential.status, 2);
    assert.match(
      unknownCredential.stderr,
      /GROM_STAND_CODEX_CREDENTIAL must be subscription or api_key/,
    );

    // Fake digests pass image pinning; the credential check fails before any container starts.
    const images = {
      GROM_STAND_CLAUDE_IMAGE: `sha256:${"a".repeat(64)}`,
      GROM_STAND_CODEX_IMAGE: `sha256:${"b".repeat(64)}`,
      GROM_STAND_COMPUTE_IMAGE: `sha256:${"c".repeat(64)}`,
    };
    const claudeWithoutKey = run(sealed, "analysis", {
      ...images,
      GROM_STAND_CLAUDE_CREDENTIAL: "api_key",
      ANTHROPIC_API_KEY: "",
    });
    assert.equal(claudeWithoutKey.status, 2);
    assert.match(claudeWithoutKey.stderr, /Claude api_key stand requires ANTHROPIC_API_KEY/);

    const unknownRuntime = run(sealed, "context", { GROM_STAND_CLAUDE_RUNTIME: "claude_code" });
    assert.equal(unknownRuntime.status, 2);
    assert.match(
      unknownRuntime.stderr,
      /GROM_STAND_CLAUDE_RUNTIME must be agent_sdk or messages_api/,
    );

    // The Messages client never reads CLAUDE_CODE_OAUTH_TOKEN, and a header that carries no
    // credential does not authenticate it either.
    const messagesGateway = {
      ...images,
      GROM_STAND_CLAUDE_RUNTIME: "messages_api",
      GROM_STAND_CLAUDE_CREDENTIAL: "gateway",
      ANTHROPIC_BASE_URL: "https://gateway.example.invalid",
      ANTHROPIC_AUTH_TOKEN: "",
    };
    for (const credentials of [
      { CLAUDE_CODE_OAUTH_TOKEN: "stand-oauth-token-placeholder", ANTHROPIC_CUSTOM_HEADERS: "" },
      { CLAUDE_CODE_OAUTH_TOKEN: "", ANTHROPIC_CUSTOM_HEADERS: "x-gateway-route: review" },
    ]) {
      const unauthenticated = run(sealed, "analysis", { ...messagesGateway, ...credentials });
      assert.equal(unauthenticated.status, 2);
      assert.match(
        unauthenticated.stderr,
        /Claude messages_api gateway stand requires ANTHROPIC_BASE_URL plus ANTHROPIC_AUTH_TOKEN or an x-api-key or authorization header in ANTHROPIC_CUSTOM_HEADERS/,
      );
    }

    const codexWithoutKey = run(
      sealed,
      "analysis",
      { ...images, GROM_STAND_CODEX_CREDENTIAL: "api_key", OPENAI_API_KEY: " " },
      ["--engine=codex"],
    );
    assert.equal(codexWithoutKey.status, 2);
    assert.match(codexWithoutKey.stderr, /Codex api_key stand requires OPENAI_API_KEY/);

    const duplicateCandidate = run(
      {
        ...sealed,
        duplicate_evidence: {
          ...sealed.duplicate_evidence,
          items: [{ issue_number: 1000, match: "exact_title" }],
        },
      },
      "context",
    );
    assert.equal(duplicateCandidate.status, 2);
    assert.match(duplicateCandidate.stderr, /stand does not replay duplicate candidates/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the stand hands the Claude runtime to the engine and scrubs gateway header credentials", () => {
  const source = readFileSync(resolve("scripts/local-stand.mjs"), "utf8");
  assert.match(
    source,
    /const claudeRuntime = process\.env\.GROM_STAND_CLAUDE_RUNTIME \|\| "agent_sdk";/u,
  );
  assert.match(
    source,
    /import \{ claudeMessagesGatewayReady \} from "\.\.\/dist\/engines\/claude-auth-status\.js";/u,
  );
  const construction = /new ClaudeSubscriptionEngine\(\{([\s\S]*?)\n\s*\}\)/u.exec(source)?.[1];
  assert.ok(construction !== undefined);
  assert.match(construction, /\n\s*runtime: claudeRuntime,\n/u);
  // The agent_sdk gateway check stays as it was; only messages_api uses the Messages rule.
  assert.match(
    source,
    /claudeRuntime === "messages_api"\) \{\n\s*if \(!claudeMessagesGatewayReady\(process\.env\)\)/u,
  );
  assert.match(source, /!\(process\.env\.CLAUDE_CODE_OAUTH_TOKEN \?\? ""\)/u);
  const forbidden = /function forbiddenCredentials\(\) \{([\s\S]*?)\n\}/u.exec(source)?.[1];
  assert.ok(forbidden !== undefined);
  assert.match(forbidden, /\.\.\.anthropicGatewayHeaderSecrets\(process\.env\),/u);
});
