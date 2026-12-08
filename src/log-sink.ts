import {
  closeSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";
import { assertHostVisiblePath, resolveHostStatePath } from "./runtime-paths.js";

const defaultFileStem = "grom";
// Letters and single hyphens only: a digit in the stem would let one stream's archive pattern claim
// another stream's archives (for example `grom-1.jsonl` against `grom-<timestamp>.jsonl`).
const fileStemPattern = /^[a-z]+(?:-[a-z]+)*$/u;

export interface LogRotationOptions {
  readonly maxFileBytes: number;
  readonly maxFiles: number;
  readonly maxTotalBytes: number;
}

export interface LogFileOptions extends LogRotationOptions {
  readonly directory: string;
}

export interface RotatingFileSink {
  write(line: string): void;
  close(): void;
}

function readMinimumInteger(
  environment: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  minimum: number,
): number {
  const raw = environment[name];
  if (raw === undefined) return fallback;
  if (!/^[0-9]+$/.test(raw)) {
    throw new Error(`${name} must be an integer >= ${minimum}`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new Error(`${name} must be an integer >= ${minimum}`);
  }
  return value;
}

export function loadLogRotationOptions(
  environment: NodeJS.ProcessEnv = process.env,
): LogRotationOptions {
  const maxFileMib = readMinimumInteger(environment, "GROM_LOG_MAX_FILE_MIB", 32, 1);
  const maxFiles = readMinimumInteger(environment, "GROM_LOG_MAX_FILES", 16, 2);
  const maxTotalMib = readMinimumInteger(environment, "GROM_LOG_MAX_TOTAL_MIB", 512, 2);
  if (maxTotalMib < maxFileMib * 2) {
    throw new Error("GROM_LOG_MAX_TOTAL_MIB must be at least twice GROM_LOG_MAX_FILE_MIB");
  }
  return {
    maxFileBytes: maxFileMib * 1024 * 1024,
    maxFiles,
    maxTotalBytes: maxTotalMib * 1024 * 1024,
  };
}

export function loadLogFileOptions(
  environment: NodeJS.ProcessEnv = process.env,
): LogFileOptions | undefined {
  const enabled = environment.GROM_LOG_FILE_ENABLED;
  if (enabled !== undefined && enabled !== "true" && enabled !== "false") {
    throw new Error("GROM_LOG_FILE_ENABLED must be true or false");
  }
  if (enabled === "false") return undefined;

  const hostStatePath = environment.GROM_HOST_STATE_PATH;
  const configured = environment.GROM_LOG_DIRECTORY;
  const directory =
    configured ?? (hostStatePath === undefined ? undefined : join(hostStatePath, "logs"));
  if (directory === undefined) return undefined;
  if (!isAbsolute(directory)) throw new Error("GROM_LOG_DIRECTORY must be absolute");
  // Snapshot cleanup removes everything under its parent: the log descriptor stays valid, so the
  // incarnation's entire durable log would silently go to an unlinked inode.
  assertHostVisiblePath(directory, resolveHostStatePath(environment), "GROM_LOG_DIRECTORY");

  return {
    directory,
    ...loadLogRotationOptions(environment),
  };
}

function compareKey(name: string): number {
  const match = /Z(?:-(\d+))?\.jsonl$/u.exec(name);
  return match === null ? 0 : Number(match[1] ?? 0);
}

// Same-millisecond rotations append `-N`; plain lexical order would rank `-1` before the
// unsuffixed (older) archive and prune the newest one.
function compareArchiveNames(left: string, right: string): number {
  const parse = (name: string): readonly [string, number] => {
    const match = /^(.*?Z)(?:-(\d+))?\.jsonl$/u.exec(name);
    return match === null ? [name, 0] : [match[1] as string, Number(match[2] ?? 0)];
  };
  const [leftStamp, leftSuffix] = parse(left);
  const [rightStamp, rightSuffix] = parse(right);
  if (leftStamp !== rightStamp) return leftStamp < rightStamp ? -1 : 1;
  return leftSuffix - rightSuffix;
}

export function createRotatingFileSink(
  options: LogFileOptions & {
    readonly now?: () => Date;
    readonly onFailure?: (error: unknown) => void;
    readonly fileStem?: string;
  },
): RotatingFileSink {
  const now = options.now ?? (() => new Date());
  const fileStem = options.fileStem ?? defaultFileStem;
  if (!fileStemPattern.test(fileStem)) {
    throw new Error("log file stem must be lowercase letters separated by single hyphens");
  }
  const archivePattern = new RegExp(`^${fileStem}-[0-9TZ.-]+\\.jsonl$`, "u");
  const path = join(options.directory, `${fileStem}.jsonl`);
  mkdirSync(options.directory, { recursive: true, mode: 0o700 });
  let descriptor: number | null = openSync(path, "a", 0o600);
  let currentBytes = statSync(path).size;
  let reportedFailure = false;

  const prune = (): void => {
    const archives = readdirSync(options.directory)
      .filter((name) => archivePattern.test(name))
      .sort(compareArchiveNames);
    let total = archives.reduce(
      (sum, name) => sum + statSync(join(options.directory, name)).size,
      0,
    );
    const archiveBudget = options.maxTotalBytes - options.maxFileBytes;
    while (archives.length > options.maxFiles - 1 || total > archiveBudget) {
      const oldest = archives.shift();
      if (oldest === undefined) break;
      const oldestPath = join(options.directory, oldest);
      total -= statSync(oldestPath).size;
      unlinkSync(oldestPath);
    }
  };

  const rotate = (): void => {
    if (descriptor !== null) closeSync(descriptor);
    descriptor = null;
    const stamp = now().toISOString().replace(/:/gu, "-");
    // Pruned names must not be reused: the next suffix is one past the highest one on disk for
    // this stamp, so archive order always follows rotation order.
    const sameStamp = readdirSync(options.directory).filter(
      (name) => archivePattern.test(name) && name.startsWith(`${fileStem}-${stamp}`),
    );
    const highest = sameStamp.reduce((top, name) => Math.max(top, compareKey(name)), -1);
    const archive = join(
      options.directory,
      highest < 0
        ? `${fileStem}-${stamp}.jsonl`
        : `${fileStem}-${stamp}-${String(highest + 1)}.jsonl`,
    );
    renameSync(path, archive);
    prune();
    descriptor = openSync(path, "a", 0o600);
    currentBytes = 0;
  };

  return {
    write(line: string): void {
      if (descriptor === null) return;
      const payload = Buffer.from(`${line}\n`, "utf8");
      try {
        if (currentBytes > 0 && currentBytes + payload.byteLength > options.maxFileBytes) rotate();
        for (let written = 0; written < payload.byteLength; ) {
          written += writeSync(descriptor as number, payload, written);
        }
        currentBytes += payload.byteLength;
      } catch (error) {
        if (descriptor !== null) {
          try {
            closeSync(descriptor);
          } catch {
            // the descriptor is already unusable
          }
        }
        descriptor = null;
        if (!reportedFailure) {
          reportedFailure = true;
          options.onFailure?.(error);
        }
      }
    },
    close(): void {
      if (descriptor === null) return;
      closeSync(descriptor);
      descriptor = null;
    },
  };
}

export function composeLogSinks(
  sinks: readonly ((line: string) => void)[],
): (line: string) => void {
  return (line: string) => {
    for (const sink of sinks) {
      try {
        sink(line);
      } catch {
        // a broken sink must never silence the others
      }
    }
  };
}
