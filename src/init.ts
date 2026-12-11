import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { GROM_VERSION } from "./version.js";

const instanceConfig = `version: 1

engine:
  # Optional routing and fallback (defaults shown):
  # routing:
  #   mode: fixed # fixed | weighted
  #   provider: codex # codex | claude
  #   weights: { codex: 100, claude: 0 }
  # fallback:
  #   enabled: false
  #   provider: claude
  providers:
    codex:
      enabled: true
      credential: api_key # api_key | subscription
      # models:
      #   triage: gpt-6.2-sol
      #   specification: gpt-6.2-sol
      #   review: gpt-6.2-sol
      # effort: { triage: high, specification: high, review: high }
    claude:
      enabled: false
      credential: api_key # api_key | subscription | gateway
      # agent_sdk (default): locally built grom-claude image; api_key | subscription | gateway
      # messages_api: published ghcr.io/onecraft-ai/grom-claude-messages image; api_key | gateway
      runtime: agent_sdk
      # models:
      #   triage: claude-opus-5-5
      #   specification: claude-opus-5-5
      #   review: claude-opus-5-5
      # effort: { triage: high, specification: high, review: high }

output:
  language: en
  visualStyle: expressive
  acknowledgementReaction: eyes

review:
  publicationMode: shadow
  sections:
    status: true
    context: true
    delta: true
  conversation:
    includeIssueComments: true
    includeReviewSummaries: true
    includeReviewThreads: true
    includeLinkedIssueComments: true
  feedback:
    includePriorThreads: true
  budgets:
    timeoutMs: 1800000
    maxWeightedTokens: 1000000
    maxOutputBytes: 262144

admission:
  debounceMs: 30000
  reviewDebounceMs: 30000
  triageDebounceMs: 15000
  maxDebounceMs: 120000
  manualSettleMs: 2000
  reviewTitleEdits: false
  maxConcurrentRuns: 2
  maxConcurrentRunsPerRepository: 2
  maxModelAttempts: 1
  filters: []

quota:
  unreadable:
    windowMs: 86400000
    maxInvocationsPerRepository: 12
    maxInvocationsPerInstance: 12

triage:
  budgets:
    deep:
      timeoutMs: 1800000
      maxWeightedTokens: 512000
      maxOutputBytes: 131072

# Merge queue defaults. Each registered repository must also opt in through
# its exact-base .grom/grom.yaml.
# queue:
#   enabled: false
#   mode: shadow
#   optIn:
#     commands: true
#     label: queue
#   batch:
#     minSize: 1
#     maxSize: 3
#     minWaitSeconds: 0
#   lanes:
#     depth: 2
#     barrierGlobs: []
#   checkRun:
#     enabled: false
#   speculation:
#     confirmFailedSingleton: false
#   workflowChanges: block # isolated needs the App's optional workflows: write
`;

function environmentExample(hostStatePath: string): string {
  return `# Provider API keys for credential: api_key. Never commit them; keep this file mode 0600.
# OpenAI API key used by the Codex provider (engine.providers.codex.credential: api_key)
OPENAI_API_KEY=
# Anthropic API key used by the Claude provider once engine.providers.claude.enabled is true
# ANTHROPIC_API_KEY=
GROM_HOST_STATE_PATH=${hostStatePath}
GROM_DATABASE_PATH=${hostStatePath}/grom.sqlite
GROM_CONFIG_PATH=/etc/grom/grom.yaml
GROM_LISTEN_ADDRESS=0.0.0.0:8787
GROM_GITHUB_APP_ID=
GROM_GITHUB_APP_PRIVATE_KEY_PATH=/run/secrets/github-app.pem
GROM_GITHUB_WEBHOOK_SECRET_PATH=/run/secrets/github-webhook-secret
GROM_GITHUB_REPOSITORIES_PATH=/etc/grom/repositories.json
# Codex provider image: copy the pinned ghcr.io/onecraft-ai/grom-codex@sha256:<digest> reference
# from the GitHub Release notes and docker pull it first. Provider containers start with
# --pull never, so the image must already be present locally.
GROM_CODEX_IMAGE=
# Optional: required only when engine.providers.claude.enabled is true. The image must match
# engine.providers.claude.runtime. The agent_sdk image is never published; build it locally with
# GROM_CLAUDE_CONTEXT set (see compose.claude.yaml):
#   docker compose -f compose.claude.yaml --profile claude build claude-image
# then use the sha256:... ID printed by
#   docker image inspect --format '{{.Id}}' grom-claude:${GROM_VERSION}
# For runtime: messages_api, copy the pinned
# ghcr.io/onecraft-ai/grom-claude-messages@sha256:<digest> reference from the GitHub Release notes
# and docker pull it first.
# GROM_CLAUDE_IMAGE=
# Needed only for credential: subscription (a pre-authenticated provider home)
# GROM_CODEX_HOME=${hostStatePath}/codex-home
# GROM_CLAUDE_HOME=${hostStatePath}/claude-home
GROM_INSTANCE_ID=default
# debug | info | warn | error
GROM_LOG_LEVEL=info
GROM_LOG_FILE_ENABLED=true
GROM_LOG_DIRECTORY=${hostStatePath}/logs
GROM_LOG_MAX_FILE_MIB=32
GROM_LOG_MAX_FILES=16
GROM_LOG_MAX_TOTAL_MIB=512
# Coordinator image, required by compose.yaml: paste the pinned
# ghcr.io/onecraft-ai/grom@sha256:<digest> reference from the GitHub Release notes, or the local
# grom:local tag when the image is built from source.
GROM_IMAGE=
GROM_UID=
GROM_GID=
DOCKER_GID=999
`;
}

const repositoryRegistryExample = `{
  "version": 1,
  "repositories": [
    {
      "installationId": "REPLACE",
      "repositoryId": "REPLACE",
      "owner": "octocat",
      "name": "hello-world"
    }
  ]
}
`;

const compose = `services:
  grom:
    image: \${GROM_IMAGE:?set GROM_IMAGE to the digest-pinned ghcr.io/onecraft-ai/grom@sha256:... reference from the GitHub Release}
    restart: unless-stopped
    init: true
    user: "\${GROM_UID:?set GROM_UID}:\${GROM_GID:?set GROM_GID}"
    env_file: .env
    ports:
      - "127.0.0.1:8787:8787"
    volumes:
      - ./config:/etc/grom:ro
      - \${GROM_HOST_STATE_PATH}:\${GROM_HOST_STATE_PATH}
      - ./secrets:/run/secrets:ro
      - /var/run/docker.sock:/var/run/docker.sock
    security_opt:
      - no-new-privileges:true
    group_add:
      - "\${DOCKER_GID:-999}"
    healthcheck:
      test: ["CMD", "node", "-e", "fetch('http://127.0.0.1:8787/healthz').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"]
      interval: 30s
      timeout: 5s
      retries: 3
    logging:
      driver: json-file
      options:
        max-size: "10m"
        max-file: "5"
`;

// Kept out of compose.yaml because Compose interpolates every service of a file regardless of
// profile, so operators without Claude would hit the required GROM_CLAUDE_CONTEXT error.
const composeClaude = `# Local-build-only Claude provider image. grom-claude is never published as a prebuilt image
# because it bundles the proprietary @anthropic-ai/claude-agent-sdk. Set GROM_CLAUDE_CONTEXT to
# the absolute path of a local GROM checkout or to
# https://github.com/onecraft-ai/grom.git#<40-char-sha>, then run:
#   docker compose -f compose.claude.yaml --profile claude build claude-image
services:
  claude-image:
    profiles: ["claude"]
    image: grom-claude:${GROM_VERSION}
    build:
      context: \${GROM_CLAUDE_CONTEXT:?set GROM_CLAUDE_CONTEXT to your local GROM checkout path or https://github.com/onecraft-ai/grom.git#<40-char-sha>}
      dockerfile: docker/claude.Dockerfile
`;

export interface InitOptions {
  /**
   * Absolute path under which `<directory>/data` is visible on the Docker host. Required when init
   * runs inside a container, where `<directory>` is a bind mount whose host path is unknowable.
   */
  readonly hostStatePath?: string;
}

export interface InitResult {
  readonly directory: string;
  readonly created: readonly string[];
  readonly preserved: readonly string[];
}

function writeNew(path: string, content: string, created: string[], preserved: string[]): void {
  try {
    writeFileSync(path, content, { encoding: "utf8", flag: "wx", mode: 0o600 });
    created.push(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    preserved.push(path);
  }
}

const composeReservedCharacters: ReadonlySet<string> = new Set([
  "$",
  ":",
  ",",
  "'",
  '"',
  "\\",
  "#",
]);

function isComposeUnsafe(character: string): boolean {
  const codePoint = character.codePointAt(0) ?? 0;
  return (
    codePoint < 0x20 ||
    codePoint === 0x7f ||
    /\s/u.test(character) ||
    composeReservedCharacters.has(character)
  );
}

// The value lands unquoted in a Compose .env file, where `$` interpolates, quotes and backslashes
// are syntax, and ` #` starts a comment; it is then used in the short `source:target` bind-mount
// form, where `:` and `,` split fields. No escaping survives both, so such paths are refused.
function normalizeHostStatePath(value: string, subject: string): string {
  if (value.length === 0) throw new Error(`${subject} must not be empty`);
  if ([...value].some(isComposeUnsafe)) {
    throw new Error(
      `${subject} must not contain whitespace, control characters, or any of $ : , ' " \\ # ` +
        `because Compose would reinterpret them in .env and in the bind mount, got ${JSON.stringify(value)}`,
    );
  }
  if (!value.startsWith("/")) {
    throw new Error(`${subject} must be an absolute POSIX path starting with /`);
  }
  const normalized = value.replace(/\/{2,}/gu, "/").replace(/\/$/u, "");
  if (normalized.length === 0) {
    throw new Error(`${subject} must not be the filesystem root`);
  }
  return normalized;
}

export function initializeGrom(directory: string, options: InitOptions = {}): InitResult {
  const root = resolve(directory);
  const configDirectory = resolve(root, "config");
  const dataDirectory = resolve(root, "data");
  const secretsDirectory = resolve(root, "secrets");
  // Validated before the first mkdir so a refused path leaves nothing behind.
  const hostStatePath =
    options.hostStatePath === undefined
      ? normalizeHostStatePath(
          dataDirectory,
          "the <directory>/data state path derived from --directory",
        )
      : normalizeHostStatePath(options.hostStatePath, "--host-state-path");
  mkdirSync(configDirectory, { recursive: true, mode: 0o700 });
  mkdirSync(dataDirectory, { recursive: true, mode: 0o700 });
  mkdirSync(resolve(dataDirectory, "codex-home"), { recursive: true, mode: 0o700 });
  mkdirSync(resolve(dataDirectory, "claude-home"), { recursive: true, mode: 0o700 });
  mkdirSync(resolve(dataDirectory, "backups"), { recursive: true, mode: 0o700 });
  mkdirSync(resolve(dataDirectory, "logs"), { recursive: true, mode: 0o700 });
  mkdirSync(secretsDirectory, { recursive: true, mode: 0o700 });
  const created: string[] = [];
  const preserved: string[] = [];
  writeNew(resolve(configDirectory, "grom.yaml"), instanceConfig, created, preserved);
  writeNew(
    resolve(configDirectory, "repositories.json"),
    repositoryRegistryExample,
    created,
    preserved,
  );
  writeNew(resolve(root, ".env.example"), environmentExample(hostStatePath), created, preserved);
  writeNew(resolve(root, "compose.yaml"), compose, created, preserved);
  writeNew(resolve(root, "compose.claude.yaml"), composeClaude, created, preserved);
  return Object.freeze({
    directory: root,
    created: Object.freeze(created),
    preserved: Object.freeze(preserved),
  });
}
