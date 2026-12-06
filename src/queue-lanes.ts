import { posix } from "node:path";

const lockfiles = new Set([
  "package-lock.json",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "Cargo.lock",
  "go.sum",
  "poetry.lock",
  "uv.lock",
  "Pipfile.lock",
  "Gemfile.lock",
  "composer.lock",
  "mix.lock",
]);

const barrierDirectories = new Set([".github", ".grom", ".buildkite", ".circleci"]);

const defaultBarrierGlobs = [
  ".*",
  "*.json",
  "*.yaml",
  "*.yml",
  "*.toml",
  "*.ini",
  "*.cfg",
  "*.conf",
  "*.config",
  "*.config.*",
  "Dockerfile*",
  "Makefile",
  "GNUmakefile",
  "Jenkinsfile",
  "CODEOWNERS",
  "go.mod",
  "WORKSPACE*",
  "BUILD*",
];

export interface QueueLaneItem {
  readonly prNumber: number;
  // Null indicates unavailable or ambiguous changed-path evidence.
  readonly changedPaths: readonly string[] | null;
}

export type QueueBarrierReason =
  | "paths_unavailable"
  | "invalid_path"
  | "barrier_directory"
  | "lockfile"
  | "barrier_glob";

export interface QueueBarrierDiagnostic {
  readonly prNumber: number;
  readonly reason: QueueBarrierReason;
  // Null only when changed-path evidence is unavailable.
  readonly matchedPath: string | null;
}

export interface QueueLane<T extends QueueLaneItem> {
  readonly key: string;
  readonly barrier: boolean;
  readonly items: readonly T[];
  // Present on the global barrier lane, ordered like its items.
  readonly barrierReasons?: readonly QueueBarrierDiagnostic[];
}

function validPath(path: string): boolean {
  return (
    path.isWellFormed() &&
    !path.includes("\0") &&
    !path.includes("\uFFFD") &&
    path.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..")
  );
}

// A wildcard consumes zero or more parts. At the path level, only a whole ** segment
// can consume directories. Literal comparisons include dotfiles and preserve casing.
function matchParts(
  parts: readonly string[],
  pattern: readonly string[],
  wildcard: string,
  matches: (part: string, token: string) => boolean,
): boolean {
  let reachable = [true, ...parts.map(() => false)];
  for (const token of pattern) {
    const next = [token === wildcard && reachable[0] === true];
    for (const [index, part] of parts.entries()) {
      next.push(
        token === wildcard
          ? reachable[index + 1] === true || next[index] === true
          : reachable[index] === true && matches(part, token),
      );
    }
    reachable = next;
  }
  return reachable[parts.length] === true;
}

function matchesBarrierGlob(segments: readonly string[], pattern: readonly string[]): boolean {
  return matchParts(segments, pattern, "**", (segment, token) =>
    matchParts(
      [...segment],
      [...token],
      "*",
      (character, expected) => expected === "?" || character === expected,
    ),
  );
}

export function partitionQueueLanes<T extends QueueLaneItem>(
  items: readonly T[],
  options: {
    readonly depth?: number;
    readonly prefixes?: readonly { readonly prefix: string; readonly key: string }[];
    readonly barrierGlobs?: readonly string[];
  } = {},
): QueueLane<T>[] {
  const depth = options.depth ?? 2;
  if (!Number.isSafeInteger(depth) || depth < 1) throw new RangeError("Invalid lane depth");
  const rules = [...(options.prefixes ?? [])].sort((a, b) => b.prefix.length - a.prefix.length);
  const globs = [...defaultBarrierGlobs, ...(options.barrierGlobs ?? [])].map((glob) =>
    glob.split("/"),
  );
  const parents = new Map<string, string>();

  function root(key: string): string {
    let parent = parents.get(key) ?? key;
    while (parent !== key) {
      const grandparent = parents.get(parent) ?? parent;
      parents.set(key, grandparent);
      key = parent;
      parent = grandparent;
    }
    return key;
  }

  function unite(left: string, right: string): void {
    const a = root(left);
    const b = root(right);
    if (a < b) parents.set(b, a);
    if (b < a) parents.set(a, b);
  }

  function barrierReason(path: string): QueueBarrierReason | null {
    if (!validPath(path)) return "invalid_path";
    if (barrierDirectories.has(path.split("/", 1)[0] ?? "")) return "barrier_directory";
    if (lockfiles.has(posix.basename(path))) return "lockfile";
    if (globs.some((glob) => matchesBarrierGlob(path.split("/"), glob))) return "barrier_glob";
    return null;
  }

  const barrierItems: { item: T; diagnostic: QueueBarrierDiagnostic }[] = [];
  const keyedItems: { item: T; key: string }[] = [];
  const pathKeys = new Map<string, string>();
  for (const item of items) {
    const { prNumber, changedPaths: paths } = item;
    if (paths === null) {
      barrierItems.push({
        item,
        diagnostic: { prNumber, reason: "paths_unavailable", matchedPath: null },
      });
      continue;
    }
    // Report the first offending path in the order the diff supplied it.
    let diagnostic: QueueBarrierDiagnostic | null = null;
    for (const matchedPath of paths) {
      const reason = barrierReason(matchedPath);
      if (reason !== null) {
        diagnostic = { prNumber, reason, matchedPath };
        break;
      }
    }
    if (diagnostic !== null) {
      barrierItems.push({ item, diagnostic });
      continue;
    }
    const keys = paths.map((path) => {
      const segments = path.split("/");
      const rule = rules.find(({ prefix }) => path === prefix || path.startsWith(`${prefix}/`));
      const directory = segments.slice(0, Math.min(depth, segments.length - 1)).join("/") || "/";
      const prefix = rule?.key ?? directory;
      // The global barrier owns this ID even when a regular directory is named "global".
      const key = prefix === "global" ? "global/" : prefix;
      pathKeys.set(path, key);
      return key;
    });
    const first = keys[0] ?? "/";
    for (const key of keys) unite(first, key);
    keyedItems.push({ item, key: first });
  }

  // A file and its descendant can conflict even when their configured lane keys differ.
  for (const [path, key] of pathKeys) {
    for (
      let slash = path.lastIndexOf("/");
      slash !== -1;
      slash = path.lastIndexOf("/", slash - 1)
    ) {
      const ancestor = pathKeys.get(path.slice(0, slash));
      if (ancestor !== undefined) unite(key, ancestor);
    }
  }

  const groups = new Map<string, T[]>();
  for (const { item, key } of keyedItems) {
    const id = root(key);
    const group = groups.get(id) ?? [];
    group.push(item);
    groups.set(id, group);
  }

  const lanes: QueueLane<T>[] = [...groups.keys()].sort().map((key) => ({
    key,
    barrier: false,
    items: (groups.get(key) ?? []).sort((a, b) => a.prNumber - b.prNumber),
  }));
  if (barrierItems.length > 0) {
    barrierItems.sort((a, b) => a.item.prNumber - b.item.prNumber);
    lanes.push({
      key: "global",
      barrier: true,
      items: barrierItems.map(({ item }) => item),
      barrierReasons: barrierItems.map(({ diagnostic }) => diagnostic),
    });
  }
  return lanes;
}
