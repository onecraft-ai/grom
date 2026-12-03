import { claudeMessagesGatewayReady, parseClaudeAuthMode } from "./claude-auth-status.js";

// The probe checks local configuration only: a network call would spend the operator's quota and
// could not tell a rejected credential from an unreachable provider.
const mode = parseClaudeAuthMode(process.argv[2]);
if (mode !== "api_key" && mode !== "gateway") {
  process.stdout.write(JSON.stringify({ authenticated: false }));
  process.exitCode = 2;
} else {
  const authenticated =
    mode === "api_key"
      ? (process.env.ANTHROPIC_API_KEY ?? "").trim().length > 0
      : claudeMessagesGatewayReady(process.env);
  process.stdout.write(JSON.stringify({ authenticated }));
  if (!authenticated) process.exitCode = 1;
}
