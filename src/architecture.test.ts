import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import test from "node:test";
import {
  analysisContainerMemoryBytes,
  analysisContainerProcessFloorBytes,
  analysisContainerTmpBytes,
  maxAnalysisWorkspaceBytes,
} from "./analysis-container.js";
import { AGENTIC_TOOL_REGISTRY } from "./engines/contract.js";
import { requestTerminalOutcomes } from "./request-terminal-status.js";

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? sourceFiles(path) : path.endsWith(".ts") ? [path] : [];
  });
}

// Specifiers a module loads at runtime: `import type` and `export type` vanish from the compiled
// output, every other static, side-effect, dynamic, or re-export form stays.
function runtimeImportSpecifiers(source: string): string[] {
  return [
    ...source.matchAll(/^\s*import\s+(?!type\b)[^;]*?\sfrom\s+["']([^"']+)["']/gmu),
    ...source.matchAll(/^\s*import\s+["']([^"']+)["']/gmu),
    ...source.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/gu),
    ...source.matchAll(/^\s*export\s+(?!type\b)[^;]*?\sfrom\s+["']([^"']+)["']/gmu),
    ...source.matchAll(/\brequire\(\s*["']([^"']+)["']\s*\)/gu),
  ]
    .map((match) => match[1])
    .filter((specifier): specifier is string => specifier !== undefined);
}

const messagesModules = [
  "src/engines/claude-messages-runner.ts",
  "src/engines/claude-messages-entry.ts",
  "src/engines/claude-messages-auth-runner.ts",
];

test("every maintained source module is reachable from a current executable or test root", () => {
  const modules = sourceFiles("src").filter(
    (path) => !path.endsWith(".test.ts") && !path.endsWith("test-helper.ts"),
  );
  const moduleSet = new Set(modules.map((path) => resolve(path)));
  const dependencies = new Map<string, string[]>();
  for (const path of modules) {
    const imported = [
      ...readFileSync(path, "utf8").matchAll(/(?:from\s+|import\s*\()["'](\.{1,2}\/[^"']+)["']/gu),
    ]
      .map((match) => match[1])
      .filter((specifier): specifier is string => specifier !== undefined)
      .map((specifier) =>
        resolve(join(relative(".", path), "..", specifier.replace(/\.js$/u, ".ts"))),
      )
      .filter((dependency) => moduleSet.has(dependency));
    dependencies.set(resolve(path), imported);
  }

  // Provider roots run inside their own image, so each one must be copied by its Dockerfile.
  const providerRoots: ReadonlyArray<readonly [string, readonly string[]]> = [
    [
      "docker/claude.Dockerfile",
      ["src/engines/claude-auth-runner.ts", "src/engines/claude-review-entry.ts"],
    ],
    [
      "docker/claude-messages.Dockerfile",
      ["src/engines/claude-messages-auth-runner.ts", "src/engines/claude-messages-entry.ts"],
    ],
  ];
  const roots = [
    "src/cli.ts",
    ...providerRoots.flatMap(([, paths]) => paths),
    "src/engines/fixture-engine.ts",
    "src/review-eval.ts",
  ].map((path) => resolve(path));
  const reached = new Set<string>();
  const visit = (path: string): void => {
    if (reached.has(path)) return;
    reached.add(path);
    for (const dependency of dependencies.get(path) ?? []) visit(dependency);
  };
  for (const root of roots) visit(root);

  assert.deepEqual(
    modules
      .map((path) => resolve(path))
      .filter((path) => !reached.has(path))
      .map((path) => relative(".", path)),
    [],
  );
  assert.match(readFileSync("package.json", "utf8"), /"grom": "dist\/cli\.js"/u);
  for (const [dockerfilePath, paths] of providerRoots) {
    const dockerfile = readFileSync(dockerfilePath, "utf8");
    for (const root of paths) {
      assert.match(
        dockerfile,
        new RegExp(relative("src/engines", root).replace(/\.ts$/u, "\\.js")),
        `${dockerfilePath} copies ${root}`,
      );
    }
  }
  assert.match(readFileSync("src/review-delivery.test-helper.ts", "utf8"), /fixture-engine\.js/u);
  assert.match(readFileSync("scripts/local-stand.mjs", "utf8"), /dist\/review-eval\.js/u);
  assert.match(readFileSync("scripts/local-stand.mjs", "utf8"), /\.\/local-stand-snapshot\.mjs/u);
});

test("retired automatic implementation has no active source or packaged contract", () => {
  const runtime = sourceFiles("src")
    .filter((path) => !path.endsWith(".test.ts") && path !== "src/storage/migrations.ts")
    .map((path) => readFileSync(path, "utf8"))
    .join("\n");
  const packaged = [
    "package.json",
    "Dockerfile",
    "docker/codex.Dockerfile",
    "docker/claude.Dockerfile",
    "docker/claude-messages.Dockerfile",
    "schemas/grom-config.v1.schema.json",
  ]
    .map((path) => readFileSync(path, "utf8"))
    .join("\n");
  for (const retired of [
    "issue_implementation",
    "issue-implementation",
    "issue-specification.v1",
    "specification_approvals",
    "specification_executions",
    "specification_execution_outbox",
    "spec_linked_pull_requests",
    "review_analysis_runs",
    "review_analysis_stages",
    "review_analysis_stage_edges",
    "model_invocation_capacity_holds",
    "miss_candidates",
    "coverage_json",
    "coverage_digest",
    "triage_v2_results",
    "specification_outbox",
    "specification_events",
    "issue_delivery_states",
    "dismiss_replace",
    "requiredCiCheckIds",
    "humanReviewSensitiveAreaIds",
    "alwaysRequireHuman",
    "selected_revision",
    "engine_adapter",
    "terminal_response_digest",
    "/grom spec approve",
    "/grom finding",
    "GROM_VALIDATION_IMAGE",
    "node-validation",
  ]) {
    assert.equal(runtime.includes(retired), false, retired);
    assert.equal(packaged.includes(retired), false, retired);
  }
});

test("retired second-plane paths never return to runtime, docs, or tests", () => {
  const scanned = [
    ...sourceFiles("src").filter((path) => path !== "src/architecture.test.ts"),
    "scripts/local-stand.mjs",
    "CONSTITUTION.md",
    "AGENTS.md",
    "docs/product/review-invariants.md",
    "docs/product/request-lifecycle.md",
    "docs/product/issue-flow.md",
  ]
    .map((path) => readFileSync(path, "utf8"))
    .join("\n");
  for (const banned of [
    "grom-successor:",
    "supersedeStaleRunWithSuccessor",
    "enqueueRunSuccessor",
    "successor_chain_capped",
    "abortedWithoutSuccessor",
    "orphanSuccessorState",
    "manualEligibleStale",
    "repairReviewReferences",
    "reviewReferenceRepairInstructions",
    "reviewReferenceRepairTarget",
    "reviewReferenceViolations",
    "review-repair",
    "maxWeightedTokens / 4",
    "correctionPass",
  ]) {
    assert.equal(scanned.includes(banned), false, banned);
  }
});

test("cache hit ratio has a single semantics owner", () => {
  const contract = readFileSync("src/engines/contract.ts", "utf8");
  assert.match(contract, /export function cacheHitRatio/u);
  for (const path of ["src/serve.ts", "src/storage/report-storage.ts"]) {
    const source = readFileSync(path, "utf8");
    assert.match(source, /cacheHitRatio\(/u);
    assert.doesNotMatch(source, /cacheWriteInputTokens \?\? 0/u);
  }
});

test("SQLite capability stays inside the storage implementation boundary", () => {
  const violations = sourceFiles("src")
    .filter((path) => !path.endsWith(".test.ts"))
    .filter((path) => readFileSync(path, "utf8").includes("better-sqlite3"))
    .map((path) => relative(".", path))
    .filter((path) => !path.startsWith("src/storage/"));
  assert.deepEqual(violations, []);
  assert.equal(readFileSync("src/storage/repository.ts", "utf8").includes("better-sqlite3"), false);
});

// The "Agent" signature is GROM's statement about run authorship and must never come from
// a model-authored field: the provider is derived from the verified `adapter`.
test("the review agent signature never reads the model-authored provider field", () => {
  const source = readFileSync("src/review-renderer.ts", "utf8");
  assert.equal(source.includes("engine.provider"), false);
});

test("log record contract stays free of filesystem capability", () => {
  const source = readFileSync("src/logger.ts", "utf8");
  assert.equal(source.includes("node:fs"), false);
  assert.equal(source.includes("node:path"), false);
});

test("durable log writing lives behind a single sink module", () => {
  const violations = sourceFiles("src")
    .filter((path) => !path.endsWith(".test.ts"))
    .filter((path) => {
      const source = readFileSync(path, "utf8");
      return source.includes("writeSync") || source.includes("renameSync");
    })
    .map((path) => relative(".", path))
    .filter((path) => path !== "src/log-sink.ts");
  assert.deepEqual(violations, []);
});

// Cleanup removes everything found under the snapshot parent directory, while the writer lock
// only proves exclusivity over the database file: any snapshot created before the lock may be swept.
test("the snapshot sweep runs under the writer lock before any snapshot of this process", () => {
  const source = readFileSync("src/serve.ts", "utf8");
  const writerLock = source.indexOf("openCoordinatorRepository(");
  const sweep = source.indexOf("sweepAbandonedSnapshots()");
  const ownSnapshot = source.indexOf("createAnalysisSnapshotDirectory(");
  assert.ok(writerLock > 0);
  assert.ok(writerLock < sweep);
  assert.ok(sweep < ownSnapshot);
  assert.equal(source.split("createAnalysisSnapshotDirectory(").length - 1, 1);
});

// A subject moves across pool processors, so "outcome already reported" must be pool-wide shared
// state rather than per-instance state; otherwise a single run emits `run.terminal` from each worker.
test("review processors of one pool share subject reservations and reported terminals", () => {
  const source = readFileSync("src/serve.ts", "utf8");
  const construction = source.slice(
    source.indexOf("const reviewProcessors = Array.from("),
    source.indexOf("const processPendingReviews"),
  );
  assert.ok(construction.includes("new LiveReviewProcessor("));
  assert.match(construction, /subjectReservations: reviewSubjectReservations/u);
  assert.match(construction, /reportedTerminals: reviewReportedTerminals/u);
});

test("coordinator writer lock has no platform-specific executable dependency", () => {
  const source = readFileSync("src/storage/sqlite-repository.ts", "utf8");
  assert.equal(source.includes("node:child_process"), false);
  assert.equal(source.includes('"flock"'), false);
  assert.equal(source.includes("BEGIN IMMEDIATE"), true);
});

test("fixture engine source imports no credential, GitHub transport, or network API", () => {
  const source = readFileSync("src/engines/fixture-engine.ts", "utf8");
  for (const forbidden of [
    "process.env",
    "GITHUB_TOKEN",
    "GH_TOKEN",
    "GITHUB_APP_PRIVATE_KEY",
    "fetch(",
    "node:http",
    "node:https",
    "octokit",
    "github",
  ]) {
    assert.equal(source.toLowerCase().includes(forbidden.toLowerCase()), false, forbidden);
  }
});

test("coordinator core depends on the provider-neutral adapter boundary", () => {
  const violations = sourceFiles("src")
    .filter((path) => !path.endsWith(".test.ts"))
    .filter((path) => !path.startsWith("src/engines/"))
    .filter((path) => path !== "src/serve.ts" && path !== "src/operator.ts")
    .filter((path) => {
      const source = readFileSync(path, "utf8");
      return (
        source.includes("codex-subscription-engine") ||
        source.includes("claude-subscription-engine")
      );
    })
    .map((path) => relative(".", path));
  assert.deepEqual(violations, []);
});

test("issue analysis and specification have one direct typed agentic boundary", () => {
  const contract = readFileSync("src/engines/contract.ts", "utf8");
  const codexDockerfile = readFileSync("docker/codex.Dockerfile", "utf8");
  const claudeDockerfile = readFileSync("docker/claude.Dockerfile", "utf8");
  const claudeMessagesDockerfile = readFileSync("docker/claude-messages.Dockerfile", "utf8");
  for (const removed of ["triage_json", "issue_specification_json"]) {
    assert.equal(contract.includes(removed), false, removed);
  }
  assert.doesNotMatch(codexDockerfile, /codex-(triage|issue-specification)-envelope/u);
  assert.doesNotMatch(claudeDockerfile, /codex-(triage|issue-specification)-envelope/u);
  assert.doesNotMatch(claudeMessagesDockerfile, /codex-(triage|issue-specification)-envelope/u);
  for (const path of [
    "src/engines/codex-subscription-engine.ts",
    "src/engines/claude-subscription-engine.ts",
  ]) {
    const source = readFileSync(path, "utf8");
    assert.match(source, /issueAnalysisInstructions/u, path);
    assert.match(source, /canonicalIssueAnalysisOutputSchema/u, path);
    assert.match(source, /canonicalIssueSpecificationOutputSchema/u, path);
  }
});

test("content write permission belongs to the own-thread resolution and queue landing tokens", () => {
  const writers = sourceFiles("src")
    .filter((path) => !path.endsWith(".test.ts"))
    .filter((path) => readFileSync(path, "utf8").includes('contents: "write"'))
    .map((path) => relative(".", path));
  assert.deepEqual(writers, [
    "src/github-app-manifest.ts",
    "src/operator.ts",
    "src/queue-landing.ts",
    "src/serve.ts",
  ]);
  // Active-mode landing (Constitution §8) holds the only other runtime write tokens: the queue
  // landing token, and the workflow landing token used only for an isolated workflow landing.
  // Each is a repository-scoped provider whose narrowed permission set is used nowhere else.
  const landing = readFileSync("src/queue-landing.ts", "utf8");
  assert.equal(landing.split('contents: "write"').length, 3);
  assert.match(
    landing,
    /\nconst queueLandingTokenPermissions = \{ metadata: "read", contents: "write" \} as const;\n/u,
  );
  assert.match(
    landing,
    /\nconst queueWorkflowLandingTokenPermissions = \{\s*metadata: "read",\s*contents: "write",\s*workflows: "write",\s*\} as const;\n/u,
  );
  assert.equal(landing.split("new GitHubInstallationTokenProvider(").length, 3);
  for (const [providerClass, permissions] of [
    ["QueueLandingTokenProvider", "queueLandingTokenPermissions"],
    ["QueueWorkflowLandingTokenProvider", "queueWorkflowLandingTokenPermissions"],
  ] as const) {
    const providerStart = landing.indexOf(`export class ${providerClass} `);
    const provider = landing.slice(providerStart, landing.indexOf("\nexport ", providerStart + 1));
    assert.ok(providerStart > 0, providerClass);
    assert.equal(provider.split("new GitHubInstallationTokenProvider(").length, 2, providerClass);
    assert.match(
      provider,
      new RegExp(
        `new GitHubInstallationTokenProvider\\(\\{\\s*repositoryIds: \\[options\\.repositoryId\\],\\s*permissions: ${permissions},`,
        "u",
      ),
    );
    assert.equal(
      landing.split(new RegExp(`\\b${permissions}\\b`, "u")).length -
        provider.split(new RegExp(`\\b${permissions}\\b`, "u")).length,
      1,
      permissions,
    );
  }
  // The workflow grant is requested by the workflow landing token alone: no other runtime token,
  // and not the App manifest, which keeps it an opt-in permission checked by `grom doctor`.
  const workflowGrants = sourceFiles("src")
    .filter((path) => !path.endsWith(".test.ts"))
    .filter((path) => /\bworkflows"?:\s*"(?:read|write)"/u.test(readFileSync(path, "utf8")))
    .map((path) => relative(".", path));
  assert.deepEqual(workflowGrants, ["src/queue-landing.ts"]);
  assert.equal(landing.split(/\bworkflows:\s*"write"/u).length, 2);
  const operator = readFileSync("src/operator.ts", "utf8");
  assert.equal(operator.split('contents: "write"').length, 2);
  assert.match(operator, /requiredPermissions[^}]+contents: "write"/u);
  const serve = readFileSync("src/serve.ts", "utf8");
  assert.equal(serve.split('contents: "write"').length, 2);
  const provider = serve.slice(
    serve.indexOf("const threadResolveTokenProvider = "),
    serve.indexOf("const threadResolveApi = "),
  );
  assert.ok(provider.includes('contents: "write"'));
  assert.equal(serve.split("threadResolveApi").length, 3);
  assert.match(serve, /threadResolveApi,\n/u);
  const processor = readFileSync("src/live-review-processor.ts", "utf8");
  assert.equal(processor.split("this.#threadResolveApi").length, 3);
  assert.match(processor, /resolveClosedFindingThreads\(this\.#threadResolveApi, /u);
  // The App manifest only grants the permission to the App at registration; that grant is what
  // lets the operator check, the own-thread resolution token, and the queue landing token request
  // it. The manifest flow must never mint or use an installation token, so runtime write tokens
  // stay in the files above.
  const manifest = readFileSync("src/github-app-manifest.ts", "utf8");
  assert.equal(manifest.split('contents: "write"').length, 2);
  assert.match(manifest, /const githubAppManifestPermissions\b[^}]+contents: "write"/u);
  assert.equal(manifest.split("githubAppManifestPermissions").length, 3);
  assert.match(manifest, /default_permissions: \{ \.\.\.githubAppManifestPermissions \}/u);
  assert.equal(manifest.includes("GitHubInstallationTokenProvider"), false);
  assert.equal(manifest.includes("workflows"), false);
  assert.doesNotMatch(manifest, /from "\.\/github-app\.js"|import\("\.\/github-app\.js"\)/u);
  assert.equal(manifest.includes("access_tokens"), false);
  assert.doesNotMatch(manifest, /authorization/iu);
  const discovery = readFileSync("src/discover-repos.ts", "utf8");
  assert.match(discovery, /permissions: \{ metadata: "read" \}/u);
  assert.equal(discovery.includes('"write"'), false);
});

test("only the Size-only adapter can mutate project metadata", () => {
  const violations = sourceFiles("src")
    .filter((path) => !path.endsWith(".test.ts"))
    .filter((path) => path !== "src/project-size.ts")
    .filter((path) => {
      const source = readFileSync(path, "utf8");
      return (
        source.includes("updateProjectV2ItemFieldValue") ||
        source.includes("issue_metadata_outbox") ||
        source.includes('kind: "set_assignees"')
      );
    })
    .map((path) => relative(".", path));
  assert.deepEqual(violations, []);
  const adapter = readFileSync("src/project-size.ts", "utf8");
  assert.ok(adapter.includes("updateProjectV2ItemFieldValue"));
  assert.equal(adapter.includes("set_assignees"), false);
  assert.equal(adapter.includes("addLabels"), false);
  assert.equal(adapter.includes("Priority"), false);
  assert.equal(adapter.includes("Status"), false);
});

test("failure notice writers keep fresh-plan accounting at exactly one mutation attempt", () => {
  const source = readFileSync("src/storage/sqlite-repository.ts", "utf8");
  const attempts = [
    ...source.matchAll(/INSERT INTO run_status_comment_events[\s\S]{0,240}?\) VALUES \(([^)]*)\)/g),
  ]
    .map((match) =>
      String(match[1])
        .split(",")
        .map((value) => value.trim()),
    )
    .map((values) => ({ event: values[5], attempts: values[7] }));
  assert.deepEqual(attempts, [
    { event: "'planned'", attempts: "1" },
    { event: "?", attempts: "0" },
    { event: "'publish_failed'", attempts: "0" },
  ]);
  assert.match(
    source,
    /lease_expires_at_ms = excluded\.lease_expires_at_ms,\s+mutation_attempts = 1/u,
  );
  assert.match(source, /mutation_attempts = mutation_attempts \+ 1/u);
});

test("machine-readable reason codes never fall back to the error class name", () => {
  const violations = sourceFiles("src")
    .filter((path) => !path.endsWith(".test.ts"))
    .filter((path) =>
      /(reasonCode|failureCode|failure_code)[^\n]*error\.name/.test(readFileSync(path, "utf8")),
    )
    .map((path) => relative(".", path));
  assert.deepEqual(violations, []);
});

test("the live processor hands exact-base instructions to the review delivery", () => {
  const source = readFileSync("src/live-review-processor.ts", "utf8");
  assert.match(
    source,
    /instructions: reviewInstructions,/u,
    "without them the citation index is empty and every policy finding is removed as uncited",
  );
  assert.match(source, /environment\.instructionManifest\.entries\.map/u);

  const delivery = readFileSync("src/review-delivery.ts", "utf8");
  assert.doesNotMatch(source, /fixture/u);
  assert.doesNotMatch(delivery, /FixtureReview|fixture-engine|FakeGitHub/u);
});

test("review feedback reactions never become semantic suppression", () => {
  const runtime = sourceFiles("src")
    .filter((path) => !path.endsWith(".test.ts"))
    .map((path) => readFileSync(path, "utf8"))
    .join("\n");
  for (const retired of [
    "rejected_findings",
    "confirmed_false_positive",
    "finding.suppressed_false_positive",
    "matchSuppressedFinding",
    "recordFindingDisposition",
    "clearFindingDisposition",
  ]) {
    assert.equal(runtime.includes(retired), false, retired);
  }
  const currentRuntime = sourceFiles("src")
    .filter((path) => !path.endsWith(".test.ts"))
    .map((path) => readFileSync(path, "utf8"))
    .join("\n");
  assert.equal(currentRuntime.includes("suppressAuthorizedFalsePositives"), false);
  assert.equal(
    readFileSync("schemas/grom-config.v1.schema.json", "utf8").includes(
      "suppressAuthorizedFalsePositives",
    ),
    false,
  );
  const feedback = readFileSync("src/github-review-feedback.ts", "utf8");
  assert.match(
    feedback,
    /type FeedbackDisposition = "negative" \| "conflicting" \| "useful" \| "unclear"/u,
  );
  assert.doesNotMatch(feedback, /disposition: "accepted"|disposition: "false_positive"/u);
});

test("Claude container build is self-contained inside docker/claude.Dockerfile", () => {
  const dockerfile = readFileSync("docker/claude.Dockerfile", "utf8");
  const ignore = readFileSync(".dockerignore", "utf8")
    .split("\n")
    .map((line) => line.trim());
  assert.equal(ignore.includes("dist"), true);
  for (const requiredFile of [
    "claude-output-channel.js",
    "claude-auth-runner.js",
    "claude-auth-status.js",
    "claude-tool-bridge.js",
    "claude-review-runner.js",
    "claude-review-entry.js",
  ]) {
    assert.match(
      dockerfile,
      new RegExp(`COPY --from=build /opt/grom/dist/engines/${requiredFile}`, "u"),
    );
  }
  assert.doesNotMatch(dockerfile, /org\.onecraft-ai\.grom\.claude-runtime/u);
});

// The Messages image is published, so it may carry only Apache-2.0 SDK code and the GROM modules
// that the runner needs; any other module would be missing its imports in that image anyway.
test("Claude Messages image holds exactly the Messages runtime and the open SDK", () => {
  const dockerfile = readFileSync("docker/claude-messages.Dockerfile", "utf8");
  const copied = [
    ...dockerfile.matchAll(/^COPY --from=build \/opt\/grom\/dist\/engines\/(\S+) (\S+)$/gmu),
  ].map((match) => [match[1], match[2]]);
  assert.deepEqual(copied.map(([file]) => file).sort(), [
    "claude-auth-status.js",
    "claude-messages-auth-runner.js",
    "claude-messages-entry.js",
    "claude-messages-runner.js",
    "claude-tool-bridge.js",
  ]);
  for (const [file, target] of copied) assert.equal(target, `./dist/engines/${file}`);
  assert.deepEqual(
    [...dockerfile.matchAll(/^COPY --from=build (\S+)/gmu)].map((match) => match[1]),
    copied.map(([file]) => `/opt/grom/dist/engines/${file}`),
  );
  assert.match(dockerfile, /^LABEL org\.onecraft-ai\.grom\.claude-runtime="messages_api"$/mu);
  assert.match(dockerfile, /docker\/claude-messages\/package-lock\.json/u);
  assert.match(dockerfile, /@anthropic-ai\/sdk\/package\.json[^\n]+"1\.16\.0"/u);
  assert.match(dockerfile, /^COPY LICENSE NOTICE \.\/$/mu);
  const manifest = JSON.parse(readFileSync("docker/claude-messages/package.json", "utf8")) as {
    dependencies?: Record<string, string>;
  };
  assert.deepEqual(manifest.dependencies, { "@anthropic-ai/sdk": "1.16.0" });
  for (const path of [
    "docker/claude-messages.Dockerfile",
    "docker/claude-messages/package.json",
    "docker/claude-messages/package-lock.json",
  ]) {
    assert.doesNotMatch(
      readFileSync(path, "utf8"),
      /claude-agent-sdk|claude-review-|claude-output-channel/u,
      path,
    );
  }
});

test("coordinator image and npm package keep only the coordinator side of the Claude provider", () => {
  const dockerfile = readFileSync("Dockerfile", "utf8");
  const payload = /^FROM build AS runtime-payload\n([\s\S]*?)(?=^FROM )/mu.exec(dockerfile)?.[1];
  assert.ok(payload);
  const packageJson = JSON.parse(readFileSync("package.json", "utf8")) as {
    files: readonly string[];
  };
  for (const module of [
    "claude-auth-runner",
    "claude-messages-auth-runner",
    "claude-messages-entry",
    "claude-messages-runner",
    "claude-output-channel",
    "claude-review-entry",
    "claude-review-runner",
    "claude-tool-bridge",
  ]) {
    assert.match(payload, new RegExp(`-name '${module}\\.\\*'`, "u"), module);
    assert.ok(packageJson.files.includes(`!dist/engines/${module}.*`), module);
  }
  // Coordinator modules import the credential helpers at runtime.
  assert.doesNotMatch(payload, /claude-auth-status/u);
  assert.equal(
    packageJson.files.some((entry) => entry.includes("claude-auth-status")),
    false,
  );
  for (const path of [
    "src/engines/claude-agent-turn.ts",
    "src/engines/claude-subscription-engine.ts",
    "src/serve.ts",
    "src/operator.ts",
    "src/engines/local-review-engine.ts",
    "src/review-local.ts",
  ]) {
    for (const specifier of runtimeImportSpecifiers(readFileSync(path, "utf8"))) {
      assert.doesNotMatch(specifier, /claude-tool-bridge|claude-messages-/u, path);
    }
  }
});

test("Claude Messages runtime stays on the open SDK without a controller network stack", () => {
  // The image holds only these modules next to the SDK, so nothing else can load at runtime.
  const allowedImports = new Set([
    "@anthropic-ai/sdk",
    "./claude-tool-bridge.js",
    "./claude-auth-status.js",
    "./claude-messages-runner.js",
  ]);
  for (const path of [...messagesModules, "src/engines/claude-tool-bridge.ts"]) {
    const source = readFileSync(path, "utf8");
    for (const specifier of runtimeImportSpecifiers(source)) {
      assert.ok(allowedImports.has(specifier), `${path} imports ${specifier} at runtime`);
    }
    for (const match of source.matchAll(/(?:from\s+|import\s*\()["']([^"']+)["']/gu)) {
      assert.doesNotMatch(
        match[1] ?? "",
        /claude-agent-sdk|claude-review-runner|claude-output-channel|repository-tool-broker|^node:(?:https?|child_process)$/u,
        path,
      );
    }
  }
  for (const path of [
    "src/engines/claude-messages-runner.ts",
    "src/engines/claude-tool-bridge.ts",
  ]) {
    const source = readFileSync(path, "utf8");
    for (const forbidden of ["process.env", "fetch(", "new Anthropic("]) {
      assert.equal(source.includes(forbidden), false, `${path}: ${forbidden}`);
    }
  }
  const runner = readFileSync("src/engines/claude-messages-runner.ts", "utf8");
  assert.match(runner, /maxRetries: 0\b/u);
  for (const path of messagesModules) {
    for (const match of readFileSync(path, "utf8").matchAll(/maxRetries\s*:\s*([^,}\s]+)/gu)) {
      assert.equal(match[1], "0", `${path} sets maxRetries ${match[1]}`);
    }
  }
  const constructors = sourceFiles("src")
    .filter((path) => !path.endsWith(".test.ts"))
    .filter((path) => readFileSync(path, "utf8").includes("new Anthropic("))
    .map((path) => relative(".", path));
  assert.deepEqual(constructors, ["src/engines/claude-messages-entry.ts"]);
  const environmentReaders = messagesModules.filter((path) =>
    readFileSync(path, "utf8").includes("process.env"),
  );
  assert.deepEqual(environmentReaders.sort(), [
    "src/engines/claude-messages-auth-runner.ts",
    "src/engines/claude-messages-entry.ts",
  ]);
});

test("Claude container runner stays blind to network, credentials, and repository broker", () => {
  const runner = readFileSync("src/engines/claude-review-runner.ts", "utf8");
  assert.match(runner, /settingSources: \[\]/u);
  assert.match(runner, /strictMcpConfig: true/u);
  assert.match(runner, /permissionMode: "dontAsk"/u);
  assert.match(runner, /persistSession: false/u);
  assert.doesNotMatch(runner, /process\.env/u);
  assert.doesNotMatch(runner, /fetch\(|https?:\/\//u);
  assert.doesNotMatch(runner, /repository-tool-broker/u);

  const entry = readFileSync("src/engines/claude-review-entry.ts", "utf8");
  assert.doesNotMatch(entry, /repository-tool-broker/u);
  assert.doesNotMatch(entry, /process\.env/u);
});

test("hosted web remains a provider capability without controller network stack", () => {
  const broker = readFileSync("src/repository-tool-broker.ts", "utf8");
  for (const forbidden of [
    "node:http",
    "node:https",
    "node:dns",
    "cheerio",
    "ipaddr",
    "duckduckgo",
    "brave.com",
    "requestWeb",
    "resolveHost",
    "#fetchWeb",
    "BRAVE_API_KEY",
  ]) {
    assert.doesNotMatch(broker, new RegExp(forbidden.replace(".", "\\."), "iu"), forbidden);
  }
  assert.doesNotMatch(broker, /name: "web_|tool === "web_"/u);
  const packageManifest = readFileSync("package.json", "utf8");
  assert.doesNotMatch(packageManifest, /"cheerio"|"ipaddr\.js"/u);

  const codex = readFileSync("src/engines/codex-app-server-client.ts", "utf8");
  assert.match(codex, /web_search: input\.disableHostedWeb === true \? "disabled" : "live"/u);
  assert.match(codex, /item\.type === "webSearch"/u);
  const claude = readFileSync("src/engines/claude-review-runner.ts", "utf8");
  assert.match(claude, /\["WebSearch", "WebFetch"\]/u);
  assert.match(claude, /permissionMode: "dontAsk"/u);
  assert.doesNotMatch(claude, /fetch\(|node:https?|duckduckgo|brave\.com/iu);

  // The Messages runtime uses Anthropic's server tools at exactly these versions; a new version
  // changes the result block shapes the runner pairs and must be adopted deliberately.
  const messages = readFileSync("src/engines/claude-messages-runner.ts", "utf8");
  assert.ok(messages.includes('"web_search_20250305"'));
  assert.ok(messages.includes('"web_fetch_20250910"'));
  assert.ok(messages.includes('"web_unsupported"'));
  assert.doesNotMatch(
    messages,
    /fetch\(|node:https?|node:dns|duckduckgo|brave\.com|cheerio|ipaddr|BRAVE_API_KEY/iu,
  );
  const serverToolVersions = sourceFiles("src")
    .filter((path) => !path.endsWith(".test.ts"))
    .flatMap((path) =>
      [...readFileSync(path, "utf8").matchAll(/\bweb_(?:search|fetch)_\d+\b/gu)].map(
        (match) => `${relative(".", path)}:${match[0]}`,
      ),
    );
  assert.deepEqual(
    new Set(serverToolVersions),
    new Set([
      "src/engines/claude-messages-runner.ts:web_search_20250305",
      "src/engines/claude-messages-runner.ts:web_fetch_20250910",
    ]),
  );
});

test("unrecognized hosted web action is journaled without ever calling observeHostedWeb", () => {
  const codex = readFileSync("src/engines/codex-app-server-client.ts", "utf8");
  assert.match(codex, /tool: "web_unsupported"/u);
  const branchStart = codex.indexOf("Unrecognized or malformed action");
  const branchEnd = codex.indexOf("for (const event of events) {");
  assert.ok(branchStart >= 0 && branchEnd > branchStart);
  assert.doesNotMatch(codex.slice(branchStart, branchEnd), /observeHostedWeb\(/u);
});

test("agentic review keeps provider control and repository compute in separate containers", () => {
  for (const path of ["src/engines/codex-agentic-review.ts", "src/engines/claude-agent-turn.ts"]) {
    const driver = readFileSync(path, "utf8");
    assert.match(driver, /snapshotPath: providerSnapshot/u, path);
    assert.match(driver, /providerControlPlane:/u, path);
    assert.doesNotMatch(driver, /writableWorkspace/u, path);
    assert.doesNotMatch(driver, /new RepositoryToolBroker/u, path);
  }

  // In-container conversation runners reach the repository only through the coordinator bridge.
  for (const path of [
    "src/engines/claude-review-runner.ts",
    "src/engines/claude-messages-runner.ts",
  ]) {
    assert.doesNotMatch(
      readFileSync(path, "utf8"),
      /new RepositoryToolBroker|openAnalysisContainerSession/u,
      path,
    );
  }

  const runner = readFileSync("src/engines/agentic-review-runner.ts", "utf8");
  assert.match(runner, /sourcePath: request\.snapshot\.path/u);
  assert.doesNotMatch(runner, /sourcePath: request\.snapshot\.controllerRepositoryPath/u);
  assert.match(runner, /new RepositoryToolBroker/u);
  assert.doesNotMatch(runner, /providerControlPlane|openAnalysisContainerSession/u);

  const processor = readFileSync("src/live-review-processor.ts", "utf8");
  assert.doesNotMatch(processor, /maxToolCalls/u);
  assert.match(processor, /workflow: "pull_request_review"/u);
  const codexClient = readFileSync("src/engines/codex-app-server-client.ts", "utf8");
  assert.doesNotMatch(codexClient, /cyclicalToolCalls|toolSignatures/u);

  const stand = readFileSync("scripts/local-stand.mjs", "utf8");
  assert.match(stand, /GROM_STAND_CODEX_IMAGE/u);
  assert.match(stand, /GROM_STAND_COMPUTE_IMAGE/u);
  assert.match(stand, /model: environment\.config\.engine\.providers\.codex\.models\.review/u);
  assert.match(stand, /effort: environment\.config\.engine\.providers\.codex\.effort\.review/u);
  assert.match(stand, /outputContractVersion: "review\.v5"/u);
  assert.match(stand, /validateReviewOutput/u);
  assert.match(stand, /copyFileSync\(source, target\)/u);
  assert.match(stand, /chmodSync\(target, 0o600\)/u);
  assert.match(stand, /rmSync\(isolatedCredentialDirectory/u);
  assert.doesNotMatch(stand, /(?:installationId|repositoryId): "0"|repository: \{ id: "0"/u);
  assert.doesNotMatch(stand, /--case|--record|recording|review\.v1/u);
});

test("plan review ships its typed schema and enters through the local command", () => {
  const schema = "schemas/plan-review.v1.schema.json";
  const manifest = JSON.parse(readFileSync("package.json", "utf8")) as { files: string[] };
  assert.ok(manifest.files.includes(schema));
  assert.ok(readFileSync("Dockerfile", "utf8").includes(`COPY ${schema} ./${schema}`));

  const cli = readFileSync("src/cli.ts", "utf8");
  assert.match(cli, /firstArg === "review-plan"[\s\S]*import\("\.\/review-plan\.js"\)/u);
  const local = readFileSync("src/review-plan.ts", "utf8");
  assert.match(local, /createLocalGitSnapshot\(/u);
  assert.doesNotMatch(
    local,
    /createGitHubGit|createLocalGitReviewSource|GitHubRestApi|installationId|pullRequestNumber|reviewArtifacts|node:https?|\bfetch\(/u,
  );
  assert.doesNotMatch(readFileSync("src/serve.ts", "utf8"), /plan_review|review-plan/u);
  for (const path of [
    "src/engines/codex-subscription-engine.ts",
    "src/engines/claude-subscription-engine.ts",
  ]) {
    assert.match(readFileSync(path, "utf8"), /planReviewTurnOutputSchema/u, path);
  }
});

test("live triage receives a host-visible exact-base Git checkout", () => {
  const serve = readFileSync("src/serve.ts", "utf8");
  const processor = readFileSync("src/live-issue-triage-processor.ts", "utf8");

  assert.match(serve, /gitSnapshotSourceFactory: createGitHubGitSnapshotSourceFactory/u);
  assert.match(processor, /const snapshotPath = source\.workspacePath/u);
  assert.match(processor, /snapshot: \{ kind: "read_only_checkout", path: snapshotPath \}/u);
  assert.match(processor, /source\.dispose\(\)/u);
});

test("semantic Issue actions have one runtime registry", () => {
  const contract = readFileSync("src/storage/repository.ts", "utf8");
  const webhook = readFileSync("src/github-webhook-server.ts", "utf8");
  const storage = readFileSync("src/storage/sqlite-repository.ts", "utf8");

  assert.match(
    contract,
    /export const issueSemanticActions = \["opened", "edited", "reopened", "closed"\] as const/u,
  );
  assert.match(webhook, /: issueSemanticActions;/u);
  assert.match(storage, /issueSemanticActions\.map\(\(\) => "\?"\)/u);
  assert.doesNotMatch(storage, /action IN \('opened', 'edited', 'reopened', 'closed'\)/u);
});

test("Review validation stages have one runtime registry", () => {
  const contract = readFileSync("src/review-validation.ts", "utf8");
  const storage = readFileSync("src/storage/sqlite-repository.ts", "utf8");
  const initialSchema = readFileSync("migrations/0001_initial.sql", "utf8");
  const tableMatch = /CREATE TABLE review_validation_failures\s*\([\s\S]*?\) STRICT;/u.exec(
    initialSchema,
  );
  assert.ok(tableMatch);

  assert.match(
    contract,
    /export const reviewValidationStages = \["parse", "schema", "structural", "secret"\] as const/u,
  );
  assert.match(storage, /isReviewValidationStage\(failure\.stage\)/u);
  assert.doesNotMatch(storage, /new Set\(\["parse", "schema", "structural", "secret"\]\)/u);
  assert.doesNotMatch(tableMatch[0], /parse|schema|structural|secret/u);
});

test("every journaled tool name comes strictly from the runtime contract registry", () => {
  const journaled = [
    "src/repository-tool-broker.ts",
    "src/engines/agentic-review-runner.ts",
    "src/engines/codex-app-server-client.ts",
    "src/engines/claude-review-runner.ts",
    "src/engines/claude-messages-runner.ts",
    "src/engines/claude-tool-bridge.ts",
    "src/engines/claude-agent-turn.ts",
  ]
    .map((path) => readFileSync(path, "utf8"))
    .join("\n");
  // Two literal forms: journaled event name (tool:) and dynamic tool spec declaration.
  const specs = [
    readFileSync("src/repository-tool-broker.ts", "utf8"),
    readFileSync("src/engines/agentic-review-runner.ts", "utf8"),
  ].join("\n");
  const literals = new Set([
    ...[...journaled.matchAll(/\btool: "([a-z][a-z0-9_]*)"/gu)].map((match) => match[1] ?? ""),
    ...[...specs.matchAll(/^ {4}name: "([a-z][a-z0-9_]*)",$/gmu)].map((match) => match[1] ?? ""),
  ]);
  assert.ok(literals.size >= 10, "writer modules stopped declaring tool names as string literals");
  for (const name of literals) {
    assert.ok(
      (AGENTIC_TOOL_REGISTRY as readonly string[]).includes(name),
      `writer emits an unregistered tool name: ${name}`,
    );
  }
  const repository = readFileSync("src/storage/sqlite-repository.ts", "utf8");
  assert.match(repository, /isRegisteredAgenticTool\(event\.tool\)/u);
  const initialSchema = readFileSync("migrations/0001_initial.sql", "utf8");
  const toolEventsMatch =
    /CREATE TABLE "model_invocation_tool_events"\s*\([\s\S]*?\) STRICT;/u.exec(initialSchema);
  assert.ok(toolEventsMatch);
  assert.doesNotMatch(
    toolEventsMatch[0],
    /tool IN \(/u,
    "schema must use structural constraints rather than a closed tool enum",
  );
});

test("both provider factories write agentic tool traces to the durable journal", () => {
  const serve = readFileSync("src/serve.ts", "utf8");
  const bindings = [
    ...serve.matchAll(
      /onToolEvent: async \(event\) => repository\.appendModelInvocationToolEvent\(event\)/gu,
    ),
  ];
  assert.equal(bindings.length, 2);
});

test("pre-inference failover belongs to the single provider router and requires zero usage", () => {
  const router = readFileSync("src/engines/provider-routing-engine.ts", "utf8");
  assert.match(router, /isZeroMeasuredUsage\(error\)/u);
  assert.match(router, /primary === "codex" \? "claude" : "codex"/u);
  for (const path of [
    "src/engines/codex-subscription-engine.ts",
    "src/engines/claude-subscription-engine.ts",
  ]) {
    const provider = readFileSync(path, "utf8");
    assert.doesNotMatch(provider, /ProviderRoutingEngine|fallbackProvider/u);
  }
});

test("container network access follows provider conversation control, not credential storage", () => {
  const container = readFileSync("src/analysis-container.ts", "utf8");
  assert.match(
    container,
    /"--network",\n(?:\s*\/\/[^\n]*\n)*\s*request\.providerControlPlane === undefined \? "none" : "bridge"/u,
  );
  const runner = readFileSync("src/engines/agentic-review-runner.ts", "utf8");
  assert.doesNotMatch(
    runner,
    /ANTHROPIC_|CLAUDE_CODE_OAUTH_TOKEN|HTTPS?_PROXY|NODE_USE_ENV_PROXY/u,
  );
  const turn = readFileSync("src/engines/claude-agent-turn.ts", "utf8");
  assert.match(turn, /\.\.\.this\.#access\.passthroughNames/u);
  assert.match(turn, /CLAUDE_CODE_STOP_HOOK_BLOCK_CAP/u);
  assert.match(turn, /\[stopHookBlockCapEnvironment\]: "0"/u);
  assert.match(turn, /"HTTPS_PROXY"/u);
  assert.match(turn, /"NODE_USE_ENV_PROXY"/u);
  // The stop-hook cap is an Agent SDK setting: the driver selects it per runtime, and the Messages
  // runtime never reads a Claude Code variable; its gateway credentials may arrive as headers.
  assert.match(turn, /"messages_api"/u);
  assert.match(turn, /"ANTHROPIC_CUSTOM_HEADERS"/u);
  for (const path of messagesModules) {
    assert.doesNotMatch(readFileSync(path, "utf8"), /CLAUDE_CODE_/u, path);
  }
});

test("current pull request review runtime has no legacy compatibility path", () => {
  const codex = readFileSync("src/engines/codex-subscription-engine.ts", "utf8");
  assert.doesNotMatch(codex, /agenticReview\s*=\s*false|delete compactPrompt\.full_diff/u);

  const validation = readFileSync("src/review-validation.ts", "utf8");
  assert.doesNotMatch(validation, /"review\.v1"|"context-manifest\.v2"/u);

  const manifest = readFileSync("schemas/context-manifest.v4.schema.json", "utf8");
  assert.doesNotMatch(manifest, /urn:grom:schema:context-manifest:v2/u);

  const broker = readFileSync("src/repository-tool-broker.ts", "utf8");
  assert.doesNotMatch(broker, /name: "repo_test"|tool === "repo_test"/u);
  const operator = readFileSync("src/operator.ts", "utf8");
  assert.doesNotMatch(operator, /zeroModelTools/u);
});

test("Claude and Codex share review authority and one direct typed Review schema", () => {
  const codexReview = readFileSync("src/engines/codex-agentic-review.ts", "utf8");
  const codex = readFileSync("src/engines/codex-subscription-engine.ts", "utf8");
  const claude = readFileSync("src/engines/claude-subscription-engine.ts", "utf8");
  const claudeRunner = readFileSync("src/engines/claude-review-runner.ts", "utf8");
  const sharedRunner = readFileSync("src/engines/agentic-review-runner.ts", "utf8");
  const repositoryBroker = readFileSync("src/repository-tool-broker.ts", "utf8");
  const schemas = readFileSync("src/engines/review-schemas.ts", "utf8");
  for (const source of [codexReview, claude]) {
    assert.match(source, /leadReviewInstructions/u);
    assert.match(source, /runAgenticReview/u);
  }
  assert.match(codex, /canonicalAgenticReviewTurnOutputSchema/u);
  assert.match(claude, /canonicalAgenticReviewTurnOutputSchema/u);
  assert.doesNotMatch(codex, /canonicalReviewEnvelopeSchema/u);
  assert.doesNotMatch(claude, /canonicalReviewEnvelopeSchema/u);
  for (const source of [codex, claude])
    assert.doesNotMatch(source, /function (?:parse\w*Envelope|unwrapOutput)/u);
  assert.doesNotMatch(sharedRunner, /completionReviewOutputSchema/u);
  assert.match(sharedRunner, /name: "request_review_completion"/u);
  assert.match(sharedRunner, /review terminated without an accepted completion challenge/u);
  assert.doesNotMatch(sharedRunner, /challenge_evidence_nonce/u);
  assert.match(sharedRunner, /review_challenge_nonce/u);
  assert.match(sharedRunner, /new Set\(\["repo_read", "repo_diff"\]\)/u);
  assert.match(sharedRunner, /canCompleteReview/u);
  assert.match(sharedRunner, /completionAuthorized/u);
  assert.match(sharedRunner, /never an unverified assumption and never a coverage gap/u);
  assert.match(sharedRunner, /name it in human_review_needs/u);
  assert.match(sharedRunner, /category is policy[\s\S]*is never required/u);
  assert.match(sharedRunner, /Set severity from the consequence/u);
  const presentation = readFileSync("src/presentation.ts", "utf8");
  assert.doesNotMatch(presentation, /modelConfidence|model_confidence/u);
  // Calibration guarantees are enforced by the coordinator, not merely stated in prompt prose.
  assert.match(presentation, /humanReviewNeeds/u);
  assert.match(
    readFileSync("src/review-validation.ts", "utf8"),
    /function withoutUnsupportedBlockers/u,
  );
  assert.match(claudeRunner, /Stop:[\s\S]*reviewCompletionAuthorized/u);
  assert.doesNotMatch(claudeRunner, /findings\.length|coverage\.status|toolTrace\.length/u);
  assert.match(repositoryBroker, /completionEvidenceIdentity/u);
  assert.doesNotMatch(claudeRunner, /safeParse|invalid repository tool arguments/u);
  assert.doesNotMatch(schemas, /completion_handle/u);
  for (const source of [codexReview, codex, claude]) {
    assert.doesNotMatch(source, /request_review_completion|completion_handle/u);
  }
});

test("model prose never becomes a machine output contract", () => {
  const claudeReview = readFileSync("src/engines/claude-review-runner.ts", "utf8");
  for (const source of [claudeReview]) {
    assert.doesNotMatch(source, /JSON\.parse\([^)]*(?:result|terminal)\./u);
    assert.doesNotMatch(source, /```json|indexOf\(["']\{["']\)|lastIndexOf\(["']\}["']\)/u);
  }
  assert.match(claudeReview, /outputFormat: \{[\s\S]*input\.request\.outputSchema/u);
  assert.match(claudeReview, /rawOutput: terminal\.structured_output/u);
  assert.doesNotMatch(claudeReview, /submit_review/u);

  // The Messages runtime accepts the terminal output only as the typed StructuredOutput tool input.
  const messages = readFileSync("src/engines/claude-messages-runner.ts", "utf8");
  assert.ok(messages.includes('"StructuredOutput"'));
  assert.ok(messages.includes("reviewCompletionAuthorized()"));
  assert.ok(messages.includes("completionRefusalMessage"));
  assert.doesNotMatch(messages, /submit_review|outputFormat|output_config\.format|\bformat:\s*\{/u);
  assert.equal(messages.includes("```"), false);
  assert.doesNotMatch(messages, /indexOf\(["']\{["']\)|lastIndexOf\(["']\}["']\)/u);
  assert.doesNotMatch(messages, /JSON\.parse\([^)]*\.text\b/u);
});

test("output language is resolved only from input-side context", () => {
  const runtime = sourceFiles("src").filter((path) => !path.endsWith(".test.ts"));
  const consumers = runtime
    .filter((path) => path !== "src/grom-config.ts")
    .filter((path) => readFileSync(path, "utf8").includes("resolveOutputLanguage("))
    .map((path) => relative(".", path))
    .sort();
  assert.deepEqual(consumers, [
    "src/live-issue-triage-processor.ts",
    "src/live-review-processor.ts",
    "src/review-local.ts",
    "src/review-plan.ts",
  ]);

  const issue = readFileSync("src/live-issue-triage-processor.ts", "utf8");
  assert.equal([...issue.matchAll(/resolveOutputLanguage\(/gu)].length, 2);
  assert.match(
    issue,
    /resolveOutputLanguage\(input\.configuredLanguage, `\$\{input\.issueTitle\}\\n\$\{input\.issueBody\}`\)/u,
  );
  assert.match(
    issue,
    /resolveOutputLanguage\([\s\S]{0,100}`\$\{observed\.title\}\\n\$\{observed\.body\}`/u,
  );

  const review = readFileSync("src/live-review-processor.ts", "utf8");
  assert.equal([...review.matchAll(/resolveOutputLanguage\(/gu)].length, 2);
  assert.equal(
    [...review.matchAll(/resolveOutputLanguage\([\s\S]{0,100}context\.promptContent/gu)].length,
    2,
  );

  assert.doesNotMatch(
    runtime.map((path) => readFileSync(path, "utf8")).join("\n"),
    /assertConfiguredOutputLanguage|output_language_mismatch|model output language does not match/u,
  );
});
// A deadline stamped before waiting on the model slot would burn away on someone else's run:
// the attempt times out before sending a single token. Only src/engines/model-slot.ts sets the window.
// The stage gate of a pipeline is excluded: queueing there intentionally consumes the run's own window.
test("engine invocations never queue for a model slot on a deadline stamped before the wait", () => {
  const violations = sourceFiles("src")
    .filter((path) => !path.endsWith(".test.ts"))
    .filter((path) => path !== join("src", "engines", "model-slot.ts"))
    .filter((path) => {
      const source = readFileSync(path, "utf8");
      return (
        (source.includes("runScoped(") || source.includes("runInModelSlot(")) &&
        source.includes("executeEngine(")
      );
    })
    .map((path) => relative(".", path));
  assert.deepEqual(violations, []);
});

// Admitting a policy finding must rest on controller-minted observation provenance. Checking a
// quote in model-owned prose is the coordinator dictating finding phrasing (Constitution §10).
test("the policy citation gate rests on controller provenance, not on model-owned prose", () => {
  const source = readFileSync("src/policy-citation.ts", "utf8");
  assert.doesNotMatch(source, /finding\.(?:body|title|suggestion)/u);
  assert.match(source, /index\.get\(item\.content_digest\)/u);
  assert.match(source, /instruction\.paths\.has\(source\)/u);
});

// Routine run supersession by a newer revision must not be logged as an internal GROM error:
// a bare string reason bypasses classification and collapses into internal_error.
test("run cancellation carries the engine cancellation code, not a bare string", () => {
  const violations = sourceFiles("src")
    .filter((path) => !path.endsWith(".test.ts"))
    .filter((path) => /\.abort\(\s*(?:"|`|codedError\()/u.test(readFileSync(path, "utf8")))
    .map((path) => relative(".", path));
  assert.deepEqual(violations, []);
});

test("recognized commands have one closed terminal outcome vocabulary and a durable publisher", () => {
  const migration = readFileSync("migrations/0001_initial.sql", "utf8");
  const lifecycle = readFileSync("docs/product/request-lifecycle.md", "utf8");
  for (const outcome of requestTerminalOutcomes) {
    assert.match(migration, new RegExp(`'${outcome}'`, "u"));
    assert.match(lifecycle, new RegExp(`\\b${outcome}\\b`, "u"));
  }
  for (const path of [
    "src/live-review-processor.ts",
    "src/live-issue-triage-processor.ts",
    "src/serve.ts",
  ]) {
    assert.match(
      readFileSync(path, "utf8"),
      /publishTerminal|publishFailure|planTerminalStatus/u,
      path,
    );
  }
  assert.match(readFileSync("src/serve.ts", "utf8"), /runStatusRecoveryTimer/u);
});

// Analysis container memory limit and tmpfs workspace size share one cgroup, so both values must
// live in a single module: if they diverge, the kernel triggers OOM instead of tmpfs failure.
test("analysis container memory limit and workspace size are defined by one module", () => {
  const violations = sourceFiles("src")
    .filter((path) => !path.endsWith(".test.ts"))
    .filter((path) => {
      const source = readFileSync(path, "utf8");
      return source.includes('"--memory"') || source.includes("512 * 1024 * 1024");
    })
    .map((path) => relative(".", path))
    .filter((path) => path !== "src/analysis-container.ts");
  assert.deepEqual(violations, []);
  // Both tmpfs mounts and the process floor live in one cgroup, so assert their exact sum rather
  // than comparing a single term against the limit: 511 MiB of workspace is also "below the limit".
  assert.equal(
    maxAnalysisWorkspaceBytes + analysisContainerTmpBytes + analysisContainerProcessFloorBytes,
    analysisContainerMemoryBytes,
  );
  const source = readFileSync("src/analysis-container.ts", "utf8");
  assert.equal(source.includes("size=67108864"), false);
});

// One model slot is acquired per run: `admission.maxConcurrentRuns` promises runs to the operator,
// and the review delivery pool is sized to match. Placing slots per pass would decouple the config
// name from runtime behavior.
test("the model gate acquires one slot per run rather than one slot per pass", () => {
  const source = readFileSync("src/review-delivery.ts", "utf8");
  assert.equal(source.includes("runInModelSlot(reviewSlot"), true);
  // The slot enters a pass in only one way — via the `slot` field on `executeEngineInModelSlot`;
  // its absence across the entire file is independent of the pass loop structure.
  assert.equal(source.includes("slot:"), false);
  assert.equal(readFileSync("src/engines/model-slot.ts", "utf8").includes("runPooled"), false);
});

// Prior-finding fate is shown across the whole PR, so "fixed" must arrive as a model declaration
// backed by evidence rather than being inferred by the coordinator from silence on a fingerprint.
test("only a declared status backed by evidence marks a prior finding fixed", () => {
  const source = readFileSync("src/review-renderer.ts", "utf8");

  assert.match(source, /effectiveStatus\(finding\) === status/u);
  assert.match(source, /\?\? "not_examined";/u);
  assert.equal(source.includes('?? "fixed"'), false);
  assert.match(source, /entry\.status === "fixed" && \(entry\.evidence \?\? \[\]\)\.length === 0/u);
  // Statuses without verifiable support — withdrawn, silent, not_examined — clear at the same
  // granularity used for missed marks: line numbers do not carry over across revisions.
  assert.match(source, /publishedScopes\.has\(scopeKey\(finding\.category, finding\.location\)\)/u);
  // Proven "fixed" is overridden only by proven contradiction at the exact cited point: matching
  // merely the file against exact-head evidence would be guesswork.
  assert.match(source, /publishedPoints\.has\(pointKey\(finding\.category, finding\.location\)\)/u);
  assert.match(source, /declaredStatus === "fixed"\s*\? publishedPoints/u);
  // The set is taken before newInline filtering and includes quarantined and policy-suppressed
  // findings: everything whose text the reader sees below the summary section.
  assert.match(
    source,
    /\[\.\.\.verified, \.\.\.candidates\]\.map\(\(\{ candidate \}\) => candidate\)/u,
  );
  assert.match(
    source,
    /decision\.findings\.map\(\(\{ candidate \}\) => candidate\),\s*\.\.\.\(input\.suppressedFindings \?\? \[\]\)/u,
  );
  // The reason belongs to the status it came from — both within a pass and during merge.
  assert.match(source, /entry\?\.status === status \? entry\.reason : undefined/u);
  assert.match(
    readFileSync("src/review-validation.ts", "utf8"),
    /\(\{ fingerprint, status \}\) => `\$\{fingerprint\}\\u0000\$\{status\}`/u,
  );
  // Evidence for "fixed" must identify content observed by the run via its digest rather than
  // a `source` label; unsupported `fixed` / `withdrawn` entries degrade per item to `not_examined`
  // rather than discarding the entire run.
  const delivery = readFileSync("src/review-delivery.ts", "utf8");
  assert.match(delivery, /\.\.\.\(citedReview\.review\.prior_finding_statuses \?\? \[\]\),/u);
  assert.match(
    delivery,
    /entry\.status === "fixed" &&\s*!\(entry\.evidence \?\? \[\]\)\.some\(\(evidence\) => observedDigests\.has\(evidence\.content_digest\)\)/u,
  );
  assert.match(
    delivery,
    /if \(!knownFingerprints\.has\(entry\.fingerprint\)\) return "unknown_fingerprint";/u,
  );
  assert.match(delivery, /sanitizePriorFindingStatuses/u);
});

// Calling something "previously missed" asserts about a prior run, not a guess: without proven
// immutability of the point between prior head and exact head, the finding stays in "Open".
test("previously missed status requires proven immutability of the point", () => {
  const source = readFileSync("src/review-renderer.ts", "utf8");

  assert.match(
    source,
    /missed: !seen && changedPaths !== null && path !== null && !changedPaths\.has\(path\)/u,
  );
  assert.match(source, /previouslyMissed: fresh\.filter\(\(\{ missed \}\) => missed\)/u);
  // The seen key ignores prose body and line numbers; otherwise restating a prior finding would be
  // labeled as previously missed.
  assert.match(source, /const scope = scopeKey\(finding\.category, finding\.location\);/u);
  assert.match(source, /const seen = priorScopes\.has\(scope\);/u);
  // A seen scope never vanishes into silence: its row stays filled by the surviving prior finding
  // or, absent that, the fresh defect in that scope without a "new" badge.
  assert.match(source, /if \(openScopes\.has\(scope\)\) return \[\];/u);
  assert.match(
    source,
    /\.\.\.fresh\.filter\(\(\{ seen \}\) => seen\)\.map\(\(\{ row \}\) => row\)/u,
  );
  assert.equal(source.includes("normalizedFindingFingerprint"), false);
  // Seen tracking ignores which block printed the point: quarantined and policy-suppressed findings
  // arrive alongside findings with a published fate.
  assert.match(source, /\[\.\.\.priorSubject\.findings, \.\.\.priorSubject\.seenPoints\]/u);
  const storage = readFileSync("src/storage/sqlite-repository.ts", "utf8");
  // Only evaluated findings yield a fate, whereas any printed finding counts as seen: the status
  // filter appears in exactly one of the two queries.
  assert.equal(
    storage.split("AND finding.evidence_status IN ('verified', 'unverified')").length - 1,
    1,
  );
  assert.match(
    storage,
    /SELECT DISTINCT finding\.category AS category, finding\.location_json AS locationJson/u,
  );
  // A policy-suppressed finding is excluded from the decision, so its point is recorded separately;
  // otherwise the next run would know nothing about it.
  assert.match(storage, /\(input\.suppressedFindings \?\? \[\]\)\.entries\(\)/u);
  assert.match(storage, /'structurally_valid', 'dismissed'/u);
  // Unproven immutability never stays silent: otherwise an empty section looks like unexamined clean code.
  assert.match(
    readFileSync("src/live-review-processor.ts", "utf8"),
    /deltaEnabled && changedPathsSincePriorHead === null[\s\S]{0,600}?event: "delta\.degraded"[\s\S]{0,200}?reasonCode: "prior_head_unreachable"/u,
  );
  // The model has no channel to claim this label: review.v5 exposes no `previously_missed` field.
  assert.equal(
    readFileSync("schemas/review.v5.schema.json", "utf8").includes("previously_missed"),
    false,
  );
});

// The Agent SDK image bundles proprietary code, so only the Messages API image may be published.
test("release workflow publishes the Claude Messages image and never the Agent SDK image", () => {
  const workflow = readFileSync(".github/workflows/release-images.yml", "utf8");
  assert.match(workflow, /^ {10}images: ghcr\.io\/onecraft-ai\/grom-claude-messages$/mu);
  assert.match(workflow, /^ {10}file: docker\/claude-messages\.Dockerfile$/mu);
  assert.match(workflow, /^ {10}subject-name: ghcr\.io\/onecraft-ai\/grom-claude-messages$/mu);
  assert.equal(workflow.includes("docker/claude.Dockerfile"), false);
  assert.doesNotMatch(workflow, /grom-claude(?!-messages)/u);
});

const ignoredRepoDirs = new Set([
  ".claude",
  ".codex",
  ".git",
  ".meta",
  "coverage",
  "dist",
  "node_modules",
  "var",
]);
const binaryRepoExtensions = new Set([
  ".gif",
  ".ico",
  ".jpeg",
  ".jpg",
  ".key",
  ".pem",
  ".png",
  ".webp",
  ".woff",
  ".woff2",
]);

function repositoryFiles(directory = ".", includeBinary = false): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = directory === "." ? entry.name : join(directory, entry.name);
    if (
      path === "deploy/reference/data" ||
      path === "deploy/reference/secrets" ||
      path === "deploy/reference/.env"
    ) {
      return [];
    }
    if (entry.isDirectory()) {
      return ignoredRepoDirs.has(entry.name) ? [] : repositoryFiles(path, includeBinary);
    }
    const dot = entry.name.lastIndexOf(".");
    const ext = dot >= 0 ? entry.name.slice(dot).toLowerCase() : "";
    if (
      entry.name === ".git" ||
      entry.name.includes(".sqlite") ||
      entry.name === ".env" ||
      (entry.name.startsWith(".env.") && entry.name !== ".env.example") ||
      entry.name === "auth.json"
    ) {
      return [];
    }
    if (!includeBinary && (binaryRepoExtensions.has(ext) || ext === ".key" || ext === ".pem")) {
      return [];
    }
    return [path];
  });
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

test("repository paths and contents contain no private, client, or personal identifiers", () => {
  // Store digests rather than banned tokens so public source code never lists private names.
  const bannedDigests = new Set([
    "f9a53ba506543f2c0921f670e0f053298baf67728db8077d83526b6f655c5a08",
    "04e84b3a86c2a0163fbad3c88dc6b8dc987faad300b456195703f93e137e0130",
    "e390491c5f6992bdd71699583f573ab2d0490aad1047c19161f82dd8677a5639",
    "ac2784de4d74429e6c42b561d4ff6dc3a10fc36d548aa64f6da4ce9ee6e114ff",
    "1ab49e46a69ff0875fe4df5255761af445fdfd85a38c78bcbab9fed97c22fc79",
    "662e9c3c1742d4531466ab11b59531ee008501b884c10a2f6f3d6ce31f36958f",
    "c1ceda644156011c772bf7dddef944055e99dd4b5c1052b0f347c6298e4035e1",
    "191c3b72d198acef1997bae2fb8f3b0e4b7ee6ab1dc0a331f8468a8870197643",
    "2393e592057282fceb6ccd4df5be8b73192ea3f8adbee01d9f21f2d72210dee2",
    "2539f24a38fcd8c6ed1d89e908d35b16411772fc36e4cab62b02b555d92b1a95",
    "bf264d5186bcfa594c9cf86773b1ff6d1ce75783fb4322f0853776dfe3e75929",
    "f62b2192d6960b4a72d03d03bbf067a325c255967c75c70d9a51b803575b9c81",
    "6b981cde70b37dd25db2196c64b0c3ce6805e701b0edb3af4bb7fdf43aa30366",
  ]);
  const genericPatterns = [
    /(?:^|[\s"'`(])\/(?:home|Users)\/[a-z0-9_-]+/iu,
    /\b(?!(?:host\.)?docker\.internal\b)[a-z0-9-]+\.internal\b/iu,
  ];
  const tokenDigestCache = new Map<string, string>();
  const isBannedToken = (token: string): boolean => {
    let digest = tokenDigestCache.get(token);
    if (digest === undefined) {
      digest = sha256Hex(token);
      tokenDigestCache.set(token, digest);
    }
    return bannedDigests.has(digest);
  };
  const scanText = (label: string, text: string, violations: string[]) => {
    for (const pattern of genericPatterns) {
      if (pattern.test(text)) {
        violations.push(`${label} matched ${pattern.source}`);
      }
    }
    const lower = text.toLowerCase();
    for (const match of lower.matchAll(/[a-z0-9]+(?:[./_-][a-z0-9]+)*/gu)) {
      const compound = match[0];
      if (isBannedToken(compound)) {
        violations.push(`${label} matched banned identifier`);
        return;
      }
      if (
        compound.includes("/") ||
        compound.includes("-") ||
        compound.includes(".") ||
        compound.includes("_")
      ) {
        for (const word of compound.split(/[./_-]/u)) {
          if (word.length >= 4 && isBannedToken(word)) {
            violations.push(`${label} matched banned token`);
            return;
          }
        }
      }
    }
  };
  const violations: string[] = [];
  for (const path of repositoryFiles(".", true)) {
    scanText(`path:${path}`, path, violations);
  }
  for (const path of repositoryFiles(".", false)) {
    scanText(path, readFileSync(path, "utf8"), violations);
  }
  assert.deepEqual(violations, []);
});

test("stray non-locale Cyrillic never creeps outside explicit Russian-locale files", () => {
  const allowedCyrillicFiles = new Set([
    "src/git-review-source.test.ts",
    "src/grom-config.test.ts",
    "src/issue-analysis.ts",
    "src/issue-specification-v2.test.ts",
    "src/issue-specification-v2.ts",
    "src/live-issue-triage-processor.test.ts",
    "src/local-stand.test.ts",
    "src/presentation.test.ts",
    "src/presentation.ts",
    "src/review-renderer.test.ts",
    "src/review-renderer.ts",
    "src/review-plan-output.ts",
  ]);
  const unexpected = repositoryFiles(".", false)
    .filter((path) => /[\u0400-\u04FF]/u.test(readFileSync(path, "utf8")))
    .filter((path) => !allowedCyrillicFiles.has(path));
  assert.deepEqual(unexpected, []);
});

test("queue mode runners hold only their own capabilities", () => {
  const forbidImports = (path: string, modules: readonly string[], includeTypes: boolean) => {
    const source = readFileSync(path, "utf8");
    const imports = runtimeImportSpecifiers(source);
    if (includeTypes) {
      for (const match of source.matchAll(/\bfrom\s+["']([^"']+)["']/gu)) {
        if (match[1] !== undefined) imports.push(match[1]);
      }
    }
    for (const module of modules) {
      assert.ok(
        !imports.some((specifier) => specifier.endsWith(`/${module}.js`)),
        `${path} imports ${module}`,
      );
    }
    return source;
  };

  const shadow = forbidImports(
    "src/queue-shadow-runner.ts",
    [
      "queue-landing",
      "queue-speculation",
      "queue-ephemeral-ref",
      "queue-check-run",
      "github-app",
      "github-publication",
    ],
    true,
  );
  assert.doesNotMatch(shadow, /\b(?:refPublisher|publisher|lander|checkRuns)\b/u);

  for (const path of ["src/queue-canary-runner.ts", "src/queue-speculation.ts"]) {
    const source = forbidImports(path, ["queue-landing", "github-app"], true);
    assert.doesNotMatch(source, /\b(?:QueueLander|selectFastPath)\b|\.\s*land\s*\(/u, path);
  }

  forbidImports(
    "src/queue-runner.ts",
    [
      "queue-landing",
      "github-app",
      "github-publication",
      "queue-check-run",
      "queue-shadow-runner",
      "queue-canary-runner",
      "queue-active-runner",
    ],
    false,
  );
});

test("queue write capabilities are constructed only at runtime startup", () => {
  const production = sourceFiles("src").filter(
    (path) => !path.endsWith(".test.ts") && !path.endsWith("test-helper.ts"),
  );
  for (const [pattern, owner] of [
    [
      /\bnew\s+(?:QueueLander|QueueEphemeralRefPublisher|QueueLandingTokenProvider|QueueWorkflowLandingTokenProvider|GitHubQueueRefTransport)\s*\(/u,
      "src/queue-runtime.ts",
    ],
    [/\.\s*(?:land|selectFastPath)\s*\(/u, "src/queue-active-runner.ts"],
  ] as const) {
    assert.deepEqual(
      production.filter((path) => pattern.test(readFileSync(path, "utf8"))),
      [owner],
    );
  }
});

test("retired queue scaffolding never returns", () => {
  const retired =
    /\b(?:GROM_QUEUE_MODE|serveQueueShadow|QueueShadowRunner|QueueCanary|createQueueCanary|createQueueLander|testSpeculativeQueueBatch|isQueueLandingActive)\b/u;
  for (const path of [...repositoryFiles("src"), "README.md", ...repositoryFiles("docs")]) {
    if (path !== "src/architecture.test.ts")
      assert.doesNotMatch(readFileSync(path, "utf8"), retired, path);
  }
});

const forbiddenKeyExtensions = new Set([".pem", ".key", ".crt", ".p12", ".pfx"]);
const forbiddenKeyPrefixes = ["id_rsa", "id_ecdsa", "id_ed25519"];
const allowedPemPatternFiles = new Set([
  "src/discover-repos.test.ts",
  "src/github-app.test.ts",
  "src/logger.ts",
  "src/repository-tool-broker.ts",
  "src/review-validation.ts",
]);
const pemPrivateKeyPattern = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/u;

function keyMaterialViolations(
  entries: ReadonlyArray<{ path: string; content?: string }>,
): string[] {
  const violations: string[] = [];
  for (const entry of entries) {
    const normalized = entry.path.replaceAll("\\", "/");
    const base = normalized.slice(normalized.lastIndexOf("/") + 1).toLowerCase();
    const dot = base.lastIndexOf(".");
    const ext = dot >= 0 ? base.slice(dot) : "";
    if (
      forbiddenKeyExtensions.has(ext) ||
      forbiddenKeyPrefixes.some((prefix) => base.startsWith(prefix))
    ) {
      violations.push(`tracked key/certificate file: ${entry.path}`);
      continue;
    }
    if (
      entry.content !== undefined &&
      !allowedPemPatternFiles.has(normalized) &&
      pemPrivateKeyPattern.test(entry.content)
    ) {
      violations.push(`private key block in tracked file: ${entry.path}`);
    }
  }
  return violations;
}

test("tracked repository files contain no key material or private key blocks", () => {
  const syntheticBlock = `${"-----BEGIN "}RSA PRIVATE KEY${"-----"}\nMIIE...\n`;
  assert.deepEqual(
    keyMaterialViolations([
      { path: "secrets/github-app.pem" },
      { path: "deploy/id_ed25519" },
      { path: "src/example.ts", content: syntheticBlock },
    ]),
    [
      "tracked key/certificate file: secrets/github-app.pem",
      "tracked key/certificate file: deploy/id_ed25519",
      "private key block in tracked file: src/example.ts",
    ],
  );

  let trackedPaths: string[];
  try {
    trackedPaths = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" })
      .split("\0")
      .filter((entry) => entry.length > 0);
  } catch {
    trackedPaths = repositoryFiles(".", true);
  }
  const entries = trackedPaths.map((path) => {
    const dot = path.lastIndexOf(".");
    const ext = dot >= 0 ? path.slice(dot).toLowerCase() : "";
    if (binaryRepoExtensions.has(ext)) {
      return { path };
    }
    return { path, content: readFileSync(path, "utf8") };
  });
  assert.deepEqual(keyMaterialViolations(entries), []);
});

test("queue advisor stays read-only, log-scoped, and isolated from queue state mutations", () => {
  const engineSource = readFileSync("src/engines/queue-diagnosis-engine.ts", "utf8");
  for (const forbidden of [
    "repository-tool-broker",
    "web_search",
    "web_open",
    "queue-git-mirror",
    "queue-landing",
  ]) {
    assert.equal(
      engineSource.includes(forbidden),
      false,
      `queue-diagnosis-engine imports ${forbidden}`,
    );
  }
  const advisorSource = readFileSync("src/queue-advisor.ts", "utf8");
  for (const forbidden of ["queue-state-machine", "queue-landing", "queue-runner"]) {
    assert.equal(advisorSource.includes(forbidden), false, `queue-advisor imports ${forbidden}`);
  }
  assert.match(engineSource, /disableHostedWeb:\s*true/u);
  const claudeRunner = readFileSync("src/engines/claude-review-runner.ts", "utf8");
  assert.match(claudeRunner, /disableHostedWeb/u);
  const messagesRunner = readFileSync("src/engines/claude-messages-runner.ts", "utf8");
  assert.match(messagesRunner, /disableHostedWeb/u);
});

function migrationFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? migrationFiles(path) : path.endsWith(".sql") ? [path] : [];
  });
}

test("SQLite migrations never use SELECT * except the immutable 0002_effort_low baseline", () => {
  const publishedEffortLowSha256 =
    "73b37f9873bbaa30db96b88effa080d60b939543f90e4fe54617854a253aa839";
  const violations: string[] = [];
  for (const file of migrationFiles("migrations")) {
    const normalizedPath = relative(".", file).replaceAll("\\", "/");
    const raw = readFileSync(file, "utf8");
    if (normalizedPath === "migrations/0002_effort_low.sql") {
      const actualSha256 = createHash("sha256").update(raw).digest("hex");
      assert.equal(
        actualSha256,
        publishedEffortLowSha256,
        "published migrations/0002_effort_low.sql must remain byte-identical",
      );
      continue;
    }
    const stripped = raw
      .replace(/--[^\n]*/gu, "")
      .replace(/'(?:''|[^'])*'/gu, "''")
      .replace(/\bCOUNT\s*\(\s*\*\s*\)/giu, "COUNT()");
    if (/\bSELECT\b[^;]*?(?:^|[,\s.])\*/iu.test(stripped)) {
      violations.push(normalizedPath);
    }
  }
  assert.deepEqual(violations, []);
});
