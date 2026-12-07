export type ClaudeAuthMode = "subscription" | "gateway" | "api_key";

const claudeAuthModes: readonly ClaudeAuthMode[] = Object.freeze([
  "subscription",
  "gateway",
  "api_key",
]);

// The probe receives the expected mode from the coordinator: inferring it from whatever variables
// reached the container would let one credential pass as another.
export function parseClaudeAuthMode(value: string | undefined): ClaudeAuthMode | undefined {
  return claudeAuthModes.find((mode) => mode === value);
}

// Each credential reports a distinct status: the subscription names its type, the gateway only a
// token, and a direct key names the variable it was read from.
export function claudeAuthenticated(
  exitStatus: number | null,
  status: Record<string, unknown>,
  mode: ClaudeAuthMode,
): boolean {
  if (exitStatus !== 0 || status.loggedIn !== true || status.apiProvider !== "firstParty") {
    return false;
  }
  if (mode === "gateway") return status.authMethod === "oauth_token";
  if (mode === "api_key") {
    return status.authMethod === "api_key" && status.apiKeySource === "ANTHROPIC_API_KEY";
  }
  return (
    status.authMethod === "claude.ai" &&
    typeof status.subscriptionType === "string" &&
    status.subscriptionType.length > 0
  );
}

const headerNameToken = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/u;

export function isValidAnthropicBaseUrl(raw: string | undefined): boolean {
  const trimmed = (raw ?? "").trim();
  if (!/^https?:\/\/[^/\\]/iu.test(trimmed) || trimmed.includes("?") || trimmed.includes("#")) {
    return false;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.username.length > 0 || parsed.password.length > 0) return false;
    return (
      parsed.protocol === "https:" ||
      (parsed.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname))
    );
  } catch {
    return false;
  }
}

// The gateway variable carries one `Name: Value` header per line. Values are credentials, so a
// malformed line is reported without echoing it.
export function parseAnthropicCustomHeaders(raw: string | undefined): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const line of (raw ?? "").split(/\r?\n/u)) {
    if (line.trim().length === 0) continue;
    const separator = line.indexOf(":");
    const name = separator < 0 ? "" : line.slice(0, separator).trim();
    if (!headerNameToken.test(name)) {
      throw new Error(
        "ANTHROPIC_CUSTOM_HEADERS must hold one valid `Name: Value` HTTP header per line",
      );
    }
    const value = line.slice(separator + 1).trim();
    const lower = name.toLowerCase();
    if ((lower === "authorization" || lower === "x-api-key") && value.length === 0) {
      throw new Error("ANTHROPIC_CUSTOM_HEADERS authentication headers must be non-empty");
    }
    try {
      new Headers([[name, value]]);
    } catch {
      throw new Error("ANTHROPIC_CUSTOM_HEADERS contains an invalid HTTP header name or value");
    }
    headers[name] = value;
  }
  return headers;
}

// The Messages client authenticates a gateway request only through these two headers.
export function hasMessagesGatewayAuthHeader(raw: string | undefined): boolean {
  let headers: Record<string, string>;
  try {
    headers = parseAnthropicCustomHeaders(raw);
  } catch {
    return false;
  }
  return Object.entries(headers).some(
    ([name, value]) =>
      (name.toLowerCase() === "x-api-key" || name.toLowerCase() === "authorization") &&
      value.length > 0,
  );
}

export function claudeMessagesGatewayReady(environment: NodeJS.ProcessEnv): boolean {
  if (!isValidAnthropicBaseUrl(environment.ANTHROPIC_BASE_URL)) return false;
  try {
    parseAnthropicCustomHeaders(environment.ANTHROPIC_CUSTOM_HEADERS);
  } catch {
    return false;
  }
  return (
    (environment.ANTHROPIC_AUTH_TOKEN ?? "").trim().length > 0 ||
    hasMessagesGatewayAuthHeader(environment.ANTHROPIC_CUSTOM_HEADERS)
  );
}
