import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { digestJson } from "./engines/contract.js";
import {
  defaultGromConfig,
  type GromConfig,
  GromConfigError,
  parseGromConfig,
  resolveGromConfig,
  resolveOutputLanguage,
} from "./grom-config.js";

test("configuration defaults are safe and review is unconditionally agentic", () => {
  const instance = parseGromConfig("version: 1\n");
  const repository = parseGromConfig("version: 1\noutput:\n  language: ru\n");
  const resolved = resolveGromConfig(instance, repository);
  assert.equal(resolved.config.output.language, "ru");
  assert.equal(resolved.config.output.visualStyle, "expressive");
  assert.equal(resolved.config.output.acknowledgementReaction, "eyes");
  assert.equal(resolved.config.admission.maxConcurrentRuns, 2);
  assert.equal(resolved.config.admission.maxConcurrentRunsPerRepository, 2);
  assert.equal(resolved.config.quota.unreadable.maxInvocationsPerRepository, 12);
  assert.equal(resolved.config.quota.unreadable.maxInvocationsPerInstance, 12);
  assert.deepEqual(resolved.config.review.sections, {
    status: true,
    context: true,
    delta: true,
  });
  assert.equal("context" in resolved.config.review, false);
  assert.equal("tools" in resolved.config.review, false);
  assert.deepEqual(resolved.config.review.conversation, {
    includeIssueComments: true,
    includeReviewSummaries: true,
    includeReviewThreads: true,
    includeLinkedIssueComments: true,
  });
  assert.deepEqual(resolved.config.review.feedback, {
    includePriorThreads: true,
  });
  assert.deepEqual(resolved.config.triage.budgets, {
    deep: {
      timeoutMs: 1_800_000,
      maxWeightedTokens: 512_000,
      maxOutputBytes: 131_072,
    },
  });
  assert.match(resolved.digest, /^sha256:[0-9a-f]{64}$/);
});

test("engine defaults to fixed Codex and repository routing only narrows instance policy", () => {
  const defaults = resolveGromConfig(parseGromConfig("version: 1\n"), undefined).config.engine;
  assert.equal(defaults.routing.mode, "fixed");
  assert.equal(defaults.routing.provider, "codex");
  assert.deepEqual(defaults.routing.weights, { codex: 100, claude: 0 });
  assert.equal(defaults.providers.codex.enabled, true);
  assert.equal(defaults.providers.claude.enabled, false);
  assert.equal(defaults.fallback.enabled, false);

  const instance = parseGromConfig(`version: 1
engine:
  routing:
    mode: weighted
    weights: { codex: 50, claude: 50 }
  providers:
    claude:
      enabled: true
`);
  const repository = parseGromConfig(`version: 1
engine:
  routing:
    mode: fixed
    provider: claude
    weights: { codex: 0, claude: 50 }
`);
  const resolved = resolveGromConfig(instance, repository).config.engine;
  assert.deepEqual(resolved.routing, {
    mode: "fixed",
    provider: "claude",
    weights: { codex: 0, claude: 50 },
    sticky: { enabled: true, rebindWhenUnavailable: true },
  });
  assert.equal(resolved.providers.claude.models.review, "claude-opus-5-5");
  assert.equal(resolved.providers.codex.models.review, "gpt-6.2-sol");
  assert.equal(resolved.providers.claude.effort.review, "high");
});

test("provider stickiness can be disabled by the instance or opted out of by the reviewed project", () => {
  const sticky = (yaml: string, repository?: string) =>
    resolveGromConfig(
      parseGromConfig(yaml),
      repository === undefined ? undefined : parseGromConfig(repository),
    ).config.engine.routing.sticky;
  assert.deepEqual(sticky("version: 1\n"), { enabled: true, rebindWhenUnavailable: true });
  assert.deepEqual(
    sticky(`version: 1
engine:
  routing:
    sticky:
      enabled: false
      rebindWhenUnavailable: false
`),
    { enabled: false, rebindWhenUnavailable: false },
  );
  // A reviewed project can opt out of stickiness. Enabling it requires instance configuration.
  assert.deepEqual(
    sticky(
      `version: 1
engine:
  routing:
    sticky:
      enabled: false
`,
      `version: 1
engine:
  routing:
    sticky:
      enabled: true
`,
    ),
    { enabled: false, rebindWhenUnavailable: true },
  );
  assert.deepEqual(
    sticky(
      "version: 1\n",
      `version: 1
engine:
  routing:
    sticky:
      enabled: false
      rebindWhenUnavailable: false
`,
    ),
    { enabled: false, rebindWhenUnavailable: false },
  );
});

test("low effort resolves for either provider while remaining instance-owned", () => {
  const config = (effort: string) =>
    parseGromConfig(`version: 1
engine:
  providers:
    codex:
      effort: { triage: ${effort}, specification: ${effort}, review: ${effort} }
    claude:
      effort: { triage: ${effort}, specification: ${effort}, review: ${effort} }
`);
  const instance = config("low");
  const { providers } = resolveGromConfig(instance, undefined).config.engine;
  for (const provider of [providers.codex, providers.claude]) {
    assert.deepEqual(provider.effort, { triage: "low", specification: "low", review: "low" });
  }
  assert.throws(
    () => resolveGromConfig(config("high"), instance),
    /effort cannot override instance/u,
  );
});

test("repository cannot change provider models or enable an invalid fallback", () => {
  const instance = parseGromConfig(`version: 1
engine:
  providers:
    claude:
      enabled: true
`);
  assert.throws(
    () =>
      resolveGromConfig(
        instance,
        parseGromConfig(`version: 1
engine:
  providers:
    claude:
      models:
        specification: claude-other
`),
      ),
    (error: unknown) =>
      error instanceof GromConfigError &&
      /repository model cannot override instance/.test(error.message),
  );
  assert.throws(
    () =>
      resolveGromConfig(
        parseGromConfig(`version: 1
engine:
  fallback:
    enabled: true
    provider: claude
`),
        undefined,
      ),
    (error: unknown) =>
      error instanceof GromConfigError && /fallback provider is invalid/.test(error.message),
  );
});

test("optional review metadata sections are monotonic", () => {
  const instance = parseGromConfig(`version: 1
review:
  sections:
    status: false
    context: true
    delta: true
`);
  const repository = parseGromConfig(`version: 1
review:
  sections:
    status: true
    delta: false
`);

  const resolved = resolveGromConfig(instance, repository).config;
  assert.deepEqual(resolved.review.sections, {
    status: false,
    context: true,
    delta: false,
  });
});

test("the run delta section is disabled by either side alone", () => {
  const byInstance = resolveGromConfig(
    parseGromConfig("version: 1\nreview:\n  sections:\n    delta: false\n"),
    undefined,
  ).config;
  const byRepository = resolveGromConfig(
    undefined,
    parseGromConfig("version: 1\nreview:\n  sections:\n    delta: false\n"),
  ).config;

  assert.equal(byInstance.review.sections.delta, false);
  assert.equal(byRepository.review.sections.delta, false);
  assert.equal(byInstance.review.sections.status, true);
});

test("review and triage are on by default and either side alone switches one of them off", () => {
  const defaults = resolveGromConfig(undefined, undefined).config;
  const byRepository = resolveGromConfig(
    undefined,
    parseGromConfig("version: 1\nreview:\n  enabled: false\n"),
  ).config;
  const byInstance = resolveGromConfig(
    parseGromConfig("version: 1\ntriage:\n  enabled: false\n"),
    parseGromConfig("version: 1\ntriage:\n  enabled: true\n"),
  ).config;

  assert.deepEqual([defaults.review.enabled, defaults.triage.enabled], [true, true]);
  assert.deepEqual([byRepository.review.enabled, byRepository.triage.enabled], [false, true]);
  // The instance's opt-out takes precedence over repository configuration.
  assert.deepEqual([byInstance.review.enabled, byInstance.triage.enabled], [true, false]);
});

test("plain output leaves acknowledgement reaction independently configurable", () => {
  const resolved = resolveGromConfig(
    undefined,
    parseGromConfig(`version: 1
output:
  visualStyle: plain
  acknowledgementReaction: eyes
`),
  );

  assert.equal(resolved.config.output.acknowledgementReaction, "eyes");

  const disabled = resolveGromConfig(
    undefined,
    parseGromConfig(`version: 1
output:
  visualStyle: expressive
  acknowledgementReaction: none
`),
  );
  assert.equal(disabled.config.output.acknowledgementReaction, "none");
});

test("repository can disable but cannot re-enable an instance acknowledgement opt-out", () => {
  const disabled = parseGromConfig(`version: 1
output:
  acknowledgementReaction: none
`);
  const enabled = parseGromConfig(`version: 1
output:
  acknowledgementReaction: eyes
`);
  assert.equal(resolveGromConfig(disabled, enabled).config.output.acknowledgementReaction, "none");
  assert.equal(resolveGromConfig(enabled, disabled).config.output.acknowledgementReaction, "none");
});

test("instance selects review budgets and repository can only narrow them", () => {
  const instance = parseGromConfig(`version: 1
review:
  budgets:
    timeoutMs: 1200000
    maxWeightedTokens: 300000
    maxOutputBytes: 524288
`);
  const repository = parseGromConfig(`version: 1
review:
  budgets:
    timeoutMs: 1500000
    maxWeightedTokens: 200000
    maxOutputBytes: 1048576
`);

  const resolved = resolveGromConfig(instance, repository);
  assert.deepEqual(resolved.config.review.budgets, {
    timeoutMs: 1_200_000,
    maxWeightedTokens: 200_000,
    maxOutputBytes: 524_288,
  });
});

test("repository feedback policy can disable prior context", () => {
  const instance = parseGromConfig(`version: 1
review:
  feedback:
    includePriorThreads: true
`);
  const repository = parseGromConfig(`version: 1
review:
  feedback:
    includePriorThreads: false
`);

  assert.deepEqual(resolveGromConfig(instance, repository).config.review.feedback, {
    includePriorThreads: false,
  });
});

test("repository conversation policy can disable sources", () => {
  const instance = parseGromConfig(`version: 1
review:
  conversation:
    includeIssueComments: true
    includeReviewSummaries: false
`);
  const repository = parseGromConfig(`version: 1
review:
  conversation:
    includeIssueComments: false
    includeReviewSummaries: true
`);

  assert.deepEqual(resolveGromConfig(instance, repository).config.review.conversation, {
    includeIssueComments: false,
    includeReviewSummaries: false,
    includeReviewThreads: true,
    includeLinkedIssueComments: true,
  });
});

test("exact-base policy roots combine", () => {
  const instance = parseGromConfig(`version: 1
instructions:
  roots: [INSTANCE.md]
`);
  const repository = parseGromConfig(`version: 1
instructions:
  roots: [CONSTITUTION.md, docs/product/review-invariants.md]
`);
  assert.deepEqual(resolveGromConfig(instance, repository).config.instructions, {
    roots: ["INSTANCE.md", "CONSTITUTION.md", "docs/product/review-invariants.md"],
  });
});

test("instance memory sets the supported concurrency ceiling", () => {
  const instance = parseGromConfig(`version: 1
admission:
  maxConcurrentRuns: 25
  maxConcurrentRunsPerRepository: 12
`);
  const resolved = resolveGromConfig(instance, undefined).config;
  assert.equal(resolved.admission.maxConcurrentRuns, 25);
  assert.equal(resolved.admission.maxConcurrentRunsPerRepository, 12);
  assert.throws(
    () => parseGromConfig("version: 1\nadmission:\n  maxConcurrentRuns: 0\n"),
    /maxConcurrentRuns/u,
  );
});

test("repository policy can only tighten concurrency, debounce, and filters", () => {
  const instance = parseGromConfig(`version: 1
admission:
  debounceMs: 30000
  maxDebounceMs: 120000
  maxConcurrentRuns: 1
  filters:
    - id: instance
      reason: operator policy
      labels: [blocked]
`);
  const repository = parseGromConfig(`version: 1
admission:
  debounceMs: 1000
  reviewDebounceMs: 45000
  maxDebounceMs: 180000
  reviewTitleEdits: true
  maxConcurrentRuns: 2
  filters:
    - id: repository
      reason: repository policy
      labels: [draft]
`);

  const resolved = resolveGromConfig(instance, repository).config;
  assert.equal(resolved.admission.debounceMs, 30_000);
  assert.equal(resolved.admission.reviewDebounceMs, 45_000);
  assert.equal(resolved.admission.triageDebounceMs, 30_000);
  assert.equal(resolved.admission.maxDebounceMs, 180_000);
  assert.equal(resolved.admission.reviewTitleEdits, true);
  assert.equal(resolved.admission.maxConcurrentRuns, 1);
  assert.deepEqual(
    resolved.admission.filters.map(({ id }) => id),
    ["instance", "repository"],
  );
});

test("retired legacy fields are rejected", () => {
  assert.throws(
    () => parseGromConfig("version: 1\nreview:\n  severityThreshold: high\n"),
    GromConfigError,
  );
  assert.throws(
    () =>
      parseGromConfig(
        "version: 1\nreview:\n  feedback:\n    suppressAuthorizedFalsePositives: true\n",
      ),
    GromConfigError,
  );
});

test("bounded model attempts are configurable and default to a single attempt", () => {
  const defaults = resolveGromConfig(undefined, undefined).config;
  assert.equal(defaults.admission.maxModelAttempts, 1);
  assert.equal(defaults.admission.maxRetryBackoffMs, 1_000);

  const instance = parseGromConfig(`version: 1
admission:
  maxModelAttempts: 3
  maxRetryBackoffMs: 60000
`);
  const resolved = resolveGromConfig(instance, undefined).config;
  assert.equal(resolved.admission.maxModelAttempts, 3);
  assert.equal(resolved.admission.maxRetryBackoffMs, 60_000);

  const repository = parseGromConfig(`version: 1
admission:
  maxModelAttempts: 2
`);
  assert.equal(
    resolveGromConfig(instance, repository).config.admission.maxModelAttempts,
    2,
    "a repository may only narrow the instance attempt budget",
  );
  const widening = parseGromConfig(`version: 1
admission:
  maxModelAttempts: 3
`);
  assert.equal(
    resolveGromConfig(parseGromConfig("version: 1\nadmission:\n  maxModelAttempts: 2\n"), widening)
      .config.admission.maxModelAttempts,
    2,
  );
});

test("model attempt budget stays inside its product bounds", () => {
  assert.throws(
    () => parseGromConfig("version: 1\nadmission:\n  maxModelAttempts: 0\n"),
    /maxModelAttempts/,
  );
  assert.equal(
    parseGromConfig("version: 1\nadmission:\n  maxModelAttempts: 10\n").admission?.maxModelAttempts,
    10,
  );
  assert.throws(
    () => parseGromConfig("version: 1\nadmission:\n  maxRetryBackoffMs: 2147483648\n"),
    /maxRetryBackoffMs/,
  );
});

test("repository quota fallback can only reduce invocation caps and extend its window", () => {
  const instance = parseGromConfig(`version: 1
quota:
  unreadable:
    windowMs: 86400000
    maxInvocationsPerRepository: 20
    maxInvocationsPerInstance: 30
`);
  const repository = parseGromConfig(`version: 1
quota:
  unreadable:
    windowMs: 172800000
    maxInvocationsPerRepository: 8
    maxInvocationsPerInstance: 40
`);

  assert.deepEqual(resolveGromConfig(instance, repository).config.quota.unreadable, {
    windowMs: 172_800_000,
    maxInvocationsPerRepository: 8,
    maxInvocationsPerInstance: 30,
  });
});

test("repository triage budgets can only narrow instance budgets", () => {
  const instance = parseGromConfig(`version: 1
triage:
  budgets:
    deep:
      timeoutMs: 300000
      maxWeightedTokens: 256000
      maxOutputBytes: 131072
`);
  const repository = parseGromConfig(`version: 1
triage:
  budgets:
    deep:
      timeoutMs: 240000
      maxWeightedTokens: 96000
      maxOutputBytes: 98304
`);

  assert.deepEqual(resolveGromConfig(instance, repository).config.triage.budgets, {
    deep: {
      timeoutMs: 240_000,
      maxWeightedTokens: 96_000,
      maxOutputBytes: 98_304,
    },
  });
});

test("closed schema rejects secrets, unknown keys, aliases, and larger bounds", () => {
  for (const source of [
    "version: 1\nsecret: nope\n",
    "version: 1\nreview:\n  budgets:\n    timeoutMs: 2147483648\n",
    "version: 1\nreview:\n  sections:\n    hidden: false\n",
    "version: 1\nreview:\n  feedback:\n    maxPriorFindings: 65\n",
    "version: 1\nreview:\n  conversation:\n    maxItems: 201\n",
    "version: 1\ntriage:\n  budgets:\n    deep:\n      timeoutMs: 2147483648\n",
    "version: 1\ntriage:\n  budgets:\n    deep:\n      maxOutputBytes: 4095\n",
    "version: 1\nreview:\n  tools:\n    enabled: false\n",
    "version: 1\nreview:\n  tools:\n    maxToolCalls: 64\n",
    "version: 1\nreview:\n  context:\n    maxChangedFiles: 101\n",
    "version: 1\nreview:\n  context:\n    maxDiffBytes: 1048577\n",
    "version: 1\nreview:\n  context:\n    unknown: true\n",
    "version: 1\ntools:\n  enabled: false\n",
    "version: 1\ninstructions:\n  order: repository-first\n",
    "version: 1\ntriage:\n  metadata:\n    unknown: true\n",
    "version: 1\ntriage:\n  budgets:\n    preflight:\n      timeoutMs: 1\n",
    "version: 1\nintake: {}\n",
    "version: 1\noutput: &output\n  language: ru\nreview: *output\n",
  ]) {
    assert.throws(() => parseGromConfig(source), GromConfigError);
  }
});

test("auto language is deterministic", () => {
  assert.equal(resolveOutputLanguage("auto", "Исправить ошибку"), "ru");
  assert.equal(resolveOutputLanguage("auto", "Fix bug"), "en");
  assert.equal(resolveOutputLanguage("auto", "123"), "en");
});

test("retired ignored configuration fields are rejected", () => {
  for (const source of [
    "version: 1\nengine:\n  routing:\n    stickyBy: subject_workflow\n",
    "version: 1\nengine:\n  fallback:\n    maxAttempts: 1\n",
    "version: 1\noutput:\n  verbosity: compact\n",
    "version: 1\nreview:\n  template: custom-v2\n",
    "version: 1\nreview:\n  observationsLimit: 3\n",
    "version: 1\nreview:\n  sections:\n    advisoryCandidates: true\n",
    "version: 1\nreview:\n  context:\n    maxChangedFiles: 100\n",
    "version: 1\nreview:\n  conversation:\n    maxItems: 100\n",
    "version: 1\nreview:\n  feedback:\n    maxPriorFindings: 32\n",
    "version: 1\nreview:\n  feedback:\n    suppressAuthorizedFalsePositives: true\n",
    "version: 1\ninstructions:\n  additionalRoots: [AGENTS.md]\n",
    "version: 1\ninstructions:\n  maxDepth: 0\n",
    "version: 1\ntriage:\n  budgets:\n    preflight:\n      timeoutMs: 90000\n",
    "version: 1\ntriage:\n  metadata:\n    labels: {}\n",
    "version: 1\nintake: {}\n",
  ]) {
    assert.throws(() => parseGromConfig(source), GromConfigError);
  }
});

test("v2 config version is rejected", () => {
  assert.throws(() => parseGromConfig("version: 2\n"), GromConfigError);
});

test("failure check conclusion is configurable and defaults to non-blocking", () => {
  assert.equal(
    resolveGromConfig(undefined, undefined).config.review.failureCheckConclusion,
    "neutral",
  );
  assert.equal(
    resolveGromConfig(
      parseGromConfig("version: 1\nreview:\n  failureCheckConclusion: failure\n"),
      undefined,
    ).config.review.failureCheckConclusion,
    "failure",
  );
  assert.throws(
    () => parseGromConfig("version: 1\nreview:\n  failureCheckConclusion: success\n"),
    /invalid GROM/u,
  );
});

test("a configured assistant without an identifier is rejected at validation, not silently ignored", () => {
  assert.throws(
    () =>
      resolveGromConfig(
        parseGromConfig("version: 1\nadmission:\n  commandActors:\n    - automation[bot]\n"),
        undefined,
      ),
    /commandActors/u,
  );
  assert.deepEqual(
    resolveGromConfig(
      parseGromConfig("version: 1\nadmission:\n  commandActors:\n    - automation[bot]#123456\n"),
      undefined,
    ).config.admission.commandActors,
    ["automation[bot]#123456"],
  );
});

test("one configured login with two identifiers is rejected instead of silently resolved", () => {
  assert.throws(
    () =>
      resolveGromConfig(
        parseGromConfig(
          "version: 1\nadmission:\n  commandActors:\n    - old[bot]#111\n    - old[bot]#222\n",
        ),
        undefined,
      ),
    /names old\[bot\] twice/u,
  );
});

test("only instance configuration can select the Claude authentication mode", () => {
  const defaults = resolveGromConfig(parseGromConfig("version: 1\n"), undefined).config.engine;
  assert.equal(defaults.providers.claude.credential, "api_key");
  const instance = parseGromConfig(
    "version: 1\nengine:\n  providers:\n    claude:\n      credential: gateway\n",
  );
  assert.equal(
    resolveGromConfig(instance, undefined).config.engine.providers.claude.credential,
    "gateway",
  );
  assert.throws(
    () =>
      resolveGromConfig(
        instance,
        parseGromConfig(
          "version: 1\nengine:\n  providers:\n    claude:\n      credential: subscription\n",
        ),
      ),
    GromConfigError,
  );
});

test("credential defaults to an API key and only instance configuration can change it", () => {
  const providerYaml = (provider: "codex" | "claude", credential: string) =>
    `version: 1\nengine:\n  providers:\n    ${provider}:\n      credential: ${credential}\n`;
  const defaults = resolveGromConfig(parseGromConfig("version: 1\n"), undefined);
  assert.equal(defaults.config.engine.providers.codex.credential, "api_key");
  assert.equal(defaults.config.engine.providers.claude.credential, "api_key");
  assert.equal(defaultGromConfig.engine.providers.codex.credential, "api_key");
  assert.equal(defaultGromConfig.engine.providers.claude.credential, "api_key");

  // Claude is disabled by default, so its iteration also proves the rule holds for a disabled
  // provider.
  for (const provider of ["codex", "claude"] as const) {
    const overrideError = new RegExp(
      `/engine/providers/${provider}/credential repository credential cannot`,
      "u",
    );
    const apiKey = parseGromConfig(providerYaml(provider, "api_key"));
    const explicitApiKey = resolveGromConfig(apiKey, undefined);
    assert.equal(explicitApiKey.config.engine.providers[provider].credential, "api_key");
    assert.equal(explicitApiKey.digest, defaults.digest);

    const subscription = parseGromConfig(providerYaml(provider, "subscription"));
    const explicitSubscription = resolveGromConfig(subscription, undefined);
    assert.equal(explicitSubscription.config.engine.providers[provider].credential, "subscription");
    assert.notEqual(explicitSubscription.digest, defaults.digest);

    assert.equal(
      resolveGromConfig(apiKey, parseGromConfig(providerYaml(provider, "api_key"))).config.engine
        .providers[provider].credential,
      "api_key",
    );
    assert.equal(
      resolveGromConfig(undefined, parseGromConfig(providerYaml(provider, "api_key"))).config.engine
        .providers[provider].credential,
      "api_key",
    );
    assert.equal(
      resolveGromConfig(subscription, parseGromConfig(providerYaml(provider, "subscription")))
        .config.engine.providers[provider].credential,
      "subscription",
    );
    assert.throws(
      () => resolveGromConfig(apiKey, parseGromConfig(providerYaml(provider, "subscription"))),
      overrideError,
    );
    assert.throws(
      () => resolveGromConfig(undefined, parseGromConfig(providerYaml(provider, "subscription"))),
      overrideError,
    );
    assert.throws(
      () => resolveGromConfig(subscription, parseGromConfig(providerYaml(provider, "api_key"))),
      overrideError,
    );
    assert.throws(() => parseGromConfig(providerYaml(provider, "token")), GromConfigError);
    assert.throws(
      () =>
        resolveGromConfig(
          {
            engine: { providers: { [provider]: { credential: "token" } } },
          } as unknown as Partial<GromConfig>,
          undefined,
        ),
      new RegExp(`/engine/providers/${provider}/credential is invalid`, "u"),
    );
  }
  assert.throws(() => parseGromConfig(providerYaml("codex", "gateway")), GromConfigError);
  assert.equal(
    resolveGromConfig(parseGromConfig(providerYaml("claude", "gateway")), undefined).config.engine
      .providers.claude.credential,
    "gateway",
  );
  assert.throws(
    () => resolveGromConfig(undefined, parseGromConfig(providerYaml("claude", "gateway"))),
    /\/engine\/providers\/claude\/credential repository credential cannot/u,
  );
});

test("Claude runtime defaults to agent_sdk and only instance configuration can change it", () => {
  const claudeYaml = (fields: Readonly<Record<string, string>>) =>
    `version: 1\nengine:\n  providers:\n    claude:\n${Object.entries(fields)
      .map(([key, value]) => `      ${key}: ${value}\n`)
      .join("")}`;
  const resolve = (instance?: string, repository?: string) =>
    resolveGromConfig(
      instance === undefined ? undefined : parseGromConfig(instance),
      repository === undefined ? undefined : parseGromConfig(repository),
    );
  const overrideError = /\/engine\/providers\/claude\/runtime repository runtime cannot override/u;

  const defaults = resolve("version: 1\n");
  assert.equal(defaults.config.engine.providers.claude.runtime, "agent_sdk");
  assert.equal(defaultGromConfig.engine.providers.claude.runtime, "agent_sdk");
  assert.equal(resolve().config.engine.providers.claude.runtime, "agent_sdk");

  const explicitAgentSdk = resolve(claudeYaml({ runtime: "agent_sdk" }));
  assert.deepEqual(explicitAgentSdk.config, defaults.config);
  assert.equal(explicitAgentSdk.digest, defaults.digest);
  const { runtime: _omittedRuntime, ...claudeWithoutRuntime } =
    defaults.config.engine.providers.claude;
  const {
    queue: _omittedQueue,
    sandbox: _omittedSandbox,
    ...configWithoutDefaults
  } = defaults.config;
  const legacyDigestInput = {
    ...configWithoutDefaults,
    engine: {
      ...defaults.config.engine,
      providers: {
        ...defaults.config.engine.providers,
        claude: claudeWithoutRuntime,
      },
    },
  };
  assert.equal(defaults.digest, digestJson(legacyDigestInput));

  const messages = resolve(claudeYaml({ runtime: "messages_api" }));
  assert.equal(messages.config.engine.providers.claude.runtime, "messages_api");
  assert.equal(messages.config.engine.providers.claude.credential, "api_key");
  assert.notEqual(messages.digest, defaults.digest);
  for (const credential of ["api_key", "gateway"] as const) {
    const accepted = resolve(claudeYaml({ credential, runtime: "messages_api" }));
    assert.equal(accepted.config.engine.providers.claude.runtime, "messages_api");
    assert.equal(accepted.config.engine.providers.claude.credential, credential);
  }
  assert.equal(
    resolve(claudeYaml({ credential: "subscription", runtime: "agent_sdk" })).config.engine
      .providers.claude.runtime,
    "agent_sdk",
  );
  assert.throws(
    () => resolve(claudeYaml({ credential: "subscription", runtime: "messages_api" })),
    (error: unknown) =>
      error instanceof GromConfigError &&
      error.issues.length === 1 &&
      error.issues[0] ===
        "/engine/providers/claude/runtime messages_api does not support the subscription credential",
  );

  assert.throws(() => parseGromConfig(claudeYaml({ runtime: "messages" })), GromConfigError);
  assert.throws(
    () =>
      resolveGromConfig(
        {
          engine: { providers: { claude: { runtime: "messages" } } },
        } as unknown as Partial<GromConfig>,
        undefined,
      ),
    /\/engine\/providers\/claude\/runtime is invalid/u,
  );

  assert.equal(
    resolve(claudeYaml({ runtime: "messages_api" }), claudeYaml({ runtime: "messages_api" })).config
      .engine.providers.claude.runtime,
    "messages_api",
  );
  assert.equal(
    resolve(undefined, claudeYaml({ runtime: "agent_sdk" })).config.engine.providers.claude.runtime,
    "agent_sdk",
  );
  assert.equal(
    resolve("version: 1\n", claudeYaml({ runtime: "agent_sdk" })).config.engine.providers.claude
      .runtime,
    "agent_sdk",
  );
  assert.throws(
    () => resolve(claudeYaml({ runtime: "messages_api" }), claudeYaml({ runtime: "agent_sdk" })),
    overrideError,
  );
  assert.throws(
    () => resolve(claudeYaml({ runtime: "agent_sdk" }), claudeYaml({ runtime: "messages_api" })),
    overrideError,
  );
  assert.throws(() => resolve(undefined, claudeYaml({ runtime: "messages_api" })), overrideError);
  assert.throws(
    () => resolve("version: 1\n", claudeYaml({ runtime: "messages_api" })),
    overrideError,
  );
});

test("the instance sets the pass count and the repository can only lower it", () => {
  const passes = (instance: string, repository?: string) =>
    resolveGromConfig(
      parseGromConfig(instance),
      repository === undefined ? undefined : parseGromConfig(repository),
    ).config.review.passes;
  assert.equal(passes("version: 1\n"), 1);
  assert.equal(passes("version: 1\nreview:\n  passes: 2\n"), 2);
  assert.equal(
    passes("version: 1\nreview:\n  passes: 2\n", "version: 1\nreview:\n  passes: 1\n"),
    1,
  );
  assert.equal(
    passes("version: 1\nreview:\n  passes: 2\n", "version: 1\nreview:\n  passes: 4\n"),
    2,
  );
  assert.equal(passes("version: 1\nreview:\n  passes: 8\n"), 8);
  assert.throws(() => parseGromConfig("version: 1\nreview:\n  passes: 0\n"), GromConfigError);
});

test("review publication defaults to shadow and can be enabled for an instance or repository", () => {
  const mode = (instance?: string, repository?: string) =>
    resolveGromConfig(
      instance === undefined ? undefined : parseGromConfig(instance),
      repository === undefined ? undefined : parseGromConfig(repository),
    ).config.review.publicationMode;
  assert.equal(mode(), "shadow");
  assert.equal(
    mode("version: 1\n", "version: 1\nreview:\n  publicationMode: enforce\n"),
    "enforce",
  );
  assert.equal(mode("version: 1\nreview:\n  publicationMode: enforce\n"), "enforce");
  assert.equal(
    mode(
      "version: 1\nreview:\n  publicationMode: enforce\n",
      "version: 1\nreview:\n  publicationMode: shadow\n",
    ),
    "shadow",
  );
  assert.throws(
    () => parseGromConfig("version: 1\nreview:\n  publicationMode: auto\n"),
    GromConfigError,
  );
});

test("queue configuration validates a closed schema", () => {
  const valid = parseGromConfig(
    [
      "version: 1",
      "queue:",
      "  enabled: true",
      "  mode: active",
      "  optIn:",
      "    commands: false",
      "    label: merge-queue",
      "  batch:",
      "    minSize: 16",
      "    maxSize: 16",
      "    minWaitSeconds: 600",
      "  lanes:",
      "    depth: 8",
      "    barrierGlobs: [package-lock.json, migrations/**]",
      "  checkRun:",
      "    enabled: true",
      "  speculation:",
      "    confirmFailedSingleton: true",
      "",
    ].join("\n"),
  );
  assert.equal(valid.queue?.mode, "active");
  assert.equal(valid.queue?.batch.minSize, 16);
  assert.equal(valid.queue?.batch.maxSize, 16);
  assert.equal(valid.queue?.speculation.confirmFailedSingleton, true);
  assert.equal(valid.queue?.batch.minWaitSeconds, 600);
  for (const seconds of [0, 86_400]) {
    const text = `version: 1\nqueue:\n  batch:\n    minWaitSeconds: ${String(seconds)}\n`;
    assert.equal(parseGromConfig(text).queue?.batch.minWaitSeconds, seconds);
  }
  assert.equal(parseGromConfig("version: 1\nqueue:\n  mode: canary\n").queue?.mode, "canary");
  for (const value of ["block", "isolated"] as const) {
    const text = `version: 1\nqueue:\n  workflowChanges: ${value}\n`;
    assert.equal(parseGromConfig(text).queue?.workflowChanges, value);
  }
  assert.deepEqual(valid.queue?.lanes.barrierGlobs, ["package-lock.json", "migrations/**"]);
  for (const invalid of [
    "queue:\n  unknown: true\n",
    "queue:\n  enabled: maybe\n",
    "queue:\n  mode: enforce\n",
    "queue:\n  optIn:\n    label: ''\n",
    `queue:\n  optIn:\n    label: ${"x".repeat(101)}\n`,
    "queue:\n  optIn:\n    extra: 1\n",
    "queue:\n  batch:\n    minSize: 0\n",
    "queue:\n  batch:\n    maxSize: 0\n",
    "queue:\n  batch:\n    maxSize: 1.5\n",
    "queue:\n  batch:\n    minWaitSeconds: -1\n",
    "queue:\n  batch:\n    minWaitSeconds: 1.5\n",
    "queue:\n  batch:\n    minWaitSeconds: 10m\n",
    "queue:\n  batch:\n    minWaitSeconds: null\n",
    "queue:\n  batch:\n    extra: 1\n",
    "queue:\n  lanes:\n    depth: 0\n",
    "queue:\n  lanes:\n    barrierGlobs: [a, a]\n",
    "queue:\n  lanes:\n    barrierGlobs: ['']\n",
    `queue:\n  lanes:\n    barrierGlobs: [${"y".repeat(201)}]\n`,
    "queue:\n  lanes:\n    extra: 1\n",
    "queue:\n  checkRun:\n    enabled: 1\n",
    "queue:\n  checkRun:\n    extra: true\n",
    "queue:\n  speculation:\n    confirmFailedSingleton: 1\n",
    "queue:\n  speculation:\n    cancelSupersededRuns: 1\n",
    "queue:\n  speculation:\n    retries: 2\n",
    "queue:\n  workflowChanges: allow\n",
    "queue:\n  workflowChanges: true\n",
  ]) {
    assert.throws(() => parseGromConfig(`version: 1\n${invalid}`), GromConfigError, invalid);
  }
});

test("queue defaults are disabled, shadow, and keep the default digest stable", () => {
  const expected = {
    enabled: false,
    mode: "shadow",
    optIn: { commands: true, label: "queue" },
    batch: { minSize: 1, maxSize: 3, minWaitSeconds: 0, maxBypass: 3, agingStepMs: 60_000 },
    lanes: { depth: 2, barrierGlobs: [], includeDefaultBarriers: true },
    checkRun: { enabled: false },
    speculation: {
      confirmFailedSingleton: false,
      cancelSupersededRuns: false,
      detectRunnerShutdown: false,
      maxWaitMs: 60 * 60_000,
      missingCheckWaitMs: 10 * 60_000,
      siblingTransitionGraceMs: 2 * 60_000,
      speculativeAttempts: 3,
    },
    landing: { fastPathAttempts: 3 },
    workflowChanges: "block",
    poller: { maxPages: 100 },
    advisor: {
      enabled: false,
      publish: false,
      model: "claude-haiku-4-5",
      timeoutMs: 90_000,
      maxConcurrent: 1,
      maxPerDay: 30,
    },
  };
  assert.deepEqual(defaultGromConfig.queue, expected);
  const defaults = resolveGromConfig(undefined, undefined);
  assert.deepEqual(defaults.config.queue, expected);
  const explicit = resolveGromConfig(
    parseGromConfig(
      "version: 1\nqueue:\n  enabled: false\n  mode: shadow\n  speculation:\n    cancelSupersededRuns: false\n",
    ),
    parseGromConfig("version: 1\nqueue:\n  batch:\n    maxSize: 3\n    minWaitSeconds: 0\n"),
  );
  assert.deepEqual(explicit.config, defaults.config);
  assert.equal(explicit.digest, defaults.digest);
  const changed = resolveGromConfig(
    parseGromConfig("version: 1\nqueue:\n  enabled: true\n"),
    parseGromConfig("version: 1\nqueue:\n  enabled: true\n"),
  );
  assert.notEqual(changed.digest, defaults.digest);

  assert.equal(
    resolveGromConfig(
      parseGromConfig("version: 1\nqueue:\n  speculation:\n    detectRunnerShutdown: true\n"),
      parseGromConfig("version: 1\n"),
    ).config.queue.speculation.detectRunnerShutdown,
    false,
  );
  assert.equal(
    resolveGromConfig(
      parseGromConfig("version: 1\n"),
      parseGromConfig("version: 1\nqueue:\n  speculation:\n    detectRunnerShutdown: true\n"),
    ).config.queue.speculation.detectRunnerShutdown,
    false,
  );
  assert.equal(
    resolveGromConfig(
      parseGromConfig("version: 1\nqueue:\n  speculation:\n    detectRunnerShutdown: true\n"),
      parseGromConfig("version: 1\nqueue:\n  speculation:\n    detectRunnerShutdown: true\n"),
    ).config.queue.speculation.detectRunnerShutdown,
    true,
  );
  assert.equal(
    resolveGromConfig(
      parseGromConfig("version: 1\nqueue:\n  advisor:\n    enabled: true\n    publish: true\n"),
      parseGromConfig("version: 1\n"),
    ).config.queue.advisor.enabled,
    false,
  );
  const advisorBoth = resolveGromConfig(
    parseGromConfig(
      "version: 1\nqueue:\n  advisor:\n    enabled: true\n    publish: true\n    maxPerDay: 50\n",
    ),
    parseGromConfig(
      "version: 1\nqueue:\n  advisor:\n    enabled: true\n    publish: true\n    maxPerDay: 10\n",
    ),
  ).config.queue.advisor;
  assert.equal(advisorBoth.enabled, true);
  assert.equal(advisorBoth.publish, true);
  assert.equal(advisorBoth.maxPerDay, 10);
});

test("queue merge fails closed across instance and repository", () => {
  const queue = (instance: string | undefined, repository: string | undefined) =>
    resolveGromConfig(
      instance === undefined ? undefined : parseGromConfig(`version: 1\nqueue:\n${instance}`),
      repository === undefined ? undefined : parseGromConfig(`version: 1\nqueue:\n${repository}`),
    ).config.queue;
  const on = "  enabled: true\n";
  const off = "  enabled: false\n";
  assert.equal(queue(on, on).enabled, true);
  assert.equal(queue(on, undefined).enabled, false);
  assert.equal(queue(undefined, on).enabled, false);
  assert.equal(queue(on, off).enabled, false);
  assert.equal(queue(off, on).enabled, false);

  const modes = [undefined, "shadow", "canary", "active"] as const;
  const modeYaml = (mode: string | undefined) => (mode ? `  mode: ${mode}\n` : undefined);
  for (const [instanceRank, instanceMode] of modes.entries()) {
    for (const [repositoryRank, repositoryMode] of modes.entries()) {
      assert.equal(
        queue(modeYaml(instanceMode), modeYaml(repositoryMode)).mode,
        modes[Math.min(instanceRank, repositoryRank)] ?? "shadow",
        `${instanceMode} instance, ${repositoryMode} repository`,
      );
    }
  }

  const check = "  checkRun:\n    enabled: true\n";
  const noCheck = "  checkRun:\n    enabled: false\n";
  assert.equal(queue(check, check).checkRun.enabled, true);
  assert.equal(queue(check, undefined).checkRun.enabled, false);
  assert.equal(queue(undefined, check).checkRun.enabled, false);
  assert.equal(queue(check, noCheck).checkRun.enabled, false);
  assert.equal(queue(noCheck, check).checkRun.enabled, false);

  // The confirmation spends an extra CI run, so it is opt-in on both sides.
  const confirm = "  speculation:\n    confirmFailedSingleton: true\n";
  const noConfirm = "  speculation:\n    confirmFailedSingleton: false\n";
  const confirms = (instance: string | undefined, repository: string | undefined) =>
    queue(instance, repository).speculation.confirmFailedSingleton;
  assert.equal(confirms(confirm, confirm), true);
  assert.equal(confirms(undefined, undefined), false);
  assert.equal(confirms(confirm, undefined), false);
  assert.equal(confirms(undefined, confirm), false);
  assert.equal(confirms(confirm, noConfirm), false);
  assert.equal(confirms(noConfirm, confirm), false);

  // Cancelling superseded Actions runs requires actions: write, so it is opt-in on both sides.
  const cancelRuns = "  speculation:\n    cancelSupersededRuns: true\n";
  const noCancelRuns = "  speculation:\n    cancelSupersededRuns: false\n";
  const cancelsRuns = (instance: string | undefined, repository: string | undefined) =>
    queue(instance, repository).speculation.cancelSupersededRuns;
  assert.equal(cancelsRuns(cancelRuns, cancelRuns), true);
  assert.equal(cancelsRuns(undefined, undefined), false);
  assert.equal(cancelsRuns(cancelRuns, undefined), false);
  assert.equal(cancelsRuns(undefined, cancelRuns), false);
  assert.equal(cancelsRuns(cancelRuns, noCancelRuns), false);

  // Landing workflow changes needs a workflow-capable token, so both sides must say isolated.
  const isolated = "  workflowChanges: isolated\n";
  const block = "  workflowChanges: block\n";
  const workflowChanges = (instance: string | undefined, repository: string | undefined) =>
    queue(instance, repository).workflowChanges;
  assert.equal(workflowChanges(isolated, isolated), "isolated");
  assert.equal(workflowChanges(undefined, undefined), "block");
  assert.equal(workflowChanges(isolated, undefined), "block");
  assert.equal(workflowChanges(undefined, isolated), "block");
  assert.equal(workflowChanges(isolated, block), "block");
  assert.equal(workflowChanges(block, isolated), "block");
  assert.equal(cancelsRuns(noCancelRuns, cancelRuns), false);

  const noCommands = "  optIn:\n    commands: false\n";
  const commands = "  optIn:\n    commands: true\n";
  assert.equal(queue(undefined, undefined).optIn.commands, true);
  assert.equal(queue(noCommands, commands).optIn.commands, false);
  assert.equal(queue(commands, noCommands).optIn.commands, false);
  assert.equal(queue(commands, commands).optIn.commands, true);

  const label = (value: string) => `  optIn:\n    label: ${value}\n`;
  assert.equal(queue(undefined, undefined).optIn.label, "queue");
  assert.equal(queue(label("ops-queue"), undefined).optIn.label, "ops-queue");
  assert.equal(queue(label("ops-queue"), label("ship-it")).optIn.label, "ship-it");
  assert.equal(queue(undefined, label("ship-it")).optIn.label, "ship-it");

  const batch = (minSize: number, maxSize: number) =>
    `  batch:\n    minSize: ${String(minSize)}\n    maxSize: ${String(maxSize)}\n`;
  const sizes = (instance: string | undefined, repository: string | undefined) => {
    const { minSize, maxSize } = queue(instance, repository).batch;
    return { minSize, maxSize };
  };
  assert.deepEqual(sizes(batch(2, 3), batch(1, 2)), { minSize: 2, maxSize: 2 });
  assert.deepEqual(sizes(batch(1, 3), batch(3, 3)), { minSize: 3, maxSize: 3 });
  assert.deepEqual(sizes(undefined, "  batch:\n    maxSize: 2\n"), { minSize: 1, maxSize: 2 });
  assert.deepEqual(sizes(undefined, "  batch:\n    minSize: 2\n"), { minSize: 2, maxSize: 3 });
  assert.deepEqual(sizes(undefined, batch(1, 16)), { minSize: 1, maxSize: 3 });
  assert.deepEqual(sizes(batch(4, 16), undefined), { minSize: 4, maxSize: 16 });
  assert.deepEqual(sizes(batch(4, 16), batch(6, 8)), { minSize: 6, maxSize: 8 });
  assert.deepEqual(sizes(batch(6, 8), batch(4, 16)), { minSize: 6, maxSize: 8 });

  // The longer ceiling wins; zero or an omission on one side leaves the other side's ceiling.
  const wait = (seconds: number | undefined) =>
    seconds === undefined ? undefined : `  batch:\n    minWaitSeconds: ${String(seconds)}\n`;
  for (const [instance, repository, expected] of [
    [undefined, undefined, 0],
    [0, 0, 0],
    [300, undefined, 300],
    [undefined, 300, 300],
    [300, 0, 300],
    [0, 300, 300],
    [300, 900, 900],
    [900, 300, 900],
  ] as const) {
    assert.equal(
      queue(wait(instance), wait(repository)).batch.minWaitSeconds,
      expected,
      `${String(instance)} instance, ${String(repository)} repository`,
    );
  }

  const lanes = (depth: number, globs: readonly string[]) =>
    `  lanes:\n    depth: ${String(depth)}\n    barrierGlobs: [${globs.join(", ")}]\n`;
  assert.deepEqual(queue(lanes(4, ["a/**", "b/**"]), lanes(1, ["b/**", "c/**"])).lanes, {
    depth: 1,
    barrierGlobs: ["a/**", "b/**", "c/**"],
    includeDefaultBarriers: true,
  });
  assert.deepEqual(queue(lanes(4, ["a/**"]), undefined).lanes, {
    depth: 4,
    barrierGlobs: ["a/**"],
    includeDefaultBarriers: true,
  });
  assert.deepEqual(queue(undefined, "  lanes:\n    depth: 6\n").lanes, {
    depth: 2,
    barrierGlobs: [],
    includeDefaultBarriers: true,
  });
  assert.deepEqual(queue(lanes(4, []), lanes(6, [])).lanes, {
    depth: 4,
    barrierGlobs: [],
    includeDefaultBarriers: true,
  });
  assert.equal(
    queue("  lanes:\n    includeDefaultBarriers: false\n", undefined).lanes.includeDefaultBarriers,
    false,
  );
  assert.equal(
    queue(undefined, "  lanes:\n    includeDefaultBarriers: false\n").lanes.includeDefaultBarriers,
    false,
  );
  assert.equal(
    queue(
      "  lanes:\n    includeDefaultBarriers: false\n",
      "  lanes:\n    includeDefaultBarriers: true\n",
    ).lanes.includeDefaultBarriers,
    true,
  );

  const custom = queue(
    [
      "  batch:",
      "    maxBypass: 5",
      "    agingStepMs: 30000",
      "  speculation:",
      "    maxWaitMs: 5400000",
      "    missingCheckWaitMs: 900000",
      "    siblingTransitionGraceMs: 180000",
      "    speculativeAttempts: 5",
      "  landing:",
      "    fastPathAttempts: 4",
      "  poller:",
      "    maxPages: 0",
    ].join("\n"),
    [
      "  batch:",
      "    maxBypass: 2",
      "    agingStepMs: 15000",
      "  speculation:",
      "    maxWaitMs: 4200000",
      "  landing:",
      "    fastPathAttempts: 2",
    ].join("\n"),
  );
  assert.equal(custom.batch.maxBypass, 2);
  assert.equal(custom.batch.agingStepMs, 15_000);
  assert.equal(custom.speculation.maxWaitMs, 4_200_000);
  assert.equal(custom.speculation.missingCheckWaitMs, 900_000);
  assert.equal(custom.speculation.siblingTransitionGraceMs, 180_000);
  assert.equal(custom.speculation.speculativeAttempts, 5);
  assert.equal(custom.landing.fastPathAttempts, 2);
  assert.equal(custom.poller.maxPages, 0);
});

test("queue merge rejects a resolved batch minimum above the resolved maximum", () => {
  const resolve = (instance: string | undefined, repository: string | undefined) =>
    resolveGromConfig(
      instance === undefined ? undefined : parseGromConfig(`version: 1\nqueue:\n${instance}`),
      repository === undefined ? undefined : parseGromConfig(`version: 1\nqueue:\n${repository}`),
    );
  const error = /\/queue\/batch\/minSize 3 exceeds \/queue\/batch\/maxSize 2/u;
  assert.throws(() => resolve("  batch:\n    maxSize: 2\n", "  batch:\n    minSize: 3\n"), error);
  assert.throws(
    () => resolve("  batch:\n    minSize: 3\n    maxSize: 3\n", "  batch:\n    maxSize: 2\n"),
    error,
  );
  assert.throws(
    () => resolve("  batch:\n    minSize: 3\n    maxSize: 2\n", undefined),
    GromConfigError,
  );
  assert.throws(
    () => resolve(undefined, "  batch:\n    minSize: 4\n    maxSize: 8\n"),
    /\/queue\/batch\/minSize 4 exceeds \/queue\/batch\/maxSize 3/u,
  );
});

test("queue configuration is documented in the configuration reference", () => {
  const docs = readFileSync(new URL("../docs/configuration.md", import.meta.url), "utf8");
  for (const key of [
    "queue.enabled",
    "queue.mode",
    "queue.optIn.commands",
    "queue.optIn.label",
    "queue.batch.minSize",
    "queue.batch.minWaitSeconds",
    "queue.batch.maxBypass",
    "queue.batch.agingStepMs",
    "queue.lanes.depth",
    "queue.lanes.barrierGlobs",
    "queue.lanes.includeDefaultBarriers",
    "queue.checkRun.enabled",
    "queue.speculation.confirmFailedSingleton",
    "queue.speculation.maxWaitMs",
    "queue.speculation.missingCheckWaitMs",
    "queue.speculation.siblingTransitionGraceMs",
    "queue.speculation.speculativeAttempts",
    "queue.landing.fastPathAttempts",
    "queue.workflowChanges",
    "workflow_isolated",
    "queue.poller.maxPages",
    "singleton_failure_confirmed",
    "/grom queue remove",
    "/grom queue cancel",
    "/grom queue status",
    "stale_head_sha",
    "grom/queue",
  ]) {
    assert.ok(docs.includes(key), key);
  }
});

test("operator sovereignty removes arbitrary ceilings while keeping minimums and timer bounds", () => {
  const roots = Array.from({ length: 40 }, (_, i) => `docs/policy-${String(i)}.md`);
  const actors = Array.from({ length: 12 }, (_, i) => `bot-${String(i)}[bot]#${String(i + 1)}`);
  const globs = Array.from({ length: 80 }, (_, i) => `packages/pkg-${String(i)}/**`);
  const filters = Array.from({ length: 120 }, (_, i) => ({
    id: `filter-${String(i)}`,
    reason: `skip ${String(i)}`,
    titles: [`WIP ${String(i)}*`],
  }));

  const parsed = parseGromConfig(
    JSON.stringify({
      version: 1,
      review: {
        passes: 12,
        budgets: {
          timeoutMs: 2147483647,
          maxWeightedTokens: 50_000_000,
          maxOutputBytes: 16_777_216,
        },
      },
      triage: {
        budgets: {
          deep: {
            timeoutMs: 2147483647,
            maxWeightedTokens: 50_000_000,
            maxOutputBytes: 16_777_216,
          },
        },
      },
      instructions: { roots },
      admission: {
        debounceMs: 2147483647,
        reviewDebounceMs: 2147483647,
        triageDebounceMs: 2147483647,
        maxDebounceMs: 2147483647,
        manualSettleMs: 2147483647,
        maxConcurrentRuns: 64,
        maxConcurrentRunsPerRepository: 32,
        maxModelAttempts: 12,
        maxRetryBackoffMs: 2147483647,
        commandActors: actors,
        filters,
      },
      quota: {
        unreadable: {
          windowMs: 31_536_000_000,
          maxInvocationsPerRepository: 5000,
          maxInvocationsPerInstance: 10000,
        },
      },
      queue: {
        batch: {
          minSize: 32,
          maxSize: 64,
          minWaitSeconds: 604_800,
        },
        lanes: {
          depth: 16,
          barrierGlobs: globs,
        },
      },
    }),
  );

  const resolved = resolveGromConfig(parsed, undefined).config;
  assert.equal(resolved.review.passes, 12);
  assert.equal(resolved.review.budgets.maxWeightedTokens, 50_000_000);
  assert.equal(resolved.review.budgets.maxOutputBytes, 16_777_216);
  assert.equal(resolved.triage.budgets.deep.maxOutputBytes, 16_777_216);
  assert.equal(resolved.instructions.roots.length, 40);
  assert.equal(resolved.admission.commandActors.length, 12);
  assert.equal(resolved.admission.filters.length, 120);
  assert.equal(resolved.quota.unreadable.windowMs, 31_536_000_000);
  assert.equal(resolved.queue.batch.maxSize, 64);
  assert.equal(resolved.queue.lanes.depth, 16);
  assert.equal(resolved.queue.lanes.barrierGlobs.length, 80);

  // JS 32-bit timer ceiling (2147483647) is still enforced on timer fields.
  for (const field of [
    "admission:\n  debounceMs: 2147483648\n",
    "admission:\n  reviewDebounceMs: 2147483648\n",
    "admission:\n  triageDebounceMs: 2147483648\n",
    "admission:\n  maxDebounceMs: 2147483648\n",
    "admission:\n  manualSettleMs: 2147483648\n",
    "admission:\n  maxRetryBackoffMs: 2147483648\n",
    "review:\n  budgets:\n    timeoutMs: 2147483648\n",
    "triage:\n  budgets:\n    deep:\n      timeoutMs: 2147483648\n",
  ]) {
    assert.throws(() => parseGromConfig(`version: 1\n${field}`), GromConfigError, field);
  }
});

test("unlimited token and quota limits can be set by instance and narrowed by repository, never widened", () => {
  const unlimitedInstance = parseGromConfig(`version: 1
review:
  budgets:
    maxWeightedTokens: unlimited
triage:
  budgets:
    deep:
      maxWeightedTokens: unlimited
quota:
  unreadable:
    maxInvocationsPerRepository: unlimited
    maxInvocationsPerInstance: unlimited
`);

  const resolvedUnlimited = resolveGromConfig(unlimitedInstance, undefined).config;
  assert.equal(resolvedUnlimited.review.budgets.maxWeightedTokens, "unlimited");
  assert.equal(resolvedUnlimited.triage.budgets.deep.maxWeightedTokens, "unlimited");
  assert.equal(resolvedUnlimited.quota.unreadable.maxInvocationsPerRepository, "unlimited");
  assert.equal(resolvedUnlimited.quota.unreadable.maxInvocationsPerInstance, "unlimited");

  const narrowedRepo = parseGromConfig(`version: 1
review:
  budgets:
    maxWeightedTokens: 250000
triage:
  budgets:
    deep:
      maxWeightedTokens: 120000
quota:
  unreadable:
    maxInvocationsPerRepository: 50
    maxInvocationsPerInstance: 100
`);

  const resolvedNarrowed = resolveGromConfig(unlimitedInstance, narrowedRepo).config;
  assert.equal(resolvedNarrowed.review.budgets.maxWeightedTokens, 250_000);
  assert.equal(resolvedNarrowed.triage.budgets.deep.maxWeightedTokens, 120_000);
  assert.equal(resolvedNarrowed.quota.unreadable.maxInvocationsPerRepository, 50);
  assert.equal(resolvedNarrowed.quota.unreadable.maxInvocationsPerInstance, 100);

  const boundedInstance = parseGromConfig(`version: 1
review:
  budgets:
    maxWeightedTokens: 500000
triage:
  budgets:
    deep:
      maxWeightedTokens: 250000
quota:
  unreadable:
    maxInvocationsPerRepository: 20
    maxInvocationsPerInstance: 40
`);

  for (const wideningRepoYaml of [
    "version: 1\nreview:\n  budgets:\n    maxWeightedTokens: unlimited\n",
    "version: 1\ntriage:\n  budgets:\n    deep:\n      maxWeightedTokens: unlimited\n",
    "version: 1\nquota:\n  unreadable:\n    maxInvocationsPerRepository: unlimited\n",
    "version: 1\nquota:\n  unreadable:\n    maxInvocationsPerInstance: unlimited\n",
  ]) {
    const wideningRepo = parseGromConfig(wideningRepoYaml);
    assert.throws(
      () => resolveGromConfig(boundedInstance, wideningRepo),
      GromConfigError,
      wideningRepoYaml,
    );
    // Also fails against default finite instance limits when instance omits them.
    assert.throws(
      () => resolveGromConfig(undefined, wideningRepo),
      GromConfigError,
      `default instance vs ${wideningRepoYaml}`,
    );
  }
});

test("union lists merge beyond former maxItems ceilings across instance and repository", () => {
  const instance = parseGromConfig(
    JSON.stringify({
      version: 1,
      instructions: {
        roots: Array.from({ length: 25 }, (_, i) => `inst-${String(i)}.md`),
      },
      admission: {
        filters: Array.from({ length: 60 }, (_, i) => ({
          id: `inst-${String(i)}`,
          reason: "instance",
        })),
      },
      queue: {
        lanes: {
          barrierGlobs: Array.from({ length: 40 }, (_, i) => `inst/${String(i)}/**`),
        },
      },
    }),
  );
  const repository = parseGromConfig(
    JSON.stringify({
      version: 1,
      instructions: {
        roots: Array.from({ length: 25 }, (_, i) => `repo-${String(i)}.md`),
      },
      admission: {
        filters: Array.from({ length: 60 }, (_, i) => ({
          id: `repo-${String(i)}`,
          reason: "repository",
        })),
      },
      queue: {
        lanes: {
          barrierGlobs: Array.from({ length: 40 }, (_, i) => `repo/${String(i)}/**`),
        },
      },
    }),
  );

  const merged = resolveGromConfig(instance, repository).config;
  assert.equal(merged.instructions.roots.length, 50);
  assert.equal(merged.admission.filters.length, 120);
  assert.equal(merged.queue.lanes.barrierGlobs.length, 80);
});

test("sandbox defaults match legacy container limits and can be raised by instance only", () => {
  const baseline = resolveGromConfig(parseGromConfig("version: 1\n"), undefined);
  assert.deepEqual(baseline.config.sandbox, {
    memoryBytes: 512 * 1024 * 1024,
    cpus: 1,
    pidsLimit: 512,
    tmpBytes: 64 * 1024 * 1024,
    workspaceBytes: 320 * 1024 * 1024,
    maxStdoutBufferBytes: 64 * 1024 * 1024,
  });

  const largerInstance = parseGromConfig(`version: 1
sandbox:
  memoryBytes: 2147483648
  cpus: 2.5
  pidsLimit: 1024
  tmpBytes: 134217728
  workspaceBytes: 1073741824
  maxStdoutBufferBytes: 134217728
`);
  const resolved = resolveGromConfig(largerInstance, undefined);
  assert.deepEqual(resolved.config.sandbox, {
    memoryBytes: 2147483648,
    cpus: 2.5,
    pidsLimit: 1024,
    tmpBytes: 134217728,
    workspaceBytes: 1073741824,
    maxStdoutBufferBytes: 134217728,
  });
  assert.notEqual(resolved.digest, baseline.digest);

  // Explicit defaults produce the same digest as omitting sandbox.
  const explicitDefaults = parseGromConfig(`version: 1
sandbox:
  memoryBytes: ${512 * 1024 * 1024}
  cpus: 1
  pidsLimit: 512
  tmpBytes: ${64 * 1024 * 1024}
  workspaceBytes: ${320 * 1024 * 1024}
  maxStdoutBufferBytes: ${64 * 1024 * 1024}
`);
  assert.equal(resolveGromConfig(explicitDefaults, undefined).digest, baseline.digest);
});

test("repository cannot override or widen instance sandbox resources and cgroup sum is checked", () => {
  const instance = parseGromConfig("version: 1\n");
  for (const repoYaml of [
    "version: 1\nsandbox:\n  memoryBytes: 1073741824\n",
    "version: 1\nsandbox:\n  cpus: 4\n",
    "version: 1\nsandbox:\n  pidsLimit: 1024\n",
    "version: 1\nsandbox:\n  tmpBytes: 134217728\n",
    "version: 1\nsandbox:\n  workspaceBytes: 536870912\n",
    "version: 1\nsandbox:\n  maxStdoutBufferBytes: 134217728\n",
  ]) {
    assert.throws(
      () => resolveGromConfig(instance, parseGromConfig(repoYaml)),
      GromConfigError,
      repoYaml,
    );
  }

  const invalidCgroup = parseGromConfig(`version: 1
sandbox:
  memoryBytes: 536870912
  tmpBytes: 134217728
  workspaceBytes: 402653184
`);
  assert.throws(() => resolveGromConfig(invalidCgroup, undefined), GromConfigError);
});
