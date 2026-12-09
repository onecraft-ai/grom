import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { tmpdir } from "node:os";

export function resolveHostStatePath(environment: NodeJS.ProcessEnv = process.env): string | null {
  const configured = environment.GROM_HOST_STATE_PATH;
  if (configured === undefined) return null;
  if (!isAbsolute(configured)) throw new Error("GROM_HOST_STATE_PATH must be absolute");
  const path = realpathSync(configured);
  if (!statSync(path).isDirectory()) throw new Error("GROM_HOST_STATE_PATH must be a directory");
  return path;
}

// The configured path may not exist yet (the sink creates the log directory itself), so prefix
// existence is determined with `lstatSync` and symlinks are resolved manually: `realpathSync` fails
// on a dangling one, and the raw link name hides the real parent.
function resolveAgainstFilesystem(path: string, hops = 0): string {
  const missing: string[] = [];
  let existing = path;
  let entry = lstatSync(existing, { throwIfNoEntry: false });
  while (entry === undefined) {
    const parent = dirname(existing);
    if (parent === existing) return path;
    missing.unshift(basename(existing));
    existing = parent;
    entry = lstatSync(existing, { throwIfNoEntry: false });
  }
  if (entry.isSymbolicLink() && hops < 32) {
    const target = readlinkSync(existing);
    const absolute = isAbsolute(target) ? target : join(dirname(existing), target);
    return join(resolveAgainstFilesystem(absolute, hops + 1), ...missing);
  }
  return join(realpathSync(existing), ...missing);
}

// `outside-snapshots` is for paths normally mounted outside state (`/etc/grom`, `/run/secrets`):
// the first boundary does not apply to them, while the second is mandatory for any configured path.
export function assertHostVisiblePath(
  path: string,
  hostStatePath: string | null,
  label: string,
  boundary: "inside-state" | "outside-snapshots" = "inside-state",
): void {
  if (hostStatePath === null) return;
  const resolved = resolveAgainstFilesystem(path);
  if (
    boundary === "inside-state" &&
    resolved !== hostStatePath &&
    !resolved.startsWith(`${hostStatePath}/`)
  ) {
    throw new Error(`${label} must be inside GROM_HOST_STATE_PATH`);
  }
  // Cleanup removes everything it finds under the snapshot parent, so a durable path inside it
  // disappears on the next startup, deleting the database while it is already open.
  const snapshots = join(hostStatePath, "snapshots");
  if (resolved === snapshots || resolved.startsWith(`${snapshots}/`)) {
    throw new Error(`${label} must be outside the analysis snapshot parent`);
  }
}

export interface AbandonedSnapshotSweep {
  readonly removed: readonly string[];
  readonly failures: readonly unknown[];
}

// The snapshot directory is removed by the owning run's `finally`, but a killed process never runs it.
// Disk hygiene must never prevent the coordinator from starting, so a per-entry failure is
// returned to the caller instead of being thrown.
export function sweepAbandonedSnapshots(
  environment: NodeJS.ProcessEnv = process.env,
): AbandonedSnapshotSweep {
  const hostStatePath = resolveHostStatePath(environment);
  if (hostStatePath === null) return { removed: [], failures: [] };
  const parent = join(hostStatePath, "snapshots");
  const removed: string[] = [];
  const failures: unknown[] = [];
  let abandoned: readonly string[];
  try {
    abandoned = existsSync(parent) ? readdirSync(parent) : [];
  } catch (error) {
    return { removed, failures: [error] };
  }
  for (const entry of abandoned) {
    try {
      rmSync(join(parent, entry), { recursive: true, force: true });
      removed.push(entry);
    } catch (error) {
      failures.push(error);
    }
  }
  return { removed, failures };
}

function createStateDirectory(
  parentName: "snapshots" | "operator",
  prefix: string,
  environment: NodeJS.ProcessEnv,
): string {
  const hostStatePath = resolveHostStatePath(environment);
  const parent = hostStatePath === null ? tmpdir() : join(hostStatePath, parentName);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const path = mkdtempSync(join(parent, prefix));
  chmodSync(path, 0o755);
  return path;
}

export function createAnalysisSnapshotDirectory(
  prefix: string,
  environment: NodeJS.ProcessEnv = process.env,
): string {
  return createStateDirectory("snapshots", prefix, environment);
}

// Operator diagnostics are not analysis, and their directory need not share a parent with cleanup;
// they clean up after themselves because `sweepAbandonedSnapshots` does not reach here.
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

export function writeLocalOwnerMarker(directory: string, pid: number = process.pid): void {
  writeFileSync(
    join(directory, ".grom-owner.json"),
    JSON.stringify({ pid, startedAtMs: Date.now() }),
    { mode: 0o600 },
  );
}

export function createOperatorProbeDirectory(
  prefix: string,
  environment: NodeJS.ProcessEnv = process.env,
): string {
  const path = createStateDirectory("operator", prefix, environment);
  writeLocalOwnerMarker(path);
  return path;
}

export function sweepAbandonedLocalDirectories(
  environment: NodeJS.ProcessEnv = process.env,
): number {
  const hostStatePath = resolveHostStatePath(environment);
  const roots =
    hostStatePath === null
      ? [tmpdir()]
      : [join(hostStatePath, "operator"), join(hostStatePath, "snapshots")];
  let removed = 0;
  for (const parent of roots) {
    let entries: readonly string[];
    try {
      entries = existsSync(parent) ? readdirSync(parent) : [];
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (
        !entry.startsWith("grom-review-local-") &&
        !entry.startsWith("grom-review-plan-") &&
        !entry.startsWith("grom-git-review-") &&
        !entry.startsWith("grom-git-snapshot-") &&
        !entry.startsWith("grom-provider-control-") &&
        !entry.startsWith("grom-claude-control-")
      ) {
        continue;
      }
      const directory = join(parent, entry);
      const markerPath = join(directory, ".grom-owner.json");
      let parsed: unknown;
      try {
        parsed = JSON.parse(readFileSync(markerPath, "utf8"));
      } catch {
        continue;
      }
      const pid =
        parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>).pid
          : undefined;
      if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid < 1) continue;
      if (isProcessAlive(pid)) continue;
      try {
        rmSync(directory, { recursive: true, force: true });
        removed += 1;
      } catch {
        // Best-effort sweep for orphaned local probe directories.
      }
    }
  }
  return removed;
}
