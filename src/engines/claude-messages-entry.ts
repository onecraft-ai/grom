import { Anthropic } from "@anthropic-ai/sdk";
import { parseClaudeAuthMode } from "./claude-auth-status.js";
import {
  claudeMessagesClientOptions,
  serveClaudeMessagesSession,
} from "./claude-messages-runner.js";
import { readUtf8Lines, zeroTurnUsage } from "./claude-tool-bridge.js";

function send(line: string): void {
  process.stdout.write(`${line}\n`);
}

// The coordinator names the credential: inferring it from whatever variables reached the container
// would let one credential pass as another.
const mode = parseClaudeAuthMode(process.argv[2]);
if (mode !== "api_key" && mode !== "gateway") {
  send(
    JSON.stringify({
      type: "terminal",
      outcome: "failed",
      usage: zeroTurnUsage,
      failureCode: "provider_unavailable",
      diagnostic: "the Messages runtime accepts only the api_key or gateway credential",
      stablePrefixChars: 0,
    }),
  );
  process.exitCode = 1;
} else {
  const controller = new AbortController();
  process.once("SIGTERM", () => controller.abort());
  process.once("SIGINT", () => controller.abort());
  // Requests leave through Node's own proxy support (--use-env-proxy / NODE_USE_ENV_PROXY); GROM
  // writes no HTTP code.
  await serveClaudeMessagesSession({
    lines: readUtf8Lines(process.stdin as AsyncIterable<Uint8Array | string>),
    send,
    signal: controller.signal,
    createClient: (timeoutMs) =>
      new Anthropic(claudeMessagesClientOptions({ mode, environment: process.env, timeoutMs })),
  });
}
