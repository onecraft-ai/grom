import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import Database from "better-sqlite3";
import type { AnalysisContainerSession } from "./analysis-container.js";
import {
  backupDatabase,
  createReport,
  type DoctorDependencies,
  restoreDatabase,
  runDoctor,
  validateConfiguration,
} from "./operator.js";
import { runFixtureReviewFlow } from "./review-delivery.test-helper.js";
import { applyMigrations } from "./storage/migrations.js";
import {
  backupDatabasePath,
  readSupportBundle,
  restoreDatabasePath,
  verifyDatabasePath,
} from "./storage/operator-storage.js";
import { openQueueRepository } from "./storage/queue-sqlite-repository.js";

// A backup saved under the snapshot parent would be removed on startup along with the only copy of
// the database.
test("a backup written into the snapshot parent is rejected", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-operator-backup-"));
  try {
    await assert.rejects(
      backupDatabase(join(directory, "snapshots", "grom.sqlite"), {
        GROM_HOST_STATE_PATH: directory,
        GROM_DATABASE_PATH: join(directory, "grom.sqlite"),
        GROM_LISTEN_ADDRESS: "127.0.0.1:8787",
        GROM_GITHUB_APP_ID: "4000001",
        GROM_GITHUB_APP_PRIVATE_KEY_PATH: join(tmpdir(), "secrets", "github-key.pem"),
        GROM_GITHUB_WEBHOOK_SECRET_PATH: join(tmpdir(), "secrets", "github-webhook"),
        GROM_GITHUB_INSTALLATION_ID: "100000001",
        GROM_GITHUB_REPOSITORY_ID: "200000001",
        GROM_CODEX_IMAGE: `sha256:${"a".repeat(64)}`,
        GROM_CODEX_HOME: join(directory, "codex-home"),
      }),
      /backup output must be outside the analysis snapshot parent/,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

// Restoring the database under the snapshot parent would let startup cleanup delete the restored
// file.
test("a restored database written into the snapshot parent is rejected", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-operator-restore-"));
  try {
    await assert.rejects(
      restoreDatabase(
        join(directory, "backup.sqlite"),
        join(directory, "snapshots", "grom.sqlite"),
        { GROM_HOST_STATE_PATH: directory },
      ),
      /restore database must be outside the analysis snapshot parent/,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("English typed Review publishes under Russian presentation and survives backup", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-operator-"));
  try {
    const databasePath = join(directory, "grom.sqlite");
    const flow = await runFixtureReviewFlow({ databasePath, repeat: 1, outputLanguage: "ru" });
    assert.equal(flow.runs[0]?.verdict, "CLEAN");
    const runId = flow.runs[0]?.runId;
    assert.ok(runId);
    const legacyUsageJson = JSON.stringify({
      weightedTokens: 0,
      toolCalls: 0,
      costMicrounits: 0,
    });
    const currentUsageJson = JSON.stringify({
      weightedTokens: 0,
      toolCalls: 2,
      costMicrounits: 0,
      cacheWriteInputTokens: 0,
    });
    const database = new Database(databasePath);
    try {
      assert.equal(
        database
          .prepare("SELECT COUNT(*) FROM model_invocations WHERE run_id = ?")
          .pluck()
          .get(runId),
        0,
      );
      const insert = database.prepare(`INSERT INTO model_invocations (
        id, run_id, installation_id, repository_id, workflow, state, quota_visibility,
        usage_status, usage_json, response_digest, reserved_at_ms, finished_at_ms, provider, usage_version
      ) SELECT ?, id, installation_id, repository_id, workflow, 'completed', 'not_applicable',
        'measured', ?, ?, ?, ?, 'codex', ? FROM runs WHERE id = ?`);
      insert.run("fixture-usage-v1", legacyUsageJson, `sha256:${"1".repeat(64)}`, 1, 1, 1, runId);
      insert.run("fixture-usage-v2", currentUsageJson, `sha256:${"2".repeat(64)}`, 2, 2, 2, runId);
    } finally {
      database.close();
    }
    const bundle = readSupportBundle(databasePath, runId) as {
      readonly invocations: readonly {
        readonly usageVersion: number;
        readonly usageJson: string | null;
      }[];
    };
    assert.deepEqual(
      bundle.invocations.map(({ usageVersion, usageJson }) => ({ usageVersion, usageJson })),
      [
        { usageVersion: 1, usageJson: legacyUsageJson },
        { usageVersion: 2, usageJson: currentUsageJson },
      ],
    );
    assert.doesNotMatch(legacyUsageJson, /cacheWriteInputTokens/u);

    const serialized = JSON.stringify(bundle);
    assert.match(serialized, /grom-support-bundle\.v5/);
    assert.match(serialized, new RegExp(runId));
    for (const forbidden of [
      "prompt",
      "rawOutput",
      "modelResponse",
      "repositoryContents",
      "secret",
    ]) {
      assert.doesNotMatch(
        serialized.toLocaleLowerCase("en-US"),
        new RegExp(forbidden.toLocaleLowerCase("en-US")),
      );
    }

    const backupPath = join(directory, "backups", "grom.sqlite");
    await backupDatabasePath(databasePath, backupPath);
    const restorePath = join(directory, "restore", "grom.sqlite");
    await restoreDatabasePath(backupPath, restorePath);
    assert.deepEqual(verifyDatabasePath(restorePath), {
      quickCheck: "ok",
      foreignKeyViolations: 0,
    });
    await assert.rejects(restoreDatabasePath(backupPath, restorePath), /already exists/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("validateConfiguration accepts Claude-only setups without Codex variables and reports resolved publicationMode", () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-operator-validate-"));
  try {
    const configPath = join(directory, "grom.yaml");
    const claudeHome = join(directory, "claude-home");
    mkdirSync(claudeHome, { mode: 0o700 });
    writeFileSync(
      configPath,
      [
        "version: 1",
        "engine:",
        "  routing:",
        "    mode: fixed",
        "    provider: claude",
        "  providers:",
        "    codex:",
        "      enabled: false",
        "    claude:",
        "      enabled: true",
        "      credential: subscription",
        "review:",
        "  publicationMode: enforce",
      ].join("\n"),
    );
    const result = validateConfiguration({
      GROM_HOST_STATE_PATH: directory,
      GROM_DATABASE_PATH: join(directory, "grom.sqlite"),
      GROM_CONFIG_PATH: configPath,
      GROM_LISTEN_ADDRESS: "127.0.0.1:8787",
      GROM_GITHUB_APP_ID: "4000001",
      GROM_GITHUB_APP_PRIVATE_KEY_PATH: join(directory, "github-key.pem"),
      GROM_GITHUB_WEBHOOK_SECRET_PATH: join(directory, "github-webhook"),
      GROM_GITHUB_INSTALLATION_ID: "100000001",
      GROM_GITHUB_REPOSITORY_ID: "200000001",
      GROM_CLAUDE_IMAGE: `sha256:${"b".repeat(64)}`,
      GROM_CLAUDE_HOME: claudeHome,
    }) as { valid: boolean; publicationMode: string };
    assert.equal(result.valid, true);
    assert.equal(result.publicationMode, "enforce");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

// Both providers are enabled; a credential left undefined is omitted from the instance config.
function instanceEnvironment(
  directory: string,
  credentials: { readonly codex?: string; readonly claude?: string },
): NodeJS.ProcessEnv {
  const configPath = join(directory, "grom.yaml");
  writeFileSync(
    configPath,
    [
      "version: 1",
      "engine:",
      "  routing:",
      "    mode: weighted",
      "  providers:",
      "    codex:",
      "      enabled: true",
      ...(credentials.codex === undefined ? [] : [`      credential: ${credentials.codex}`]),
      "    claude:",
      "      enabled: true",
      ...(credentials.claude === undefined ? [] : [`      credential: ${credentials.claude}`]),
    ].join("\n"),
  );
  return {
    GROM_HOST_STATE_PATH: directory,
    GROM_DATABASE_PATH: join(directory, "grom.sqlite"),
    GROM_CONFIG_PATH: configPath,
    GROM_LISTEN_ADDRESS: "127.0.0.1:8787",
    GROM_GITHUB_APP_ID: "4000001",
    GROM_GITHUB_APP_PRIVATE_KEY_PATH: join(directory, "github-key.pem"),
    GROM_GITHUB_WEBHOOK_SECRET_PATH: join(directory, "github-webhook"),
    GROM_GITHUB_INSTALLATION_ID: "100000001",
    GROM_GITHUB_REPOSITORY_ID: "200000001",
    GROM_CODEX_IMAGE: `sha256:${"a".repeat(64)}`,
    GROM_CLAUDE_IMAGE: `sha256:${"b".repeat(64)}`,
  };
}

function apiKeyInstanceEnvironment(directory: string): NodeJS.ProcessEnv {
  return instanceEnvironment(directory, { codex: "api_key", claude: "api_key" });
}

const queueRegistration = {
  owner: "octocat",
  name: "hello-world",
  repositoryId: "200000001",
  installationId: "100000001",
};
const secondQueueRegistration = {
  ...queueRegistration,
  name: "second-repo",
  repositoryId: "200000002",
};

function queueEnvironment(
  directory: string,
  repositories = [queueRegistration],
): NodeJS.ProcessEnv {
  const registryPath = join(directory, "repositories.json");
  writeFileSync(registryPath, JSON.stringify({ version: 1, repositories }), {
    mode: 0o600,
  });
  const instance = apiKeyInstanceEnvironment(directory);
  appendFileSync(join(directory, "grom.yaml"), "\nqueue:\n  enabled: true\n");
  return {
    ...instance,
    GROM_GITHUB_INSTALLATION_ID: undefined,
    GROM_GITHUB_REPOSITORY_ID: undefined,
    GROM_GITHUB_REPOSITORIES_PATH: registryPath,
    OPENAI_API_KEY: "sk-fake",
    ANTHROPIC_API_KEY: "sk-ant-fake",
  };
}

test("validateConfiguration checks queue settings and registry membership", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-operator-queue-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const repositories = [queueRegistration, secondQueueRegistration];
  const environment = queueEnvironment(directory, repositories);
  const result = validateConfiguration(environment) as {
    valid: boolean;
    repositories: typeof repositories;
    warnings?: string[];
  };
  assert.equal(result.valid, true);
  assert.deepEqual(result.repositories, repositories);
  assert.equal(result.warnings, undefined);
  const legacy = validateConfiguration({
    ...environment,
    GROM_QUEUE_REPO_OWNER: queueRegistration.owner,
    GROM_QUEUE_REPO_NAME: queueRegistration.name,
  }) as typeof result;
  assert.deepEqual(legacy.repositories, repositories);
  assert.match(legacy.warnings?.[0] ?? "", /GROM_QUEUE_REPO_\* is deprecated/u);
  assert.throws(
    () =>
      validateConfiguration({
        ...environment,
        GROM_QUEUE_REPO_OWNER: queueRegistration.owner,
        GROM_QUEUE_REPO_NAME: "unregistered",
      }),
    /must be listed in repositories\.json/u,
  );
  assert.equal((validateConfiguration(queueEnvironment(directory)) as typeof result).valid, true);
  // Restore the multi-repo registration for the remaining checks.
  queueEnvironment(directory, repositories);
  assert.throws(
    () =>
      validateConfiguration({
        ...environment,
        GROM_GITHUB_REPOSITORIES_PATH: undefined,
        GROM_GITHUB_INSTALLATION_ID: queueRegistration.installationId,
        GROM_GITHUB_REPOSITORY_ID: queueRegistration.repositoryId,
        GROM_QUEUE_REPO_OWNER: queueRegistration.owner,
      }),
    /GROM_QUEUE_REPO_NAME/u,
  );
  assert.throws(
    () => validateConfiguration({ ...environment, GROM_QUEUE_POLL_INTERVAL_SECONDS: "0" }),
    /GROM_QUEUE_POLL_INTERVAL_SECONDS/u,
  );
  const disabled = validateConfiguration({
    ...environment,
    GROM_CONFIG_PATH: undefined,
    GROM_QUEUE_REPO_OWNER: "",
    GROM_QUEUE_POLL_INTERVAL_SECONDS: "0",
  }) as typeof result;
  assert.equal(disabled.valid, true);
  assert.match(disabled.warnings?.[0] ?? "", /is deprecated/u);
});

test("validateConfiguration accepts API-key providers without credential homes", () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-operator-api-key-"));
  try {
    const environment = apiKeyInstanceEnvironment(directory);
    const result = validateConfiguration({
      ...environment,
      OPENAI_API_KEY: "sk-fake-openai-key-for-tests",
      ANTHROPIC_API_KEY: "sk-ant-fake-key-for-tests",
    }) as { valid: boolean };
    assert.equal(result.valid, true);
    assert.throws(
      () => validateConfiguration({ ...environment, ANTHROPIC_API_KEY: "sk-ant-fake" }),
      /^Error: Codex api_key credential requires OPENAI_API_KEY$/u,
    );
    assert.throws(
      () =>
        validateConfiguration({
          ...environment,
          OPENAI_API_KEY: "sk-fake",
          ANTHROPIC_API_KEY: " ",
        }),
      /^Error: Claude api_key credential requires ANTHROPIC_API_KEY$/u,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

// Each mode names only its own inputs: an API key never stands in for a credential home, and a
// credential home never stands in for an API key.
test("validateConfiguration requires the inputs of each resolved credential mode", () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-operator-credential-"));
  try {
    const keys = {
      OPENAI_API_KEY: "sk-fake-openai-key-for-tests",
      ANTHROPIC_API_KEY: "sk-ant-fake-key-for-tests",
    };
    const homes = {
      GROM_CODEX_HOME: join(directory, "codex-home"),
      GROM_CLAUDE_HOME: join(directory, "claude-home"),
    };

    const omitted = instanceEnvironment(directory, {});
    assert.equal(
      (validateConfiguration({ ...omitted, ...keys }) as { valid: boolean }).valid,
      true,
    );
    assert.throws(
      () =>
        validateConfiguration({
          ...omitted,
          ...homes,
          ANTHROPIC_API_KEY: keys.ANTHROPIC_API_KEY,
        }),
      /^Error: Codex api_key credential requires OPENAI_API_KEY$/u,
    );
    assert.throws(
      () => validateConfiguration({ ...omitted, ...homes, OPENAI_API_KEY: keys.OPENAI_API_KEY }),
      /^Error: Claude api_key credential requires ANTHROPIC_API_KEY$/u,
    );

    const subscription = instanceEnvironment(directory, {
      codex: "subscription",
      claude: "subscription",
    });
    assert.equal(
      (validateConfiguration({ ...subscription, ...homes }) as { valid: boolean }).valid,
      true,
    );
    assert.throws(
      () =>
        validateConfiguration({
          ...subscription,
          ...keys,
          GROM_CLAUDE_HOME: homes.GROM_CLAUDE_HOME,
        }),
      /^Error: enabled Codex provider requires GROM_CODEX_HOME$/u,
    );
    assert.throws(
      () =>
        validateConfiguration({
          ...subscription,
          ...keys,
          GROM_CODEX_HOME: homes.GROM_CODEX_HOME,
        }),
      /^Error: Claude subscription credential requires GROM_CLAUDE_HOME$/u,
    );

    const gateway = instanceEnvironment(directory, { codex: "subscription", claude: "gateway" });
    assert.equal(
      (
        validateConfiguration({
          ...gateway,
          GROM_CODEX_HOME: homes.GROM_CODEX_HOME,
          ANTHROPIC_BASE_URL: "https://gateway.example.invalid",
        }) as { valid: boolean }
      ).valid,
      true,
    );
    assert.throws(
      () => validateConfiguration({ ...gateway, ...homes, ...keys }),
      /^Error: Claude gateway credential requires ANTHROPIC_BASE_URL$/u,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

// Doctor needs a readable App key, an existing database, and GitHub answers; nothing else here
// leaves the test process.
function prepareDoctor(
  t: TestContext,
  directory: string,
  permissionOverrides: Readonly<Record<string, string | undefined>> = {},
): void {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  writeFileSync(
    join(directory, "github-key.pem"),
    privateKey.export({ type: "pkcs8", format: "pem" }),
    { mode: 0o600 },
  );
  new Database(join(directory, "grom.sqlite")).close();
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  globalThis.fetch = async (input) => {
    switch (new URL(String(input)).pathname) {
      case "/app":
        return Response.json({ id: 4000001, slug: "grom-app" });
      case "/repositories/200000001":
        return Response.json({
          id: 200000001,
          owner: { login: queueRegistration.owner },
          name: queueRegistration.name,
          default_branch: "main",
        });
      case "/repositories/200000002":
        return Response.json({
          id: 200000002,
          owner: { login: secondQueueRegistration.owner },
          name: secondQueueRegistration.name,
          default_branch: "main",
        });
      case "/repos/octocat/hello-world/branches/main":
      case "/repos/octocat/second-repo/branches/main":
        return Response.json({ commit: { sha: "a".repeat(40) } });
      case "/app/installations/100000001/access_tokens":
        return Response.json(
          {
            token: "installation-token",
            expires_at: new Date(Date.now() + 60 * 60_000).toISOString(),
            permissions: {
              issues: "write",
              pull_requests: "write",
              checks: "write",
              contents: "write",
              metadata: "read",
              statuses: "read",
              actions: "read",
              ...permissionOverrides,
            },
          },
          { status: 201 },
        );
      default:
        throw new Error(`Unexpected GitHub request: ${String(input)}`);
    }
  };
}

type DoctorReport = {
  readonly ready: boolean;
  readonly queue?: {
    readonly configurationValid: boolean;
    readonly gitVersion: string;
    readonly ledger: { readonly databasePath: string; readonly quickCheck: string };
    readonly repositories: readonly {
      readonly repository: string;
      readonly repositoryId: string;
      readonly installationId: string;
      readonly repositoryRegistered: boolean;
      readonly mirrorDirectory: string;
      readonly mirrorStatus: string;
    }[];
  };
  readonly warnings?: string[];
  readonly providers: Record<string, unknown>;
  readonly quotaVisibility: string;
  readonly quota: unknown;
};

test("doctor checks the configured queue and reports mirror directory readiness", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-operator-queue-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  prepareDoctor(t, directory);
  const environment = {
    ...queueEnvironment(directory),
    OPENAI_API_KEY: undefined,
    ANTHROPIC_API_KEY: undefined,
  };
  const mirrorDirectory = join(directory, "queue", "mirrors", "200000001.git");
  const report = (await runDoctor(environment)) as DoctorReport;
  assert.match(report.queue?.gitVersion ?? "", /^\d+\.\d+/u);
  assert.deepEqual(report.queue, {
    configurationValid: true,
    gitVersion: report.queue?.gitVersion,
    ledger: { databasePath: join(directory, "queue", "grom-queue.sqlite"), quickCheck: "missing" },
    repositories: [
      {
        repository: "octocat/hello-world",
        repositoryId: queueRegistration.repositoryId,
        installationId: queueRegistration.installationId,
        repositoryRegistered: true,
        mirrorDirectory,
        mirrorStatus: "creatable",
      },
    ],
  });
  assert.equal(existsSync(mirrorDirectory), false);
  assert.equal(existsSync(join(directory, "queue", "grom-queue.sqlite")), false);
  mkdirSync(mirrorDirectory, { recursive: true });
  assert.equal(
    ((await runDoctor(environment)) as DoctorReport).queue?.repositories[0]?.mirrorStatus,
    "writable",
  );
  await assert.rejects(
    runDoctor({ ...environment, GROM_QUEUE_MIRROR_DIR: join(directory, "repositories.json") }),
    /Queue mirror directory must be writable or creatable/u,
  );
  await assert.rejects(
    runDoctor({ ...environment, GROM_QUEUE_MIRROR_DIR: `${directory}-outside-state` }),
    /Queue mirror directory must be inside GROM_HOST_STATE_PATH/u,
  );
});

test("doctor checks every registered mirror and reads a shared live ledger", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-operator-queue-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  prepareDoctor(t, directory);
  const environment = {
    ...queueEnvironment(directory, [queueRegistration, secondQueueRegistration]),
    OPENAI_API_KEY: undefined,
    ANTHROPIC_API_KEY: undefined,
  };
  const gitCalls = join(directory, "git-calls");
  writeFileSync(
    join(directory, "git"),
    `#!/bin/sh\necho probe >> "${gitCalls}"\necho 'git version 2.38.0'\n`,
    { mode: 0o700 },
  );
  const previousPath = process.env.PATH;
  process.env.PATH = directory;
  t.after(() => {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
  });
  const root = join(directory, "queue", "mirrors");
  const firstMirror = join(root, "200000001.git");
  const secondMirror = join(root, "200000002.git");
  mkdirSync(firstMirror, { recursive: true });
  const databasePath = join(directory, "queue", "grom-queue.sqlite");
  const repository = await openQueueRepository(databasePath);
  try {
    const report = (await runDoctor(environment)) as DoctorReport;
    assert.deepEqual(
      report.queue?.repositories.map(({ repositoryId, mirrorDirectory, mirrorStatus }) => ({
        repositoryId,
        mirrorDirectory,
        mirrorStatus,
      })),
      [
        { repositoryId: "200000001", mirrorDirectory: firstMirror, mirrorStatus: "writable" },
        { repositoryId: "200000002", mirrorDirectory: secondMirror, mirrorStatus: "creatable" },
      ],
    );
    assert.equal(report.queue?.ledger.quickCheck, "ok");
    assert.equal(report.queue?.gitVersion, "2.38.0");
    assert.equal(readFileSync(gitCalls, "utf8"), "probe\n");
    assert.equal(existsSync(secondMirror), false);
    assert.equal(report.warnings, undefined);
    const filtered = (await runDoctor({
      ...environment,
      GROM_QUEUE_REPO_OWNER: queueRegistration.owner,
      GROM_QUEUE_REPO_NAME: queueRegistration.name,
    })) as DoctorReport;
    assert.deepEqual(
      filtered.queue?.repositories.map(({ repositoryId }) => repositoryId),
      ["200000001"],
    );
    assert.match(filtered.warnings?.[0] ?? "", /GROM_QUEUE_REPO_\* is deprecated/u);
    writeFileSync(secondMirror, "not a directory");
    await assert.rejects(
      runDoctor(environment),
      /Queue mirror directory must be writable or creatable/u,
    );
  } finally {
    await repository.close();
  }
});

test("doctor rejects Git versions older than 2.38 for the configured queue", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-operator-queue-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, "git"), "#!/bin/sh\necho 'git version 2.37.9'\n", { mode: 0o700 });
  const previousPath = process.env.PATH;
  process.env.PATH = directory;
  try {
    await assert.rejects(runDoctor(queueEnvironment(directory)), /Git 2\.38 or newer/u);
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
  }
});

for (const permission of ["statuses", "actions"]) {
  test(`doctor requires the installation's ${permission} read permission`, async (t) => {
    const directory = mkdtempSync(join(tmpdir(), "grom-operator-doctor-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    prepareDoctor(t, directory, { [permission]: undefined });
    await assert.rejects(
      runDoctor(apiKeyInstanceEnvironment(directory)),
      new Error(`GitHub App permission ${permission}:read is required`),
    );
  });
}

test("doctor checks workflows:write only when the instance opts in to isolated workflow landings", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-operator-doctor-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const granted: Record<string, string | undefined> = {};
  prepareDoctor(t, directory, granted);
  const environment = {
    ...queueEnvironment(directory),
    OPENAI_API_KEY: undefined,
    ANTHROPIC_API_KEY: undefined,
  };
  // The default `block` keeps today's permission set: no workflow grant is expected or reported.
  const blocked = (await runDoctor(environment)) as Record<string, unknown>;
  assert.equal(blocked.ready, true);
  assert.equal("workflowLanding" in blocked, false);
  assert.equal(JSON.stringify(blocked).includes("workflows"), false);

  appendFileSync(join(directory, "grom.yaml"), "  workflowChanges: isolated\n");
  await assert.rejects(
    runDoctor(environment),
    new Error(
      "GitHub App permission workflows:write is required for installation 100000001 because queue.workflowChanges is isolated",
    ),
  );
  granted.workflows = "read";
  await assert.rejects(runDoctor(environment), /workflows:write is required/u);
  granted.workflows = "write";
  const isolated = (await runDoctor(environment)) as Record<string, unknown>;
  assert.equal(isolated.ready, true);
  assert.deepEqual(isolated.workflowLanding, { permission: "workflows:write" });
});

test("doctor checks issues:write across all distinct queue installations and names failing installation", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-operator-doctor-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  prepareDoctor(t, directory);
  const registrations = [
    {
      ...queueRegistration,
      installationId: "300000003",
    },
    {
      ...secondQueueRegistration,
      installationId: "300000003",
    },
  ];
  const environment = {
    ...queueEnvironment(directory, registrations),
    GROM_GITHUB_INSTALLATION_ID: queueRegistration.installationId,
    OPENAI_API_KEY: undefined,
    ANTHROPIC_API_KEY: undefined,
  };
  const requestedInstallations: string[] = [];
  const failingInstallations = new Set<string>(["300000003"]);
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    const tokenMatch = /^\/app\/installations\/([^/]+)\/access_tokens$/u.exec(url.pathname);
    if (tokenMatch !== null) {
      const installationId = tokenMatch[1] ?? "";
      requestedInstallations.push(installationId);
      return Response.json(
        {
          token: `token-${installationId}`,
          expires_at: new Date(Date.now() + 60 * 60_000).toISOString(),
          permissions: {
            issues: failingInstallations.has(installationId) ? "read" : "write",
            pull_requests: "write",
            checks: "write",
            contents: "write",
            metadata: "read",
            statuses: "read",
            actions: "read",
          },
        },
        { status: 201 },
      );
    }
    if (url.pathname === "/app") {
      return Response.json({ id: 4000001, slug: "grom-app" });
    }
    if (url.pathname.startsWith("/repositories/")) {
      const id = url.pathname.split("/").at(-1);
      const names: Record<string, string> = {
        "200000001": queueRegistration.name,
        "200000002": secondQueueRegistration.name,
      };
      return Response.json({
        id: Number(id),
        owner: { login: "octocat" },
        name: names[id ?? ""] ?? "unknown",
        default_branch: "main",
      });
    }
    if (url.pathname.endsWith("/branches/main")) {
      return Response.json({ commit: { sha: "a".repeat(40) } });
    }
    throw new Error(`Unexpected GitHub request: ${String(input)}`);
  };

  await assert.rejects(runDoctor(environment), /300000003/u);
  // Deduplicates 300000003 across both registered repositories and the main installation check.
  assert.deepEqual(requestedInstallations, ["300000003"]);

  requestedInstallations.length = 0;
  failingInstallations.clear();
  const report = (await runDoctor(environment)) as DoctorReport;
  assert.equal(report.ready, true);
  assert.deepEqual(requestedInstallations, ["300000003"]);
});

// An app-server whose bootstrap loaded the key: it answers account/read with an API-key account
// without any call to the provider API.
function apiKeyAccountSession(): AnalysisContainerSession {
  const queued: string[] = [];
  const waiters: ((result: IteratorResult<string>) => void)[] = [];
  let ended = false;
  const push = (value: unknown): void => {
    const line = JSON.stringify(value);
    const waiter = waiters.shift();
    if (waiter === undefined) queued.push(line);
    else waiter({ done: false, value: line });
  };
  return {
    lines: {
      [Symbol.asyncIterator]: () => ({
        next: async () => {
          const line = queued.shift();
          if (line !== undefined) return { done: false, value: line };
          if (ended) return { done: true, value: undefined };
          return await new Promise((resolve) => waiters.push(resolve));
        },
      }),
    },
    completion: Promise.resolve({
      containerName: "grom-analysis-fixture",
      outcome: "completed",
      exitCode: 0,
      stdout: "",
      stderr: "",
    }),
    send(line) {
      const message = JSON.parse(line) as { id?: number };
      if (message.id === 1) push({ id: 1, result: { userAgent: "codex" } });
      if (message.id === 2) push({ id: 2, result: { account: { type: "apiKey" } } });
    },
    stop() {
      ended = true;
      for (const waiter of waiters.splice(0)) waiter({ done: true, value: undefined });
    },
  };
}

// Doctor reports an unusable provider instead of failing; an API-key Codex reads as unreadable
// quota, never as a provider without quota semantics.
test("doctor reports a Codex API key without OPENAI_API_KEY as unauthenticated", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-operator-doctor-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const environment = apiKeyInstanceEnvironment(directory);
  prepareDoctor(t, directory);

  const report = (await runDoctor(environment)) as DoctorReport;
  assert.equal(report.queue, undefined);
  const failure = { visibility: "unreadable", reasonCode: "codex_auth_unavailable" };
  assert.deepEqual(report.providers.codex, {
    enabled: true,
    authenticated: false,
    quotaVisibility: "unreadable",
    quota: failure,
  });
  assert.deepEqual(report.providers.claude, {
    enabled: true,
    authenticated: false,
    reasonCode: "claude_auth_unavailable",
  });
  assert.equal(report.quotaVisibility, "unreadable");
  assert.deepEqual(report.quota, failure);
});

// Both API-key probes stop at the provider CLI inside the image: they show the key was loaded,
// not that the provider accepts it. The report must not turn that into `authenticated: true`.
test("doctor reports a loaded API key as a local configuration check, not as authentication", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-operator-doctor-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  prepareDoctor(t, directory);
  const environment = {
    ...apiKeyInstanceEnvironment(directory),
    OPENAI_API_KEY: "sk-fake-openai-key-for-tests",
    ANTHROPIC_API_KEY: "sk-ant-fake-key-for-tests",
  };
  const inspected: string[] = [];
  const codexControlPlanes: unknown[] = [];
  const claudeCommands: (readonly string[])[] = [];

  const report = (await runDoctor(environment, {
    imagePresence: (image) => {
      inspected.push(image);
      return "present";
    },
    claudeImageRuntimeLabel: () => null,
    openSession: (request) => {
      codexControlPlanes.push(request.providerControlPlane);
      return apiKeyAccountSession();
    },
    claudeRunner: {
      run: async (request) => {
        claudeCommands.push(request.command);
        return {
          containerName: "grom-analysis-fixture",
          outcome: "completed",
          exitCode: 0,
          stdout: JSON.stringify({ authenticated: true }),
          stderr: "",
        };
      },
    },
  })) as DoctorReport;

  assert.equal(report.ready, true);
  assert.deepEqual(report.providers.codex, {
    enabled: true,
    authenticated: null,
    credentialConfigured: true,
    verification: "local_configuration",
    quotaVisibility: "unreadable",
    quota: null,
  });
  assert.deepEqual(report.providers.claude, {
    enabled: true,
    authenticated: null,
    credentialConfigured: true,
    verification: "local_configuration",
  });
  assert.equal(report.quotaVisibility, "unreadable");
  assert.equal(report.quota, null);
  assert.deepEqual(inspected, [`sha256:${"b".repeat(64)}`, `sha256:${"a".repeat(64)}`]);
  assert.deepEqual(codexControlPlanes, [{ kind: "codex_api_key" }]);
  assert.deepEqual(claudeCommands, [
    ["node", "/opt/grom/dist/engines/claude-auth-runner.js", "api_key"],
  ]);

  // A probe that fails keeps the explicit negative answer.
  const rejected = (await runDoctor(environment, {
    imagePresence: () => "present",
    claudeImageRuntimeLabel: () => null,
    openSession: () => {
      const session = apiKeyAccountSession();
      return {
        ...session,
        send: () => session.stop(),
        stop: () => session.stop(),
      };
    },
    claudeRunner: {
      run: async () => ({
        containerName: "grom-analysis-fixture",
        outcome: "completed",
        exitCode: 1,
        stdout: JSON.stringify({ authenticated: false }),
        stderr: "",
      }),
    },
  })) as DoctorReport;
  const failure = { visibility: "unreadable", reasonCode: "provider_unavailable" };
  assert.deepEqual(rejected.providers.codex, {
    enabled: true,
    authenticated: false,
    quotaVisibility: "unreadable",
    quota: failure,
  });
  assert.deepEqual(rejected.providers.claude, {
    enabled: true,
    authenticated: false,
    reasonCode: "claude_auth_unavailable",
  });
});

// An instance config without a credential runs the API-key probes and needs no credential home.
test("doctor probes API keys when the instance config omits the credential", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-operator-doctor-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  prepareDoctor(t, directory);
  const environment = {
    ...instanceEnvironment(directory, {}),
    OPENAI_API_KEY: "sk-fake-openai-key-for-tests",
    ANTHROPIC_API_KEY: "sk-ant-fake-key-for-tests",
  };
  const codexControlPlanes: unknown[] = [];
  const claudeCommands: (readonly string[])[] = [];

  const report = (await runDoctor(environment, {
    imagePresence: () => "present",
    claudeImageRuntimeLabel: () => null,
    openSession: (request) => {
      codexControlPlanes.push(request.providerControlPlane);
      return apiKeyAccountSession();
    },
    claudeRunner: {
      run: async (request) => {
        claudeCommands.push(request.command);
        return {
          containerName: "grom-analysis-fixture",
          outcome: "completed",
          exitCode: 0,
          stdout: JSON.stringify({ authenticated: true }),
          stderr: "",
        };
      },
    },
  })) as DoctorReport;

  assert.equal(report.ready, true);
  assert.deepEqual(report.providers.codex, {
    enabled: true,
    authenticated: null,
    credentialConfigured: true,
    verification: "local_configuration",
    quotaVisibility: "unreadable",
    quota: null,
  });
  assert.deepEqual(report.providers.claude, {
    enabled: true,
    authenticated: null,
    credentialConfigured: true,
    verification: "local_configuration",
  });
  assert.deepEqual(codexControlPlanes, [{ kind: "codex_api_key" }]);
  assert.deepEqual(claudeCommands, [
    ["node", "/opt/grom/dist/engines/claude-auth-runner.js", "api_key"],
  ]);
});

// An explicit subscription is provisioned by its credential home alone; a missing API key must not
// turn it into a quota observation failure. An absent image stops each probe before any container,
// so the reported reason shows whether provisioning passed.
test("doctor provisions explicit subscriptions from credential homes without API keys", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-operator-doctor-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  prepareDoctor(t, directory);
  const codexHome = join(directory, "codex-home");
  const claudeHome = join(directory, "claude-home");
  mkdirSync(codexHome, { mode: 0o700 });
  mkdirSync(claudeHome, { mode: 0o700 });
  const homeless = instanceEnvironment(directory, {
    codex: "subscription",
    claude: "subscription",
  });
  const apiKeyProbes: unknown[] = [];
  const doctor = async (environment: NodeJS.ProcessEnv): Promise<DoctorReport> =>
    (await runDoctor(environment, {
      imagePresence: () => "absent",
      openSession: (request) => {
        apiKeyProbes.push(request.providerControlPlane);
        return apiKeyAccountSession();
      },
    })) as DoctorReport;

  const report = await doctor({
    ...homeless,
    GROM_CODEX_HOME: codexHome,
    GROM_CLAUDE_HOME: claudeHome,
  });
  assert.equal(report.ready, true);
  const imageMissing = { visibility: "unreadable", reasonCode: "codex_image_missing" };
  assert.deepEqual(report.providers.codex, {
    enabled: true,
    authenticated: null,
    quotaVisibility: "unreadable",
    quota: imageMissing,
  });
  assert.deepEqual(report.providers.claude, {
    enabled: true,
    authenticated: false,
    reasonCode: "claude_image_missing",
  });
  assert.deepEqual(report.quota, imageMissing);

  const unprovisioned = await doctor(homeless);
  assert.deepEqual(unprovisioned.quota, {
    visibility: "unreadable",
    reasonCode: "quota_observation_failed",
  });
  assert.deepEqual(unprovisioned.providers.claude, {
    enabled: true,
    authenticated: false,
    reasonCode: "claude_auth_unavailable",
  });
  assert.deepEqual(apiKeyProbes, []);
});

// A credential home is read only by an enabled subscription provider. A path left in the
// environment after switching to an API key, or for a disabled provider, must not fail doctor.
test("doctor ignores credential homes of providers that do not use a subscription", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-operator-doctor-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  prepareDoctor(t, directory);
  const staleHomes = {
    GROM_CODEX_HOME: join(tmpdir(), "grom-missing-codex-home", "codex-home"),
    GROM_CLAUDE_HOME: join(tmpdir(), "grom-missing-claude-home", "claude-home"),
  };
  const apiKeyEnvironment = { ...apiKeyInstanceEnvironment(directory), ...staleHomes };

  const apiKeyReport = (await runDoctor(apiKeyEnvironment)) as DoctorReport;
  assert.equal(apiKeyReport.ready, true);

  const disabledConfigPath = join(directory, "disabled.yaml");
  writeFileSync(
    disabledConfigPath,
    [
      "version: 1",
      "engine:",
      "  routing:",
      "    mode: fixed",
      "    provider: codex",
      "  providers:",
      "    codex:",
      "      enabled: true",
      "      credential: api_key",
      "    claude:",
      "      enabled: false",
      "      credential: subscription",
    ].join("\n"),
  );
  const disabledReport = (await runDoctor({
    ...apiKeyEnvironment,
    GROM_CONFIG_PATH: disabledConfigPath,
  })) as DoctorReport;
  assert.equal(disabledReport.ready, true);
  assert.deepEqual(disabledReport.providers.claude, { enabled: false });

  // The same stale path still fails as soon as the provider actually mounts it.
  const subscriptionConfigPath = join(directory, "subscription.yaml");
  writeFileSync(
    subscriptionConfigPath,
    [
      "version: 1",
      "engine:",
      "  providers:",
      "    codex:",
      "      enabled: true",
      "      credential: subscription",
    ].join("\n"),
  );
  await assert.rejects(
    runDoctor({ ...apiKeyEnvironment, GROM_CONFIG_PATH: subscriptionConfigPath }),
    /^Error: Codex home must be inside GROM_HOST_STATE_PATH$/u,
  );
});

// Codex is disabled so each case exercises only the Claude probe.
function claudeEnvironment(
  directory: string,
  claude: { readonly credential: string; readonly runtime?: string },
): NodeJS.ProcessEnv {
  const configPath = join(
    directory,
    `claude-${claude.credential}-${claude.runtime ?? "default"}.yaml`,
  );
  writeFileSync(
    configPath,
    [
      "version: 1",
      "engine:",
      "  routing:",
      "    mode: fixed",
      "    provider: claude",
      "  providers:",
      "    codex:",
      "      enabled: false",
      "    claude:",
      "      enabled: true",
      `      credential: ${claude.credential}`,
      ...(claude.runtime === undefined ? [] : [`      runtime: ${claude.runtime}`]),
    ].join("\n"),
  );
  return { ...instanceEnvironment(directory, {}), GROM_CONFIG_PATH: configPath };
}

type ClaudeProbeOptions = Parameters<NonNullable<DoctorDependencies["observeClaudeAuth"]>>[0];

function claudeDoctor(options: {
  readonly presence?: "present" | "absent" | "unknown";
  readonly label?: () => string | null;
  readonly probe?: () => void;
}): {
  readonly dependencies: DoctorDependencies;
  readonly labelled: string[];
  readonly probed: ClaudeProbeOptions[];
} {
  const labelled: string[] = [];
  const probed: ClaudeProbeOptions[] = [];
  return {
    labelled,
    probed,
    dependencies: {
      imagePresence: () => options.presence ?? "present",
      claudeImageRuntimeLabel: (image) => {
        labelled.push(image);
        return (options.label ?? (() => null))();
      },
      observeClaudeAuth: async (probe) => {
        probed.push(probe);
        options.probe?.();
        return { authenticated: true };
      },
    },
  };
}

const anthropicKey = { ANTHROPIC_API_KEY: "sk-ant-fake-key-for-tests" };

test("doctor separates a missing image, an uninspectable image, a runtime mismatch, and an unusable credential", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-operator-doctor-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  prepareDoctor(t, directory);
  const environment = {
    ...claudeEnvironment(directory, { credential: "api_key", runtime: "messages_api" }),
    ...anthropicKey,
  };
  const claudeImage = `sha256:${"b".repeat(64)}`;
  const failure = (reasonCode: string) => ({ enabled: true, authenticated: false, reasonCode });

  const missing = claudeDoctor({ presence: "absent" });
  const missingReport = (await runDoctor(environment, missing.dependencies)) as DoctorReport;
  assert.deepEqual(missingReport.providers.claude, failure("claude_image_missing"));
  assert.deepEqual(missing.labelled, []);
  assert.deepEqual(missing.probed, []);

  const uninspectable = claudeDoctor({
    label: () => {
      throw new Error("Cannot connect to the Docker daemon");
    },
  });
  const uninspectableReport = (await runDoctor(
    environment,
    uninspectable.dependencies,
  )) as DoctorReport;
  assert.deepEqual(uninspectableReport.providers.claude, failure("claude_image_inspect_failed"));
  assert.deepEqual(uninspectable.labelled, [claudeImage]);
  assert.deepEqual(uninspectable.probed, []);

  const mismatched = claudeDoctor({ label: () => null });
  const mismatchedReport = (await runDoctor(environment, mismatched.dependencies)) as DoctorReport;
  assert.deepEqual(mismatchedReport.providers.claude, failure("claude_runtime_mismatch"));
  assert.deepEqual(mismatched.probed, []);

  const rejected = claudeDoctor({
    label: () => "messages_api",
    probe: () => {
      throw new Error("Claude credential is unavailable");
    },
  });
  const rejectedReport = (await runDoctor(environment, rejected.dependencies)) as DoctorReport;
  assert.deepEqual(rejectedReport.providers.claude, failure("claude_auth_unavailable"));
  assert.equal(rejected.probed.length, 1);

  // Provisioning fails before Docker is asked anything.
  const unprovisioned = claudeDoctor({ label: () => "messages_api" });
  const unprovisionedReport = (await runDoctor(
    claudeEnvironment(directory, { credential: "api_key", runtime: "messages_api" }),
    unprovisioned.dependencies,
  )) as DoctorReport;
  assert.deepEqual(unprovisionedReport.providers.claude, failure("claude_auth_unavailable"));
  assert.deepEqual(unprovisioned.labelled, []);
  assert.deepEqual(unprovisioned.probed, []);
});

// A locally built grom-claude image carries no runtime label, so an unlabelled image is the
// agent_sdk image; only the published Messages image is labelled.
test("doctor accepts an unlabelled agent_sdk image and rejects a messages_api image for agent_sdk", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-operator-doctor-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  prepareDoctor(t, directory);
  const apiKey = { ...claudeEnvironment(directory, { credential: "api_key" }), ...anthropicKey };

  const legacy = claudeDoctor({ label: () => null });
  const legacyReport = (await runDoctor(apiKey, legacy.dependencies)) as DoctorReport;
  assert.deepEqual(legacyReport.providers.claude, {
    enabled: true,
    authenticated: null,
    credentialConfigured: true,
    verification: "local_configuration",
  });
  assert.deepEqual(
    legacy.probed.map(({ credential, runtime }) => ({ credential, runtime })),
    [{ credential: "api_key", runtime: "agent_sdk" }],
  );

  const messagesImage = claudeDoctor({ label: () => "messages_api" });
  const messagesReport = (await runDoctor(apiKey, messagesImage.dependencies)) as DoctorReport;
  assert.deepEqual(messagesReport.providers.claude, {
    enabled: true,
    authenticated: false,
    reasonCode: "claude_runtime_mismatch",
  });
  assert.deepEqual(messagesImage.probed, []);

  // agent_sdk keeps reporting an observed gateway login rather than a local configuration check.
  const gateway = claudeDoctor({ label: () => null });
  const gatewayReport = (await runDoctor(
    {
      ...claudeEnvironment(directory, { credential: "gateway", runtime: "agent_sdk" }),
      ANTHROPIC_BASE_URL: "https://gateway.example.invalid",
    },
    gateway.dependencies,
  )) as DoctorReport;
  assert.deepEqual(gatewayReport.providers.claude, { enabled: true, authenticated: true });
  assert.deepEqual(
    gateway.probed.map(({ credential, runtime }) => ({ credential, runtime })),
    [{ credential: "gateway", runtime: "agent_sdk" }],
  );
});

// The Messages probe checks only the credential variables inside the image and calls no API, so
// neither of its credentials may read as a verified login.
test("doctor reports both messages_api credentials as a local configuration check", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-operator-doctor-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  prepareDoctor(t, directory);
  const gatewayEnvironment = {
    ...claudeEnvironment(directory, { credential: "gateway", runtime: "messages_api" }),
    ANTHROPIC_BASE_URL: "https://gateway.example.invalid",
  };
  for (const environment of [
    {
      ...claudeEnvironment(directory, { credential: "api_key", runtime: "messages_api" }),
      ...anthropicKey,
    },
    { ...gatewayEnvironment, ANTHROPIC_AUTH_TOKEN: "gateway-token-placeholder" },
    { ...gatewayEnvironment, ANTHROPIC_CUSTOM_HEADERS: "x-api-key: gateway-key-placeholder" },
  ]) {
    const doctor = claudeDoctor({ label: () => "messages_api" });
    const report = (await runDoctor(environment, doctor.dependencies)) as DoctorReport;
    assert.deepEqual(report.providers.claude, {
      enabled: true,
      authenticated: null,
      credentialConfigured: true,
      verification: "local_configuration",
    });
    assert.equal(doctor.probed.length, 1);
    assert.equal(doctor.probed[0]?.runtime, "messages_api");
    assert.equal(doctor.probed[0]?.image, `sha256:${"b".repeat(64)}`);
  }

  // CLAUDE_CODE_OAUTH_TOKEN authenticates only the agent_sdk runtime.
  const oauthOnly = claudeDoctor({ label: () => "messages_api" });
  const oauthReport = (await runDoctor(
    { ...gatewayEnvironment, CLAUDE_CODE_OAUTH_TOKEN: "oauth-placeholder" },
    oauthOnly.dependencies,
  )) as DoctorReport;
  assert.deepEqual(oauthReport.providers.claude, {
    enabled: true,
    authenticated: false,
    reasonCode: "claude_auth_unavailable",
  });
  assert.deepEqual(oauthOnly.probed, []);
});

test("validateConfiguration applies the messages_api gateway rule", () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-operator-validate-"));
  try {
    const environment = {
      ...claudeEnvironment(directory, { credential: "gateway", runtime: "messages_api" }),
      ANTHROPIC_BASE_URL: "https://gateway.example.invalid",
    };
    assert.throws(
      () => validateConfiguration({ ...environment, CLAUDE_CODE_OAUTH_TOKEN: "oauth-placeholder" }),
      /^Error: Claude messages_api gateway credential requires ANTHROPIC_BASE_URL plus ANTHROPIC_AUTH_TOKEN or an x-api-key or authorization header in ANTHROPIC_CUSTOM_HEADERS$/u,
    );
    assert.equal(
      (
        validateConfiguration({
          ...environment,
          ANTHROPIC_CUSTOM_HEADERS: "Authorization: Bearer gateway-token-placeholder",
        }) as { valid: boolean }
      ).valid,
      true,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("doctor refuses a non-RSA GitHub App key before contacting GitHub", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-operator-key-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  prepareDoctor(t, directory);
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  writeFileSync(
    join(directory, "github-key.pem"),
    privateKey.export({ type: "pkcs8", format: "pem" }),
    { mode: 0o600 },
  );
  const requests: string[] = [];
  const stubbedFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    requests.push(String(input));
    return stubbedFetch(input, init);
  };
  await assert.rejects(
    runDoctor(apiKeyInstanceEnvironment(directory)),
    /^Error: GitHub App private key must be an RSA key, found ec$/u,
  );
  assert.deepEqual(requests, []);
});

test("report feedback refresh uses a repository-scoped read-only installation token", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-operator-report-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const environment = queueEnvironment(directory);
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  writeFileSync(
    join(directory, "github-key.pem"),
    privateKey.export({ type: "pkcs8", format: "pem" }),
    { mode: 0o600 },
  );
  const nowMs = Date.UTC(2026, 7, 1, 12, 0, 0);
  const database = new Database(join(directory, "grom.sqlite"));
  try {
    applyMigrations(database);
    database
      .prepare(
        `INSERT INTO finding_inline_artifacts (finding_id, installation_id, repository_id,
          subject_number, head_sha, review_id, comment_id, state, updated_at_ms)
        VALUES ('finding-1', ?, ?, 7, ?, 'review-1', '300000001', 'active', ?)`,
      )
      .run(
        queueRegistration.installationId,
        queueRegistration.repositoryId,
        "a".repeat(40),
        nowMs - 1000,
      );
  } finally {
    database.close();
  }
  const tokenRequests: unknown[] = [];
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  globalThis.fetch = async (input, init) => {
    switch (new URL(String(input)).pathname) {
      case "/app/installations/100000001/access_tokens":
        tokenRequests.push(JSON.parse(String(init?.body)));
        return Response.json(
          {
            token: "installation-token",
            expires_at: new Date(Date.now() + 60 * 60_000).toISOString(),
            permissions: { metadata: "read", pull_requests: "read" },
          },
          { status: 201 },
        );
      case "/repos/octocat/hello-world/pulls/comments/300000001":
        return Response.json({ reactions: { "+1": 2, "-1": 1, confused: 0 } });
      default:
        throw new Error(`Unexpected GitHub request: ${String(input)}`);
    }
  };
  const report = JSON.parse(
    await createReport(
      { sinceMs: 60_000, format: "json", refreshFeedback: true, nowMs },
      environment,
    ),
  ) as { feedback?: { useful?: number; false_positive?: number } };
  assert.deepEqual(tokenRequests, [
    {
      repository_ids: [Number(queueRegistration.repositoryId)],
      permissions: { metadata: "read", pull_requests: "read" },
    },
  ]);
  assert.equal(report.feedback?.useful, 2);
  assert.equal(report.feedback?.false_positive, 1);
});
