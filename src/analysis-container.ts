import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync, realpathSync, type Stats, statSync } from "node:fs";
import { hostname } from "node:os";
import { basename } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { assertNoGitHubCredentialMaterial, createAnalysisEnvironment } from "./analysis-process.js";
import { isProcessAlive } from "./runtime-paths.js";

/** Thrown only before `docker start`, so the provider process is proven never to have consumed anything. */
export class AnalysisContainerNotStartedError extends Error {
  // A pinned image that is absent cannot be fixed by trying again; every other cause might.
  readonly reason: "image_missing" | "create_failed";

  constructor(
    message: string,
    options: { readonly reason?: "image_missing" | "create_failed" } = {},
  ) {
    super(message);
    this.name = "AnalysisContainerNotStartedError";
    this.reason = options.reason ?? "create_failed";
  }
}

const digestPinnedImage = /^(?:[a-z0-9][a-z0-9./:_-]*@)?sha256:[a-f0-9]{64}$/;
const containerId = /^[a-f0-9]{64}$/;
const macOsDockerExecutablePath = "/usr/local/bin/docker";
const linuxDockerExecutablePaths = ["/usr/local/bin/docker", "/usr/bin/docker"] as const;
const macOsOrbStackPrefix = "/Applications/OrbStack.app/Contents/MacOS/xbin/";
const orbStackTeamRequirement =
  '=anchor apple generic and certificate leaf[subject.OU] = "HUAQ24HBR6"';
const ownerLabel = "dev.grom.analysis.owner";
const profileOwnerLabel = "dev.grom.analysis.profile_owner";
const kindLabel = "dev.grom.analysis.kind";
const pidLabel = "dev.grom.analysis.pid";
const hostLabel = "dev.grom.analysis.host";

// Pages of both tmpfs mounts are charged to the same cgroup as the process, so the workspace only
// gets the remainder: otherwise the container is OOM-killed before tmpfs reports ENOSPC.
export const analysisContainerMemoryBytes = 512 * 1024 * 1024;
export const analysisContainerCpus = 1;
export const analysisContainerPidsLimit = 512;
export const analysisContainerTmpBytes = 64 * 1024 * 1024;
export const analysisContainerProcessFloorBytes = 128 * 1024 * 1024;
export const maxAnalysisWorkspaceBytes =
  analysisContainerMemoryBytes - analysisContainerTmpBytes - analysisContainerProcessFloorBytes;
export const analysisContainerMaxStdoutBufferBytes = 64 * 1024 * 1024;

export interface AnalysisContainerResources {
  readonly memoryBytes: number;
  readonly cpus: number;
  readonly pidsLimit: number;
  readonly tmpBytes: number;
  readonly workspaceBytes: number;
  readonly maxStdoutBufferBytes: number;
}

export const defaultAnalysisContainerResources: AnalysisContainerResources = Object.freeze({
  memoryBytes: analysisContainerMemoryBytes,
  cpus: analysisContainerCpus,
  pidsLimit: analysisContainerPidsLimit,
  tmpBytes: analysisContainerTmpBytes,
  workspaceBytes: maxAnalysisWorkspaceBytes,
  maxStdoutBufferBytes: analysisContainerMaxStdoutBufferBytes,
});

export function resolveAnalysisContainerResources(
  resources?: Partial<AnalysisContainerResources>,
): AnalysisContainerResources {
  const resolved: AnalysisContainerResources = {
    memoryBytes: resources?.memoryBytes ?? defaultAnalysisContainerResources.memoryBytes,
    cpus: resources?.cpus ?? defaultAnalysisContainerResources.cpus,
    pidsLimit: resources?.pidsLimit ?? defaultAnalysisContainerResources.pidsLimit,
    tmpBytes: resources?.tmpBytes ?? defaultAnalysisContainerResources.tmpBytes,
    workspaceBytes: resources?.workspaceBytes ?? defaultAnalysisContainerResources.workspaceBytes,
    maxStdoutBufferBytes:
      resources?.maxStdoutBufferBytes ?? defaultAnalysisContainerResources.maxStdoutBufferBytes,
  };
  if (
    !Number.isSafeInteger(resolved.memoryBytes) ||
    resolved.memoryBytes < analysisContainerProcessFloorBytes
  ) {
    throw new AnalysisContainerNotStartedError("analysis container memory limit is invalid");
  }
  if (!Number.isFinite(resolved.cpus) || resolved.cpus <= 0) {
    throw new AnalysisContainerNotStartedError("analysis container CPU limit is invalid");
  }
  if (!Number.isSafeInteger(resolved.pidsLimit) || resolved.pidsLimit < 1) {
    throw new AnalysisContainerNotStartedError("analysis container PID limit is invalid");
  }
  if (!Number.isSafeInteger(resolved.tmpBytes) || resolved.tmpBytes < 1024 * 1024) {
    throw new AnalysisContainerNotStartedError("analysis container tmpfs limit is invalid");
  }
  if (!Number.isSafeInteger(resolved.workspaceBytes) || resolved.workspaceBytes < 1024 * 1024) {
    throw new AnalysisContainerNotStartedError("analysis container workspace limit is invalid");
  }
  if (
    !Number.isSafeInteger(resolved.maxStdoutBufferBytes) ||
    resolved.maxStdoutBufferBytes < 4096
  ) {
    throw new AnalysisContainerNotStartedError("analysis container stdout buffer limit is invalid");
  }
  if (
    resolved.workspaceBytes + resolved.tmpBytes + analysisContainerProcessFloorBytes >
    resolved.memoryBytes
  ) {
    throw new AnalysisContainerNotStartedError(
      "analysis container tmpfs mounts and process floor exceed memory limit",
    );
  }
  return resolved;
}

function controllerRuntimeUser(): string {
  const nestedAcceptance = process.env.GROM_SECURITY_CONTAINER_ACCEPTANCE === "1";
  const uid = nestedAcceptance
    ? Number(process.env.GROM_SECURITY_HOST_UID)
    : typeof process.getuid === "function"
      ? process.getuid()
      : Number.NaN;
  const gid = nestedAcceptance
    ? Number(process.env.GROM_SECURITY_HOST_GID)
    : typeof process.getgid === "function"
      ? process.getgid()
      : Number.NaN;
  if (!Number.isSafeInteger(uid) || !Number.isSafeInteger(gid) || uid <= 0 || gid < 0) {
    throw new AnalysisContainerNotStartedError(
      "analysis provider requires a non-root controller identity",
    );
  }
  return `${String(uid)}:${String(gid)}`;
}

export type AnalysisContainerRequest = {
  readonly image: string;
  readonly snapshotPath: string;
  readonly command: readonly string[];
  readonly environmentSource: Readonly<Record<string, string | undefined>>;
  readonly allowedEnvironmentNames: readonly string[];
  readonly forbiddenCredentialValues: readonly string[];
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
  readonly allowExecutableTemp?: boolean;
  readonly disableContainerLogging?: boolean;
  readonly writableWorkspace?: {
    readonly maxBytes: number;
  };
  readonly resources?: AnalysisContainerResources;
  readonly signal?: AbortSignal;
  readonly stdin?: string;
  readonly localOwnerPid?: number;
  readonly profileLockOwner?: string;
  readonly providerControlPlane?:
    | { readonly kind: "codex" | "claude"; readonly credentialDirectory: string }
    | { readonly kind: "claude_gateway"; readonly caCertificatePath?: string }
    | { readonly kind: "claude_api_key" }
    | { readonly kind: "codex_api_key" };
};

export type AnalysisContainerResult = {
  readonly containerName: string;
  readonly outcome: "completed" | "failed" | "timed_out" | "output_limit" | "cancelled";
  readonly exitCode: number | null;
  readonly oomKilled?: boolean;
  readonly stdout: string;
  readonly stderr: string;
};

export type AnalysisContainerSessionRequest = Omit<AnalysisContainerRequest, "stdin"> & {
  readonly maxInputBytes: number;
};

export interface AnalysisContainerSession {
  readonly lines: AsyncIterable<string>;
  readonly completion: Promise<AnalysisContainerResult>;
  send(line: string): void;
  stop(): void;
}

function assertRequest(request: AnalysisContainerRequest): {
  readonly caCertificatePath: string | undefined;
  readonly snapshotPath: string;
  readonly credentialDirectory: string | null;
  readonly runtimeUser: string;
  readonly resources: AnalysisContainerResources;
} {
  if (!digestPinnedImage.test(request.image)) {
    throw new AnalysisContainerNotStartedError(
      "analysis container image must be pinned by sha256 digest",
    );
  }
  if (
    request.command.length === 0 ||
    request.command.some((argument) => argument.length === 0 || argument.includes("\0"))
  ) {
    throw new AnalysisContainerNotStartedError("analysis container command is invalid");
  }
  assertNoGitHubCredentialMaterial(
    request.stdin === undefined ? request.command : [...request.command, request.stdin],
    request.environmentSource,
    request.forbiddenCredentialValues,
  );
  if (!Number.isSafeInteger(request.timeoutMs) || request.timeoutMs < 100) {
    throw new AnalysisContainerNotStartedError("analysis container timeout is invalid");
  }
  const resources = resolveAnalysisContainerResources(request.resources);
  if (!Number.isSafeInteger(request.maxOutputBytes) || request.maxOutputBytes < 1) {
    throw new AnalysisContainerNotStartedError("analysis container output limit is invalid");
  }
  if (
    request.writableWorkspace !== undefined &&
    (!Number.isSafeInteger(request.writableWorkspace.maxBytes) ||
      request.writableWorkspace.maxBytes < 1024 * 1024 ||
      request.writableWorkspace.maxBytes > resources.workspaceBytes)
  ) {
    throw new AnalysisContainerNotStartedError("analysis writable workspace limit is invalid");
  }
  if (request.stdin !== undefined && Buffer.byteLength(request.stdin) > 2 * 1024 * 1024) {
    throw new AnalysisContainerNotStartedError("analysis container input limit is invalid");
  }
  const snapshotPath = realpathSync(request.snapshotPath);
  if (snapshotPath.includes(",") || snapshotPath.includes("\n") || snapshotPath.includes("\r")) {
    throw new AnalysisContainerNotStartedError(
      "analysis snapshot path is not safe for a Docker mount",
    );
  }
  if (!statSync(snapshotPath).isDirectory()) {
    throw new AnalysisContainerNotStartedError("analysis snapshot must be a directory");
  }
  let credentialDirectory: string | null = null;
  let runtimeUser = "65532:65532";
  if (request.providerControlPlane !== undefined) {
    if (request.writableWorkspace !== undefined) {
      throw new AnalysisContainerNotStartedError(
        "provider control plane cannot receive a writable workspace",
      );
    }
    if (
      request.providerControlPlane.kind !== "codex" &&
      request.providerControlPlane.kind !== "claude" &&
      request.providerControlPlane.kind !== "claude_gateway" &&
      request.providerControlPlane.kind !== "claude_api_key" &&
      request.providerControlPlane.kind !== "codex_api_key"
    ) {
      throw new AnalysisContainerNotStartedError("analysis provider control plane is invalid");
    }
  }
  if (
    request.providerControlPlane !== undefined &&
    "credentialDirectory" in request.providerControlPlane
  ) {
    credentialDirectory = realpathSync(request.providerControlPlane.credentialDirectory);
    const credentialStat = statSync(credentialDirectory);
    if (
      !credentialStat.isDirectory() ||
      (credentialStat.mode & 0o077) !== 0 ||
      credentialDirectory === snapshotPath ||
      credentialDirectory.startsWith(`${snapshotPath}/`) ||
      snapshotPath.startsWith(`${credentialDirectory}/`) ||
      credentialDirectory.includes(",") ||
      credentialDirectory.includes("\n") ||
      credentialDirectory.includes("\r")
    ) {
      throw new AnalysisContainerNotStartedError(
        "analysis provider credential directory is invalid",
      );
    }
    runtimeUser = controllerRuntimeUser();
  }
  let caCertificatePath: string | undefined;
  if (
    request.providerControlPlane !== undefined &&
    request.providerControlPlane.kind === "claude_gateway" &&
    request.providerControlPlane.caCertificatePath !== undefined
  ) {
    caCertificatePath = realpathSync(request.providerControlPlane.caCertificatePath);
    if (
      !statSync(caCertificatePath).isFile() ||
      caCertificatePath.includes(",") ||
      caCertificatePath.includes("\n") ||
      caCertificatePath.includes("\r")
    ) {
      throw new AnalysisContainerNotStartedError("analysis gateway certificate is invalid");
    }
  }
  return { snapshotPath, credentialDirectory, runtimeUser, caCertificatePath, resources };
}

export function trustedDockerExecutable(): string {
  return resolveTrustedDockerExecutable(process.platform, { lstatSync, realpathSync, statSync });
}

type DockerExecutableFilesystem = {
  lstatSync(path: string): Pick<Stats, "isSymbolicLink" | "mode" | "uid">;
  realpathSync(path: string): string;
  statSync(path: string): Pick<Stats, "isFile" | "mode" | "uid">;
};

export function resolveTrustedDockerExecutable(
  platform: NodeJS.Platform,
  fs: DockerExecutableFilesystem,
): string {
  const candidates =
    platform === "darwin" ? [macOsDockerExecutablePath] : linuxDockerExecutablePaths;
  for (const candidate of candidates) {
    let entry: ReturnType<DockerExecutableFilesystem["lstatSync"]>;
    try {
      entry = fs.lstatSync(candidate);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }

    // A dangling symlink still occupies the candidate path.
    return validateDockerExecutable(candidate, entry, platform, fs);
  }
  throw new AnalysisContainerNotStartedError("Docker CLI is missing from the trusted paths");
}

function validateDockerExecutable(
  candidate: string,
  entry: ReturnType<DockerExecutableFilesystem["lstatSync"]>,
  platform: NodeJS.Platform,
  fs: DockerExecutableFilesystem,
): string {
  const executable = fs.realpathSync(candidate);
  const stat = fs.statSync(executable);
  if (!stat.isFile() || (stat.mode & 0o022) !== 0) {
    throw new AnalysisContainerNotStartedError(
      "Docker CLI must be a trusted non-writable regular file",
    );
  }
  if (platform === "darwin") {
    if (
      !entry.isSymbolicLink() ||
      entry.uid !== 0 ||
      (entry.mode & 0o022) !== 0 ||
      !executable.startsWith(macOsOrbStackPrefix)
    ) {
      throw new AnalysisContainerNotStartedError(
        "Docker CLI must use the canonical trusted macOS OrbStack entry",
      );
    }
    const signature = spawnSync(
      "/usr/bin/codesign",
      ["--verify", "--strict", "--test-requirement", orbStackTeamRequirement, executable],
      { shell: false, stdio: "ignore", timeout: 5_000 },
    );
    if (signature.status !== 0 || signature.error !== undefined) {
      throw new AnalysisContainerNotStartedError(
        "Docker CLI has an invalid macOS application signature",
      );
    }
  } else if (basename(executable) !== "docker" || stat.uid !== 0) {
    throw new AnalysisContainerNotStartedError(
      "Docker CLI must be a root-owned canonical Linux binary",
    );
  }
  return platform === "darwin" ? candidate : executable;
}

function runtimeEnvironment(request: AnalysisContainerRequest): Readonly<Record<string, string>> {
  return createAnalysisEnvironment(
    request.environmentSource,
    [
      ...request.allowedEnvironmentNames,
      "DOCKER_CONFIG",
      "DOCKER_CONTEXT",
      "DOCKER_HOST",
      "HOME",
      "TMPDIR",
    ],
    request.forbiddenCredentialValues,
  );
}

type OwnedContainerListing =
  | { readonly ok: true; readonly ids: readonly string[] }
  | { readonly ok: false; readonly diagnostic: string };

export interface OwnedContainerDocker {
  list(timeoutMs: number): OwnedContainerListing;
  remove(id: string, timeoutMs: number): void;
  sleep(ms: number): void;
  now(): number;
}

const dockerCallTimeoutMs = 5_000;
// Cleanup is synchronous and blocks the event loop, while GitHub waits only 10 s for a webhook response.
const ownedContainerCleanupMs = 8_000;

// Status, signal, and errno distinguish a timeout under load from a daemon failure; docker output is not logged.
export function dockerCallDiagnostic(call: {
  readonly status: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly error?: Error;
}): string {
  const code = (call.error as NodeJS.ErrnoException | undefined)?.code;
  return [
    `status=${call.status === null ? "none" : String(call.status)}`,
    `signal=${call.signal === null ? "none" : call.signal.toLowerCase()}`,
    `code=${code === undefined ? "none" : code.toLowerCase()}`,
  ].join(" ");
}

function listOwnedContainers(
  dockerExecutable: string,
  environment: Readonly<Record<string, string>>,
  owner: string,
  timeoutMs: number,
): OwnedContainerListing {
  const listed = spawnSync(
    dockerExecutable,
    [
      "container",
      "ls",
      "--all",
      "--quiet",
      "--no-trunc",
      "--filter",
      `label=${ownerLabel}=${owner}`,
    ],
    { encoding: "utf8", env: environment, shell: false, timeout: timeoutMs },
  );
  if (listed.status !== 0 || listed.error !== undefined) {
    return { ok: false, diagnostic: dockerCallDiagnostic(listed) };
  }
  const ids = listed.stdout.split(/\s+/).filter(Boolean);
  if (ids.some((id) => !containerId.test(id))) {
    return { ok: false, diagnostic: "reason=invalid_container_id" };
  }
  return { ok: true, ids };
}

// Cleanup also runs after the model has finished: a one-off listing failure must not discard a
// finished result, so only a removal left unconfirmed by the deadline counts as a failure.
// Once the creation deadline has passed, one full call remains: nothing else cleans up this label.
export function settleOwnedContainers(
  docker: OwnedContainerDocker,
  creationDeadline = docker.now() + ownedContainerCleanupMs,
): void {
  const deadline = Math.max(creationDeadline, docker.now() + dockerCallTimeoutMs);
  const budget = (limit: number) => Math.max(1, Math.min(limit, deadline - docker.now()));
  for (;;) {
    const listing = docker.list(budget(dockerCallTimeoutMs));
    if (listing.ok && listing.ids.length === 0) return;
    if (listing.ok) {
      for (const id of listing.ids) docker.remove(id, budget(dockerCallTimeoutMs));
    }
    if (docker.now() >= deadline) {
      throw new Error(
        `analysis container cleanup failed: ${
          listing.ok ? `remaining=${String(listing.ids.length)}` : listing.diagnostic
        }`,
      );
    }
    docker.sleep(budget(listing.ok ? 20 : 250));
  }
}

function ownedContainerDocker(
  dockerExecutable: string,
  environment: Readonly<Record<string, string>>,
  owner: string,
): OwnedContainerDocker {
  return {
    list: (timeoutMs) => listOwnedContainers(dockerExecutable, environment, owner, timeoutMs),
    remove: (id, timeoutMs) => {
      spawnSync(dockerExecutable, ["container", "rm", "--force", id], {
        env: environment,
        shell: false,
        stdio: "ignore",
        timeout: timeoutMs,
      });
    },
    sleep: (ms) => {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    },
    now: Date.now,
  };
}

function inspectContainerOomKilled(
  dockerExecutable: string,
  environment: Readonly<Record<string, string>>,
  id: string,
  startedAtSec: number,
): boolean {
  const inspected = spawnSync(
    dockerExecutable,
    ["container", "inspect", "--format", "{{.State.OOMKilled}}", id],
    { encoding: "utf8", env: environment, shell: false, timeout: dockerCallTimeoutMs },
  );
  if (inspected.status === 0) {
    return inspected.stdout.trim() === "true";
  }
  // With `--rm`, the daemon may remove the container before `close` runs; query Docker's event
  // stream up to the current second (never a future timestamp, which would block `docker events`).
  const untilSec = Math.max(startedAtSec, Math.floor(Date.now() / 1000));
  const events = spawnSync(
    dockerExecutable,
    [
      "events",
      "--filter",
      `container=${id}`,
      "--filter",
      "event=oom",
      "--since",
      String(startedAtSec),
      "--until",
      String(untilSec),
      "--format",
      "{{.Action}}",
    ],
    { encoding: "utf8", env: environment, shell: false, timeout: dockerCallTimeoutMs },
  );
  return (
    events.status === 0 &&
    events.stdout
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .some((line) => line === "oom")
  );
}

export function ensureOwnerContainersStopped(
  profileLockOwner: string,
  environmentSource: Readonly<Record<string, string | undefined>> = process.env,
): void {
  const dockerExecutable = trustedDockerExecutable();
  const environment = createAnalysisEnvironment(
    environmentSource,
    ["DOCKER_CONFIG", "DOCKER_CONTEXT", "DOCKER_HOST", "HOME", "TMPDIR"],
    [],
  );
  const docker: OwnedContainerDocker = {
    list: (timeoutMs) => {
      const listed = spawnSync(
        dockerExecutable,
        [
          "container",
          "ls",
          "--all",
          "--quiet",
          "--no-trunc",
          "--filter",
          `label=${profileOwnerLabel}=${profileLockOwner}`,
        ],
        { encoding: "utf8", env: environment, shell: false, timeout: timeoutMs },
      );
      if (listed.status !== 0 || listed.error !== undefined) {
        return { ok: false, diagnostic: dockerCallDiagnostic(listed) };
      }
      const ids = listed.stdout.split(/\s+/).filter(Boolean);
      if (ids.some((id) => !containerId.test(id))) {
        return { ok: false, diagnostic: "reason=invalid_container_id" };
      }
      return { ok: true, ids };
    },
    remove: (id, timeoutMs) => {
      spawnSync(dockerExecutable, ["container", "rm", "--force", id], {
        env: environment,
        shell: false,
        stdio: "ignore",
        timeout: timeoutMs,
      });
    },
    sleep: (ms) => {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    },
    now: Date.now,
  };
  settleOwnedContainers(docker);
}

export function sweepAbandonedLocalContainers(
  environmentSource: Readonly<Record<string, string | undefined>> = process.env,
): number {
  let dockerExecutable: string;
  try {
    dockerExecutable = trustedDockerExecutable();
  } catch {
    return 0;
  }
  const environment = createAnalysisEnvironment(
    environmentSource,
    ["DOCKER_CONFIG", "DOCKER_CONTEXT", "DOCKER_HOST", "HOME", "TMPDIR"],
    [],
  );
  const listed = spawnSync(
    dockerExecutable,
    [
      "container",
      "ls",
      "--all",
      "--no-trunc",
      "--filter",
      `label=${kindLabel}=local`,
      "--filter",
      `label=${hostLabel}=${hostname()}`,
      "--format",
      `{{.ID}}\t{{.Label "${pidLabel}"}}`,
    ],
    { encoding: "utf8", env: environment, shell: false, timeout: dockerCallTimeoutMs },
  );
  if (listed.status !== 0 || listed.error !== undefined) return 0;
  let removed = 0;
  for (const line of listed.stdout.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    const [id, pidText] = trimmed.split("\t");
    if (!id || !containerId.test(id) || !pidText || !/^[1-9][0-9]*$/u.test(pidText)) continue;
    const pid = Number(pidText);
    if (!Number.isSafeInteger(pid) || isProcessAlive(pid)) continue;
    const rm = spawnSync(dockerExecutable, ["container", "rm", "--force", id], {
      env: environment,
      shell: false,
      stdio: "ignore",
      timeout: dockerCallTimeoutMs,
    });
    if (rm.status === 0) removed += 1;
  }
  return removed;
}

function removeOwnedContainers(
  dockerExecutable: string,
  environment: Readonly<Record<string, string>>,
  owner: string,
  deadline?: number,
): void {
  settleOwnedContainers(ownedContainerDocker(dockerExecutable, environment, owner), deadline);
}

// The container has not started yet: a cleanup failure is appended to the cause, not substituted for it.
function withCleanup(
  message: string,
  dockerExecutable: string,
  environment: Readonly<Record<string, string>>,
  owner: string,
  deadline: number,
): string {
  try {
    removeOwnedContainers(dockerExecutable, environment, owner, deadline);
    return message;
  } catch (error) {
    return `${message}; ${error instanceof Error ? error.message : "cleanup failed"}`;
  }
}

// Must see the same daemon the run will use, so it inherits the same Docker client variables.
// A daemon that cannot answer is "unknown", never "absent": the two need different operator actions.
export function analysisImagePresence(
  image: string,
  environmentSource: Readonly<Record<string, string | undefined>> = process.env,
): "present" | "absent" | "unknown" {
  const inspected = spawnSync(
    trustedDockerExecutable(),
    ["image", "inspect", "--format", "{{.Id}}", image],
    {
      encoding: "utf8",
      env: createAnalysisEnvironment(
        environmentSource,
        ["DOCKER_CONFIG", "DOCKER_CONTEXT", "DOCKER_HOST", "HOME", "TMPDIR"],
        [],
      ),
      shell: false,
      timeout: 10_000,
    },
  );
  if (inspected.status === 0) return "present";
  if (inspected.error !== undefined || inspected.status === null) return "unknown";
  return /no such (?:image|object)/iu.test(inspected.stderr) ? "absent" : "unknown";
}

type CreatedAnalysisContainer = {
  readonly dockerExecutable: string;
  readonly environment: Readonly<Record<string, string>>;
  readonly owner: string;
  readonly name: string;
  readonly id: string;
};

// Validation and argument construction stay free of Docker calls, so the isolation contract of
// every control plane is checkable without a daemon.
export function analysisContainerCreateArguments(
  request: AnalysisContainerRequest,
  owner: string,
  interactive: boolean,
): readonly string[] {
  const { snapshotPath, credentialDirectory, runtimeUser, caCertificatePath, resources } =
    assertRequest(request);
  const name = `grom-analysis-${owner}`;
  const crashDeadlineSeconds = Math.max(1, Math.ceil((request.timeoutMs + 1_000) / 1_000));
  const workspaceMount = request.writableWorkspace === undefined ? "/workspace" : "/source";
  const gatewayCertificateMount = "/etc/grom/gateway-ca.pem";
  const createArgs = [
    "create",
    "--rm",
    ...(request.disableContainerLogging === true ? ["--log-driver", "none"] : []),
    "--name",
    name,
    "--label",
    `${ownerLabel}=${owner}`,
    ...(request.profileLockOwner === undefined
      ? []
      : ["--label", `${profileOwnerLabel}=${request.profileLockOwner}`]),
    ...(request.localOwnerPid === undefined
      ? []
      : [
          "--label",
          `${kindLabel}=local`,
          "--label",
          `${pidLabel}=${String(request.localOwnerPid)}`,
          "--label",
          `${hostLabel}=${hostname()}`,
        ]),
    "--pull",
    "never",
    "--network",
    // Network access goes to whoever talks to the model provider, not to whoever holds the credentials:
    // the gateway and both API-key planes authenticate from the environment and mount no
    // credentials directory, yet still need the provider's network.
    request.providerControlPlane === undefined ? "none" : "bridge",
    "--read-only",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--pids-limit",
    String(resources.pidsLimit),
    "--memory",
    `${String(resources.memoryBytes)}b`,
    "--cpus",
    String(resources.cpus),
    "--user",
    runtimeUser,
    "--workdir",
    "/workspace",
    "--mount",
    `type=bind,src=${snapshotPath},dst=${workspaceMount},readonly`,
    ...(request.writableWorkspace === undefined
      ? []
      : [
          "--tmpfs",
          `/workspace:rw,exec,nosuid,nodev,size=${String(request.writableWorkspace.maxBytes)},mode=1777`,
        ]),
    "--tmpfs",
    `/tmp:rw,${request.allowExecutableTemp === true ? "exec" : "noexec"},nosuid,nodev,size=${String(resources.tmpBytes)}`,
    "--entrypoint",
    "/usr/bin/timeout",
  ];
  if (interactive) createArgs.push("--interactive");
  if (credentialDirectory !== null) {
    const providerHome =
      request.providerControlPlane?.kind === "claude" ? "/claude-home" : "/codex-home";
    const providerEnvironment =
      request.providerControlPlane?.kind === "claude"
        ? `CLAUDE_CONFIG_DIR=${providerHome}`
        : `CODEX_HOME=${providerHome}`;
    createArgs.push(
      "--env",
      providerEnvironment,
      "--mount",
      `type=bind,src=${credentialDirectory},dst=${providerHome}`,
    );
  }
  if (caCertificatePath !== undefined) {
    createArgs.push(
      "--mount",
      `type=bind,src=${caCertificatePath},dst=${gatewayCertificateMount},readonly`,
      "--env",
      `NODE_EXTRA_CA_CERTS=${gatewayCertificateMount}`,
      "--env",
      `SSL_CERT_FILE=${gatewayCertificateMount}`,
    );
  }
  for (const name of request.allowedEnvironmentNames) createArgs.push("--env", name);
  createArgs.push(
    request.image,
    "--signal=KILL",
    "--kill-after=1s",
    `${crashDeadlineSeconds}s`,
    ...(request.writableWorkspace === undefined
      ? []
      : [
          "/bin/sh",
          "-c",
          'mkdir -p /tmp/home && cp -R /source/. /workspace/ && exec "$@"',
          "grom-workspace",
        ]),
    ...request.command,
  );
  return createArgs;
}

function createAnalysisContainer(
  request: AnalysisContainerRequest,
  interactive: boolean,
): CreatedAnalysisContainer {
  const owner = randomUUID();
  const createArgs = analysisContainerCreateArguments(request, owner, interactive);
  const dockerExecutable = trustedDockerExecutable();
  const environment = runtimeEnvironment(request);
  // Cleanup of a failed creation shares the webhook response window with the synchronous create and ls.
  const cleanupDeadline = Date.now() + ownedContainerCleanupMs;
  const name = `grom-analysis-${owner}`;
  const created = spawnSync(dockerExecutable, createArgs, {
    encoding: "utf8",
    env: environment,
    shell: false,
    timeout: 10_000,
  });
  if (
    created.status !== 0 ||
    created.error !== undefined ||
    !containerId.test(created.stdout.trim())
  ) {
    throw new AnalysisContainerNotStartedError(
      withCleanup(
        "analysis container creation failed",
        dockerExecutable,
        environment,
        owner,
        cleanupDeadline,
      ),
      { reason: /no such image/iu.test(created.stderr) ? "image_missing" : "create_failed" },
    );
  }
  const id = created.stdout.trim();
  const owned = listOwnedContainers(dockerExecutable, environment, owner, dockerCallTimeoutMs);
  if (!owned.ok || !owned.ids.includes(id)) {
    throw new AnalysisContainerNotStartedError(
      withCleanup(
        owned.ok
          ? "analysis container ownership was not established"
          : `analysis container ownership check failed: ${owned.diagnostic}`,
        dockerExecutable,
        environment,
        owner,
        cleanupDeadline,
      ),
    );
  }
  return { dockerExecutable, environment, owner, name, id };
}

export async function runAnalysisContainer(
  request: AnalysisContainerRequest,
): Promise<AnalysisContainerResult> {
  if (request.signal?.aborted) {
    return {
      containerName: `grom-analysis-${randomUUID()}`,
      outcome: "cancelled",
      exitCode: null,
      stdout: "",
      stderr: "",
    };
  }
  const startedAtSec = Math.floor(Date.now() / 1000);
  const { dockerExecutable, environment, owner, name, id } = createAnalysisContainer(
    request,
    request.stdin !== undefined,
  );

  return await new Promise((resolve, reject) => {
    const child = spawn(
      dockerExecutable,
      ["start", "--attach", ...(request.stdin === undefined ? [] : ["--interactive"]), id],
      {
        env: environment,
        shell: false,
        stdio: [request.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      },
    );
    if (request.stdin !== undefined && child.stdin !== null) child.stdin.end(request.stdin);
    let stdout: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    let stderr: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    let forcedOutcome: AnalysisContainerResult["outcome"] | undefined;
    let cleanupFailure: unknown;
    let settled = false;
    const removeAbortListener = (): void => request.signal?.removeEventListener("abort", onAbort);

    const forceStop = (): void => {
      try {
        removeOwnedContainers(dockerExecutable, environment, owner);
      } catch (error) {
        cleanupFailure = error;
      } finally {
        child.kill("SIGKILL");
      }
    };
    const timer = setTimeout(() => {
      forcedOutcome = "timed_out";
      forceStop();
    }, request.timeoutMs);
    const onAbort = (): void => {
      if (forcedOutcome !== undefined) return;
      forcedOutcome = "cancelled";
      forceStop();
    };
    request.signal?.addEventListener("abort", onAbort, { once: true });

    const append = (
      current: Buffer<ArrayBufferLike>,
      other: Buffer<ArrayBufferLike>,
      chunk: Buffer<ArrayBufferLike>,
    ): Buffer<ArrayBufferLike> => {
      const remaining = request.maxOutputBytes - current.length - other.length;
      if (remaining <= 0) return current;
      return Buffer.concat([current, chunk.subarray(0, remaining)]);
    };
    const onData = (stream: "stdout" | "stderr", chunk: Buffer<ArrayBufferLike>): void => {
      if (stream === "stdout") stdout = append(stdout, stderr, chunk);
      else stderr = append(stderr, stdout, chunk);
      if (stdout.length + stderr.length >= request.maxOutputBytes && forcedOutcome === undefined) {
        forcedOutcome = "output_limit";
        forceStop();
      }
    };
    if (child.stdout === null || child.stderr === null) {
      clearTimeout(timer);
      removeAbortListener();
      forceStop();
      reject(new Error("analysis container output pipes were not created"));
      return;
    }
    child.stdout.on("data", (chunk: Buffer) => onData("stdout", chunk));
    child.stderr.on("data", (chunk: Buffer) => onData("stderr", chunk));
    child.once("error", (error) => {
      clearTimeout(timer);
      removeAbortListener();
      if (settled) return;
      settled = true;
      if (cleanupFailure !== undefined) {
        reject(cleanupFailure);
        return;
      }
      try {
        removeOwnedContainers(dockerExecutable, environment, owner);
        reject(error);
      } catch (cleanupError) {
        reject(cleanupError);
      }
    });
    child.once("close", (exitCode) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      if (cleanupFailure !== undefined) {
        reject(cleanupFailure);
        return;
      }
      const oomKilled =
        forcedOutcome === undefined && exitCode === 137
          ? inspectContainerOomKilled(dockerExecutable, environment, id, startedAtSec)
          : false;
      try {
        removeOwnedContainers(dockerExecutable, environment, owner);
      } catch (error) {
        reject(error);
        return;
      }
      resolve({
        containerName: name,
        outcome: forcedOutcome ?? (exitCode === 0 ? "completed" : "failed"),
        exitCode,
        ...(oomKilled ? { oomKilled: true } : {}),
        stdout: stdout.toString("utf8"),
        stderr: stderr.toString("utf8"),
      });
    });
  });
}

class AnalysisLineQueue implements AsyncIterable<string> {
  readonly #values: string[] = [];
  readonly #waiters: Array<{
    readonly resolve: (value: IteratorResult<string>) => void;
    readonly reject: (error: unknown) => void;
  }> = [];
  #valueCursor = 0;
  #waiterCursor = 0;
  #ended = false;
  #error: unknown;
  #bufferedBytes = 0;
  #backpressured = false;

  constructor(
    readonly maxBufferedBytes: number,
    readonly onDrain: () => void,
  ) {}

  push(value: string): boolean {
    if (this.#ended) return false;
    const waiter = this.#waiters[this.#waiterCursor];
    if (waiter === undefined) {
      const bytes = Buffer.byteLength(value) + 1;
      this.#bufferedBytes += bytes;
      this.#values.push(value);
    } else {
      this.#waiterCursor += 1;
      if (this.#waiterCursor === this.#waiters.length) {
        this.#waiters.length = 0;
        this.#waiterCursor = 0;
      }
      waiter.resolve({ done: false, value });
    }
    if (this.#bufferedBytes < this.maxBufferedBytes) return true;
    this.#backpressured = true;
    return false;
  }

  end(): void {
    if (this.#ended) return;
    this.#ended = true;
    for (let index = this.#waiterCursor; index < this.#waiters.length; index += 1) {
      this.#waiters[index]?.resolve({ done: true, value: undefined });
    }
    this.#waiters.length = 0;
    this.#waiterCursor = 0;
  }

  fail(error: unknown): void {
    if (this.#ended) return;
    this.#ended = true;
    this.#error = error;
    for (let index = this.#waiterCursor; index < this.#waiters.length; index += 1) {
      this.#waiters[index]?.reject(error);
    }
    this.#waiters.length = 0;
    this.#waiterCursor = 0;
  }

  [Symbol.asyncIterator](): AsyncIterator<string> {
    return {
      next: async () => {
        const value = this.#values[this.#valueCursor];
        if (value !== undefined) {
          this.#valueCursor += 1;
          if (this.#valueCursor === this.#values.length) {
            this.#values.length = 0;
            this.#valueCursor = 0;
          }
          this.#bufferedBytes -= Buffer.byteLength(value) + 1;
          if (this.#backpressured && this.#bufferedBytes <= this.maxBufferedBytes / 2) {
            this.#backpressured = false;
            queueMicrotask(this.onDrain);
          }
          return { done: false, value };
        }
        if (this.#error !== undefined) throw this.#error;
        if (this.#ended) return { done: true, value: undefined };
        return await new Promise((resolve, reject) => this.#waiters.push({ resolve, reject }));
      },
    };
  }
}

export function openAnalysisContainerSession(
  request: AnalysisContainerSessionRequest,
): AnalysisContainerSession {
  if (!Number.isSafeInteger(request.maxInputBytes) || request.maxInputBytes < 1) {
    throw new AnalysisContainerNotStartedError("analysis container input limit is invalid");
  }
  if (request.signal?.aborted) {
    throw new AnalysisContainerNotStartedError("analysis container session was cancelled");
  }
  const resources = resolveAnalysisContainerResources(request.resources);
  const startedAtSec = Math.floor(Date.now() / 1000);
  const { dockerExecutable, environment, owner, name, id } = createAnalysisContainer(request, true);
  const child = spawn(dockerExecutable, ["start", "--attach", "--interactive", id], {
    env: environment,
    shell: false,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const lines = new AnalysisLineQueue(resources.maxStdoutBufferBytes, () => {
    if (!settled) child.stdout?.resume();
  });
  let stdout: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  let stderr: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  let pendingLine = "";
  const stdoutDecoder = new StringDecoder("utf8");
  let forcedOutcome: AnalysisContainerResult["outcome"] | undefined;
  let settled = false;
  let cleanupFailure: unknown;
  let resolveCompletion: (result: AnalysisContainerResult) => void = () => undefined;
  let rejectCompletion: (error: unknown) => void = () => undefined;
  const completion = new Promise<AnalysisContainerResult>((resolve, reject) => {
    resolveCompletion = resolve;
    rejectCompletion = reject;
  });
  const removeAbortListener = (): void => request.signal?.removeEventListener("abort", onAbort);
  const forceStop = (): void => {
    try {
      removeOwnedContainers(dockerExecutable, environment, owner);
    } catch (error) {
      cleanupFailure = error;
    } finally {
      child.kill("SIGKILL");
    }
  };
  const stop = (): void => {
    if (settled || forcedOutcome !== undefined) return;
    forcedOutcome = "completed";
    forceStop();
  };
  const timer = setTimeout(() => {
    if (forcedOutcome !== undefined) return;
    forcedOutcome = "timed_out";
    forceStop();
  }, request.timeoutMs);
  const onAbort = (): void => {
    if (forcedOutcome !== undefined) return;
    forcedOutcome = "cancelled";
    forceStop();
  };
  request.signal?.addEventListener("abort", onAbort, { once: true });
  const appendTail = (
    current: Buffer<ArrayBufferLike>,
    other: Buffer<ArrayBufferLike>,
    chunk: Buffer<ArrayBufferLike>,
  ): Buffer<ArrayBufferLike> => {
    const limit = Math.max(0, request.maxOutputBytes - other.length);
    if (limit === 0) return Buffer.alloc(0);
    const combined = Buffer.concat([current, chunk]);
    return combined.subarray(Math.max(0, combined.length - limit));
  };
  const consumeStdout = (
    chunk: Buffer<ArrayBufferLike>,
  ): "accepting" | "backpressure" | "output_limit" => {
    stdout = appendTail(stdout, stderr, chunk);
    pendingLine += stdoutDecoder.write(chunk);
    let accepting = true;
    for (;;) {
      const newline = pendingLine.indexOf("\n");
      if (newline < 0) break;
      const line = pendingLine.slice(0, newline).replace(/\r$/u, "");
      pendingLine = pendingLine.slice(newline + 1);
      if (Buffer.byteLength(line) > request.maxOutputBytes) return "output_limit";
      if (!lines.push(line)) accepting = false;
    }
    if (Buffer.byteLength(pendingLine) > request.maxOutputBytes) return "output_limit";
    return accepting ? "accepting" : "backpressure";
  };
  const consumeStderr = (chunk: Buffer<ArrayBufferLike>): void => {
    stderr = appendTail(stderr, stdout, chunk);
  };
  const failOutputLimit = (): void => {
    if (forcedOutcome !== undefined) return;
    forcedOutcome = "output_limit";
    lines.fail(new Error("analysis container session output buffer limit exceeded"));
    forceStop();
  };
  if (child.stdin === null || child.stdout === null || child.stderr === null) {
    clearTimeout(timer);
    removeAbortListener();
    forceStop();
    throw new Error("analysis container session pipes were not created");
  }
  child.stdout.on("data", (chunk: Buffer) => {
    const state = consumeStdout(chunk);
    if (state === "output_limit") failOutputLimit();
    else if (state === "backpressure") child.stdout?.pause();
  });
  child.stderr.on("data", (chunk: Buffer) => {
    consumeStderr(chunk);
  });
  child.stdin.on("error", (error) => lines.fail(error));
  child.once("error", (error) => {
    clearTimeout(timer);
    removeAbortListener();
    if (settled) return;
    settled = true;
    if (cleanupFailure !== undefined) {
      lines.fail(cleanupFailure);
      rejectCompletion(cleanupFailure);
      return;
    }
    try {
      removeOwnedContainers(dockerExecutable, environment, owner);
    } catch (cleanupError) {
      lines.fail(cleanupError);
      rejectCompletion(cleanupError);
      return;
    }
    lines.fail(error);
    rejectCompletion(error);
  });
  child.once("close", (exitCode) => {
    clearTimeout(timer);
    removeAbortListener();
    if (settled) return;
    settled = true;
    if (cleanupFailure !== undefined) {
      lines.fail(cleanupFailure);
      rejectCompletion(cleanupFailure);
      return;
    }
    const oomKilled =
      forcedOutcome === undefined && exitCode === 137
        ? inspectContainerOomKilled(dockerExecutable, environment, id, startedAtSec)
        : false;
    try {
      removeOwnedContainers(dockerExecutable, environment, owner);
    } catch (error) {
      lines.fail(error);
      rejectCompletion(error);
      return;
    }
    pendingLine += stdoutDecoder.end();
    if (pendingLine.length > 0 && Buffer.byteLength(pendingLine) > request.maxOutputBytes) {
      forcedOutcome ??= "output_limit";
      lines.fail(new Error("analysis container session output buffer limit exceeded"));
    } else {
      if (pendingLine.length > 0) lines.push(pendingLine);
      lines.end();
    }
    resolveCompletion({
      containerName: name,
      outcome: forcedOutcome ?? (exitCode === 0 ? "completed" : "failed"),
      exitCode,
      ...(oomKilled ? { oomKilled: true } : {}),
      stdout: stdout.toString("utf8"),
      stderr: stderr.toString("utf8"),
    });
  });
  return Object.freeze({
    lines,
    completion,
    send(line: string): void {
      if (settled || child.stdin === null || !child.stdin.writable) {
        throw new Error("analysis container session is not writable");
      }
      if (line.includes("\n") || line.includes("\r") || line.includes("\0")) {
        throw new Error("analysis container session input is not one line");
      }
      assertNoGitHubCredentialMaterial([line], {}, request.forbiddenCredentialValues);
      if (Buffer.byteLength(line) + 1 > request.maxInputBytes) {
        forcedOutcome = "output_limit";
        forceStop();
        throw new Error("analysis container session input line limit exceeded");
      }
      child.stdin.write(`${line}\n`);
    },
    stop,
  });
}
