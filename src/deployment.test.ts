import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parse } from "yaml";
import { parseGromConfig, resolveGromConfig } from "./grom-config.js";

test("coordinator OCI label matches the package release version", () => {
  const packageJson = JSON.parse(readFileSync("package.json", "utf8")) as {
    version: string;
    scripts: { test: string };
  };
  const dockerfile = readFileSync("Dockerfile", "utf8");
  const versionSource = readFileSync("src/version.ts", "utf8");
  assert.match(
    dockerfile,
    new RegExp(
      `org\\.opencontainers\\.image\\.version="${packageJson.version.replaceAll(".", "\\.")}"`,
    ),
  );
  assert.match(
    versionSource,
    new RegExp(`GROM_VERSION = "${packageJson.version.replaceAll(".", "\\.")}"`),
  );
  assert.match(dockerfile, /FROM build AS test[\s\S]*COPY Dockerfile \.\//);
  const testStage = /^FROM build AS test\n([\s\S]*?)(?=^FROM )/m.exec(dockerfile)?.[1];
  assert.ok(testStage);
  for (const path of ["AGENTS.md", "CLAUDE.md", "CONSTITUTION.md", ".dockerignore"]) {
    assert.match(testStage, new RegExp(path.replaceAll(".", "\\.")));
  }
  assert.match(testStage, /COPY docs \.\/docs/);
  assert.match(testStage, /apt-get install -y --no-install-recommends git/);
  assert.match(testStage, /COPY \.github\/workflows\/ci\.yml \.\/\.github\/workflows\/ci\.yml/);
  // A version bump must not invalidate the dependency, apt, or payload layers.
  const stageBeforeLabel = finalStage(dockerfile).split("\nLABEL org.opencontainers.image.")[0];
  assert.ok(stageBeforeLabel);
  assert.match(stageBeforeLabel, /apt-get install/);
  assert.match(stageBeforeLabel, /COPY --from=runtime-payload/);
  assert.match(dockerfile, /^FROM deps AS build$/m);
  assert.match(dockerfile, /^FROM deps AS production-deps$/m);
  // The test stage runs the already compiled suite instead of rebuilding through `pretest`.
  assert.equal(testStage.includes(`RUN ${packageJson.scripts.test}\n`), true);
  const workflow = readFileSync(".github/workflows/ci.yml", "utf8");
  const smokeJob = /^ {2}smoke:\n([\s\S]*?)(?=^ {2}[a-z-]+:)/m.exec(workflow)?.[1];
  assert.ok(smokeJob);
  assert.match(smokeJob, /apt-get install -y --no-install-recommends git/);
});

test("CI runs an enforced sharded gate after a dependency-free preflight", () => {
  const workflow = readFileSync(".github/workflows/ci.yml", "utf8");
  assert.match(
    workflow,
    /^on:\n {2}pull_request:\n {2}push:\n {4}branches: \[main, "grom-queue\/\*\*"\]$/m,
  );
  assert.match(
    workflow,
    /^concurrency:\n {2}group: \$\{\{ github\.workflow \}\}-\$\{\{ github\.ref \}\}\n {2}cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}$/m,
  );
  for (const job of ["smoke", "agent-contract", "security-container"]) {
    assert.match(workflow, new RegExp(`^ {2}${job}:$`, "m"));
  }
  const agentContract = /^ {2}agent-contract:\n([\s\S]*?)(?=^ {2}[a-z-]+:)/m.exec(workflow)?.[1];
  assert.ok(agentContract);
  assert.doesNotMatch(agentContract, /npm ci|npm run build|^\s*cache:/m);
  assert.match(agentContract, /node-version: 26$/m);
  assert.match(agentContract, /package-manager-cache: false$/m);
  const smoke = /^ {2}smoke:\n([\s\S]*?)(?=^ {2}[a-z-]+:)/m.exec(workflow)?.[1];
  assert.ok(smoke);
  assert.doesNotMatch(smoke, /needs:/);
  assert.match(smoke, /shard: \[1, 2\]/);
  assert.match(smoke, /--test-shard=\$\{\{ matrix\.shard \}\}\/2/);
  assert.equal((smoke.match(/npm run build/g) ?? []).length, 1);
  assert.doesNotMatch(smoke, /npm test/);
  const security = /^ {2}security-container:\n([\s\S]*)$/m.exec(workflow)?.[1];
  assert.ok(security);
  assert.doesNotMatch(security, /needs:/);
  assert.match(security, /scripts\/security-container-acceptance\.mjs --mode=isolation/);
  assert.doesNotMatch(workflow, /ubuntu-latest/);
  assert.doesNotMatch(workflow, /actions\/checkout@11d5960|actions\/setup-node@a0853c/);
  assert.doesNotMatch(workflow, /npm ci(?! --no-audit --no-fund)/);

  const claudeSdkWorkflow = readFileSync(".github/workflows/claude-sdk-acceptance.yml", "utf8");
  assert.match(claudeSdkWorkflow, /scripts\/security-container-acceptance\.mjs --mode=claude-sdk/);
  assert.match(claudeSdkWorkflow, /docker\/claude\.Dockerfile/);
  assert.match(claudeSdkWorkflow, /runs-on: ubuntu-24\.04$/m);
  assert.doesNotMatch(claudeSdkWorkflow, /packages:\s*write/);
});

test("coordinator package and image exclude test-only payload with one schema allowlist", () => {
  const packageJson = JSON.parse(readFileSync("package.json", "utf8")) as {
    files: readonly string[];
  };
  const dockerfile = readFileSync("Dockerfile", "utf8");
  for (const pattern of ["*.test.js", "*.test.d.ts", "*test-helper.js", "*test-helper.d.ts"]) {
    assert.match(dockerfile, new RegExp(`-name '${pattern.replaceAll("*", "\\*")}'`));
  }
  for (const path of ["docker", "fixtures", "schemas"]) {
    assert.equal(packageJson.files.includes(path), false);
  }
  const packageSchemas = packageJson.files.filter((path) => path.startsWith("schemas/")).sort();
  const productionStage = dockerfile.slice(dockerfile.lastIndexOf("\nFROM node:26-trixie-slim"));
  const imageSchemas = [...productionStage.matchAll(/^COPY (schemas\/\S+) \.\/schemas\/\S+$/gmu)]
    .map((match) => match[1])
    .filter((path): path is string => path !== undefined)
    .sort();
  assert.deepEqual(imageSchemas, packageSchemas);
  assert.match(dockerfile, /COPY --from=runtime-payload \/opt\/grom\/dist \.\/dist/);
  assert.doesNotMatch(productionStage, /^COPY fixtures \.\/fixtures$/m);
  for (const path of ["engines/claude-review-entry", "engines/fixture-engine", "review-eval"]) {
    assert.equal(packageJson.files.includes(`!dist/${path}.*`), true);
    assert.match(dockerfile, new RegExp(`-name '${path.split("/").at(-1)}\\.\\*'`));
  }
});

test("provider images pin both subscription runtimes and isolated runners", () => {
  const codex = readFileSync("docker/codex.Dockerfile", "utf8");
  const claude = readFileSync("docker/claude.Dockerfile", "utf8");
  assert.match(codex, /codex-cli 0\.174\.0/);
  assert.match(claude, /claude-agent-sdk[^\n]+0\.3\.337/);
  assert.match(codex, /docker\/codex\/package-lock\.json/);
  assert.match(claude, /docker\/claude\/package-lock\.json/);
  assert.match(claude, /claude-auth-runner\.js/);
  assert.match(claude, /claude-auth-status\.js/);
  const coordinator = readFileSync("Dockerfile", "utf8");
  // Review checkout extracts archives with the system tar, so the base image must include it.
  assert.match(coordinator, /node:26-trixie-slim@/);
});

test("reference Compose bounds local logs and operator runbook uses one-shot CLI containers", () => {
  const compose = readFileSync("deploy/reference/compose.yaml", "utf8");
  const runbook = readFileSync("deploy/reference/README.md", "utf8");
  assert.match(compose, /driver: json-file/);
  assert.match(compose, /max-size: "10m"/);
  assert.match(compose, /max-file: "5"/);
  for (const command of ["doctor", "report", "support-bundle", "backup", "restore"]) {
    assert.match(runbook, new RegExp(`docker compose run --rm --no-deps coordinator ${command}`));
  }
  assert.doesNotMatch(runbook, /docker compose exec coordinator/);
  assert.match(runbook, /docker compose logs --no-color --since 1h coordinator/);
});

test("reference Compose runs the coordinator under an init that reaps orphaned git daemons", () => {
  const compose = readFileSync("deploy/reference/compose.yaml", "utf8");
  // `git fetch` detaches auto-maintenance via setsid; without init, zombie git processes accumulate.
  assert.match(compose, /^ {4}init: true$/m);
});

test("reference deployment keeps durable logs inside the host state root", () => {
  const environment = readFileSync("deploy/reference/.env.example", "utf8");
  const statePath = /^GROM_HOST_STATE_PATH=(.+)$/m.exec(environment)?.[1];
  assert.ok(statePath !== undefined);
  assert.match(environment, new RegExp(`^GROM_LOG_DIRECTORY=${statePath}/logs$`, "m"));
  assert.match(environment, /^GROM_LOG_MAX_FILE_MIB=32$/m);
  assert.match(environment, /^GROM_LOG_MAX_FILES=16$/m);
  assert.match(environment, /^GROM_LOG_MAX_TOTAL_MIB=512$/m);
  assert.match(readFileSync("deploy/reference/README.md", "utf8"), /state\/logs/);
});

// Startup sweeps everything inside the snapshots parent directory regardless of owner: placing
// doctor probes there caused coordinator startup to delete a live probe directory.
test("doctor quota snapshots use the configured host-visible state root", () => {
  const operator = readFileSync("src/operator.ts", "utf8");
  assert.match(operator, /createOperatorProbeDirectory/);
  assert.doesNotMatch(operator, /createAnalysisSnapshotDirectory/);
  assert.doesNotMatch(operator, /tmpdir\(\)/);
});

test("report publishes only the current closed JSON schema", () => {
  const v1 = JSON.parse(readFileSync("schemas/grom-report.v1.schema.json", "utf8")) as {
    $id: string;
    additionalProperties: boolean;
    properties: Record<string, unknown>;
  };
  assert.equal(v1.$id, "urn:grom:schema:grom-report:v1");
  assert.equal(v1.additionalProperties, false);
  const notices = v1.properties.failure_notices as { properties: Record<string, unknown> };
  assert.deepEqual(Object.keys(notices.properties).sort(), ["current", "events"]);
});

test("shipped reference configuration provisions both providers and production limits", () => {
  const example = readFileSync("deploy/reference/grom.example.yaml", "utf8");
  const environment = readFileSync("deploy/reference/.env.example", "utf8");
  const config = resolveGromConfig(parseGromConfig(example), undefined).config;
  assert.match(example, /claude:\n {6}enabled: true/);
  assert.match(example, /weights: \{ codex: 50, claude: 50 \}/);
  assert.match(example, /fallback:\n {4}enabled: true/);
  assert.equal(config.admission.maxModelAttempts, 2);
  assert.deepEqual(config.quota.unreadable, {
    windowMs: 86_400_000,
    maxInvocationsPerRepository: 200,
    maxInvocationsPerInstance: 200,
  });
  assert.match(environment, /^# GROM_CLAUDE_IMAGE=$/m);
  assert.match(environment, /^# GROM_CLAUDE_HOME=.+$/m);
});

test("an enabled provider without its runtime variables degrades instead of crashing serve", () => {
  const serve = readFileSync("src/serve.ts", "utf8");
  assert.doesNotMatch(
    serve,
    /throw new Error\("enabled Claude provider requires GROM_CLAUDE_IMAGE and GROM_CLAUDE_HOME"\)/,
  );
  assert.match(serve, /claudeRoutable = false;/);
  assert.match(serve, /codexRoutable = false;/);
});

test("fallback policy admits only failures that prove no inference started", () => {
  const schema = JSON.parse(readFileSync("schemas/grom-config.v1.schema.json", "utf8")) as {
    properties: Record<string, { properties: Record<string, unknown> }>;
  };
  const engine = schema.properties.engine as {
    properties: { fallback: { properties: { on: { items: { enum: string[] } } } } };
  };
  assert.deepEqual(engine.properties.fallback.properties.on.items.enum.slice().sort(), [
    "provider_unavailable",
    "rate_limited",
    "transient_capacity",
  ]);
});

type YamlMap = Readonly<Record<string, unknown>>;

interface WorkflowStep {
  readonly job: string;
  readonly id?: string;
  readonly uses?: string;
  readonly if?: string;
  readonly run?: string;
  readonly with: YamlMap;
  readonly env: YamlMap;
}

const gromImage = "ghcr.io/onecraft-ai/grom";
const codexImage = "ghcr.io/onecraft-ai/grom-codex";
const claudeMessagesImage = "ghcr.io/onecraft-ai/grom-claude-messages";
const publishEvent = "github.event_name == 'push'";
const publishRef = "startsWith(github.ref, 'refs/tags/v')";

function yamlMap(value: unknown, label: string): YamlMap {
  assert.ok(
    typeof value === "object" && value !== null && !Array.isArray(value),
    `${label} is a map`,
  );
  return value as YamlMap;
}

function optionalString(value: unknown, label: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  assert.equal(typeof value, "string", `${label} is a string`);
  return value as string;
}

function workflowJobs(workflow: YamlMap): YamlMap {
  return yamlMap(workflow.jobs, "jobs");
}

function workflowSteps(workflow: YamlMap): WorkflowStep[] {
  return Object.entries(workflowJobs(workflow)).flatMap(([job, definition]) => {
    const steps = yamlMap(definition, `jobs.${job}`).steps ?? [];
    assert.ok(Array.isArray(steps), `jobs.${job}.steps is a list`);
    return steps.map((raw: unknown, index: number): WorkflowStep => {
      const label = `jobs.${job}.steps[${index}]`;
      const step = yamlMap(raw, label);
      const id = optionalString(step.id, `${label}.id`);
      const uses = optionalString(step.uses, `${label}.uses`);
      const condition = optionalString(step.if, `${label}.if`);
      const run = optionalString(step.run, `${label}.run`);
      return {
        job,
        ...(id === undefined ? {} : { id }),
        ...(uses === undefined ? {} : { uses }),
        ...(condition === undefined ? {} : { if: condition }),
        ...(run === undefined ? {} : { run }),
        env: step.env === undefined ? {} : yamlMap(step.env, `${label}.env`),
        with: step.with === undefined ? {} : yamlMap(step.with, `${label}.with`),
      };
    });
  });
}

function stepsUsing(steps: readonly WorkflowStep[], action: string): WorkflowStep[] {
  return steps.filter((step) => step.uses?.split("@")[0] === action);
}

function assertPublishCondition(value: unknown, label: string): void {
  assert.equal(typeof value, "string", `${label} is an expression, not a literal`);
  assert.equal(
    String(value).replace(/^\$\{\{\s*|\s*\}\}$/g, ""),
    `${publishEvent} && ${publishRef}`,
    label,
  );
}

function assertYamlTrue(value: unknown, label: string): void {
  assert.ok(value === true || value === "true", `${label} is true`);
}

function readWorkflow(path: string): { text: string; workflow: YamlMap } {
  const text = readFileSync(path, "utf8");
  return { text, workflow: yamlMap(parse(text), path) };
}

function assertActionsPinnedToCommits(path: string): void {
  const { workflow } = readWorkflow(path);
  const references = [
    ...Object.entries(workflowJobs(workflow)).flatMap(([job, definition]) => {
      const uses = optionalString(yamlMap(definition, job).uses, `jobs.${job}.uses`);
      return uses === undefined ? [] : [uses];
    }),
    ...workflowSteps(workflow).flatMap((step) => (step.uses === undefined ? [] : [step.uses])),
  ];
  assert.ok(references.length > 0, `${path} uses actions`);
  for (const reference of references) {
    assert.match(
      reference,
      /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[^@\s]+)?@[0-9a-f]{40}$/,
      `${path} pins ${reference} to a full commit SHA`,
    );
  }
}

const releaseWorkflowPath = ".github/workflows/release-images.yml";

test("release workflow publishes only on v* tag pushes with least-privilege jobs", () => {
  const { workflow } = readWorkflow(releaseWorkflowPath);
  // YAML 1.1 parsers read a bare `on` key as boolean true; the workflow must keep it a string key.
  assert.equal(Object.hasOwn(workflow, "true"), false);
  const triggers = yamlMap(workflow.on, "on");
  assert.deepEqual(Object.keys(triggers).sort(), ["push", "workflow_dispatch"]);
  const push = yamlMap(triggers.push, "on.push");
  assert.deepEqual(Object.keys(push), ["tags"]);
  assert.deepEqual(push.tags, ["v*"]);
  const dispatch = triggers.workflow_dispatch;
  assert.ok(dispatch === null || yamlMap(dispatch, "on.workflow_dispatch").inputs === undefined);

  assert.deepEqual(workflow.permissions, { contents: "read" });
  const jobs = workflowJobs(workflow);
  assert.deepEqual(Object.keys(jobs).sort(), [
    "build-and-push",
    "merge-and-attest",
    "preflight",
    "publish-release-digests",
  ]);
  const preflight = yamlMap(jobs.preflight, "preflight");
  const build = yamlMap(jobs["build-and-push"], "build-and-push");
  const merge = yamlMap(jobs["merge-and-attest"], "merge-and-attest");
  const publish = yamlMap(jobs["publish-release-digests"], "publish-release-digests");
  assert.equal(preflight.permissions, undefined, "preflight inherits contents: read");
  assert.equal(preflight["runs-on"], "ubuntu-24.04");
  assert.equal(preflight["timeout-minutes"], 10);
  assert.equal(build.needs, "preflight");
  assert.equal(build["runs-on"], `\${{ matrix.runner }}`);
  assert.equal(build["timeout-minutes"], 30);
  assert.deepEqual(build.strategy, {
    "fail-fast": false,
    matrix: {
      include: [
        { platform: "linux/amd64", runner: "ubuntu-24.04", arch: "amd64" },
        { platform: "linux/arm64", runner: "ubuntu-24.04-arm", arch: "arm64" },
      ],
    },
  });
  assert.deepEqual(build.permissions, { contents: "read", packages: "write" });
  assert.equal(merge.needs, "build-and-push");
  assert.equal(merge["runs-on"], "ubuntu-24.04");
  assert.equal(merge["timeout-minutes"], 15);
  assert.deepEqual(merge.permissions, {
    contents: "read",
    packages: "write",
    "id-token": "write",
    attestations: "write",
  });
  assertPublishCondition(merge.if, "merge-and-attest.if");
  assert.equal(publish.needs, "merge-and-attest");
  assert.equal(publish["runs-on"], "ubuntu-24.04");
  assert.deepEqual(publish.permissions, { contents: "write" });
  assertPublishCondition(publish.if, "publish-release-digests.if");

  const steps = workflowSteps(workflow);
  const checkouts = stepsUsing(steps, "actions/checkout");
  assert.deepEqual(checkouts.map((step) => step.job).sort(), Object.keys(jobs).sort());
  for (const checkout of checkouts) {
    assert.equal(checkout.with["persist-credentials"], false);
  }
  const logins = stepsUsing(steps, "docker/login-action");
  assert.deepEqual(
    logins.map((step) => step.job),
    ["build-and-push", "merge-and-attest"],
  );
  for (const login of logins) {
    assert.equal(login.uses, "docker/login-action@8aa5831fb8d48d8f76594c7ddde61ae58019f550");
    assert.equal(login.with.registry, "ghcr.io");
    assertPublishCondition(login.if, "docker/login-action step if");
  }
});

const releaseImages = [
  { name: "grom", file: "Dockerfile", image: gromImage },
  { name: "codex", file: "docker/codex.Dockerfile", image: codexImage },
  {
    name: "claude-messages",
    file: "docker/claude-messages.Dockerfile",
    image: claudeMessagesImage,
  },
];

test("release workflow builds the three published images and runs GROM on each native runner", () => {
  const { workflow } = readWorkflow(releaseWorkflowPath);
  const steps = workflowSteps(workflow);
  const metadata = stepsUsing(steps, "docker/metadata-action");
  assert.equal(metadata.length, 6);
  const builds = stepsUsing(steps, "docker/build-push-action");
  assert.equal(builds.length, 4);
  for (const step of builds) {
    assert.equal(step.job, "build-and-push");
    assert.equal(step.with.context, ".");
    assert.equal(step.with.platforms, `\${{ matrix.platform }}`);
  }
  const load = builds.find((step) => step.with.load === true);
  assert.ok(load);
  assert.equal(load.if, undefined);
  assert.equal(load.with.file, "Dockerfile");
  assert.equal(load.with.push, false);
  assert.equal(load.with.outputs, undefined);
  assert.equal(load.with.sbom, false);
  assert.equal(load.with.provenance, false);
  assert.ok(
    steps.indexOf(load) < steps.findIndex((step) => /^docker run .* --help/m.test(step.run ?? "")),
  );
  const smoke = steps.find((step) => step.run?.startsWith("docker run "));
  assert.ok(smoke);
  assert.equal(smoke.job, "build-and-push");
  assert.equal(smoke.if, undefined);
  assert.equal(smoke.run?.trim(), `docker run --rm --pull=never ${load.with.tags} --help`);

  for (const { name, file, image } of releaseImages) {
    for (const job of ["build-and-push", "merge-and-attest"]) {
      const meta = metadata.find((step) => step.job === job && step.id === `meta-${name}`);
      assert.ok(meta);
      assert.equal(meta.uses, "docker/metadata-action@dc802804100637a589fabce1cb79ff13a1411302");
      assert.equal(meta.with.images, image);
      assert.equal(meta.with.tags, "type=semver,pattern={{version}}");
      assert.equal(meta.with.flavor, "latest=false");
    }
    const build = builds.find((step) => step.id === `build-${name}`);
    assert.ok(build);
    assert.ok(steps.indexOf(smoke) < steps.indexOf(build));
    assert.equal(build.with.file, file);
    assert.equal(build.with.labels, `\${{ steps.meta-${name}.outputs.labels }}`);
    assert.equal(build.with.tags, undefined, "platform builds only publish by digest");
    assert.equal(
      build.with.sbom,
      "generator=docker.io/docker/buildkit-syft-scanner@sha256:a190379321cf51fba8c284a1834555b55e7bf58d577d574db23370461defc430",
    );
    assert.equal(build.with.provenance, "mode=max");
    const exporter = `type=image,name=${image},push-by-digest=true,name-canonical=true,push=true`;
    if (name === "grom") {
      assertPublishCondition(build.if, "GROM digest build if");
      assert.equal(build.with.outputs, exporter);
      assert.equal(build.with.push, undefined);
    } else {
      assert.equal(build.if, undefined);
      assert.equal(build.with.push, false);
      assert.equal(
        build.with.outputs,
        `\${{ ${publishEvent} && ${publishRef} && '${exporter}' || '' }}`,
      );
    }
  }
});

test("release workflow merges full indexes, verifies both platforms, and attests the merged digests", () => {
  const { workflow } = readWorkflow(releaseWorkflowPath);
  const steps = workflowSteps(workflow);
  const record = steps.find((step) => step.run?.includes("mkdir -p digests"));
  const [upload, ...otherUploads] = stepsUsing(steps, "actions/upload-artifact");
  const [download, ...otherDownloads] = stepsUsing(steps, "actions/download-artifact");
  assert.ok(record && upload && download);
  assert.equal(otherUploads.length + otherDownloads.length, 0);
  assert.equal(record.job, "build-and-push");
  assert.equal(record.env.ARCH, `\${{ matrix.arch }}`);
  assertPublishCondition(record.if, "digest recording if");
  assert.equal(upload.job, "build-and-push");
  assert.equal(upload.uses, "actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9");
  assertPublishCondition(upload.if, "artifact upload if");
  assert.equal(upload.with.name, `release-digests-\${{ matrix.arch }}`);
  assert.equal(upload.with.path, "digests/");
  assert.ok(steps.indexOf(record) < steps.indexOf(upload));
  assert.equal(download.job, "merge-and-attest");
  assert.equal(download.uses, "actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333");
  assert.equal(download.with.pattern, "release-digests-*");
  assert.equal(download.with.path, "digests/");
  assertYamlTrue(download.with["merge-multiple"], "merge-multiple");

  const merge = steps.find((step) => step.job === "merge-and-attest" && step.id === "merge");
  assert.ok(merge?.run);
  assert.ok(steps.indexOf(download) < steps.indexOf(merge));
  assert.match(merge.run, /digests\/\$\{name\}-amd64/);
  assert.match(merge.run, /digests\/\$\{name\}-arm64/);
  assert.match(merge.run, /docker buildx imagetools create .*--metadata-file/);
  assert.ok(merge.run.includes(`"\${image}@\${amd64}" "\${image}@\${arm64}"`));
  assert.ok(merge.run.includes('"containerimage.descriptor".digest'));
  assert.match(merge.run, /docker buildx imagetools inspect "\$\{image\}@\$\{digest\}" --raw/);
  assert.match(merge.run, /select\(\.os == "linux"\)/);
  assert.match(merge.run, /index\("amd64"\) != null and index\("arm64"\) != null/);
  assert.match(merge.run, />> "\$\{GITHUB_OUTPUT\}"/);

  const mergeJob = yamlMap(workflowJobs(workflow)["merge-and-attest"], "merge-and-attest");
  const outputs = yamlMap(mergeJob.outputs, "merge-and-attest.outputs");
  assert.equal(Object.keys(outputs).length, 3);
  const attestations = stepsUsing(steps, "actions/attest-build-provenance");
  assert.equal(attestations.length, 3);
  for (const { name, image } of releaseImages) {
    const key = name.replaceAll("-", "_");
    const digest = `${key}_digest`;
    const digestEnv = `${key.toUpperCase()}_DIGEST`;
    const tagsEnv = `${key.toUpperCase()}_TAGS`;
    assert.equal(record.env[digestEnv], `\${{ steps.build-${name}.outputs.digest }}`);
    assert.ok(record.run?.includes(`"\${${digestEnv}}" > "digests/${name}-\${ARCH}"`));
    assert.equal(merge.env[tagsEnv], `\${{ steps.meta-${name}.outputs.tags }}`);
    assert.ok(merge.run.includes(`merge_image ${name} ${image} "\${${tagsEnv}}"`));
    const subject = `\${{ steps.merge.outputs.${digest} }}`;
    const step = attestations.find((candidate) => candidate.with["subject-name"] === image);
    assert.ok(step);
    assert.equal(step.job, "merge-and-attest");
    assert.ok(steps.indexOf(merge) < steps.indexOf(step));
    assert.equal(
      step.uses,
      "actions/attest-build-provenance@4d101475d8b20a2381f78447822ac1eab6504dd8",
    );
    assert.equal(step.with["subject-digest"], subject);
    assertYamlTrue(step.with["push-to-registry"], `${image} push-to-registry`);
    assert.equal(step.with["create-storage-record"], false);
    assert.equal(outputs[digest], subject);
  }
});

test("release workflow pins every action and builder image and requires no emulation", () => {
  assertActionsPinnedToCommits(releaseWorkflowPath);
  assertActionsPinnedToCommits(".github/workflows/ci.yml");
  const { text, workflow } = readWorkflow(releaseWorkflowPath);
  const steps = workflowSteps(workflow);
  const builders = stepsUsing(steps, "docker/setup-buildx-action");
  assert.deepEqual(
    builders.map((step) => step.job),
    ["build-and-push", "merge-and-attest"],
  );
  for (const step of builders) {
    assert.equal(step.uses, "docker/setup-buildx-action@f87e5991a6d7451dcb8d9637bfbc97413f497069");
    assert.equal(
      step.with["driver-opts"],
      "image=docker.io/moby/buildkit@sha256:baf6138eb8c37644800c7c913fba051e840ebb9ba13eaf92d92ef9a1712d0b4c",
    );
  }
  assert.doesNotMatch(text, /qemu|tonistiigi\/binfmt/i);
  // The proprietary Agent SDK image is excluded from publication.
  assert.doesNotMatch(text, /grom-claude(?!-messages)|docker\/claude\.Dockerfile/i);
  for (const step of steps) {
    assert.doesNotMatch(
      step.run ?? "",
      /\bdocker\s+(?:image\s+)?(?:build|push)\b|\bdocker\s+buildx\s+build\b/,
    );
  }
});

test("release preflight validates the tag with the notes renderer before image jobs", () => {
  const { workflow } = readWorkflow(releaseWorkflowPath);
  const steps = workflowSteps(workflow).filter((step) => step.job === "preflight");
  assert.equal(steps.length, 2);
  assert.equal(steps[0]?.uses?.split("@")[0], "actions/checkout");
  const check = steps[1]?.run ?? "";
  assert.ok(check.includes(`node scripts/release-image-notes.mjs --check-tag "\${release_tag}"`));
  assert.match(check, /release_tag="\$\{GITHUB_REF_NAME\}"/);
  assert.match(check, /::error::release tag /);
});

test("release workflow proves anonymous pulls before it touches the GitHub Release", () => {
  const { workflow } = readWorkflow(releaseWorkflowPath);
  const allSteps = workflowSteps(workflow);
  const steps = allSteps.filter((step) => step.job === "publish-release-digests");
  const verifyIndex = steps.findIndex(
    (step) => step.run?.includes("docker manifest inspect") === true,
  );
  const releaseIndex = steps.findIndex((step) => /\bgh release\b/.test(step.run ?? ""));
  assert.notEqual(verifyIndex, -1, "publish-release-digests resolves the published manifests");
  assert.notEqual(releaseIndex, -1);
  assert.ok(verifyIndex < releaseIndex, "manifests are resolved before gh release runs");
  assert.equal(
    steps.filter((step) => /\bgh release\b/.test(step.run ?? "")).length,
    1,
    "one step owns the GitHub Release",
  );

  const verify = steps[verifyIndex]?.run ?? "";
  // Credentials would hide a private package: the job never logs in and the check uses an empty
  // Docker config of its own.
  assert.match(verify, /anonymous_config="\$\(mktemp -d\)"/);
  assert.match(
    verify,
    /DOCKER_CONFIG="\$\{anonymous_config\}" docker manifest inspect "\$\{reference\}"/,
  );
  assert.ok(verify.includes(`"${gromImage}@\${GROM_DIGEST}"`));
  assert.ok(verify.includes(`"${codexImage}@\${CODEX_DIGEST}"`));
  assert.ok(verify.includes(`"${claudeMessagesImage}@\${CLAUDE_MESSAGES_DIGEST}"`));
  assert.doesNotMatch(verify, /\bgh\b|GH_TOKEN|docker login/);
  assert.equal(stepsUsing(steps, "docker/login-action").length, 0);
  for (const step of [steps[verifyIndex], steps[releaseIndex]]) {
    assert.ok(step);
    for (const { name } of releaseImages) {
      const key = name.replaceAll("-", "_");
      assert.equal(
        step.env[`${key.toUpperCase()}_DIGEST`],
        `\${{ needs.merge-and-attest.outputs.${key}_digest }}`,
      );
    }
  }
  assert.ok(steps[releaseIndex]?.run?.includes("scripts/release-image-notes.mjs"));
  const failure = /^\s*echo "(::error::\$\{reference\} cannot be pulled[^\n]*)"$/m.exec(
    verify,
  )?.[1];
  assert.ok(failure, "a failed anonymous pull is reported as a workflow error");
  assert.match(
    failure,
    /visibility of the grom, grom-codex, and grom-claude-messages packages to Public/,
  );
  assert.match(failure, /re-run the publish-release-digests job/);
  assert.match(verify, /^exit "\$\{failed\}"$/m);
});

test("release workflow marks only a newly created prerelease Release as prerelease", () => {
  const { workflow } = readWorkflow(releaseWorkflowPath);
  const publish = workflowSteps(workflow).find(
    (step) => step.job === "publish-release-digests" && /\bgh release\b/.test(step.run ?? ""),
  );
  const run = publish?.run ?? "";
  assert.ok(
    run.includes(`if [[ "\${RELEASE_TAG}" =~ ^v[0-9]+\\.[0-9]+\\.[0-9]+- ]]; then`),
    "a SemVer prerelease suffix selects --prerelease",
  );
  assert.match(run, /create_flags=\(--verify-tag\)/);
  assert.match(run, /create_flags\+=\(--prerelease\)/);
  const commands = run.split("\n").filter((line) => /\bgh release (?:create|edit)\b/.test(line));
  assert.equal(commands.length, 2);
  const create = commands.find((line) => line.includes("gh release create"));
  const edit = commands.find((line) => line.includes("gh release edit"));
  assert.ok(create?.includes(`"\${create_flags[@]}"`), "gh release create receives the flags");
  // An existing Release keeps whatever prerelease state its author chose.
  assert.ok(edit !== undefined && !/prerelease|create_flags/.test(edit));
});

function finalStage(dockerfile: string): string {
  return dockerfile.slice(Math.max(0, dockerfile.lastIndexOf("\nFROM ")));
}

function assertLicenseCopiedIntoOptGrom(stage: string, label: string): void {
  const copy = /^COPY LICENSE NOTICE \.\/$/m.exec(stage);
  assert.ok(copy, `${label} copies LICENSE and NOTICE`);
  const workdirs = [...stage.slice(0, copy.index).matchAll(/^WORKDIR (\S+)$/gm)];
  assert.equal(workdirs.at(-1)?.[1], "/opt/grom", `${label} copies them into /opt/grom`);
}

test("published images ship LICENSE and NOTICE and the test stage sees release inputs", () => {
  const dockerfile = readFileSync("Dockerfile", "utf8");
  const testStage = /^FROM build AS test\n([\s\S]*?)(?=^FROM )/m.exec(dockerfile)?.[1];
  assert.ok(testStage);
  assert.match(
    testStage,
    /^COPY \.github\/workflows\/release-images\.yml \.\/\.github\/workflows\/release-images\.yml$/m,
  );
  assert.match(testStage, /^COPY LICENSE NOTICE \.\/$/m);
  assertLicenseCopiedIntoOptGrom(finalStage(dockerfile), "coordinator image");
  assertLicenseCopiedIntoOptGrom(
    finalStage(readFileSync("docker/codex.Dockerfile", "utf8")),
    "Codex provider image",
  );
  assertLicenseCopiedIntoOptGrom(
    finalStage(readFileSync("docker/claude-messages.Dockerfile", "utf8")),
    "Claude Messages provider image",
  );
});

test("NOTICE names the published images and keeps the Claude image local-build-only", () => {
  const notice = readFileSync("NOTICE", "utf8");
  // The coordinator name is a prefix of the Codex image name, so match it as a whole word.
  assert.match(notice, /ghcr\.io\/onecraft-ai\/grom(?![\w-])/);
  assert.ok(notice.includes(codexImage));
  assert.ok(notice.includes(claudeMessagesImage));
  assert.ok(notice.includes("docker/claude-messages.Dockerfile"));
  assert.ok(notice.includes("is NOT distributed as a prebuilt image"));
  assert.ok(notice.includes("docker/claude.Dockerfile"));
  assert.ok(notice.includes("@anthropic-ai/claude-agent-sdk"));
  assert.doesNotMatch(notice, /ghcr\.io\/onecraft-ai\/grom-claude(?!-messages)/);
  assert.equal(notice.includes("Prebuilt container images are NOT distributed"), false);
});

test("reference Compose keeps the Claude image build in its own local-only file", () => {
  const packageJson = JSON.parse(readFileSync("package.json", "utf8")) as { version: string };
  const claudeText = readFileSync("deploy/reference/compose.claude.yaml", "utf8");
  const claudeServices = yamlMap(yamlMap(parse(claudeText), "compose.claude").services, "services");
  assert.deepEqual(Object.keys(claudeServices), ["claude-image"]);
  const claude = yamlMap(claudeServices["claude-image"], "claude-image");
  assert.deepEqual(claude.profiles, ["claude"]);
  assert.equal(claude.image, `grom-claude:${packageJson.version}`);
  const build = yamlMap(claude.build, "claude-image.build");
  assert.equal(build.dockerfile, "docker/claude.Dockerfile");
  // A default context would point at the wrong directory once the file is copied elsewhere.
  assert.ok(String(build.context).startsWith("${GROM_CLAUDE_CONTEXT:?"));

  const composeText = readFileSync("deploy/reference/compose.yaml", "utf8");
  const services = yamlMap(yamlMap(parse(composeText), "compose").services, "services");
  assert.deepEqual(Object.keys(services), ["coordinator"]);
  assert.equal(Object.hasOwn(yamlMap(services.coordinator, "coordinator"), "build"), false);
  assert.equal(composeText.includes("GROM_CLAUDE_CONTEXT"), false);
});

test("reference runbook pulls pinned release images and builds Claude only locally", () => {
  const packageJson = JSON.parse(readFileSync("package.json", "utf8")) as { version: string };
  const claudeInspectCommand = `docker image inspect --format '{{.Id}}' grom-claude:${packageJson.version}`;
  for (const path of ["deploy/reference/README.md", "docs/self-hosting.md", "README.md"]) {
    const doc = readFileSync(path, "utf8");
    assert.ok(
      doc.includes(claudeInspectCommand),
      `${path} uses grom-claude:${packageJson.version}`,
    );
  }
  const runbook = readFileSync("deploy/reference/README.md", "utf8");
  assert.ok(runbook.includes(`docker pull ${gromImage}@sha256:`));
  assert.ok(runbook.includes(`docker pull ${codexImage}@sha256:`));
  assert.ok(runbook.includes(`docker pull ${claudeMessagesImage}@sha256:`));
  assert.ok(
    runbook.includes("docker compose -f compose.claude.yaml --profile claude build claude-image"),
  );
  const environment = readFileSync("deploy/reference/.env.example", "utf8");
  assert.doesNotMatch(environment, /^#?\s*GROM_CLAUDE_IMAGE=\S/m);
  assert.doesNotMatch(environment, /grom-claude@|ghcr\.io\/onecraft-ai\/grom-claude/);
});
