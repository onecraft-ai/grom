import { spawnSync } from "node:child_process";
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import {
  type AnalysisContainerResources,
  AnalysisContainerNotStartedError,
  analysisContainerProcessFloorBytes,
  analysisContainerTmpBytes,
  resolveAnalysisContainerResources,
  type sweepAbandonedLocalContainers,
} from "./analysis-container.js";
import { EngineExecutionError } from "./engines/contract.js";
import {
  assertClaudeImageRuntime,
  type createLocalReviewAdapter,
  defaultLocalReviewImage,
  LocalReviewSetupError,
  resolveDigestPinnedImage,
  type LocalReviewProvider,
} from "./engines/local-review-engine.js";
import type { ClaudeRuntimeMode } from "./engines/claude-agent-turn.js";
import { localGitEnvironment } from "./git-review-source.js";
import { ReviewWorkflowError } from "./review-delivery.js";

export function parseLocalReviewFlags(
  values: readonly string[],
  valueFlags: ReadonlySet<string>,
  enumFlags: Readonly<Record<string, readonly string[]>>,
  booleanFlags: readonly string[],
  repeatableFlags: readonly string[] = [],
) {
  const flags = new Map<string, string>();
  const positionals: string[] = [];
  const switches = new Set<string>();
  const repeatable = new Map<string, string[]>();
  for (let index = 0; index < values.length; index += 1) {
    const token = values[index] ?? "";
    if (!token.startsWith("-")) {
      if (token.length === 0) return null;
      positionals.push(token);
      continue;
    }
    if (booleanFlags.includes(token)) {
      if (switches.has(token)) return null;
      switches.add(token);
      continue;
    }
    const separator = token.indexOf("=");
    const name = separator === -1 ? token : token.slice(0, separator);
    const isRepeatable = repeatableFlags.includes(name);
    if (!valueFlags.has(name) || (!isRepeatable && flags.has(name))) return null;
    let value: string | undefined;
    if (separator === -1) {
      index += 1;
      value = values[index];
      if (value?.startsWith("--")) return null;
    } else {
      value = token.slice(separator + 1);
    }
    if (!value) return null;
    const allowed = enumFlags[name];
    if (allowed !== undefined && !allowed.includes(value)) return null;
    if (isRepeatable) {
      const list = repeatable.get(name) ?? [];
      list.push(value);
      repeatable.set(name, list);
    } else {
      flags.set(name, value);
    }
  }
  return { flags, positionals, switches, repeatable };
}

export interface LocalReviewLimits {
  readonly lockWaitSeconds?: number;
  readonly memoryMb?: number;
  readonly cpus?: number;
  readonly pidsLimit?: number;
}

export function parseLocalReviewLimits(
  flags: ReadonlyMap<string, string>,
): LocalReviewLimits | null {
  const parseIntInRange = (flag: string, min: number, max: number): number | undefined | null => {
    const raw = flags.get(flag);
    if (raw === undefined) return undefined;
    if (!/^(?:0|[1-9][0-9]*)$/u.test(raw)) return null;
    const parsed = Number(raw);
    return Number.isSafeInteger(parsed) && parsed >= min && parsed <= max ? parsed : null;
  };
  const minMemoryMb = Math.ceil(
    (analysisContainerTmpBytes + analysisContainerProcessFloorBytes + 1024 * 1024) / (1024 * 1024),
  );
  const lockWaitSeconds = parseIntInRange("--lock-wait", 0, 86_400);
  if (lockWaitSeconds === null) return null;
  const memoryMb = parseIntInRange("--memory-mb", minMemoryMb, 1_048_576);
  if (memoryMb === null) return null;
  const pidsLimit = parseIntInRange("--pids-limit", 1, 1_048_576);
  if (pidsLimit === null) return null;
  const rawCpus = flags.get("--cpus");
  let cpus: number | undefined;
  if (rawCpus !== undefined) {
    if (!/^(?:[1-9][0-9]*|0?\.[0-9]*[1-9][0-9]*|[1-9][0-9]*\.[0-9]+)$/u.test(rawCpus)) {
      return null;
    }
    const parsed = Number(rawCpus);
    if (!Number.isFinite(parsed) || parsed <= 0) return null;
    cpus = parsed;
  }
  return {
    ...(lockWaitSeconds === undefined ? {} : { lockWaitSeconds }),
    ...(memoryMb === undefined ? {} : { memoryMb }),
    ...(cpus === undefined ? {} : { cpus }),
    ...(pidsLimit === undefined ? {} : { pidsLimit }),
  };
}

export interface ReviewLocalIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

export interface ReviewLocalDependencies {
  readonly environment?: NodeJS.ProcessEnv;
  readonly cwd?: string;
  readonly now?: () => number;
  readonly resolveImage?: typeof resolveDigestPinnedImage;
  readonly assertImageRuntime?: typeof assertClaudeImageRuntime;
  readonly createAdapter?: typeof createLocalReviewAdapter;
  readonly sweepLocalContainers?: typeof sweepAbandonedLocalContainers;
}

export const defaultLocalReviewIo: ReviewLocalIo = {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
};

export class ReviewLocalFailure extends Error {}

export function tryResolveCommit(repositoryPath: string, revision: string): string | undefined {
  const result = spawnSync(
    "git",
    ["rev-parse", "--verify", "--quiet", "--end-of-options", `${revision}^{commit}`],
    { cwd: repositoryPath, encoding: "utf8", shell: false, env: localGitEnvironment(process.env) },
  );
  const sha = result.status === 0 ? result.stdout.trim() : "";
  return /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u.test(sha) ? sha : undefined;
}

export function resolveCommit(repositoryPath: string, revision: string): string {
  const sha = tryResolveCommit(repositoryPath, revision);
  if (sha === undefined)
    throw new ReviewLocalFailure(
      `revision ${JSON.stringify(revision)} does not resolve to a commit in ${repositoryPath}`,
    );
  return sha;
}

export function resolveDefaultBase(repositoryPath: string): string {
  for (const ref of ["refs/remotes/origin/HEAD", "refs/heads/main", "refs/heads/master"]) {
    const sha = tryResolveCommit(repositoryPath, ref);
    if (sha !== undefined) return sha;
  }
  return resolveCommit(repositoryPath, "HEAD");
}

// Check the opened descriptor so a FIFO cannot block the CLI and a path swap cannot bypass the check.
export function readRegularTextFile(flag: string, path: string): string {
  let bytes: Buffer;
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      throw new ReviewLocalFailure(`${flag} ${JSON.stringify(path)} is not a regular file`);
    }
    bytes = readFileSync(fd);
  } catch (error) {
    if (error instanceof ReviewLocalFailure) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    throw new ReviewLocalFailure(
      `${flag} ${JSON.stringify(path)} cannot be read${code === undefined ? "" : ` (${code})`}`,
    );
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new ReviewLocalFailure(`${flag} ${JSON.stringify(path)} is not valid UTF-8 text`);
  }
  if (text.trim().length === 0) {
    throw new ReviewLocalFailure(`${flag} ${JSON.stringify(path)} is empty`);
  }
  return text;
}

export function repositoryTopLevel(path: string): string {
  const result = spawnSync("git", ["rev-parse", "--show-toplevel"], {
    cwd: path,
    encoding: "utf8",
    shell: false,
    env: localGitEnvironment(process.env),
  });
  const topLevel = result.status === 0 ? result.stdout.trim() : "";
  if (result.error !== undefined || topLevel.length === 0) {
    // Git's own reason matters: "dubious ownership" needs a different fix than a wrong path.
    const reason = (result.error?.message ?? result.stderr ?? "").trim();
    throw new ReviewLocalFailure(
      `${path} is not a usable Git checkout${reason.length === 0 ? "" : `: ${reason}`}`,
    );
  }
  return topLevel;
}

export function failureReason(error: unknown): string {
  if (error instanceof EngineExecutionError) {
    return `engine failure ${error.code}: ${error.message}${
      error.operatorDiagnostic === null ? "" : ` (${error.operatorDiagnostic})`
    }`;
  }
  if (error instanceof ReviewWorkflowError) return `${error.code}: ${error.message}`;
  // Operator-fixable setup problems (LocalReviewSetupError) carry the full actionable text.
  if (error instanceof Error) return error.message;
  return "unknown error";
}

export function redactSecrets(text: string, secrets: readonly string[]): string {
  return secrets.reduce((current, secret) => current.split(secret).join("[redacted]"), text);
}

export function failureCode(error: unknown, fallback = "local_review_failed"): string {
  if (error instanceof EngineExecutionError) return error.code;
  if (error instanceof ReviewWorkflowError) return error.code;
  if (error instanceof AnalysisContainerNotStartedError) return "container_not_started";
  if (error instanceof LocalReviewSetupError) return "setup_error";
  if (
    error instanceof Error &&
    "code" in error &&
    typeof (error as { readonly code?: unknown }).code === "string"
  ) {
    return (error as { readonly code: string }).code;
  }
  return fallback;
}

export function resolveEffectiveSandbox(
  base: AnalysisContainerResources,
  options: LocalReviewLimits,
): AnalysisContainerResources {
  if (
    options.memoryMb === undefined &&
    options.cpus === undefined &&
    options.pidsLimit === undefined
  ) {
    return base;
  }
  const memoryBytes =
    options.memoryMb === undefined ? base.memoryBytes : options.memoryMb * 1024 * 1024;
  const maxWorkspace = Math.max(
    1024 * 1024,
    memoryBytes - base.tmpBytes - analysisContainerProcessFloorBytes,
  );
  return resolveAnalysisContainerResources({
    ...base,
    memoryBytes,
    workspaceBytes: Math.min(base.workspaceBytes, maxWorkspace),
    ...(options.cpus === undefined ? {} : { cpus: options.cpus }),
    ...(options.pidsLimit === undefined ? {} : { pidsLimit: options.pidsLimit }),
  });
}

export function resolveLocalReviewImages(
  provider: LocalReviewProvider,
  runtime: ClaudeRuntimeMode,
  options: { readonly image?: string; readonly computeImage?: string; readonly pull: boolean },
  dependencies: ReviewLocalDependencies,
): { readonly providerImage: string; readonly computeImage: string } {
  const resolveImage = dependencies.resolveImage ?? resolveDigestPinnedImage;
  const assertImageRuntime = dependencies.assertImageRuntime ?? assertClaudeImageRuntime;
  const imageRuntime = provider === "claude" ? { runtime } : {};
  const providerImage = resolveImage({
    ...(options.image === undefined ? {} : { image: options.image }),
    defaultTag: defaultLocalReviewImage(provider, runtime),
    pull: options.pull,
    ...imageRuntime,
  });
  if (provider === "claude") assertImageRuntime({ image: providerImage, runtime });
  const computeImage =
    options.computeImage === undefined
      ? providerImage
      : resolveImage({
          image: options.computeImage,
          defaultTag: defaultLocalReviewImage(provider, runtime),
          pull: options.pull,
          ...imageRuntime,
        });
  return { providerImage, computeImage };
}
