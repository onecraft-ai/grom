import assert from "node:assert/strict";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { GROM_VERSION } from "../version.js";
import {
  anthropicGatewayHeaderSecrets,
  assertClaudeImageRuntime,
  claudeImageRuntimeLabel,
  createLocalReviewAdapter,
  defaultLocalReviewImage,
  type LocalDockerResult,
  LocalReviewSetupError,
  localReviewSecrets,
  resolveDigestPinnedImage,
  resolveLocalReviewProvider,
} from "./local-review-engine.js";

const scratch = mkdtempSync(join(tmpdir(), "grom-local-review-engine-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

let counter = 0;
function directory(mode = 0o700): string {
  counter += 1;
  const path = join(scratch, `d${counter}`);
  mkdirSync(path);
  chmodSync(path, mode);
  return path;
}

function codexHome(): string {
  const home = directory();
  writeFileSync(join(home, "auth.json"), '{"tokens":"fixture"}\n');
  writeFileSync(join(home, "config.toml"), "model = 'fixture'\n");
  mkdirSync(join(home, "sessions"));
  writeFileSync(join(home, "sessions", "history.jsonl"), "{}\n");
  return home;
}

const imageA = `sha256:${"a".repeat(64)}`;
const imageB = `sha256:${"b".repeat(64)}`;

function setupError(pattern: RegExp): (error: unknown) => boolean {
  return (error: unknown) => {
    assert.ok(error instanceof LocalReviewSetupError, String(error));
    assert.match(error.message, pattern);
    return true;
  };
}

test("api_key provider is auto-selected from exactly one provider key", () => {
  assert.deepEqual(resolveLocalReviewProvider({ environment: { OPENAI_API_KEY: "sk-openai" } }), {
    provider: "codex",
    credential: "api_key",
  });
  assert.deepEqual(
    resolveLocalReviewProvider({
      environment: { ANTHROPIC_API_KEY: "sk-anthropic", OPENAI_API_KEY: "  " },
    }),
    { provider: "claude", credential: "api_key" },
  );
  assert.deepEqual(
    resolveLocalReviewProvider({
      credential: "api_key",
      environment: { OPENAI_API_KEY: "sk-openai", ANTHROPIC_API_KEY: "" },
    }),
    { provider: "codex", credential: "api_key" },
  );
});

test("ambiguous or missing provider keys are actionable errors without secret values", () => {
  const environment = { OPENAI_API_KEY: "sk-openai-secret", ANTHROPIC_API_KEY: "sk-ant-secret" };
  assert.throws(
    () => resolveLocalReviewProvider({ environment }),
    (error: unknown) => {
      assert.ok(error instanceof LocalReviewSetupError);
      assert.match(error.message, /--engine codex\|claude/u);
      assert.equal(error.message.includes("sk-openai-secret"), false);
      assert.equal(error.message.includes("sk-ant-secret"), false);
      return true;
    },
  );
  assert.throws(
    () => resolveLocalReviewProvider({ environment: { OPENAI_API_KEY: " \n", HOME: "/repo" } }),
    setupError(/OPENAI_API_KEY.*ANTHROPIC_API_KEY.*--credential subscription/su),
  );
  assert.deepEqual(resolveLocalReviewProvider({ engine: "claude", environment }), {
    provider: "claude",
    credential: "api_key",
  });
});

test("subscription and gateway credentials require an explicit engine", () => {
  for (const credential of ["subscription", "gateway"] as const) {
    assert.throws(
      () =>
        resolveLocalReviewProvider({
          credential,
          environment: { OPENAI_API_KEY: "sk-openai" },
        }),
      setupError(new RegExp(`--engine codex\\|claude is required with --credential ${credential}`)),
    );
  }
});

test("Codex gateway is rejected", () => {
  assert.throws(
    () =>
      resolveLocalReviewProvider({
        engine: "codex",
        credential: "gateway",
        environment: { ANTHROPIC_BASE_URL: "https://gateway.example", ANTHROPIC_AUTH_TOKEN: "t" },
      }),
    setupError(/Codex does not support --credential gateway/u),
  );
});

test("api_key credentials require non-empty provider keys", () => {
  assert.throws(
    () => resolveLocalReviewProvider({ engine: "codex", environment: { OPENAI_API_KEY: "   " } }),
    setupError(/OPENAI_API_KEY/u),
  );
  assert.throws(
    () =>
      resolveLocalReviewProvider({
        engine: "claude",
        environment: { OPENAI_API_KEY: "sk-openai", ANTHROPIC_API_KEY: "\t" },
      }),
    setupError(/ANTHROPIC_API_KEY/u),
  );
});

test("Codex subscription requires a regular auth.json in CODEX_HOME", () => {
  const home = codexHome();
  assert.deepEqual(
    resolveLocalReviewProvider({
      engine: "codex",
      credential: "subscription",
      environment: { CODEX_HOME: home },
    }),
    { provider: "codex", credential: "subscription" },
  );
  const empty = directory();
  assert.throws(
    () =>
      resolveLocalReviewProvider({
        engine: "codex",
        credential: "subscription",
        environment: { CODEX_HOME: empty },
      }),
    setupError(/auth\.json.*codex login/su),
  );
  const authDirectory = directory();
  mkdirSync(join(authDirectory, "auth.json"));
  assert.throws(
    () =>
      resolveLocalReviewProvider({
        engine: "codex",
        credential: "subscription",
        environment: { CODEX_HOME: authDirectory },
      }),
    setupError(/auth\.json/u),
  );
});

test("Claude subscription requires GROM_CLAUDE_HOME as a private existing directory", () => {
  const home = directory();
  assert.deepEqual(
    resolveLocalReviewProvider({
      engine: "claude",
      credential: "subscription",
      environment: { GROM_CLAUDE_HOME: home },
    }),
    { provider: "claude", credential: "subscription" },
  );
  for (const environment of [
    {},
    { GROM_CLAUDE_HOME: "" },
    { GROM_CLAUDE_HOME: join(scratch, "missing") },
    { GROM_CLAUDE_HOME: join(codexHome(), "auth.json") },
  ]) {
    assert.throws(
      () =>
        resolveLocalReviewProvider({ engine: "claude", credential: "subscription", environment }),
      setupError(/GROM_CLAUDE_HOME set to an existing directory/u),
    );
  }
  const shared = directory(0o755);
  assert.throws(
    () =>
      resolveLocalReviewProvider({
        engine: "claude",
        credential: "subscription",
        environment: { GROM_CLAUDE_HOME: shared },
      }),
    setupError(/chmod 700/u),
  );
});

test("Claude gateway requires a base URL and one token", () => {
  for (const token of ["ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"]) {
    assert.deepEqual(
      resolveLocalReviewProvider({
        engine: "claude",
        credential: "gateway",
        environment: { ANTHROPIC_BASE_URL: "https://gateway.example", [token]: "token" },
      }),
      { provider: "claude", credential: "gateway" },
    );
  }
  for (const environment of [
    { ANTHROPIC_AUTH_TOKEN: "token" },
    { ANTHROPIC_BASE_URL: " ", ANTHROPIC_AUTH_TOKEN: "token" },
    { ANTHROPIC_BASE_URL: "https://gateway.example" },
    { ANTHROPIC_BASE_URL: "https://gateway.example", CLAUDE_CODE_OAUTH_TOKEN: "  " },
  ]) {
    assert.throws(
      () => resolveLocalReviewProvider({ engine: "claude", credential: "gateway", environment }),
      setupError(/ANTHROPIC_BASE_URL.*ANTHROPIC_AUTH_TOKEN.*CLAUDE_CODE_OAUTH_TOKEN/su),
    );
  }
  assert.throws(
    () =>
      resolveLocalReviewProvider({
        engine: "claude",
        credential: "gateway",
        environment: {
          ANTHROPIC_BASE_URL: "https://gateway.example",
          ANTHROPIC_AUTH_TOKEN: "token",
          GROM_CLAUDE_GATEWAY_CA: join(scratch, "missing.pem"),
        },
      }),
    setupError(/GROM_CLAUDE_GATEWAY_CA/u),
  );
});

test("gateway header credentials are listed as secrets and a malformed variable is tolerated", () => {
  assert.deepEqual(
    anthropicGatewayHeaderSecrets({
      ANTHROPIC_CUSTOM_HEADERS:
        "X-Route: review\n\nX-Api-Key: gateway-key-placeholder\r\nAUTHORIZATION: Bearer token-placeholder",
    }),
    ["gateway-key-placeholder", "Bearer token-placeholder", "token-placeholder"],
  );
  assert.deepEqual(
    anthropicGatewayHeaderSecrets({ ANTHROPIC_CUSTOM_HEADERS: "authorization: token-placeholder" }),
    ["token-placeholder"],
  );
  for (const raw of [undefined, "", "x-route: review", "x-api-key:", "not a header line"]) {
    assert.deepEqual(anthropicGatewayHeaderSecrets({ ANTHROPIC_CUSTOM_HEADERS: raw }), [], raw);
  }
  assert.deepEqual(
    localReviewSecrets({
      ANTHROPIC_AUTH_TOKEN: "  auth  ",
      ANTHROPIC_CUSTOM_HEADERS: "x-api-key: header-key",
      GH_TOKEN: "gh",
    }),
    {
      controlPlaneForbiddenCredentials: ["gh"],
      computeForbiddenCredentials: ["gh", "  auth  ", "auth", "header-key"],
    },
  );
});

test("the messages_api runtime refuses a subscription before any container starts", () => {
  const home = directory();
  assert.throws(
    () =>
      resolveLocalReviewProvider({
        engine: "claude",
        credential: "subscription",
        runtime: "messages_api",
        environment: { GROM_CLAUDE_HOME: home },
      }),
    setupError(/messages_api runtime does not support --credential subscription/u),
  );
  const stateRoot = directory();
  assert.throws(
    () =>
      createLocalReviewAdapter({
        provider: "claude",
        credential: "subscription",
        runtime: "messages_api",
        providerImage: imageA,
        computeImage: imageB,
        model: "claude-model",
        effort: "high",
        environment: { GROM_CLAUDE_HOME: home },
        stateRoot,
      }),
    setupError(/messages_api runtime does not support --credential subscription/u),
  );
  assert.deepEqual(readdirSync(stateRoot), []);
  // The runtime of a Codex review is irrelevant and never rejects its subscription.
  assert.deepEqual(
    resolveLocalReviewProvider({
      engine: "codex",
      credential: "subscription",
      runtime: "messages_api",
      environment: { CODEX_HOME: codexHome() },
    }),
    { provider: "codex", credential: "subscription" },
  );
});

// The Messages client authenticates a gateway only through ANTHROPIC_AUTH_TOKEN or an x-api-key
// or authorization header, never through CLAUDE_CODE_OAUTH_TOKEN.
test("Claude messages_api gateway requires a base URL and a Messages credential", () => {
  const baseUrl = "https://gateway.example";
  for (const environment of [
    { ANTHROPIC_BASE_URL: baseUrl, ANTHROPIC_AUTH_TOKEN: "token" },
    { ANTHROPIC_BASE_URL: baseUrl, ANTHROPIC_CUSTOM_HEADERS: "x-api-key: key" },
    {
      ANTHROPIC_BASE_URL: baseUrl,
      ANTHROPIC_CUSTOM_HEADERS: "X-Route: a\nAuthorization: Bearer t",
    },
  ]) {
    assert.deepEqual(
      resolveLocalReviewProvider({
        engine: "claude",
        credential: "gateway",
        runtime: "messages_api",
        environment,
      }),
      { provider: "claude", credential: "gateway" },
      JSON.stringify(environment),
    );
  }
  for (const environment of [
    { ANTHROPIC_BASE_URL: baseUrl, CLAUDE_CODE_OAUTH_TOKEN: "token" },
    { ANTHROPIC_BASE_URL: baseUrl, ANTHROPIC_CUSTOM_HEADERS: "x-route: review" },
    { ANTHROPIC_BASE_URL: baseUrl, ANTHROPIC_CUSTOM_HEADERS: "x-api-key: key\nmalformed" },
    { ANTHROPIC_BASE_URL: baseUrl, ANTHROPIC_AUTH_TOKEN: " " },
    { ANTHROPIC_BASE_URL: baseUrl },
    { ANTHROPIC_AUTH_TOKEN: "token" },
    { ANTHROPIC_BASE_URL: " ", ANTHROPIC_CUSTOM_HEADERS: "x-api-key: key" },
  ]) {
    assert.throws(
      () =>
        resolveLocalReviewProvider({
          engine: "claude",
          credential: "gateway",
          runtime: "messages_api",
          environment,
        }),
      (error: unknown) => {
        assert.ok(error instanceof LocalReviewSetupError, String(error));
        assert.match(
          error.message,
          /ANTHROPIC_BASE_URL.*ANTHROPIC_AUTH_TOKEN.*x-api-key or authorization header in ANTHROPIC_CUSTOM_HEADERS/su,
        );
        assert.doesNotMatch(error.message, /CLAUDE_CODE_OAUTH_TOKEN/u);
        return true;
      },
      JSON.stringify(environment),
    );
  }
  assert.throws(
    () =>
      resolveLocalReviewProvider({
        engine: "claude",
        credential: "gateway",
        runtime: "messages_api",
        environment: {
          ANTHROPIC_BASE_URL: baseUrl,
          ANTHROPIC_AUTH_TOKEN: "token",
          GROM_CLAUDE_GATEWAY_CA: join(scratch, "missing.pem"),
        },
      }),
    setupError(/GROM_CLAUDE_GATEWAY_CA/u),
  );
});

test("local review secrets split control-plane and compute lists in a fixed order", () => {
  assert.deepEqual(
    localReviewSecrets({
      CLAUDE_CODE_OAUTH_TOKEN: "oauth",
      ANTHROPIC_AUTH_TOKEN: "auth",
      ANTHROPIC_API_KEY: "anthropic",
      OPENAI_API_KEY: "openai",
      GH_TOKEN: "gh",
      GITHUB_TOKEN: "github",
      UNRELATED: "ignored",
    }),
    {
      controlPlaneForbiddenCredentials: ["github", "gh"],
      computeForbiddenCredentials: ["github", "gh", "openai", "anthropic", "auth", "oauth"],
    },
  );
  assert.deepEqual(
    localReviewSecrets({
      GITHUB_TOKEN: "",
      GH_TOKEN: "gh",
      OPENAI_API_KEY: " ",
      ANTHROPIC_API_KEY: "a",
    }),
    { controlPlaneForbiddenCredentials: ["gh"], computeForbiddenCredentials: ["gh", "a"] },
  );
  assert.deepEqual(localReviewSecrets({}), {
    controlPlaneForbiddenCredentials: [],
    computeForbiddenCredentials: [],
  });
});

test("default images use the package version and a local tag only for the agent_sdk Claude image", () => {
  assert.equal(defaultLocalReviewImage("codex"), `ghcr.io/onecraft-ai/grom-codex:${GROM_VERSION}`);
  assert.equal(
    defaultLocalReviewImage("codex", "messages_api"),
    `ghcr.io/onecraft-ai/grom-codex:${GROM_VERSION}`,
  );
  assert.equal(defaultLocalReviewImage("claude"), `grom-claude:${GROM_VERSION}`);
  assert.equal(defaultLocalReviewImage("claude", "agent_sdk"), `grom-claude:${GROM_VERSION}`);
  assert.equal(
    defaultLocalReviewImage("claude", "messages_api"),
    `ghcr.io/onecraft-ai/grom-claude-messages:${GROM_VERSION}`,
  );
});

function fakeDocker(results: readonly LocalDockerResult[]): {
  readonly docker: (args: readonly string[]) => LocalDockerResult;
  readonly calls: (readonly string[])[];
} {
  const calls: (readonly string[])[] = [];
  return {
    calls,
    docker: (args) => {
      calls.push([...args]);
      const result = results[calls.length - 1];
      assert.ok(result !== undefined, `unexpected docker call ${args.join(" ")}`);
      return result;
    },
  };
}

const absent: LocalDockerResult = {
  status: 1,
  stdout: "",
  stderr: "Error response from daemon: No such image: grom-claude:0.16.0\n",
};
const inspectArgs = (ref: string) => ["image", "inspect", "--format", "{{.Id}}", ref];

test("a present image resolves to its local image ID", () => {
  const { docker, calls } = fakeDocker([{ status: 0, stdout: `${imageA}\n`, stderr: "" }]);
  assert.equal(
    resolveDigestPinnedImage({ defaultTag: "grom-claude:0.16.0", pull: false, docker }),
    imageA,
  );
  assert.deepEqual(calls, [inspectArgs("grom-claude:0.16.0")]);
  const pinned = `ghcr.io/onecraft-ai/grom-codex@${imageB}`;
  const second = fakeDocker([{ status: 0, stdout: imageA, stderr: "" }]);
  assert.equal(
    resolveDigestPinnedImage({
      image: pinned,
      defaultTag: "unused:tag",
      pull: true,
      docker: second.docker,
    }),
    imageA,
  );
  assert.deepEqual(second.calls, [inspectArgs(pinned)]);
});

test("an absent image without --pull is an actionable error", () => {
  const { docker, calls } = fakeDocker([absent]);
  assert.throws(
    () => resolveDigestPinnedImage({ defaultTag: "grom-claude:0.16.0", pull: false, docker }),
    setupError(/not present locally; build it or rerun with --pull.*docker\/claude\.Dockerfile/su),
  );
  assert.deepEqual(calls, [inspectArgs("grom-claude:0.16.0")]);
  const codex = fakeDocker([absent]);
  assert.throws(
    () =>
      resolveDigestPinnedImage({
        defaultTag: "ghcr.io/onecraft-ai/grom-codex:0.16.0",
        pull: false,
        docker: codex.docker,
      }),
    (error: unknown) =>
      error instanceof LocalReviewSetupError &&
      /rerun with --pull\.$/u.test(error.message) &&
      !error.message.includes("docker/claude.Dockerfile"),
  );
});

// The messages_api image is published, so telling its operator to build it locally would mislead.
test("only the agent_sdk Claude image gets the local-build hint", () => {
  const dockerfileHint = /docker\/claude\.Dockerfile/u;
  for (const runtime of [undefined, "agent_sdk"] as const) {
    const { docker } = fakeDocker([absent]);
    assert.throws(
      () =>
        resolveDigestPinnedImage({
          defaultTag: "grom-claude:0.16.0",
          pull: false,
          docker,
          ...(runtime === undefined ? {} : { runtime }),
        }),
      setupError(dockerfileHint),
    );
  }
  for (const ref of ["ghcr.io/onecraft-ai/grom-claude-messages:0.16.0", "grom-claude:local"]) {
    const { docker } = fakeDocker([absent]);
    assert.throws(
      () =>
        resolveDigestPinnedImage({ defaultTag: ref, pull: false, runtime: "messages_api", docker }),
      (error: unknown) =>
        error instanceof LocalReviewSetupError &&
        /rerun with --pull\.$/u.test(error.message) &&
        !dockerfileHint.test(error.message),
    );
  }
  const messages = "ghcr.io/onecraft-ai/grom-claude-messages:0.16.0";
  const pulled = fakeDocker([
    absent,
    { status: 0, stdout: "pulled\n", stderr: "" },
    { status: 0, stdout: `${imageB}\n`, stderr: "" },
  ]);
  assert.equal(
    resolveDigestPinnedImage({
      defaultTag: messages,
      pull: true,
      runtime: "messages_api",
      docker: pulled.docker,
    }),
    imageB,
  );
  assert.deepEqual(pulled.calls, [
    inspectArgs(messages),
    ["pull", messages],
    inspectArgs(messages),
  ]);
});

test("an absent image with --pull is pulled and inspected again", () => {
  const ref = "ghcr.io/onecraft-ai/grom-codex:0.16.0";
  const { docker, calls } = fakeDocker([
    absent,
    { status: 0, stdout: "pulled\n", stderr: "" },
    { status: 0, stdout: `${imageB}\n`, stderr: "" },
  ]);
  assert.equal(resolveDigestPinnedImage({ defaultTag: ref, pull: true, docker }), imageB);
  assert.deepEqual(calls, [inspectArgs(ref), ["pull", ref], inspectArgs(ref)]);
});

test("a bare image ID absent locally is never pulled", () => {
  const { docker, calls } = fakeDocker([absent]);
  assert.throws(
    () => resolveDigestPinnedImage({ image: imageA, defaultTag: "unused:tag", pull: true, docker }),
    setupError(/bare image ID cannot be pulled/u),
  );
  assert.deepEqual(calls, [inspectArgs(imageA)]);
});

test("a malformed image ID from Docker is rejected", () => {
  for (const stdout of ["sha256:abc\n", `${imageA.toUpperCase()}\n`, `${imageA}\n${imageB}\n`]) {
    const { docker } = fakeDocker([{ status: 0, stdout, stderr: "" }]);
    assert.throws(
      () => resolveDigestPinnedImage({ defaultTag: "grom-claude:0.16.0", pull: false, docker }),
      setupError(/unexpected image ID/u),
    );
  }
});

test("Docker daemon and pull failures carry Docker diagnostics", () => {
  const daemon = fakeDocker([
    {
      status: 1,
      stdout: "",
      stderr: "Cannot connect to the Docker daemon at unix:///var/run/docker.sock.\n",
    },
  ]);
  assert.throws(
    () =>
      resolveDigestPinnedImage({
        defaultTag: "grom-claude:0.16.0",
        pull: true,
        docker: daemon.docker,
      }),
    setupError(/Cannot connect to the Docker daemon.*daemon must be reachable/su),
  );
  assert.equal(daemon.calls.length, 1);
  const timeout = fakeDocker([{ status: null, stdout: "", stderr: "spawnSync docker ETIMEDOUT" }]);
  assert.throws(
    () =>
      resolveDigestPinnedImage({
        defaultTag: "grom-claude:0.16.0",
        pull: true,
        docker: timeout.docker,
      }),
    setupError(/ETIMEDOUT.*daemon must be reachable/su),
  );
  const pull = fakeDocker([absent, { status: 1, stdout: "", stderr: "denied: unauthorized" }]);
  assert.throws(
    () =>
      resolveDigestPinnedImage({ defaultTag: "ghcr.io/x/y:1", pull: true, docker: pull.docker }),
    setupError(/failed to pull image ghcr\.io\/x\/y:1: denied: unauthorized/u),
  );
  assert.equal(pull.calls.length, 2);
});

test("hostile image references are rejected before any Docker call", () => {
  for (const image of ["", " ", "--help", "-q", "grom-claude:0.16.0\n--help", "a b", "x\u0000y"]) {
    const { docker, calls } = fakeDocker([]);
    assert.throws(
      () =>
        resolveDigestPinnedImage({ image, defaultTag: "grom-claude:0.16.0", pull: true, docker }),
      setupError(/Image reference must be/u),
    );
    assert.deepEqual(calls, []);
  }
  const { docker, calls } = fakeDocker([]);
  assert.throws(
    () => resolveDigestPinnedImage({ defaultTag: "-x", pull: false, docker }),
    LocalReviewSetupError,
  );
  assert.deepEqual(calls, []);
});

test("Codex subscription adapter isolates only auth.json and cleans up idempotently", () => {
  const home = codexHome();
  const stateRoot = directory();
  const created = createLocalReviewAdapter({
    provider: "codex",
    credential: "subscription",
    providerImage: imageA,
    computeImage: imageB,
    model: "gpt-fixture",
    effort: "high",
    environment: { CODEX_HOME: home },
    stateRoot,
  });
  const entries = readdirSync(stateRoot);
  assert.equal(entries.length, 1);
  const isolated = join(stateRoot, entries[0] as string);
  assert.match(entries[0] as string, /^codex-home-/u);
  assert.deepEqual(readdirSync(isolated), ["auth.json"]);
  assert.equal(statSync(isolated).mode & 0o777, 0o700);
  assert.equal(statSync(join(isolated, "auth.json")).mode & 0o777, 0o600);
  assert.equal(created.adapter.descriptor.adapterId, "codex-subscription");
  assert.equal(created.adapter.descriptor.credentialMode, "chatgpt_subscription");
  assert.equal(created.adapter.descriptor.model, "gpt-fixture");
  assert.deepEqual(created.toolCallCounts(), {});
  created.cleanup();
  assert.deepEqual(readdirSync(stateRoot), []);
  created.cleanup();
  assert.deepEqual(readdirSync(stateRoot), []);
});

test("Codex subscription cleanup persists rotated auth.json and skips invalid updates", () => {
  const home = codexHome();
  const stateRoot = directory();
  const sourceAuth = join(home, "auth.json");
  const first = createLocalReviewAdapter({
    provider: "codex",
    credential: "subscription",
    providerImage: imageA,
    computeImage: imageB,
    model: "gpt-fixture",
    effort: "high",
    environment: { CODEX_HOME: home },
    stateRoot,
  });
  const firstIso = join(stateRoot, readdirSync(stateRoot)[0] as string, "auth.json");
  const rotated = JSON.stringify({ tokens: { access_token: "fresh", refresh_token: "rotated" } });
  writeFileSync(firstIso, rotated, { mode: 0o600 });
  first.cleanup();
  assert.equal(readFileSync(sourceAuth, "utf8"), rotated);

  const second = createLocalReviewAdapter({
    provider: "codex",
    credential: "subscription",
    providerImage: imageA,
    computeImage: imageB,
    model: "gpt-fixture",
    effort: "high",
    environment: { CODEX_HOME: home },
    stateRoot,
  });
  const secondIso = join(stateRoot, readdirSync(stateRoot)[0] as string, "auth.json");
  writeFileSync(secondIso, "{corrupt json", { mode: 0o600 });
  second.cleanup();
  assert.equal(readFileSync(sourceAuth, "utf8"), rotated);

  if (process.getuid?.() !== 0) {
    const third = createLocalReviewAdapter({
      provider: "codex",
      credential: "subscription",
      providerImage: imageA,
      computeImage: imageB,
      model: "gpt-fixture",
      effort: "high",
      environment: { CODEX_HOME: home },
      stateRoot,
    });
    const thirdIso = join(stateRoot, readdirSync(stateRoot)[0] as string, "auth.json");
    writeFileSync(thirdIso, JSON.stringify({ tokens: { refresh_token: "newer" } }), {
      mode: 0o600,
    });
    chmodSync(sourceAuth, 0o400);
    try {
      assert.throws(() => third.cleanup(), setupError(/rotated auth\.json.*stale.*codex login/u));
      assert.deepEqual(readdirSync(stateRoot), []);
    } finally {
      chmodSync(sourceAuth, 0o600);
    }
  }
});

test("adapter descriptors match every supported provider and credential pair", () => {
  const claudeHome = directory();
  const cases = [
    {
      provider: "codex",
      credential: "api_key",
      environment: { OPENAI_API_KEY: "sk-openai" },
      adapterId: "codex-subscription",
      credentialMode: "openai_api_key",
    },
    {
      provider: "claude",
      credential: "api_key",
      environment: { ANTHROPIC_API_KEY: "sk-anthropic" },
      adapterId: "claude-subscription",
      credentialMode: "claude_api_key",
    },
    {
      provider: "claude",
      credential: "subscription",
      environment: { GROM_CLAUDE_HOME: claudeHome },
      adapterId: "claude-subscription",
      credentialMode: "claude_subscription_oauth",
    },
    {
      provider: "claude",
      credential: "gateway",
      environment: { ANTHROPIC_BASE_URL: "https://gateway.example", ANTHROPIC_AUTH_TOKEN: "t" },
      adapterId: "claude-subscription",
      credentialMode: "claude_gateway",
    },
  ] as const;
  for (const item of cases) {
    const stateRoot = directory();
    const created = createLocalReviewAdapter({
      provider: item.provider,
      credential: item.credential,
      providerImage: imageA,
      computeImage: imageB,
      model: `${item.provider}-model`,
      effort: "medium",
      environment: item.environment,
      stateRoot,
    });
    assert.equal(created.adapter.descriptor.adapterId, item.adapterId);
    assert.equal(created.adapter.descriptor.credentialMode, item.credentialMode);
    assert.equal(created.adapter.descriptor.model, `${item.provider}-model`);
    assert.deepEqual(created.toolCallCounts(), {});
    assert.ok(Object.isFrozen(created.toolCallCounts()));
    assert.deepEqual(readdirSync(stateRoot), []);
    created.cleanup();
  }
});

test("adapter construction re-validates credentials and pinned images", () => {
  const stateRoot = directory();
  const base = {
    provider: "codex",
    credential: "api_key",
    providerImage: imageA,
    computeImage: imageB,
    model: "gpt-fixture",
    effort: "xhigh",
    stateRoot,
  } as const;
  assert.throws(
    () => createLocalReviewAdapter({ ...base, environment: {} }),
    setupError(/OPENAI_API_KEY/u),
  );
  assert.throws(
    () =>
      createLocalReviewAdapter({
        ...base,
        credential: "subscription",
        environment: { CODEX_HOME: directory() },
      }),
    setupError(/auth\.json/u),
  );
  assert.throws(
    () =>
      createLocalReviewAdapter({
        ...base,
        providerImage: "ghcr.io/onecraft-ai/grom-codex:0.16.0",
        environment: { OPENAI_API_KEY: "sk-openai" },
      }),
    setupError(/provider image must be pinned/u),
  );
  assert.throws(
    () =>
      createLocalReviewAdapter({
        ...base,
        computeImage: "latest",
        environment: { OPENAI_API_KEY: "sk-openai" },
      }),
    setupError(/compute image must be pinned/u),
  );
  assert.deepEqual(readdirSync(stateRoot), []);
});

const labelArgs = (ref: string) => ["image", "inspect", "--format", "{{json .Config.Labels}}", ref];

test("the Claude image runtime label is read from Docker's JSON label map", () => {
  for (const [stdout, expected] of [
    ["null\n", null],
    ["{}\n", null],
    ['{"org.opencontainers.image.version":"0.16.0"}\n', null],
    ['{"org.onecraft-ai.grom.claude-runtime":"messages_api"}\n', "messages_api"],
    ['{"org.onecraft-ai.grom.claude-runtime":"agent_sdk"}', "agent_sdk"],
  ] as const) {
    const { docker, calls } = fakeDocker([{ status: 0, stdout, stderr: "" }]);
    assert.equal(claudeImageRuntimeLabel(imageA, docker), expected, stdout);
    assert.deepEqual(calls, [labelArgs(imageA)]);
  }
  for (const stdout of [
    "",
    "<no value>",
    "[]",
    '"messages_api"',
    '{"org.onecraft-ai.grom.claude-runtime":1}',
  ]) {
    const { docker } = fakeDocker([{ status: 0, stdout, stderr: "" }]);
    assert.throws(() => claudeImageRuntimeLabel(imageA, docker), setupError(/unreadable labels/u));
  }
  const daemon = fakeDocker([
    { status: 1, stdout: "", stderr: "Cannot connect to the Docker daemon" },
  ]);
  assert.throws(
    () => claudeImageRuntimeLabel(imageA, daemon.docker),
    setupError(/failed to inspect the labels of image .*Cannot connect to the Docker daemon/su),
  );
  const { docker, calls } = fakeDocker([]);
  assert.throws(() => claudeImageRuntimeLabel("--help", docker), setupError(/Image reference/u));
  assert.deepEqual(calls, []);
});

test("a local Claude review accepts only an image whose label fits the runtime", () => {
  const labels = {
    unlabelled: "null",
    messages: '{"org.onecraft-ai.grom.claude-runtime":"messages_api"}',
    agentSdk: '{"org.onecraft-ai.grom.claude-runtime":"agent_sdk"}',
  };
  const cases = [
    { runtime: "agent_sdk", stdout: labels.unlabelled, mismatch: null },
    { runtime: "agent_sdk", stdout: labels.agentSdk, mismatch: null },
    { runtime: "agent_sdk", stdout: labels.messages, mismatch: /agent_sdk runtime cannot run/u },
    { runtime: "messages_api", stdout: labels.messages, mismatch: null },
    { runtime: "messages_api", stdout: labels.unlabelled, mismatch: /image is unlabelled/u },
    { runtime: "messages_api", stdout: labels.agentSdk, mismatch: /labelled "agent_sdk"/u },
  ] as const;
  for (const { runtime, stdout, mismatch } of cases) {
    const { docker, calls } = fakeDocker([{ status: 0, stdout, stderr: "" }]);
    const check = () => assertClaudeImageRuntime({ image: imageA, runtime, docker });
    if (mismatch === null) check();
    else assert.throws(check, setupError(mismatch));
    assert.deepEqual(calls, [labelArgs(imageA)], `${runtime} ${stdout}`);
  }
  const { docker } = fakeDocker([{ status: 0, stdout: labels.unlabelled, stderr: "" }]);
  assert.throws(
    () => assertClaudeImageRuntime({ image: imageA, runtime: "messages_api", docker }),
    setupError(
      /^Image sha256:a{64}: The Claude messages_api runtime requires an image labelled org\.onecraft-ai\.grom\.claude-runtime=messages_api, such as ghcr\.io\/onecraft-ai\/grom-claude-messages/u,
    ),
  );
});

test("every local Claude engine receives the selected runtime", () => {
  const source = readFileSync("src/engines/local-review-engine.ts", "utf8");
  const constructions = [...source.matchAll(/new ClaudeSubscriptionEngine\(\{([\s\S]*?)\}\)/gu)];
  assert.equal(constructions.length, 3);
  for (const [, body] of constructions) assert.match(body ?? "", /\bruntime,/u);
  const stateRoot = directory();
  for (const [credential, environment] of [
    ["api_key", { ANTHROPIC_API_KEY: "sk-anthropic" }],
    [
      "gateway",
      { ANTHROPIC_BASE_URL: "https://gateway.example", ANTHROPIC_CUSTOM_HEADERS: "x-api-key: k" },
    ],
  ] as const) {
    const created = createLocalReviewAdapter({
      provider: "claude",
      credential,
      runtime: "messages_api",
      providerImage: imageA,
      computeImage: imageB,
      model: "claude-model",
      effort: "high",
      environment,
      stateRoot,
    });
    assert.equal(created.adapter.descriptor.model, "claude-model");
    created.cleanup();
  }
  assert.deepEqual(readdirSync(stateRoot), []);
});
