import assert from "node:assert/strict";
import test from "node:test";
import {
  type ClaudeAuthMode,
  claudeAuthenticated,
  claudeMessagesGatewayReady,
  hasMessagesGatewayAuthHeader,
  parseAnthropicCustomHeaders,
  parseClaudeAuthMode,
} from "./claude-auth-status.js";

const statuses: Readonly<Record<ClaudeAuthMode, Record<string, unknown>>> = {
  subscription: {
    loggedIn: true,
    authMethod: "claude.ai",
    apiProvider: "firstParty",
    subscriptionType: "max",
  },
  gateway: { loggedIn: true, authMethod: "oauth_token", apiProvider: "firstParty" },
  api_key: {
    loggedIn: true,
    authMethod: "api_key",
    apiProvider: "firstParty",
    apiKeySource: "ANTHROPIC_API_KEY",
  },
};

const modes = Object.keys(statuses) as ClaudeAuthMode[];

test("subscription credentials require a nonempty subscription type", () => {
  assert.equal(claudeAuthenticated(0, statuses.subscription, "subscription"), true);
  assert.equal(
    claudeAuthenticated(0, { ...statuses.subscription, subscriptionType: "" }, "subscription"),
    false,
  );
  assert.equal(claudeAuthenticated(1, statuses.subscription, "subscription"), false);
});

test("gateway authentication accepts a first-party token without a subscription type", () => {
  assert.equal(claudeAuthenticated(0, statuses.gateway, "gateway"), true);
  assert.equal(
    claudeAuthenticated(0, { ...statuses.gateway, apiProvider: "bedrock" }, "gateway"),
    false,
  );
  assert.equal(claudeAuthenticated(0, { ...statuses.gateway, loggedIn: false }, "gateway"), false);
});

test("API-key authentication accepts only a first-party key read from ANTHROPIC_API_KEY", () => {
  assert.equal(claudeAuthenticated(0, statuses.api_key, "api_key"), true);
  assert.equal(claudeAuthenticated(1, statuses.api_key, "api_key"), false);
  assert.equal(
    claudeAuthenticated(0, { ...statuses.api_key, apiKeySource: "apiKeyHelper" }, "api_key"),
    false,
  );
  assert.equal(
    claudeAuthenticated(0, { ...statuses.api_key, apiKeySource: undefined }, "api_key"),
    false,
  );
  assert.equal(
    claudeAuthenticated(0, { ...statuses.api_key, apiProvider: "vertex" }, "api_key"),
    false,
  );
  assert.equal(claudeAuthenticated(0, { ...statuses.api_key, loggedIn: false }, "api_key"), false);
});

test("each authentication mode rejects the status of every other mode", () => {
  for (const expected of modes) {
    for (const reported of modes) {
      assert.equal(
        claudeAuthenticated(0, statuses[reported], expected),
        expected === reported,
        `${expected} accepting ${reported}`,
      );
    }
  }
});

test("the probe accepts only the three named modes", () => {
  for (const mode of modes) assert.equal(parseClaudeAuthMode(mode), mode);
  for (const value of [undefined, "", "API_KEY", "oauth", "subscription "]) {
    assert.equal(parseClaudeAuthMode(value), undefined);
  }
});

test("custom headers parse one trimmed `Name: Value` header per line", () => {
  assert.deepEqual(parseAnthropicCustomHeaders(undefined), {});
  assert.deepEqual(parseAnthropicCustomHeaders(""), {});
  assert.deepEqual(parseAnthropicCustomHeaders("\n  \r\n\t\n"), {});
  assert.deepEqual(
    parseAnthropicCustomHeaders(
      "  X-Api-Key :  placeholder-key  \r\n\r\nX-Route: https://a.example:8443/x",
    ),
    { "X-Api-Key": "placeholder-key", "X-Route": "https://a.example:8443/x" },
  );
  assert.deepEqual(parseAnthropicCustomHeaders("X-Empty:"), { "X-Empty": "" });
});

test("a malformed custom header line throws without echoing the line", () => {
  for (const raw of [
    "X-Api-Key placeholder-secret-value",
    "X-Team: reviewers\nplaceholder-secret-value",
    ": placeholder-secret-value",
    "Authorization:",
    "x-api-key:   ",
    "Bad Header: placeholder-secret-value",
    "X-Team: placeholder\u0000secret-value",
  ]) {
    assert.throws(
      () => parseAnthropicCustomHeaders(raw),
      (error: unknown) =>
        error instanceof Error && !error.message.includes("placeholder-secret-value"),
    );
  }
});

test("only a nonempty x-api-key or authorization header authenticates a gateway", () => {
  assert.equal(hasMessagesGatewayAuthHeader("x-api-key: placeholder-key"), true);
  assert.equal(hasMessagesGatewayAuthHeader("X-Api-Key: placeholder-key"), true);
  assert.equal(hasMessagesGatewayAuthHeader("AUTHORIZATION: Bearer placeholder"), true);
  assert.equal(hasMessagesGatewayAuthHeader("X-Team: reviewers\nAuthorization: Bearer p"), true);
  assert.equal(hasMessagesGatewayAuthHeader("x-api-key:   "), false);
  assert.equal(hasMessagesGatewayAuthHeader("Authorization:"), false);
  assert.equal(hasMessagesGatewayAuthHeader("X-Team: reviewers"), false);
  assert.equal(hasMessagesGatewayAuthHeader("X-Api-Key-Extra: placeholder"), false);
  assert.equal(hasMessagesGatewayAuthHeader(undefined), false);
  assert.equal(hasMessagesGatewayAuthHeader(""), false);
});

test("a malformed header list never authenticates and never throws", () => {
  assert.doesNotThrow(() => hasMessagesGatewayAuthHeader("x-api-key: placeholder\nbroken"));
  assert.equal(hasMessagesGatewayAuthHeader("x-api-key: placeholder\nbroken"), false);
});

test("the Messages gateway needs a base URL and a token or an authentication header", () => {
  const baseURL = "https://gateway.example.test";
  assert.equal(
    claudeMessagesGatewayReady({ ANTHROPIC_BASE_URL: baseURL, ANTHROPIC_AUTH_TOKEN: "p" }),
    true,
  );
  assert.equal(
    claudeMessagesGatewayReady({
      ANTHROPIC_BASE_URL: baseURL,
      ANTHROPIC_CUSTOM_HEADERS: "x-api-key: placeholder-key",
    }),
    true,
  );
  assert.equal(
    claudeMessagesGatewayReady({
      ANTHROPIC_BASE_URL: baseURL,
      ANTHROPIC_AUTH_TOKEN: "p",
      ANTHROPIC_CUSTOM_HEADERS: "Authorization:",
    }),
    false,
  );
  assert.equal(
    claudeMessagesGatewayReady({
      ANTHROPIC_BASE_URL: baseURL,
      ANTHROPIC_AUTH_TOKEN: "p",
      ANTHROPIC_CUSTOM_HEADERS: "malformed line",
    }),
    false,
  );
  assert.equal(
    claudeMessagesGatewayReady({
      ANTHROPIC_BASE_URL: baseURL,
      ANTHROPIC_CUSTOM_HEADERS: "X-Team: reviewers",
    }),
    false,
  );
  assert.equal(
    claudeMessagesGatewayReady({ ANTHROPIC_BASE_URL: baseURL, ANTHROPIC_AUTH_TOKEN: "  " }),
    false,
  );
  assert.equal(claudeMessagesGatewayReady({ ANTHROPIC_BASE_URL: baseURL }), false);
});

test("a missing, blank, or non-HTTP base URL is never a ready Messages gateway", () => {
  for (const ANTHROPIC_BASE_URL of [
    undefined,
    "",
    "   ",
    "gateway.example.test",
    "ftp://gateway.example.test",
    "https://",
    "https://gateway.example.test/proxy?tenant=example",
    "https://gateway.example.test/#fragment",
    "https://gateway.example.test?",
    "https://gateway.example.test#",
    "https://user:pass@gateway.example.test",
  ]) {
    assert.equal(
      claudeMessagesGatewayReady({
        ...(ANTHROPIC_BASE_URL === undefined ? {} : { ANTHROPIC_BASE_URL }),
        ANTHROPIC_AUTH_TOKEN: "placeholder-token",
        ANTHROPIC_CUSTOM_HEADERS: "x-api-key: placeholder-key",
      }),
      false,
    );
  }
  assert.equal(
    claudeMessagesGatewayReady({
      ANTHROPIC_BASE_URL: "https://gateway.example.test",
      ANTHROPIC_AUTH_TOKEN: "placeholder-token",
      ANTHROPIC_CUSTOM_HEADERS: "Bad Header: placeholder-secret",
    }),
    false,
  );
});

test("a Claude Code OAuth token alone never authenticates the Messages gateway", () => {
  assert.equal(
    claudeMessagesGatewayReady({
      ANTHROPIC_BASE_URL: "https://gateway.example.test",
      CLAUDE_CODE_OAUTH_TOKEN: "placeholder-oauth-token",
    }),
    false,
  );
});
