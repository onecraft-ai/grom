import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAnalysisEnvironment } from "./analysis-process.js";
import { claudeProviderAccess } from "./engines/claude-agent-turn.js";
import { EngineExecutionError } from "./engines/contract.js";
import { codedError } from "./github-run-status-comment.js";
import { createLogger } from "./logger.js";
import { secretFreeReviewOutput } from "./review-validation.js";
import {
  claudeProvisioningFailure,
  codexProvisioningFailure,
  collectServeOutputSecrets,
  drainReviewProcessorPool,
  loadServeConfiguration,
  startGromServe,
  workflowFailureState,
} from "./serve.js";

test("workflow failures report only the transition the store executed", () => {
  const error = codedError("triage_outbox_not_claimed", "issue comment outbox was not claimed");
  assert.deepEqual(
    workflowFailureState(error, { state: "superseded", reasonCode: "target_ineligible" }),
    { state: "superseded", reasonCode: "target_ineligible", terminal: true },
  );
  assert.deepEqual(
    workflowFailureState(new EngineExecutionError("provider down", "provider_unavailable"), {
      state: "degraded",
      reasonCode: "provider_unavailable",
    }),
    { state: "degraded", reasonCode: "provider_unavailable", terminal: true },
  );
  assert.deepEqual(workflowFailureState(error, { state: "publishing", reasonCode: null }), {
    state: "publishing",
    reasonCode: "triage_outbox_not_claimed",
    terminal: false,
  });
  assert.deepEqual(workflowFailureState(new Error("execution failed"), null), {
    reasonCode: "internal_error",
    terminal: false,
  });
  // A run completed by another processor keeps its own outcome when this handler catches an error.
  assert.deepEqual(
    workflowFailureState(codedError("publication_failed", "status post failed"), {
      state: "completed",
      reasonCode: null,
    }),
    { state: "completed", terminal: true },
  );
});

test("review processor pool starts every durable lane before waiting for completion", async () => {
  const started: number[] = [];
  const releases = Array.from({ length: 2 }, () => Promise.withResolvers<void>());
  const draining = drainReviewProcessorPool(
    releases.map((release, index) => ({
      async processPending() {
        started.push(index);
        await release.promise;
      },
    })),
  );

  await Promise.resolve();
  assert.deepEqual(started, [0, 1]);
  releases[0]?.resolve();
  await Promise.resolve();
  let completed = false;
  void draining.then(() => {
    completed = true;
  });
  await Promise.resolve();
  assert.equal(completed, false);
  releases[1]?.resolve();
  await draining;
});

test("serve configuration is explicit and permits only loopback or container wildcard", () => {
  const configuration = loadServeConfiguration({
    GROM_DATABASE_PATH: "/tmp/grom.sqlite",
    GROM_LISTEN_ADDRESS: "127.0.0.1:8787",
    GROM_GITHUB_APP_ID: "4000001",
    GROM_GITHUB_APP_PRIVATE_KEY_PATH: "/run/secrets/github-key.pem",
    GROM_GITHUB_WEBHOOK_SECRET_PATH: "/run/secrets/github-webhook",
    GROM_GITHUB_INSTALLATION_ID: "100000001",
    GROM_GITHUB_REPOSITORY_ID: "200000001",
    GROM_CODEX_IMAGE: `sha256:${"a".repeat(64)}`,
    GROM_CODEX_HOME: "/run/secrets/codex-home",
  });
  assert.deepEqual(configuration, {
    instanceId: "default",
    databasePath: "/tmp/grom.sqlite",
    listenHost: "127.0.0.1",
    listenPort: 8787,
    githubAppId: "4000001",
    githubAppPrivateKeyPath: "/run/secrets/github-key.pem",
    githubWebhookSecretPath: "/run/secrets/github-webhook",
    githubInstallationId: "100000001",
    githubRepositoryId: "200000001",
    codexImage: `sha256:${"a".repeat(64)}`,
    codexHomePath: "/run/secrets/codex-home",
    logLevel: "info",
  });
  const withClaude = loadServeConfiguration({
    GROM_DATABASE_PATH: "/tmp/grom.sqlite",
    GROM_LISTEN_ADDRESS: "127.0.0.1:8787",
    GROM_GITHUB_APP_ID: "4000001",
    GROM_GITHUB_APP_PRIVATE_KEY_PATH: "/run/secrets/github-key.pem",
    GROM_GITHUB_WEBHOOK_SECRET_PATH: "/run/secrets/github-webhook",
    GROM_GITHUB_INSTALLATION_ID: "100000001",
    GROM_GITHUB_REPOSITORY_ID: "200000001",
    GROM_CODEX_IMAGE: `sha256:${"a".repeat(64)}`,
    GROM_CODEX_HOME: "/run/secrets/codex-home",
    GROM_CLAUDE_IMAGE: `sha256:${"b".repeat(64)}`,
    GROM_CLAUDE_HOME: "/run/secrets/claude-home",
  });
  assert.equal(withClaude.claudeImage, `sha256:${"b".repeat(64)}`);
  assert.equal(withClaude.claudeHomePath, "/run/secrets/claude-home");
  const gatewayClaude = loadServeConfiguration({
    GROM_DATABASE_PATH: "/tmp/grom.sqlite",
    GROM_LISTEN_ADDRESS: "127.0.0.1:8787",
    GROM_GITHUB_APP_ID: "4000001",
    GROM_GITHUB_APP_PRIVATE_KEY_PATH: "/run/secrets/github-key.pem",
    GROM_GITHUB_WEBHOOK_SECRET_PATH: "/run/secrets/github-webhook",
    GROM_GITHUB_INSTALLATION_ID: "100000001",
    GROM_GITHUB_REPOSITORY_ID: "200000001",
    GROM_CODEX_IMAGE: `sha256:${"a".repeat(64)}`,
    GROM_CODEX_HOME: "/run/secrets/codex-home",
    GROM_CLAUDE_IMAGE: `sha256:${"b".repeat(64)}`,
  });
  assert.equal(gatewayClaude.claudeHomePath, undefined);
  assert.equal(
    claudeProvisioningFailure(gatewayClaude, "subscription", {}),
    "Claude subscription credential requires GROM_CLAUDE_HOME",
  );
  assert.equal(
    claudeProvisioningFailure(gatewayClaude, "gateway", {
      ANTHROPIC_BASE_URL: "https://gateway.example",
    }),
    undefined,
  );
  assert.throws(
    () =>
      loadServeConfiguration({
        ...process.env,
        GROM_DATABASE_PATH: "/tmp/grom.sqlite",
        GROM_LISTEN_ADDRESS: "192.0.2.1:8787",
        GROM_GITHUB_APP_ID: "4000001",
        GROM_GITHUB_APP_PRIVATE_KEY_PATH: "/key",
        GROM_GITHUB_WEBHOOK_SECRET_PATH: "/secret",
        GROM_GITHUB_INSTALLATION_ID: "100000001",
        GROM_GITHUB_REPOSITORY_ID: "200000001",
        GROM_CODEX_IMAGE: `sha256:${"a".repeat(64)}`,
        GROM_CODEX_HOME: "/codex-home",
      }),
    /GROM_LISTEN_ADDRESS must use 127\.0\.0\.1.*0\.0\.0\.0/,
  );
});

test("serve authenticates the installation before listening and closes cleanly", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-serve-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const privateKeyPath = join(directory, "github-key.pem");
  const webhookSecretPath = join(directory, "github-webhook");
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  writeFileSync(privateKeyPath, privateKey.export({ type: "pkcs8", format: "pem" }));
  writeFileSync(webhookSecretPath, "webhook-secret\n");
  chmodSync(privateKeyPath, 0o600);
  chmodSync(webhookSecretPath, 0o600);
  let authenticationCalls = 0;

  const running = await startGromServe(
    {
      databasePath: join(directory, "grom.sqlite"),
      listenHost: "127.0.0.1",
      listenPort: 0,
      githubAppId: "4000001",
      githubAppPrivateKeyPath: privateKeyPath,
      githubWebhookSecretPath: webhookSecretPath,
      githubInstallationId: "100000001",
      githubRepositoryId: "200000001",
      codexImage: `sha256:${"a".repeat(64)}`,
      codexHomePath: directory,
    },
    {
      fetch: async (input) => {
        authenticationCalls += 1;
        if (String(input) === "https://api.github.com/app") {
          return new Response(JSON.stringify({ id: 4000001, slug: "grom-app" }), {
            status: 200,
          });
        }
        return new Response(
          JSON.stringify({
            token: "installation-token",
            expires_at: new Date(Date.now() + 60 * 60_000).toISOString(),
          }),
          { status: 201 },
        );
      },
    },
  );
  t.after(() => running.close());

  assert.equal(authenticationCalls, 2);
  assert.match(running.url, /^http:\/\/127\.0\.0\.1:[1-9][0-9]*$/);
  const health = await fetch(`${running.url}/healthz`);
  assert.equal(health.status, 200);
  await running.close();
});

test("serve persists its lifecycle log to the durable state directory", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-serve-log-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const privateKeyPath = join(directory, "github-key.pem");
  const webhookSecretPath = join(directory, "github-webhook");
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  writeFileSync(privateKeyPath, privateKey.export({ type: "pkcs8", format: "pem" }));
  writeFileSync(webhookSecretPath, "webhook-secret\n");
  chmodSync(privateKeyPath, 0o600);
  chmodSync(webhookSecretPath, 0o600);
  const logDirectory = join(directory, "logs");
  const configPath = join(directory, "grom.yaml");
  writeFileSync(
    configPath,
    "version: 1\nengine:\n  providers:\n    codex:\n      credential: subscription\n",
  );
  const previousConfigPath = process.env.GROM_CONFIG_PATH;
  process.env.GROM_CONFIG_PATH = configPath;
  t.after(() => {
    if (previousConfigPath === undefined) delete process.env.GROM_CONFIG_PATH;
    else process.env.GROM_CONFIG_PATH = previousConfigPath;
  });

  const running = await startGromServe(
    {
      databasePath: join(directory, "grom.sqlite"),
      listenHost: "127.0.0.1",
      listenPort: 0,
      githubAppId: "4000001",
      githubAppPrivateKeyPath: privateKeyPath,
      githubWebhookSecretPath: webhookSecretPath,
      githubInstallationId: "100000001",
      githubRepositoryId: "200000001",
      codexImage: `sha256:${"a".repeat(64)}`,
      codexHomePath: directory,
      logFile: {
        directory: logDirectory,
        maxFileBytes: 1024 * 1024,
        maxFiles: 4,
        maxTotalBytes: 4 * 1024 * 1024,
      },
    },
    {
      fetch: async (input) =>
        String(input) === "https://api.github.com/app"
          ? new Response(JSON.stringify({ id: 4000001, slug: "grom-app" }), { status: 200 })
          : new Response(
              JSON.stringify({
                token: "installation-token",
                expires_at: new Date(Date.now() + 60 * 60_000).toISOString(),
              }),
              { status: 201 },
            ),
    },
  );
  await running.close();

  const records = readFileSync(join(logDirectory, "grom.jsonl"), "utf8")
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line) as { schema_version: string; event: string });
  assert.deepEqual(
    records.map(({ event }) => event),
    ["server.start", "server.stop"],
  );
  assert.equal(records[0]?.schema_version, "grom-log.v7");
});

test("serve never requests the organization projects scope", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-serve-scope-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const privateKeyPath = join(directory, "github-key.pem");
  const webhookSecretPath = join(directory, "github-webhook");
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  writeFileSync(privateKeyPath, privateKey.export({ type: "pkcs8", format: "pem" }));
  writeFileSync(webhookSecretPath, "webhook-secret\n");
  chmodSync(privateKeyPath, 0o600);
  chmodSync(webhookSecretPath, 0o600);

  const control = {
    installationId: "100000001",
    repositoryId: "200000001",
    owner: "acme",
    name: "service",
  } as const;
  const scopes: Array<Record<string, string> | undefined> = [];
  const running = await startGromServe(
    {
      databasePath: join(directory, "grom.sqlite"),
      listenHost: "127.0.0.1",
      listenPort: 0,
      githubAppId: "4000001",
      githubAppPrivateKeyPath: privateKeyPath,
      githubWebhookSecretPath: webhookSecretPath,
      githubInstallationId: control.installationId,
      githubRepositoryId: control.repositoryId,
      githubRepositoryRegistry: { version: 1, repositories: [control] },
      codexImage: `sha256:${"a".repeat(64)}`,
      codexHomePath: directory,
    },
    {
      fetch: async (input, init) => {
        if (String(input) === "https://api.github.com/app") {
          return new Response(JSON.stringify({ id: 4000001, slug: "grom-app" }), {
            status: 200,
          });
        }
        if (String(input).endsWith("/access_tokens")) {
          const body = init?.body === undefined ? undefined : JSON.parse(String(init.body));
          scopes.push(body?.permissions);
        }
        return new Response(
          JSON.stringify({
            token: "installation-token",
            expires_at: new Date(Date.now() + 60 * 60_000).toISOString(),
            permissions: { metadata: "read" },
          }),
          { status: 201 },
        );
      },
    },
  );
  await running.close();

  assert.ok(scopes.length > 0, "serve must request an installation token");
  for (const permissions of scopes) {
    assert.equal(permissions?.organization_projects, undefined);
  }
});

test("serve starts with >500 registered repositories and never exceeds 500 repository_ids per token", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-serve-scale-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const privateKeyPath = join(directory, "github-key.pem");
  const webhookSecretPath = join(directory, "github-webhook");
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  writeFileSync(privateKeyPath, privateKey.export({ type: "pkcs8", format: "pem" }));
  writeFileSync(webhookSecretPath, "webhook-secret\n");
  chmodSync(privateKeyPath, 0o600);
  chmodSync(webhookSecretPath, 0o600);

  const repositories = Array.from({ length: 505 }, (_, index) => ({
    installationId: "100000001",
    repositoryId: String(200000001 + index),
    owner: "acme",
    name: `repo-${String(index).padStart(3, "0")}`,
  }));
  const tokenRepositoryIds: number[][] = [];
  const running = await startGromServe(
    {
      databasePath: join(directory, "grom.sqlite"),
      listenHost: "127.0.0.1",
      listenPort: 0,
      githubAppId: "4000001",
      githubAppPrivateKeyPath: privateKeyPath,
      githubWebhookSecretPath: webhookSecretPath,
      githubInstallationId: "100000001",
      githubRepositoryId: "200000001",
      githubRepositoryRegistry: { version: 1, repositories },
      codexImage: `sha256:${"a".repeat(64)}`,
      codexHomePath: directory,
    },
    {
      fetch: async (input, init) => {
        if (String(input) === "https://api.github.com/app") {
          return new Response(JSON.stringify({ id: 4000001, slug: "grom-app" }), {
            status: 200,
          });
        }
        if (String(input).endsWith("/access_tokens")) {
          const body = JSON.parse(String(init?.body)) as { repository_ids?: number[] };
          if (body.repository_ids !== undefined) {
            tokenRepositoryIds.push(body.repository_ids);
          }
        }
        return new Response(
          JSON.stringify({
            token: "installation-token",
            expires_at: new Date(Date.now() + 60 * 60_000).toISOString(),
            permissions: { metadata: "read" },
          }),
          { status: 201 },
        );
      },
    },
  );
  await running.close();

  assert.ok(tokenRepositoryIds.length > 0, "serve must request an installation token");
  for (const ids of tokenRepositoryIds) {
    assert.ok(ids.length <= 500, `expected <= 500 repository_ids, got ${String(ids.length)}`);
    assert.equal(ids.length, 1);
  }
});

test("serve rejects credential files readable by other users", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-serve-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const privateKeyPath = join(directory, "github-key.pem");
  const webhookSecretPath = join(directory, "github-webhook");
  writeFileSync(privateKeyPath, "invalid key");
  writeFileSync(webhookSecretPath, "webhook-secret");
  chmodSync(privateKeyPath, 0o644);
  chmodSync(webhookSecretPath, 0o600);

  await assert.rejects(
    startGromServe(
      {
        databasePath: join(directory, "grom.sqlite"),
        listenHost: "127.0.0.1",
        listenPort: 0,
        githubAppId: "4000001",
        githubAppPrivateKeyPath: privateKeyPath,
        githubWebhookSecretPath: webhookSecretPath,
        githubInstallationId: "100000001",
        githubRepositoryId: "200000001",
        codexImage: `sha256:${"a".repeat(64)}`,
        codexHomePath: directory,
      },
      { fetch: async () => new Response(null, { status: 500 }) },
    ),
    /must have mode 0600/,
  );
});

// A credential home is mounted only for an enabled subscription provider. A path left in the
// environment after switching to an API key, or for a disabled provider, used to stop startup with
// ENOENT although nothing would ever read that directory.
test("serve ignores credential homes of providers that do not use a subscription", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-serve-stale-home-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const privateKeyPath = join(directory, "github-key.pem");
  const webhookSecretPath = join(directory, "github-webhook");
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  writeFileSync(privateKeyPath, privateKey.export({ type: "pkcs8", format: "pem" }));
  writeFileSync(webhookSecretPath, "webhook-secret\n");
  chmodSync(privateKeyPath, 0o600);
  chmodSync(webhookSecretPath, 0o600);
  const configPath = join(directory, "grom.yaml");
  // Without the keys both API-key providers stay unrouted, so no provider container is started.
  const overridden = {
    GROM_HOST_STATE_PATH: directory,
    GROM_CONFIG_PATH: configPath,
    OPENAI_API_KEY: undefined,
    ANTHROPIC_API_KEY: undefined,
  };
  const previous = Object.fromEntries(
    Object.keys(overridden).map((name) => [name, process.env[name]]),
  );
  for (const [name, value] of Object.entries(overridden)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  t.after(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  const configuration = {
    databasePath: join(directory, "grom.sqlite"),
    listenHost: "127.0.0.1" as const,
    listenPort: 0,
    githubAppId: "4000001",
    githubAppPrivateKeyPath: privateKeyPath,
    githubWebhookSecretPath: webhookSecretPath,
    githubInstallationId: "100000001",
    githubRepositoryId: "200000001",
    codexImage: `sha256:${"a".repeat(64)}`,
    codexHomePath: join(tmpdir(), "grom-missing-codex-home", "codex-home"),
    claudeImage: `sha256:${"b".repeat(64)}`,
    claudeHomePath: join(tmpdir(), "grom-missing-claude-home", "claude-home"),
  };
  const dependencies = {
    fetch: async (input: Parameters<typeof fetch>[0]) =>
      String(input) === "https://api.github.com/app"
        ? new Response(JSON.stringify({ id: 4000001, slug: "grom-app" }), { status: 200 })
        : new Response(
            JSON.stringify({
              token: "installation-token",
              expires_at: new Date(Date.now() + 60 * 60_000).toISOString(),
            }),
            { status: 201 },
          ),
  };
  const providers = (codex: string, claude: string): string =>
    `version: 1\nengine:\n  providers:\n    codex:\n${codex}    claude:\n${claude}`;
  const cases: readonly [string, string][] = [
    [
      "API keys",
      providers(
        "      enabled: true\n      credential: api_key\n",
        "      enabled: true\n      credential: api_key\n",
      ),
    ],
    [
      "disabled Claude subscription",
      providers(
        "      enabled: true\n      credential: api_key\n",
        "      enabled: false\n      credential: subscription\n",
      ),
    ],
  ];
  for (const [name, config] of cases) {
    writeFileSync(configPath, config);
    const running = await startGromServe(configuration, dependencies);
    try {
      const health = await fetch(`${running.url}/healthz`);
      assert.equal(health.status, 200, name);
    } finally {
      await running.close();
    }
  }

  // The same missing directory still stops startup once a provider would actually mount it.
  writeFileSync(
    configPath,
    providers("      enabled: true\n      credential: subscription\n", "      enabled: false\n"),
  );
  await assert.rejects(startGromServe(configuration, dependencies), /ENOENT/u);
});

// Startup cleanup deletes files under the snapshot parent. Losing credentials prevents startup,
// while losing configuration can silently restore defaults.
test("configured paths inside the snapshot parent are rejected by the serve configuration", () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-serve-paths-"));
  try {
    mkdirSync(join(directory, "snapshots"), { mode: 0o700 });
    const base = {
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
    };
    assert.doesNotThrow(() => loadServeConfiguration(base));
    for (const name of [
      "GROM_CONFIG_PATH",
      "GROM_GITHUB_REPOSITORIES_PATH",
      "GROM_GITHUB_APP_PRIVATE_KEY_PATH",
      "GROM_GITHUB_WEBHOOK_SECRET_PATH",
      "GROM_CLAUDE_GATEWAY_CA",
    ]) {
      assert.throws(
        () => loadServeConfiguration({ ...base, [name]: join(directory, "snapshots", "secret") }),
        new RegExp(`${name} must be outside the analysis snapshot parent`, "u"),
        name,
      );
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

// A file in place of snapshots causes ENOTDIR during cleanup and EEXIST during directory creation.
// Log both errors separately and continue to listen.
test("an unusable snapshot parent degrades the Claude probe instead of the start", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-serve-snapshots-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const privateKeyPath = join(directory, "github-key.pem");
  const webhookSecretPath = join(directory, "github-webhook");
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  writeFileSync(privateKeyPath, privateKey.export({ type: "pkcs8", format: "pem" }));
  writeFileSync(webhookSecretPath, "webhook-secret\n");
  chmodSync(privateKeyPath, 0o600);
  chmodSync(webhookSecretPath, 0o600);
  const claudeHome = join(directory, "claude-home");
  mkdirSync(claudeHome, { mode: 0o700 });
  const configPath = join(directory, "grom.yaml");
  writeFileSync(
    configPath,
    [
      "version: 1",
      "engine:",
      "  providers:",
      "    codex:",
      "      credential: subscription",
      "    claude:",
      "      enabled: true",
      "      credential: subscription",
      "",
    ].join("\n"),
  );
  writeFileSync(join(directory, "snapshots"), "not a directory");
  const logDirectory = join(directory, "logs");
  const previousStatePath = process.env.GROM_HOST_STATE_PATH;
  const previousConfigPath = process.env.GROM_CONFIG_PATH;
  process.env.GROM_HOST_STATE_PATH = directory;
  process.env.GROM_CONFIG_PATH = configPath;
  t.after(() => {
    if (previousStatePath === undefined) delete process.env.GROM_HOST_STATE_PATH;
    else process.env.GROM_HOST_STATE_PATH = previousStatePath;
    if (previousConfigPath === undefined) delete process.env.GROM_CONFIG_PATH;
    else process.env.GROM_CONFIG_PATH = previousConfigPath;
  });

  const running = await startGromServe(
    {
      databasePath: join(directory, "grom.sqlite"),
      listenHost: "127.0.0.1",
      listenPort: 0,
      githubAppId: "4000001",
      githubAppPrivateKeyPath: privateKeyPath,
      githubWebhookSecretPath: webhookSecretPath,
      githubInstallationId: "100000001",
      githubRepositoryId: "200000001",
      codexImage: `sha256:${"a".repeat(64)}`,
      codexHomePath: directory,
      claudeImage: `sha256:${"b".repeat(64)}`,
      claudeHomePath: claudeHome,
      logFile: {
        directory: logDirectory,
        maxFileBytes: 1024 * 1024,
        maxFiles: 4,
        maxTotalBytes: 4 * 1024 * 1024,
      },
    },
    {
      fetch: async (input) =>
        String(input) === "https://api.github.com/app"
          ? new Response(JSON.stringify({ id: 4000001, slug: "grom-app" }), { status: 200 })
          : new Response(
              JSON.stringify({
                token: "installation-token",
                expires_at: new Date(Date.now() + 60 * 60_000).toISOString(),
              }),
              { status: 201 },
            ),
    },
  );
  const health = await fetch(`${running.url}/healthz`);
  assert.equal(health.status, 200);
  await running.close();

  const records = readFileSync(join(logDirectory, "grom.jsonl"), "utf8")
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line) as { event: string; reasonCode?: string });
  assert.deepEqual(
    records.filter(({ reasonCode }) => reasonCode !== undefined).map((r) => r.reasonCode),
    ["snapshot_sweep_failed", "snapshot_directory_unavailable"],
  );
  assert.deepEqual(
    records.filter(({ event }) => event.startsWith("server.")).map(({ event }) => event),
    ["server.start", "server.stop"],
  );
});

test("Claude-only serve configuration does not require Codex env vars", () => {
  const claudeOnly = loadServeConfiguration({
    GROM_DATABASE_PATH: "/tmp/grom.sqlite",
    GROM_LISTEN_ADDRESS: "127.0.0.1:8787",
    GROM_GITHUB_APP_ID: "4000001",
    GROM_GITHUB_APP_PRIVATE_KEY_PATH: "/run/secrets/github-key.pem",
    GROM_GITHUB_WEBHOOK_SECRET_PATH: "/run/secrets/github-webhook",
    GROM_GITHUB_INSTALLATION_ID: "100000001",
    GROM_GITHUB_REPOSITORY_ID: "200000001",
    GROM_CODEX_IMAGE: "",
    GROM_CODEX_HOME: "",
    GROM_CLAUDE_IMAGE: `sha256:${"b".repeat(64)}`,
  });
  assert.equal(claudeOnly.codexImage, undefined);
  assert.equal(claudeOnly.codexHomePath, undefined);
  assert.equal(claudeOnly.claudeImage, `sha256:${"b".repeat(64)}`);
});

test("Claude gateway passthrough tokens stay out of container forbiddenCredentialValues", () => {
  const gatewayAccess = claudeProviderAccess("gateway", undefined);
  const environment = createAnalysisEnvironment(
    {
      ANTHROPIC_BASE_URL: "https://gateway.example.invalid",
      ANTHROPIC_AUTH_TOKEN: "gateway-auth-token-value",
      CLAUDE_CODE_OAUTH_TOKEN: "claude-oauth-token-value",
    },
    gatewayAccess.passthroughNames,
    ["github-private-key-pem", "github-webhook-secret"],
  );
  assert.equal(environment.ANTHROPIC_AUTH_TOKEN, "gateway-auth-token-value");
  assert.equal(environment.CLAUDE_CODE_OAUTH_TOKEN, "claude-oauth-token-value");

  for (const path of ["src/operator.ts", "src/serve.ts"]) {
    const source = readFileSync(path, "utf8");
    const forbiddenBlocks = [
      ...source.matchAll(
        /(?:const \w*ForbiddenCredentials?\s*=|forbiddenCredentialValues:)[\s\S]{0,200}?[;,]/gu,
      ),
    ].map((match) => match[0]);
    assert.ok(forbiddenBlocks.length > 0, path);
    assert.doesNotMatch(
      forbiddenBlocks.join("\n"),
      /ANTHROPIC_AUTH_TOKEN|CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_API_KEY|OPENAI_API_KEY|extraCredentials|providerOutputSecrets|outputKnownSecrets/u,
      path,
    );
  }
});

// Provider API keys enter the control-plane container on purpose, so the offline compute
// containers and coordinator outputs are guarded by the separate, complete secret list.
test("both serve engines guard compute with every known provider secret", () => {
  const source = readFileSync("src/serve.ts", "utf8");
  assert.match(
    source,
    /const outputKnownSecrets = collectServeOutputSecrets\(privateKeyPem, webhookSecret, process\.env\);/u,
  );
  for (const engine of ["CodexSubscriptionEngine", "ClaudeSubscriptionEngine"]) {
    const construction = new RegExp(`new ${engine}\\(\\{([\\s\\S]*?)\\n\\s*\\}\\),`, "u").exec(
      source,
    )?.[1];
    assert.ok(construction !== undefined, engine);
    assert.match(construction, /\bforbiddenCredentialValues,/u, engine);
    assert.match(construction, /computeForbiddenCredentialValues: outputKnownSecrets,/u, engine);
  }
});

test("serve redacts custom gateway header values in logs and rejects them in review output", () => {
  const knownSecrets = collectServeOutputSecrets("github-pem", "webhook-credential", {
    ANTHROPIC_AUTH_TOKEN: "gateway-auth-credential",
    CLAUDE_CODE_OAUTH_TOKEN: "claude-oauth-credential",
    ANTHROPIC_API_KEY: "anthropic-api-credential",
    OPENAI_API_KEY: "openai-api-credential",
    ANTHROPIC_CUSTOM_HEADERS:
      "X-Api-Key: gateway-key-fixture\r\n\r\n" +
      "authorization: Bearer bearer-fixture\nX-Gateway-Auth:  custom:\tcredential  \n" +
      "X-Route: review\nX-Env: prod\nanthropic-beta: context-1m-2025-08-07\nX-Empty:",
  });
  assert.deepEqual(knownSecrets, [
    "github-pem",
    "webhook-credential",
    "gateway-auth-credential",
    "claude-oauth-credential",
    "anthropic-api-credential",
    "openai-api-credential",
    "gateway-key-fixture",
    "Bearer bearer-fixture",
    "bearer-fixture",
    "custom:\tcredential",
  ]);
  const logs: string[] = [];
  const logger = createLogger({ knownSecrets, sink: (line) => logs.push(line) });
  for (const secret of ["gateway-key-fixture", "bearer-fixture", "custom:\tcredential"]) {
    const message = `Request failed with ${secret}`;
    logger.warn("runtime.error", { error: new Error(message) });
    assert.equal(secretFreeReviewOutput({ summary: message }, knownSecrets), false);
  }
  assert.equal(logs.length, 3);
  for (const line of logs) assert.match(line, /Request failed with \[REDACTED\]"/u);
  assert.equal(secretFreeReviewOutput({ summary: "Request failed" }, knownSecrets), true);
});

test("provider provisioning names the missing input for every credential mode", () => {
  const image = `sha256:${"a".repeat(64)}`;
  assert.equal(
    codexProvisioningFailure({ codexHomePath: "/var/lib/grom/codex-home" }, "subscription", {}),
    "enabled Codex provider requires GROM_CODEX_IMAGE",
  );
  assert.equal(
    codexProvisioningFailure({ codexImage: image }, "api_key", { OPENAI_API_KEY: "sk-fake" }),
    undefined,
  );
  assert.equal(
    codexProvisioningFailure({}, "api_key", { OPENAI_API_KEY: "sk-fake" }),
    "enabled Codex provider requires GROM_CODEX_IMAGE",
  );
  assert.equal(
    codexProvisioningFailure({ codexImage: image }, "subscription", {}),
    "enabled Codex provider requires GROM_CODEX_HOME",
  );
  assert.equal(
    codexProvisioningFailure(
      { codexImage: image, codexHomePath: "/var/lib/grom/codex-home" },
      "subscription",
      {},
    ),
    undefined,
  );
  assert.equal(
    codexProvisioningFailure(
      { codexImage: image, codexHomePath: "/var/lib/grom/codex-home" },
      "api_key",
      {},
    ),
    "Codex api_key credential requires OPENAI_API_KEY",
  );
  assert.equal(
    codexProvisioningFailure({ codexImage: image }, "subscription", { OPENAI_API_KEY: "sk-fake" }),
    "enabled Codex provider requires GROM_CODEX_HOME",
  );
  for (const environment of [{}, { OPENAI_API_KEY: "" }, { OPENAI_API_KEY: " \t\n" }]) {
    assert.equal(
      codexProvisioningFailure({ codexImage: image }, "api_key", environment),
      "Codex api_key credential requires OPENAI_API_KEY",
    );
  }

  const claudeHome = "/var/lib/grom/claude-home";
  assert.equal(
    claudeProvisioningFailure({ claudeHomePath: claudeHome }, "api_key", {
      ANTHROPIC_API_KEY: "sk-ant-fake",
    }),
    "enabled Claude provider requires GROM_CLAUDE_IMAGE",
  );
  assert.equal(
    claudeProvisioningFailure({ claudeImage: image }, "subscription", {}),
    "Claude subscription credential requires GROM_CLAUDE_HOME",
  );
  assert.equal(
    claudeProvisioningFailure({ claudeImage: image, claudeHomePath: claudeHome }, "subscription"),
    undefined,
  );
  assert.equal(
    claudeProvisioningFailure({ claudeImage: image }, "gateway", {}),
    "Claude gateway credential requires ANTHROPIC_BASE_URL",
  );
  assert.equal(
    claudeProvisioningFailure({ claudeImage: image }, "gateway", {
      ANTHROPIC_BASE_URL: "https://gateway.example.invalid",
    }),
    undefined,
  );
  assert.equal(
    claudeProvisioningFailure({ claudeImage: image }, "api_key", {
      ANTHROPIC_API_KEY: "sk-ant-fake",
    }),
    undefined,
  );
  for (const environment of [
    {},
    { ANTHROPIC_API_KEY: "" },
    { ANTHROPIC_API_KEY: "  " },
    {
      ANTHROPIC_AUTH_TOKEN: "gateway-token",
      ANTHROPIC_BASE_URL: "https://gateway.example.invalid",
    },
  ]) {
    assert.equal(
      claudeProvisioningFailure(
        { claudeImage: image, claudeHomePath: claudeHome },
        "api_key",
        environment,
      ),
      "Claude api_key credential requires ANTHROPIC_API_KEY",
    );
  }
});

test("Claude gateway provisioning restricts HTTP to loopback in both runtimes", () => {
  const configuration = { claudeImage: `sha256:${"a".repeat(64)}` };
  for (const runtime of ["agent_sdk", "messages_api"] as const) {
    for (const baseUrl of [
      "https://gateway.example.invalid:8443/anthropic",
      "http://127.0.0.1:8080/anthropic",
      "http://localhost:8080",
      "http://[::1]:8080",
    ]) {
      const environment = {
        ANTHROPIC_BASE_URL: baseUrl,
        ANTHROPIC_AUTH_TOKEN: "gateway-credential",
      };
      assert.equal(
        claudeProvisioningFailure(configuration, "gateway", environment, runtime),
        undefined,
        baseUrl,
      );
    }
    for (const baseUrl of [
      "http://gateway.example.invalid",
      "http://localhost.example.invalid",
      "http://192.0.2.1:8080",
      "ftp://localhost:8080",
      "gateway.example.invalid",
      "https://",
      "https:gateway.example.invalid",
      "https://[::1",
      " ",
    ]) {
      const environment = {
        ANTHROPIC_BASE_URL: baseUrl,
        ANTHROPIC_AUTH_TOKEN: "gateway-credential",
      };
      assert.match(
        claudeProvisioningFailure(configuration, "gateway", environment, runtime) ?? "",
        /^ANTHROPIC_BASE_URL must be a valid HTTPS URL or an HTTP URL on 127\.0\.0\.1, localhost, or \[::1\]/u,
        baseUrl,
      );
    }
  }
});

test("Agent SDK gateway provisioning rejects malformed custom headers without exposing their values", () => {
  assert.equal(
    claudeProvisioningFailure({ claudeImage: `sha256:${"a".repeat(64)}` }, "gateway", {
      ANTHROPIC_BASE_URL: "https://gateway.example.invalid",
      ANTHROPIC_AUTH_TOKEN: "gateway-credential",
      ANTHROPIC_CUSTOM_HEADERS: "X-Gateway-Auth: gateway-fixture\nmalformed-line",
    }),
    "ANTHROPIC_CUSTOM_HEADERS must hold one valid `Name: Value` HTTP header per line with non-empty authentication values",
  );
});

type ServeLogRecord = {
  readonly event: string;
  readonly reasonCode?: string;
  readonly error?: { readonly message: string };
};

async function startCodexApiKeyServe(
  t: import("node:test").TestContext,
  openAiApiKey: string | undefined,
  instanceConfig = "version: 1\nengine:\n  providers:\n    codex:\n      credential: api_key\n",
): Promise<readonly ServeLogRecord[]> {
  const directory = mkdtempSync(join(tmpdir(), "grom-serve-codex-api-key-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const privateKeyPath = join(directory, "github-key.pem");
  const webhookSecretPath = join(directory, "github-webhook");
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  writeFileSync(privateKeyPath, privateKey.export({ type: "pkcs8", format: "pem" }));
  writeFileSync(webhookSecretPath, "webhook-secret\n");
  chmodSync(privateKeyPath, 0o600);
  chmodSync(webhookSecretPath, 0o600);
  const configPath = join(directory, "grom.yaml");
  writeFileSync(configPath, instanceConfig);
  const logDirectory = join(directory, "logs");
  const previous = {
    GROM_HOST_STATE_PATH: process.env.GROM_HOST_STATE_PATH,
    GROM_CONFIG_PATH: process.env.GROM_CONFIG_PATH,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
  };
  t.after(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  process.env.GROM_HOST_STATE_PATH = directory;
  process.env.GROM_CONFIG_PATH = configPath;
  if (openAiApiKey === undefined) delete process.env.OPENAI_API_KEY;
  else process.env.OPENAI_API_KEY = openAiApiKey;

  const running = await startGromServe(
    {
      databasePath: join(directory, "grom.sqlite"),
      listenHost: "127.0.0.1",
      listenPort: 0,
      githubAppId: "4000001",
      githubAppPrivateKeyPath: privateKeyPath,
      githubWebhookSecretPath: webhookSecretPath,
      githubInstallationId: "100000001",
      githubRepositoryId: "200000001",
      codexImage: `sha256:${"a".repeat(64)}`,
      logFile: {
        directory: logDirectory,
        maxFileBytes: 1024 * 1024,
        maxFiles: 4,
        maxTotalBytes: 4 * 1024 * 1024,
      },
    },
    {
      fetch: async (input) =>
        String(input) === "https://api.github.com/app"
          ? new Response(JSON.stringify({ id: 4000001, slug: "grom-app" }), { status: 200 })
          : new Response(
              JSON.stringify({
                token: "installation-token",
                expires_at: new Date(Date.now() + 60 * 60_000).toISOString(),
              }),
              { status: 201 },
            ),
    },
  );
  await running.close();
  const log = readFileSync(join(logDirectory, "grom.jsonl"), "utf8");
  if (openAiApiKey !== undefined) assert.doesNotMatch(log, new RegExp(openAiApiKey, "u"));
  return log
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line) as ServeLogRecord);
}

// An API-key Codex has no credential home: requiring GROM_CODEX_HOME would silently drop the
// only routable provider of the default configuration.
test("a Codex API-key serve stays routable without GROM_CODEX_HOME", async (t) => {
  const records = await startCodexApiKeyServe(t, "sk-fake-openai-key-for-tests");
  assert.deepEqual(
    records.map(({ event }) => event),
    ["server.start", "server.stop"],
  );
});

test("a Codex API-key serve without OPENAI_API_KEY degrades Codex instead of the start", async (t) => {
  const records = await startCodexApiKeyServe(t, undefined);
  assert.deepEqual(
    records.filter(({ reasonCode }) => reasonCode !== undefined).map((r) => r.reasonCode),
    ["provider_unavailable"],
  );
  assert.deepEqual(
    records.filter(({ event }) => event.startsWith("server.")).map(({ event }) => event),
    ["server.start", "server.stop"],
  );
});

// An instance config without a credential selects the API key: Codex needs OPENAI_API_KEY and
// never a credential home.
const omittedCodexCredential =
  "version: 1\nengine:\n  providers:\n    codex:\n      enabled: true\n";

test("a serve with an omitted Codex credential routes the API key without GROM_CODEX_HOME", async (t) => {
  const records = await startCodexApiKeyServe(
    t,
    "sk-fake-openai-key-for-tests",
    omittedCodexCredential,
  );
  assert.deepEqual(
    records.map(({ event }) => event),
    ["server.start", "server.stop"],
  );
});

test("a serve with an omitted Codex credential requires OPENAI_API_KEY, not GROM_CODEX_HOME", async (t) => {
  const records = await startCodexApiKeyServe(t, undefined, omittedCodexCredential);
  assert.deepEqual(
    records
      .filter(({ reasonCode }) => reasonCode !== undefined)
      .map(({ reasonCode, error }) => ({ reasonCode, message: error?.message })),
    [
      {
        reasonCode: "provider_unavailable",
        message: "Codex api_key credential requires OPENAI_API_KEY",
      },
    ],
  );
});

// The Messages client authenticates a gateway only through ANTHROPIC_AUTH_TOKEN or an x-api-key or
// authorization header; it never reads CLAUDE_CODE_OAUTH_TOKEN.
test("Claude provisioning applies the Messages gateway rule only to the messages_api runtime", () => {
  const image = `sha256:${"a".repeat(64)}`;
  const baseUrl = "https://gateway.example.invalid";
  const messagesGateway =
    "Claude messages_api gateway credential requires ANTHROPIC_BASE_URL plus " +
    "ANTHROPIC_AUTH_TOKEN or an x-api-key or authorization header in ANTHROPIC_CUSTOM_HEADERS";
  const cases: readonly {
    readonly environment: NodeJS.ProcessEnv;
    readonly agentSdk: string | undefined;
    readonly messagesApi: string | undefined;
  }[] = [
    {
      environment: {
        ANTHROPIC_BASE_URL: baseUrl,
        ANTHROPIC_AUTH_TOKEN: "gateway-token-placeholder",
      },
      agentSdk: undefined,
      messagesApi: undefined,
    },
    {
      environment: {
        ANTHROPIC_BASE_URL: baseUrl,
        ANTHROPIC_CUSTOM_HEADERS: "x-api-key: gateway-key-placeholder",
      },
      agentSdk: undefined,
      messagesApi: undefined,
    },
    {
      environment: {
        ANTHROPIC_BASE_URL: baseUrl,
        ANTHROPIC_CUSTOM_HEADERS:
          "X-Route: review\nAuthorization: Bearer gateway-token-placeholder",
      },
      agentSdk: undefined,
      messagesApi: undefined,
    },
    {
      environment: { ANTHROPIC_BASE_URL: baseUrl, ANTHROPIC_CUSTOM_HEADERS: "x-route: review" },
      agentSdk: undefined,
      messagesApi: messagesGateway,
    },
    {
      environment: { ANTHROPIC_BASE_URL: baseUrl, CLAUDE_CODE_OAUTH_TOKEN: "oauth-placeholder" },
      agentSdk: undefined,
      messagesApi: messagesGateway,
    },
    {
      environment: { ANTHROPIC_BASE_URL: baseUrl },
      agentSdk: undefined,
      messagesApi: messagesGateway,
    },
    {
      environment: { ANTHROPIC_AUTH_TOKEN: "gateway-token-placeholder" },
      agentSdk: "Claude gateway credential requires ANTHROPIC_BASE_URL",
      messagesApi: messagesGateway,
    },
  ];
  for (const { environment, agentSdk, messagesApi } of cases) {
    const label = JSON.stringify(environment);
    assert.equal(
      claudeProvisioningFailure({ claudeImage: image }, "gateway", environment),
      agentSdk,
      label,
    );
    assert.equal(
      claudeProvisioningFailure({ claudeImage: image }, "gateway", environment, "agent_sdk"),
      agentSdk,
      label,
    );
    assert.equal(
      claudeProvisioningFailure({ claudeImage: image }, "gateway", environment, "messages_api"),
      messagesApi,
      label,
    );
  }

  assert.equal(
    claudeProvisioningFailure(
      { claudeImage: image, claudeHomePath: "/var/lib/grom/claude-home" },
      "subscription",
      {},
      "messages_api",
    ),
    "Claude messages_api runtime does not support the subscription credential",
  );
  assert.equal(
    claudeProvisioningFailure({ claudeImage: image }, "api_key", {}, "messages_api"),
    "Claude api_key credential requires ANTHROPIC_API_KEY",
  );
  assert.equal(
    claudeProvisioningFailure(
      { claudeImage: image },
      "api_key",
      { ANTHROPIC_API_KEY: "sk-ant-fake" },
      "messages_api",
    ),
    undefined,
  );
  assert.equal(
    claudeProvisioningFailure({}, "api_key", { ANTHROPIC_API_KEY: "sk-ant-fake" }, "messages_api"),
    "enabled Claude provider requires GROM_CLAUDE_IMAGE",
  );
});

test("serve hands the resolved Claude runtime to provisioning, the probe, and the engine", () => {
  const source = readFileSync("src/serve.ts", "utf8");
  assert.match(
    source,
    /const claudeRuntime = instanceDefaults\.engine\.providers\.claude\.runtime;/u,
  );
  assert.match(
    source,
    /claudeProvisioningFailure\(\s*configuration,\s*claudeCredential,\s*process\.env,\s*claudeRuntime,\s*\)/u,
  );
  const probe = /await observeClaudeSubscriptionAuth\(\{([\s\S]*?)\n\s*\}\);/u.exec(source)?.[1];
  assert.ok(probe !== undefined);
  assert.match(probe, /\n\s*credential: claudeCredential,\n\s*runtime: claudeRuntime,\n/u);
  const engine = /new ClaudeSubscriptionEngine\(\{([\s\S]*?)\n\s*\}\),/u.exec(source)?.[1];
  assert.ok(engine !== undefined);
  assert.match(engine, /\n\s*credential: claudeCredential,\n\s*runtime: claudeRuntime,\n/u);
});
