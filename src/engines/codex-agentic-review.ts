import { rmSync } from "node:fs";
import {
  type AnalysisContainerResources,
  type AnalysisContainerResult,
  type AnalysisContainerSessionRequest,
  openAnalysisContainerSession,
} from "../analysis-container.js";
import type {
  RepositoryToolBroker,
  RepositoryToolBrokerOptions,
} from "../repository-tool-broker.js";
import { repositoryDynamicTools } from "../repository-tool-broker.js";
import { createAnalysisSnapshotDirectory } from "../runtime-paths.js";
import { GROM_VERSION } from "../version.js";
import {
  type AgenticReviewResult,
  type AgenticTurnDriver,
  type AgenticTurnResult,
  leadReviewInstructions,
  measuredAgenticUsage,
  runAgenticReview,
} from "./agentic-review-runner.js";
import {
  CodexAppServerProtocolError,
  type CodexAppServerTurnResult,
  runCodexAppServerTurn,
} from "./codex-app-server-client.js";
import { CodexAppServerContainerTransport } from "./codex-app-server-container-transport.js";
import {
  type EngineEffort,
  type AgenticToolEventV1,
  digestJson,
  EngineExecutionError,
  type JsonValue,
  type LocalReviewArtifact,
  localArtifactMaxBytes,
} from "./contract.js";
import type { EngineRequest } from "./contract.js";

export type CodexAgenticReviewResult = AgenticReviewResult;

export type CodexCredentialMode = "subscription" | "api_key";

interface CodexAgenticReviewOptions {
  readonly providerImage: string;
  readonly computeImage?: string;
  readonly codexHomePath?: string;
  readonly credential?: CodexCredentialMode;
  readonly model: string;
  readonly effort: EngineEffort;
  // Controller secrets only: provider keys enter the control plane through the environment
  // allowlist, and the container layer refuses an allowed variable whose value is forbidden.
  readonly forbiddenCredentialValues: readonly string[];
  // Every secret the coordinator knows, guarding the offline compute containers and tool input.
  readonly computeForbiddenCredentialValues?: readonly string[];
  readonly outputSchema: JsonValue;
  readonly sandboxResources?: AnalysisContainerResources;
  readonly localOwnerPid?: number;
  readonly operatorArtifacts?: readonly LocalReviewArtifact[];
  readonly profileLockOwner?: string;
  readonly turnDriver?: AgenticTurnDriver;
  readonly openSession?: typeof openAnalysisContainerSession;
  readonly brokerFactory?: (options: RepositoryToolBrokerOptions) => RepositoryToolBroker;
  readonly now?: () => number;
  readonly onToolEvent?: (event: AgenticToolEventV1) => Promise<void>;
}

// Cap for a SINGLE JSONL line of an app-server session: the envelope event exceeds the artifact
// budget, and a 4x cap with a 4 MiB floor prevents truncating the final output of a large review.
export function sessionOutputLimit(maxOutputBytes: number): number {
  return Math.max(4 * 1024 * 1024, maxOutputBytes * 4);
}

const apiKeyCodexHome = "/tmp/codex-home";

export const codexApiKeyEnvironmentNames = Object.freeze([
  "OPENAI_API_KEY",
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "https_proxy",
  "http_proxy",
  "NODE_USE_ENV_PROXY",
] as const);

// A failed bootstrap prelude writes this marker to stderr and exits with this code before
// `exec codex app-server`. The exit code alone is not proof: an app-server that died after `exec`
// may return the same code after inference started, so only both together prove zero usage.
export const codexApiKeyBootstrapExitCode = 78;
export const codexApiKeyBootstrapFailureMarker = "grom:codex-api-key-bootstrap-failed";

// Pinning the file store keeps the login inside the tmpfs CODEX_HOME, which the provider
// filesystem policy below denies to the model.
const fileCredentialStore = 'cli_auth_credentials_store="file"';

function codexAppServerCommand(
  credential: CodexCredentialMode,
  codexHome: string,
): readonly string[] {
  return [
    "codex",
    "app-server",
    "--stdio",
    "--strict-config",
    "--config",
    'model_reasoning_summary="none"',
    "--config",
    'approval_policy="never"',
    // The model's only shell is the offline compute broker's repo_shell, never the provider's own.
    ...(credential === "api_key"
      ? ["--config", fileCredentialStore, "--config", "features.shell_tool=false"]
      : []),
    "--config",
    'default_permissions="grom-provider-control-plane"',
    "--config",
    `permissions.grom-provider-control-plane.filesystem={":minimal"="read","${codexHome}"="deny"}`,
    "--config",
    "permissions.grom-provider-control-plane.network.enabled=false",
    "--config",
    "agents.enabled=false",
    // The control-plane workspace is an empty directory and GROM supplies the base instructions
    // itself. With project-doc discovery left on, thread start reads AGENTS.md through Codex's
    // filesystem sandbox helper, which needs user namespaces that Docker's default seccomp profile
    // denies to this unprivileged container, so the thread never starts.
    "--config",
    "project_doc_max_bytes=0",
  ];
}

function shellWord(value: string): string {
  return /^[A-Za-z0-9_./=:-]+$/u.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;
}

// The key is read from the environment inside the container, never from argv or stdin, and is
// removed from the shell environment before the app-server that runs the model starts.
export function codexApiKeyBootstrapCommand(): readonly string[] {
  const prelude = [
    `mkdir -p ${apiKeyCodexHome}`,
    `chmod 700 ${apiKeyCodexHome}`,
    `export CODEX_HOME=${apiKeyCodexHome}`,
    `printenv OPENAI_API_KEY | codex --config ${shellWord(fileCredentialStore)} login --with-api-key >/dev/null`,
    "unset OPENAI_API_KEY",
  ].join(" && ");
  const appServer = codexAppServerCommand("api_key", apiKeyCodexHome).map(shellWord).join(" ");
  return [
    "sh",
    "-c",
    `{ ${prelude}; } || { printf '%s\\n' '${codexApiKeyBootstrapFailureMarker}' >&2; ` +
      `exit ${String(codexApiKeyBootstrapExitCode)}; }; exec ${appServer}`,
  ];
}

function containerDiagnostic(completion: AnalysisContainerResult): string {
  return (
    `container_outcome=${completion.outcome}; exit_code=${String(completion.exitCode)}; ` +
    `${completion.oomKilled === true ? "oom_killed=true; " : ""}` +
    `stderr_bytes=${String(Buffer.byteLength(completion.stderr))}; ` +
    `stderr_digest=${digestJson(completion.stderr)}`
  );
}

type ControlPlaneSession = {
  readonly command: readonly string[];
  readonly allowedEnvironmentNames: readonly string[];
  readonly providerControlPlane: NonNullable<
    AnalysisContainerSessionRequest["providerControlPlane"]
  >;
};

function controlPlaneSession(
  credential: CodexCredentialMode,
  codexHomePath: string | undefined,
): ControlPlaneSession {
  if (credential === "api_key") {
    return {
      command: codexApiKeyBootstrapCommand(),
      allowedEnvironmentNames: codexApiKeyEnvironmentNames,
      providerControlPlane: { kind: "codex_api_key" },
    };
  }
  if (codexHomePath === undefined) {
    throw new Error("Codex subscription mode requires a credential directory");
  }
  return {
    command: codexAppServerCommand("subscription", "/codex-home"),
    allowedEnvironmentNames: [],
    providerControlPlane: { kind: "codex", credentialDirectory: codexHomePath },
  };
}

export class CodexTurnDriver implements AgenticTurnDriver {
  readonly cacheSemantics = "codex" as const;
  readonly #options: CodexAgenticReviewOptions;
  // Resolved once: the session choice and the bootstrap-failure classification must agree, or an
  // omitted credential would start an API-key session whose zero-usage failure goes unrecognized.
  readonly #credential: CodexCredentialMode;
  readonly #session: ControlPlaneSession;
  readonly #openSession: typeof openAnalysisContainerSession;
  readonly #now: () => number;

  constructor(options: CodexAgenticReviewOptions) {
    this.#options = options;
    this.#credential = options.credential ?? "api_key";
    this.#session = controlPlaneSession(this.#credential, options.codexHomePath);
    this.#openSession = options.openSession ?? openAnalysisContainerSession;
    this.#now = options.now ?? Date.now;
  }

  async runTurn(input: Parameters<AgenticTurnDriver["runTurn"]>[0]): Promise<AgenticTurnResult> {
    const providerSnapshot = createAnalysisSnapshotDirectory("grom-provider-control-");
    try {
      const hasArtifacts = input.tools.some(({ name }) => name === "artifact_view");
      const sessionRequest: AnalysisContainerSessionRequest = {
        image: this.#options.providerImage,
        snapshotPath: providerSnapshot,
        command: this.#session.command,
        environmentSource: process.env,
        allowedEnvironmentNames: this.#session.allowedEnvironmentNames,
        forbiddenCredentialValues: this.#options.forbiddenCredentialValues,
        timeoutMs: input.budgets.deadlineAtMs - this.#now(),
        // item/completed can echo the image in one JSONL frame.
        maxOutputBytes: Math.max(
          sessionOutputLimit(input.budgets.maxOutputBytes),
          hasArtifacts ? 4 * Math.ceil(localArtifactMaxBytes / 3) + 1024 * 1024 : 0,
        ),
        ...(hasArtifacts ? { disableContainerLogging: true } : {}),
        maxInputBytes: Math.max(16 * 1024 * 1024, Buffer.byteLength(input.prompt) + 1024 * 1024),
        ...(this.#options.sandboxResources === undefined
          ? {}
          : { resources: this.#options.sandboxResources }),
        ...(this.#options.localOwnerPid === undefined
          ? {}
          : { localOwnerPid: this.#options.localOwnerPid }),
        ...(this.#options.profileLockOwner === undefined
          ? {}
          : { profileLockOwner: this.#options.profileLockOwner }),
        signal: input.signal,
        providerControlPlane: this.#session.providerControlPlane,
      };
      const session = this.#openSession(sessionRequest);
      const transport = new CodexAppServerContainerTransport(session);
      let turn: CodexAppServerTurnResult | undefined;
      let turnFailure: unknown;
      try {
        turn = await runCodexAppServerTurn({
          transport,
          model: this.#options.model,
          cwd: "/workspace",
          baseInstructions: input.baseInstructions,
          prompt: input.prompt,
          outputSchema: input.outputSchema,
          tools: input.tools,
          ...(input.disableHostedWeb === true ? { disableHostedWeb: true } : {}),
          effort: this.#options.effort,
          signal: input.signal,
          executeTool: input.executeTool,
          observeHostedWeb: input.observeHostedWeb,
          now: this.#now,
          ...(input.onToolResult === undefined ? {} : { onToolResult: input.onToolResult }),
        });
      } catch (error) {
        turnFailure = error;
      } finally {
        transport.stop();
      }
      const completion = await session.completion;
      if (turnFailure !== undefined) {
        const reason = turnFailure instanceof Error ? turnFailure.message : "unknown turn failure";
        const usage = turnFailure instanceof CodexAppServerProtocolError ? turnFailure.usage : null;
        // A failed bootstrap ends before the app-server exists, which proves inference never
        // started: the confirmed zero usage is what lets routing hand the run to another provider.
        if (
          this.#credential === "api_key" &&
          completion.exitCode === codexApiKeyBootstrapExitCode &&
          completion.stderr.includes(codexApiKeyBootstrapFailureMarker) &&
          usage === null &&
          !input.signal.aborted
        ) {
          throw new EngineExecutionError(
            "Codex API key bootstrap failed",
            "provider_unavailable",
            null,
            `${reason}; ${containerDiagnostic(completion)}`,
            measuredAgenticUsage(
              {
                inputTokens: 0,
                cachedInputTokens: 0,
                cacheWriteInputTokens: 0,
                outputTokens: 0,
                reasoningTokens: 0,
              },
              0,
              "codex",
            ),
          );
        }
        if (turnFailure instanceof CodexAppServerProtocolError) {
          throw new EngineExecutionError(
            "Codex app-server turn failed",
            input.signal.aborted ? "cancelled" : turnFailure.failureCode,
            null,
            `${reason}; ${containerDiagnostic(completion)}`,
            usage === null ? null : measuredAgenticUsage(usage, turnFailure.toolCalls, "codex"),
          );
        }
        throw new Error(
          `Codex app-server turn failed: ${reason}; ${containerDiagnostic(completion)}`,
        );
      }
      if (completion.outcome !== "completed") {
        throw new Error(
          `Codex app-server container ended as ${completion.outcome}; ${containerDiagnostic(completion)}`,
        );
      }
      if (turn === undefined) throw new Error("Codex app-server returned no turn");
      return turn;
    } finally {
      rmSync(providerSnapshot, { recursive: true, force: true });
    }
  }
}

function jsonRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export async function observeCodexApiKeyAuth(options: {
  readonly image: string;
  readonly snapshotPath: string;
  readonly forbiddenCredentialValues: readonly string[];
  readonly openSession?: typeof openAnalysisContainerSession;
}): Promise<{ readonly authenticated: true }> {
  const openSession = options.openSession ?? openAnalysisContainerSession;
  const session = openSession({
    image: options.image,
    snapshotPath: options.snapshotPath,
    ...controlPlaneSession("api_key", undefined),
    environmentSource: process.env,
    forbiddenCredentialValues: options.forbiddenCredentialValues,
    timeoutMs: 20_000,
    maxOutputBytes: 1024 * 1024,
    maxInputBytes: 64 * 1024,
  });
  const transport = new CodexAppServerContainerTransport(session);
  let failure = "app-server stream ended before account/read";
  let authenticated = false;
  try {
    transport.send({
      id: 1,
      method: "initialize",
      params: {
        clientInfo: { name: "grom", title: "GROM", version: GROM_VERSION },
        capabilities: { experimentalApi: true },
      },
    });
    for await (const raw of transport.messages) {
      const message = jsonRecord(raw);
      if (message?.id === 1) {
        if (message.error !== undefined) {
          failure = "app-server initialize failed";
          break;
        }
        transport.send({ method: "initialized" });
        transport.send({ id: 2, method: "account/read", params: { refreshToken: false } });
        continue;
      }
      if (message?.id !== 2) continue;
      const accountType = jsonRecord(jsonRecord(message.result)?.account)?.type;
      if (message.error !== undefined) failure = "app-server account/read failed";
      else if (accountType === "apiKey") authenticated = true;
      else failure = "app-server account is not an API key account";
      break;
    }
  } catch {
    failure = "app-server transport failed";
  } finally {
    transport.stop();
  }
  let completion: AnalysisContainerResult;
  try {
    completion = await session.completion;
  } catch {
    throw new EngineExecutionError(
      "Codex API key authentication probe failed",
      "provider_unavailable",
      null,
      "analysis container session did not settle",
    );
  }
  if (!authenticated || completion.outcome !== "completed") {
    throw new EngineExecutionError(
      "Codex API key authentication probe failed",
      "provider_unavailable",
      null,
      `${authenticated ? "container did not complete" : failure}; ${containerDiagnostic(completion)}`,
    );
  }
  return { authenticated: true };
}

export class CodexAgenticReviewRunner {
  readonly #options: CodexAgenticReviewOptions;

  constructor(options: CodexAgenticReviewOptions) {
    this.#options = options;
  }

  async run(
    request: EngineRequest,
    prompt: string,
    signal: AbortSignal,
    turnOptions: {
      readonly baseInstructions?: string;
      readonly outputSchema?: JsonValue;
    } = {},
  ): Promise<CodexAgenticReviewResult> {
    return await runAgenticReview({
      request,
      prompt,
      signal,
      driver: this.#options.turnDriver ?? new CodexTurnDriver(this.#options),
      tools: repositoryDynamicTools,
      ...(this.#options.operatorArtifacts === undefined
        ? {}
        : { operatorArtifacts: this.#options.operatorArtifacts }),
      baseInstructions: turnOptions.baseInstructions ?? leadReviewInstructions,
      outputSchema: turnOptions.outputSchema ?? this.#options.outputSchema,
      computeImage: this.#options.computeImage ?? this.#options.providerImage,
      forbiddenCredentialValues:
        this.#options.computeForbiddenCredentialValues ?? this.#options.forbiddenCredentialValues,
      ...(this.#options.sandboxResources === undefined
        ? {}
        : { sandboxResources: this.#options.sandboxResources }),
      ...(this.#options.localOwnerPid === undefined
        ? {}
        : { localOwnerPid: this.#options.localOwnerPid }),
      ...(this.#options.brokerFactory === undefined
        ? {}
        : { brokerFactory: this.#options.brokerFactory }),
      ...(this.#options.now === undefined ? {} : { now: this.#options.now }),
      ...(this.#options.onToolEvent === undefined
        ? {}
        : { onToolEvent: this.#options.onToolEvent }),
    });
  }
}
