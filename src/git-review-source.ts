import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  createReadStream,
  createWriteStream,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import { pipeline } from "node:stream/promises";
import { StringDecoder } from "node:string_decoder";
import { maxAnalysisWorkspaceBytes } from "./analysis-container.js";
import {
  execFileAsync,
  git,
  gitArguments,
  gitEnvironment,
  gitFailure,
  splitNul,
  withTemporaryGitCredentials,
} from "./git-process.js";
import type { GitHubInstallationTokenSource } from "./github-app.js";
import type { InstructionSnapshot, SnapshotTreeEntry } from "./instruction-manifest.js";
import { createAnalysisSnapshotDirectory, writeLocalOwnerMarker } from "./runtime-paths.js";

const gitObjectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const repositoryCoordinate = /^[A-Za-z0-9_.-]{1,100}$/u;
const diffPageBytes = 128 * 1024;

type GitChangedFileStatus = "added" | "modified" | "removed" | "renamed" | "copied";

export interface GitChangedFile {
  readonly path: string;
  readonly previousPath?: string;
  readonly status: GitChangedFileStatus;
  readonly additions: number;
  readonly deletions: number;
}

export interface GitDiffAnchorRange {
  readonly path: string;
  readonly side: "LEFT" | "RIGHT";
  readonly startLine: number;
  readonly endLine: number;
}

interface GitDiffPage {
  readonly path: string;
  readonly inventoryDigest: string;
  readonly diffDigest: string;
  readonly cursor: number;
  readonly nextCursor: number | null;
  readonly content: string;
  readonly contentBase64: string;
}

interface GitChangesPage {
  readonly inventoryDigest: string;
  readonly total: number;
  readonly cursor: number;
  readonly nextCursor: number | null;
  readonly files: readonly GitChangedFile[];
}

interface GitDiffSection {
  readonly path: string;
  readonly start: number;
  readonly end: number;
}

export interface GitDiffStoreDescriptor {
  readonly path: string;
  readonly digest: string;
  readonly byteLength: number;
  readonly inventory: readonly GitChangedFile[];
  readonly inventoryDigest: string;
  readonly sections: readonly GitDiffSection[];
  readonly anchorRanges: readonly GitDiffAnchorRange[];
}

export class GitDiffStore {
  readonly path: string;
  readonly digest: string;
  readonly byteLength: number;
  readonly inventory: readonly GitChangedFile[];
  readonly inventoryDigest: string;
  readonly anchorRanges: readonly GitDiffAnchorRange[];
  readonly #sectionValues: readonly GitDiffSection[];
  readonly #sections: ReadonlyMap<string, GitDiffSection>;

  constructor(input: GitDiffStoreDescriptor) {
    this.path = input.path;
    this.digest = input.digest;
    this.byteLength = input.byteLength;
    this.inventory = input.inventory;
    this.inventoryDigest = input.inventoryDigest;
    this.anchorRanges = input.anchorRanges;
    this.#sectionValues = input.sections;
    this.#sections = new Map(input.sections.map((section) => [section.path, section]));
  }

  descriptor(): GitDiffStoreDescriptor {
    return {
      path: this.path,
      digest: this.digest,
      byteLength: this.byteLength,
      inventory: this.inventory,
      inventoryDigest: this.inventoryDigest,
      sections: this.#sectionValues,
      anchorRanges: this.anchorRanges,
    };
  }

  changes(cursor = 0, pageSize = 200): GitChangesPage {
    if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > this.inventory.length) {
      throw new Error("repo_changes cursor is invalid");
    }
    if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 500) {
      throw new Error("repo_changes page size is invalid");
    }
    const end = Math.min(this.inventory.length, cursor + pageSize);
    return {
      inventoryDigest: this.inventoryDigest,
      total: this.inventory.length,
      cursor,
      nextCursor: end < this.inventory.length ? end : null,
      files: this.inventory.slice(cursor, end),
    };
  }

  diff(path: string, cursor = 0): GitDiffPage {
    const section = this.#sections.get(path);
    if (section === undefined) throw new Error("changed path is absent from trusted diff");
    const length = section.end - section.start;
    if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > length) {
      throw new Error("repo_diff cursor is invalid");
    }
    const remaining = length - cursor;
    const bytes = Math.min(diffPageBytes, remaining);
    const content = Buffer.alloc(bytes);
    const descriptor = openSync(this.path, "r");
    try {
      const read = readSync(descriptor, content, 0, bytes, section.start + cursor);
      if (read !== bytes) throw new Error("trusted diff changed during review");
    } finally {
      closeSync(descriptor);
    }
    const nextCursor = cursor + bytes < length ? cursor + bytes : null;
    return {
      path,
      inventoryDigest: this.inventoryDigest,
      diffDigest: this.digest,
      cursor,
      nextCursor,
      content: content.toString("utf8"),
      contentBase64: content.toString("base64"),
    };
  }
}

interface GitReviewSource {
  readonly baseSha: string;
  readonly headSha: string;
  readonly mergeBaseSha: string;
  readonly baseSnapshot: InstructionSnapshot;
  // Authoritative configuration and instructions: the base itself unless the request named a
  // separate policy revision (the trunk merge base of a stacked layer).
  readonly policySnapshot: InstructionSnapshot;
  readonly controllerRepositoryPath: string;
  readonly workspacePath: string;
  readonly diff: GitDiffStore;
  readonly snapshotFiles: readonly { readonly path: string; readonly lineCount: number }[];
  readonly changedPathsSincePriorHead: readonly string[] | null;
  readonly omissions: readonly {
    readonly path: string;
    readonly reason: "submodule_unavailable" | "lfs_object_unavailable";
  }[];
  dispose(): void;
}

class LocalGitInstructionSnapshot implements InstructionSnapshot {
  readonly baseSha: string;
  readonly tree: readonly SnapshotTreeEntry[];
  readonly #repositoryPath: string;
  readonly #blobs: ReadonlyMap<string, SnapshotTreeEntry>;
  readonly #signal: AbortSignal;

  private constructor(input: {
    readonly repositoryPath: string;
    readonly baseSha: string;
    readonly tree: readonly SnapshotTreeEntry[];
    readonly signal: AbortSignal;
  }) {
    this.#repositoryPath = input.repositoryPath;
    this.baseSha = input.baseSha;
    this.tree = input.tree;
    this.#signal = input.signal;
    this.#blobs = new Map(
      input.tree.filter(({ type }) => type === "blob").map((entry) => [entry.path, entry]),
    );
  }

  static async create(
    repositoryPath: string,
    baseSha: string,
    signal: AbortSignal,
  ): Promise<LocalGitInstructionSnapshot> {
    const output = await git(
      repositoryPath,
      ["ls-tree", "-r", "-t", "-z", "--full-tree", baseSha],
      {
        signal,
      },
    );
    const tree = splitNul(output).flatMap((record): readonly SnapshotTreeEntry[] => {
      const tab = record.indexOf("\t");
      if (tab < 0) throw new Error("git base tree output is invalid");
      const metadata = record.slice(0, tab).split(" ");
      const path = record.slice(tab + 1);
      const mode = metadata[0];
      const type = metadata[1];
      const sha = metadata[2];
      if (path.length === 0 || sha === undefined || !gitObjectId.test(sha)) {
        throw new Error("git base tree output is invalid");
      }
      if (type === "commit" && mode === "160000") return [];
      if (type === "tree" && mode === "040000") return [{ path, type, sha, mode }];
      if (type === "blob" && ["100644", "100755", "120000"].includes(mode ?? "")) {
        return [{ path, type, sha, mode: mode as "100644" | "100755" | "120000" }];
      }
      throw new Error("git base tree entry is unsupported");
    });
    return new LocalGitInstructionSnapshot({ repositoryPath, baseSha, tree, signal });
  }

  async read(path: string): Promise<{ readonly blobSha: string; readonly content: string }> {
    const entry = this.#blobs.get(path);
    if (entry === undefined) throw new Error(`exact-base path is absent: ${path}`);
    const content = await git(this.#repositoryPath, ["cat-file", "blob", entry.sha], {
      signal: this.#signal,
    });
    return { blobSha: entry.sha, content };
  }
}

interface GitReviewSourceRequest {
  readonly owner: string;
  readonly name: string;
  readonly pullRequestNumber: number;
  readonly baseRef: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly policyBaseSha?: string;
  readonly priorHeadSha?: string;
  readonly knownSecrets: readonly string[];
  readonly signal: AbortSignal;
}

export type GitReviewSourceFactory = (request: GitReviewSourceRequest) => Promise<GitReviewSource>;

interface GitSnapshotSourceRequest {
  readonly owner: string;
  readonly name: string;
  readonly sha: string;
  readonly knownSecrets: readonly string[];
  readonly signal: AbortSignal;
}

export interface GitSnapshotSource {
  readonly sha: string;
  readonly workspacePath: string;
  readonly sourcesAdvisory?: string;
  dispose(): void;
}

export type GitSnapshotSourceFactory = (
  request: GitSnapshotSourceRequest,
) => Promise<GitSnapshotSource>;

function digest(value: string | Buffer): string {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

function readLocalSourcesAdvisory(root: string): string | undefined {
  const path = join(root, ".grom", "sources.md");
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error(".grom/sources.md must be a regular exact-base file");
    }
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function assertObjectId(value: string, label: string): void {
  if (!gitObjectId.test(value)) throw new Error(`${label} is invalid`);
}

function parseNameStatus(
  value: string,
): readonly Omit<GitChangedFile, "additions" | "deletions">[] {
  const fields = splitNul(value);
  const result: Omit<GitChangedFile, "additions" | "deletions">[] = [];
  for (let index = 0; index < fields.length; ) {
    const marker = fields[index++];
    if (marker === undefined) throw new Error("git name-status output is invalid");
    const code = marker[0];
    const status: GitChangedFileStatus =
      code === "A"
        ? "added"
        : code === "M" || code === "T" || code === "U"
          ? "modified"
          : code === "D"
            ? "removed"
            : code === "R"
              ? "renamed"
              : code === "C"
                ? "copied"
                : (() => {
                    throw new Error("git name-status output has an unsupported status");
                  })();
    const first = fields[index++];
    if (first === undefined || first.length === 0) {
      throw new Error("git name-status output is invalid");
    }
    if (status === "renamed" || status === "copied") {
      const path = fields[index++];
      if (path === undefined || path.length === 0) {
        throw new Error("git name-status rename output is invalid");
      }
      result.push({ path, previousPath: first, status });
    } else {
      result.push({ path: first, status });
    }
  }
  return result;
}

function parseCount(value: string): number {
  if (value === "-") return 0;
  if (!/^(?:0|[1-9][0-9]*)$/u.test(value)) throw new Error("git numstat output is invalid");
  const result = Number(value);
  if (!Number.isSafeInteger(result)) throw new Error("git numstat count is unsafe");
  return result;
}

function parseNumstat(
  value: string,
): ReadonlyMap<string, { additions: number; deletions: number }> {
  const fields = splitNul(value);
  const result = new Map<string, { additions: number; deletions: number }>();
  for (let index = 0; index < fields.length; ) {
    const record = fields[index++];
    if (record === undefined) throw new Error("git numstat output is invalid");
    const firstTab = record.indexOf("\t");
    const secondTab = record.indexOf("\t", firstTab + 1);
    if (firstTab < 0 || secondTab < 0) throw new Error("git numstat output is invalid");
    const additions = parseCount(record.slice(0, firstTab));
    const deletions = parseCount(record.slice(firstTab + 1, secondTab));
    const directPath = record.slice(secondTab + 1);
    let path: string;
    if (directPath.length > 0) {
      path = directPath;
    } else {
      const previousPath = fields[index++];
      path = fields[index++] ?? "";
      if (previousPath === undefined || previousPath.length === 0 || path.length === 0) {
        throw new Error("git numstat rename output is invalid");
      }
    }
    if (result.has(path)) throw new Error("git numstat contains duplicate paths");
    result.set(path, { additions, deletions });
  }
  return result;
}

async function inventory(
  repositoryPath: string,
  mergeBaseSha: string,
  headSha: string,
  signal: AbortSignal,
): Promise<readonly GitChangedFile[]> {
  const common = ["--find-renames", "--find-copies", mergeBaseSha, headSha] as const;
  const parent = dirname(repositoryPath);
  const statusPath = join(parent, "name-status.z");
  const numstatPath = join(parent, "numstat.z");
  try {
    await Promise.all([
      writeGitOutput(
        repositoryPath,
        ["diff", "--name-status", "-z", ...common],
        statusPath,
        signal,
      ),
      writeGitOutput(repositoryPath, ["diff", "--numstat", "-z", ...common], numstatPath, signal),
    ]);
    const parsedCounts = parseNumstat(readFileSync(numstatPath, "utf8"));
    const files = parseNameStatus(readFileSync(statusPath, "utf8")).map((file) => {
      const count = parsedCounts.get(file.path);
      if (count === undefined) throw new Error("git inventory sources disagree");
      return { ...file, ...count };
    });
    if (files.length !== parsedCounts.size) throw new Error("git inventory sources disagree");
    return files;
  } finally {
    rmSync(statusPath, { force: true });
    rmSync(numstatPath, { force: true });
  }
}

async function writeGitOutput(
  repositoryPath: string,
  argumentsValue: readonly string[],
  path: string,
  signal: AbortSignal,
): Promise<void> {
  const child = spawn("git", gitArguments(repositoryPath, argumentsValue), {
    stdio: ["ignore", "pipe", "pipe"],
    env: gitEnvironment(dirname(repositoryPath)),
    signal,
  });
  if (child.stdout === null || child.stderr === null) throw new Error("git diff pipes are absent");
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    if (stderr.length < 64 * 1024) stderr += chunk;
  });
  const exited = new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`git diff failed (${String(code ?? signal)}): ${stderr.trim()}`));
    });
  });
  await Promise.all([
    pipeline(child.stdout, createWriteStream(path, { flags: "wx", mode: 0o600 })),
    exited,
  ]);
}

async function writeDiff(
  repositoryPath: string,
  mergeBaseSha: string,
  headSha: string,
  path: string,
  signal: AbortSignal,
): Promise<void> {
  await writeGitOutput(
    repositoryPath,
    ["diff", "--binary", "--full-index", "--find-renames", "--find-copies", mergeBaseSha, headSha],
    path,
    signal,
  );
}

// A local review is a filesystem-only operation: a partial clone would otherwise satisfy a missing
// object by fetching from its promisor remote. Only the `file` transport stays allowed, which also
// covers Git versions that predate GIT_NO_LAZY_FETCH.
export function localGitEnvironment(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...base,
    GIT_TERMINAL_PROMPT: "0",
    GIT_ALLOW_PROTOCOL: "file",
    GIT_NO_LAZY_FETCH: "1",
  };
}

async function analyzeDiffFile(
  path: string,
  inventoryValue: readonly GitChangedFile[],
  signal?: AbortSignal,
): Promise<{
  readonly offsets: readonly number[];
  readonly anchorRanges: readonly GitDiffAnchorRange[];
  readonly digest: string;
}> {
  const hash = createHash("sha256");
  const marker = Buffer.from("\ndiff --git ");
  const offsets: number[] = [];
  const result: GitDiffAnchorRange[] = [];
  let carry: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  let consumed = 0;
  const decoder = new StringDecoder("utf8");
  let lineChunks: string[] = [];
  let fileIndex = -1;
  const processLine = (rawLine: string): void => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.startsWith("diff --git ")) {
      fileIndex += 1;
      return;
    }
    if (!line.startsWith("@@ ")) return;
    const match = /^@@ -([0-9]+)(?:,([0-9]+))? \+([0-9]+)(?:,([0-9]+))? @@/u.exec(line);
    const file = inventoryValue[fileIndex];
    if (match === null || file === undefined) throw new Error("git patch hunk is invalid");
    const leftStart = Number(match[1]);
    const leftCount = match[2] === undefined ? 1 : Number(match[2]);
    const rightStart = Number(match[3]);
    const rightCount = match[4] === undefined ? 1 : Number(match[4]);
    if (
      ![leftStart, leftCount, rightStart, rightCount].every(Number.isSafeInteger) ||
      leftCount < 0 ||
      rightCount < 0
    ) {
      throw new Error("git patch hunk is unsafe");
    }
    if (leftCount > 0) {
      result.push({
        path: file.previousPath ?? file.path,
        side: "LEFT",
        startLine: leftStart,
        endLine: leftStart + leftCount - 1,
      });
    }
    if (rightCount > 0) {
      result.push({
        path: file.path,
        side: "RIGHT",
        startLine: rightStart,
        endLine: rightStart + rightCount - 1,
      });
    }
  };
  for await (const value of createReadStream(path)) {
    if (signal?.aborted) throw new Error("git diff analysis was cancelled");
    const chunk = value as Buffer;
    hash.update(chunk);
    const combined = Buffer.concat([carry, chunk]);
    const absoluteStart = consumed - carry.length;
    if (consumed === 0 && combined.subarray(0, marker.length - 1).equals(marker.subarray(1))) {
      offsets.push(0);
    }
    let searchAt = 0;
    while (true) {
      const found = combined.indexOf(marker, searchAt);
      if (found < 0) break;
      const absolute = absoluteStart + found + 1;
      if (offsets.at(-1) !== absolute) offsets.push(absolute);
      searchAt = found + marker.length;
    }
    consumed += chunk.length;
    carry = combined.subarray(Math.max(0, combined.length - marker.length + 1));

    const decoded = decoder.write(chunk);
    let lineStart = 0;
    let nl = decoded.indexOf("\n");
    while (nl >= 0) {
      const piece = decoded.slice(lineStart, nl);
      if (lineChunks.length > 0) {
        lineChunks.push(piece);
        processLine(lineChunks.join(""));
        lineChunks = [];
      } else {
        processLine(piece);
      }
      lineStart = nl + 1;
      nl = decoded.indexOf("\n", lineStart);
    }
    if (lineStart < decoded.length) {
      lineChunks.push(decoded.slice(lineStart));
    }
  }
  const trailing = decoder.end();
  if (trailing.length > 0) lineChunks.push(trailing);
  if (lineChunks.length > 0) processLine(lineChunks.join(""));
  return {
    offsets,
    anchorRanges: result,
    digest: `sha256:${hash.digest("hex")}`,
  };
}

function inside(root: string, candidate: string): boolean {
  const value = relative(root, candidate);
  return value !== ".." && !value.startsWith("../") && !isAbsolute(value);
}

function workspaceRejection(
  message: string,
  entry?: {
    readonly kind: "broken_symlink" | "unsafe_symlink" | "unsupported_entry";
    readonly path: string;
  },
): Error {
  return Object.assign(new Error(message), {
    code: "workspace_content_rejected",
    ...(entry === undefined ? {} : { rejectedWorkspaceEntry: entry }),
  });
}

async function scanWorkspaceFile(
  absolute: string,
  path: string,
  secretBuffers: readonly Buffer[],
  maxSecretBytes: number,
  signal?: AbortSignal,
): Promise<{ readonly isLfs: boolean; readonly isBinary: boolean; readonly lines: number }> {
  let firstChunk = true;
  let isLfs = false;
  let isBinary = false;
  let newlines = 0;
  let lastByte = -1;
  let totalBytes = 0;
  let carry: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  for await (const value of createReadStream(absolute, { highWaterMark: 64 * 1024 })) {
    if (signal?.aborted) throw new Error("workspace scan was cancelled");
    const chunk = value as Buffer;
    totalBytes += chunk.length;
    if (firstChunk) {
      firstChunk = false;
      if (
        chunk
          .subarray(0, 256)
          .toString("utf8")
          .startsWith("version https://git-lfs.github.com/spec/v1\n")
      ) {
        isLfs = true;
      }
      if (chunk.subarray(0, 8_192).includes(0)) {
        isBinary = true;
      }
    }
    if (secretBuffers.length > 0) {
      const combined = carry.length === 0 ? chunk : Buffer.concat([carry, chunk]);
      if (secretBuffers.some((secret) => combined.includes(secret))) {
        throw workspaceRejection(
          `exact-head workspace contains controller credential material: ${path}`,
        );
      }
      if (maxSecretBytes > 1) {
        carry = combined.subarray(Math.max(0, combined.length - (maxSecretBytes - 1)));
      }
    }
    if (!isLfs && !isBinary) {
      for (const byte of chunk) if (byte === 10) newlines += 1;
      if (chunk.length > 0) lastByte = chunk.at(-1) ?? -1;
    }
  }
  const lines = totalBytes === 0 ? 0 : lastByte === 10 ? newlines : newlines + 1;
  return { isLfs, isBinary, lines };
}

async function scanWorkspace(
  workspacePath: string,
  knownSecrets: readonly string[],
  signal?: AbortSignal,
): Promise<{
  readonly files: readonly { readonly path: string; readonly lineCount: number }[];
  readonly omissions: readonly {
    readonly path: string;
    readonly reason: "lfs_object_unavailable";
  }[];
}> {
  const root = realpathSync(workspacePath);
  const files: { path: string; lineCount: number }[] = [];
  const omissions: Array<{ path: string; reason: "lfs_object_unavailable" }> = [];
  const secretBuffers = knownSecrets
    .filter((secret) => secret.length >= 8)
    .map((secret) => Buffer.from(secret, "utf8"));
  const maxSecretBytes = secretBuffers.reduce((max, buf) => Math.max(max, buf.length), 0);
  const visit = async (current: string): Promise<void> => {
    if (signal?.aborted) throw new Error("workspace scan was cancelled");
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (signal?.aborted) throw new Error("workspace scan was cancelled");
      const absolute = join(current, entry.name);
      const path = relative(root, absolute);
      if (entry.isSymbolicLink()) {
        let resolved: string;
        try {
          resolved = realpathSync(absolute);
        } catch {
          throw workspaceRejection(`exact-head workspace contains a broken symlink: ${path}`, {
            kind: "broken_symlink",
            path,
          });
        }
        if (isAbsolute(readlinkSync(absolute)) || !inside(root, resolved)) {
          throw workspaceRejection(`exact-head workspace contains an unsafe symlink: ${path}`, {
            kind: "unsafe_symlink",
            path,
          });
        }
        continue;
      }
      if (entry.isDirectory()) {
        await visit(absolute);
        continue;
      }
      if (!entry.isFile())
        throw workspaceRejection(`exact-head workspace contains an unsupported entry: ${path}`, {
          kind: "unsupported_entry",
          path,
        });
      const scanned = await scanWorkspaceFile(
        absolute,
        path,
        secretBuffers,
        maxSecretBytes,
        signal,
      );
      if (scanned.isLfs) {
        omissions.push({ path, reason: "lfs_object_unavailable" });
        continue;
      }
      if (!scanned.isBinary) files.push({ path, lineCount: scanned.lines });
    }
  };
  await visit(root);
  files.sort((left, right) => left.path.localeCompare(right.path));
  omissions.sort((left, right) => left.path.localeCompare(right.path));
  return { files, omissions };
}

async function gitlinkPaths(
  repositoryPath: string,
  headSha: string,
  signal: AbortSignal,
): Promise<readonly string[]> {
  return splitNul(
    await git(repositoryPath, ["ls-tree", "-r", "-z", "--full-tree", headSha], { signal }),
  ).flatMap((record) => {
    const tab = record.indexOf("\t");
    if (tab < 0) throw new Error("git head tree output is invalid");
    const metadata = record.slice(0, tab).split(" ");
    return metadata[0] === "160000" && metadata[1] === "commit" ? [record.slice(tab + 1)] : [];
  });
}

async function initializeBareRepository(
  root: string,
  signal: AbortSignal,
  objectFormat?: "sha256",
): Promise<string> {
  const repositoryPath = join(root, "objects.git");
  try {
    await execFileAsync(
      "git",
      [
        "init",
        "--bare",
        ...(objectFormat === undefined ? [] : [`--object-format=${objectFormat}`]),
        repositoryPath,
      ],
      {
        encoding: "utf8",
        env: gitEnvironment(root),
        signal,
      },
    );
  } catch (error) {
    throw gitFailure(["init"], error);
  }
  chmodSync(repositoryPath, 0o700);
  return repositoryPath;
}

// The prior head is a delta convenience, not an authority: an unreachable ref only suppresses the
// "missed earlier" label, and the run continues on the exact base and exact head.
async function pathsChangedSincePriorHead(input: {
  readonly repositoryPath: string;
  readonly priorHeadSha: string | undefined;
  readonly headSha: string;
  readonly signal: AbortSignal;
}): Promise<readonly string[] | null> {
  if (input.priorHeadSha === undefined) return null;
  const resolved = await git(input.repositoryPath, ["rev-parse", "refs/grom/prior-head^{commit}"], {
    signal: input.signal,
  }).catch(() => "");
  if (resolved.trim() !== input.priorHeadSha) return null;
  const names = await git(
    input.repositoryPath,
    ["diff", "--name-only", "--no-renames", "-z", input.priorHeadSha, input.headSha],
    { signal: input.signal },
  ).catch(() => null);
  return names === null ? null : names.split("\0").filter((value) => value.length > 0);
}

async function policySnapshotFor(input: {
  readonly repositoryPath: string;
  readonly baseSnapshot: LocalGitInstructionSnapshot;
  readonly policyBaseSha: string | undefined;
  readonly headSha: string;
  readonly signal: AbortSignal;
}): Promise<InstructionSnapshot> {
  if (input.policyBaseSha === undefined || input.policyBaseSha === input.baseSnapshot.baseSha) {
    return input.baseSnapshot;
  }
  // The policy revision must be the fetched commit and part of the reviewed head's history;
  // otherwise the run fails rather than reading policy from the lower layer.
  const resolved = await git(
    input.repositoryPath,
    ["rev-parse", "--verify", "--quiet", "refs/grom/policy-base^{commit}"],
    { signal: input.signal },
  ).catch(() => "");
  const ancestor =
    resolved.trim() === input.policyBaseSha &&
    (await git(
      input.repositoryPath,
      ["merge-base", "--is-ancestor", input.policyBaseSha, input.headSha],
      { signal: input.signal },
    ).then(
      () => true,
      () => false,
    ));
  if (!ancestor) {
    throw Object.assign(
      new Error("the stacked pull request policy revision is not in the head history"),
      { code: "stack_policy_base_unresolved" },
    );
  }
  return await LocalGitInstructionSnapshot.create(
    input.repositoryPath,
    input.policyBaseSha,
    input.signal,
  );
}

async function materializeSource(input: {
  readonly baseSha: string;
  readonly headSha: string;
  readonly policyBaseSha?: string;
  readonly priorHeadSha?: string;
  readonly knownSecrets: readonly string[];
  readonly localOwnerPid?: number;
  readonly signal: AbortSignal;
  readonly acquire: (
    repositoryPath: string,
    root: string,
    ephemeralSecrets: string[],
  ) => Promise<void>;
}): Promise<GitReviewSource> {
  assertObjectId(input.baseSha, "base SHA");
  assertObjectId(input.headSha, "head SHA");
  if (input.policyBaseSha !== undefined) assertObjectId(input.policyBaseSha, "policy base SHA");
  if (input.priorHeadSha !== undefined) assertObjectId(input.priorHeadSha, "prior head SHA");
  const root = createAnalysisSnapshotDirectory("grom-git-review-");
  chmodSync(root, 0o700);
  if (input.localOwnerPid !== undefined) {
    writeLocalOwnerMarker(root, input.localOwnerPid);
  }
  try {
    const repositoryPath = await initializeBareRepository(
      root,
      input.signal,
      input.headSha.length === 64 ? "sha256" : undefined,
    );
    const ephemeralSecrets: string[] = [];
    await input.acquire(repositoryPath, root, ephemeralSecrets);
    const [resolvedBase, resolvedHead] = await Promise.all([
      git(repositoryPath, ["rev-parse", "refs/grom/base^{commit}"], { signal: input.signal }),
      git(repositoryPath, ["rev-parse", "refs/grom/head^{commit}"], { signal: input.signal }),
    ]);
    if (resolvedBase.trim() !== input.baseSha || resolvedHead.trim() !== input.headSha) {
      throw new Error("fetched Git revisions do not match GitHub authority");
    }
    const mergeBases = (
      await git(repositoryPath, ["merge-base", "--all", input.baseSha, input.headSha], {
        signal: input.signal,
      })
    )
      .trim()
      .split("\n")
      .filter((value) => value.length > 0);
    if (mergeBases.length !== 1 || !gitObjectId.test(mergeBases[0] ?? "")) {
      throw new Error("Git review requires exactly one merge base");
    }
    const mergeBaseSha = mergeBases[0] as string;
    const baseSnapshot = await LocalGitInstructionSnapshot.create(
      repositoryPath,
      input.baseSha,
      input.signal,
    );
    const policySnapshot = await policySnapshotFor({
      repositoryPath,
      baseSnapshot,
      policyBaseSha: input.policyBaseSha,
      headSha: input.headSha,
      signal: input.signal,
    });
    const inventoryValue = await inventory(
      repositoryPath,
      mergeBaseSha,
      input.headSha,
      input.signal,
    );
    const inventoryDigest = digest(JSON.stringify(inventoryValue));
    const diffPath = join(root, "review.diff");
    await writeDiff(repositoryPath, mergeBaseSha, input.headSha, diffPath, input.signal);
    const byteLength = statSync(diffPath).size;
    const {
      offsets,
      anchorRanges: ranges,
      digest: diffDigest,
    } = await analyzeDiffFile(diffPath, inventoryValue, input.signal);
    if (offsets.length !== inventoryValue.length) {
      throw new Error("git inventory and patch sections disagree");
    }
    const sections = offsets.map((start, index) => ({
      path: (inventoryValue[index] as GitChangedFile).path,
      start,
      end: offsets[index + 1] ?? byteLength,
    }));
    const workspacePath = join(root, "workspace");
    await git(
      repositoryPath,
      ["worktree", "add", "--detach", "--force", workspacePath, input.headSha],
      { signal: input.signal },
    );
    const gitPointer = join(workspacePath, ".git");
    if (!lstatSync(gitPointer).isFile()) throw new Error("exact-head worktree identity is invalid");
    rmSync(gitPointer, { force: true });
    chmodSync(workspacePath, 0o755);
    const snapshot = await scanWorkspace(
      workspacePath,
      [...input.knownSecrets, ...ephemeralSecrets],
      input.signal,
    );
    const submodules = await gitlinkPaths(repositoryPath, input.headSha, input.signal);
    const changedPathsSincePriorHead = await pathsChangedSincePriorHead({
      repositoryPath,
      priorHeadSha: input.priorHeadSha,
      headSha: input.headSha,
      signal: input.signal,
    });
    const store = new GitDiffStore({
      path: diffPath,
      digest: diffDigest,
      byteLength,
      inventory: inventoryValue,
      inventoryDigest,
      sections,
      anchorRanges: ranges,
    });
    let disposed = false;
    return {
      baseSha: input.baseSha,
      headSha: input.headSha,
      mergeBaseSha,
      baseSnapshot,
      policySnapshot,
      controllerRepositoryPath: repositoryPath,
      workspacePath,
      diff: store,
      snapshotFiles: snapshot.files,
      changedPathsSincePriorHead,
      omissions: [
        ...snapshot.omissions,
        ...submodules.map((path) => ({ path, reason: "submodule_unavailable" as const })),
      ],
      dispose: () => {
        if (disposed) return;
        disposed = true;
        rmSync(root, { recursive: true, force: true });
      },
    };
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

async function materializeSnapshot(input: {
  readonly sha: string;
  readonly knownSecrets: readonly string[];
  readonly localOwnerPid?: number;
  readonly signal: AbortSignal;
  readonly acquire: (
    repositoryPath: string,
    root: string,
    ephemeralSecrets: string[],
  ) => Promise<void>;
}): Promise<
  GitSnapshotSource & {
    instructionSnapshot(): Promise<InstructionSnapshot>;
    readonly omissions: readonly { readonly path: string; readonly reason: string }[];
  }
> {
  assertObjectId(input.sha, "snapshot SHA");
  const root = createAnalysisSnapshotDirectory("grom-git-snapshot-");
  chmodSync(root, 0o700);
  if (input.localOwnerPid !== undefined) writeLocalOwnerMarker(root, input.localOwnerPid);
  try {
    const repositoryPath = await initializeBareRepository(
      root,
      input.signal,
      input.sha.length === 64 ? "sha256" : undefined,
    );
    const ephemeralSecrets: string[] = [];
    await input.acquire(repositoryPath, root, ephemeralSecrets);
    const resolved = await git(repositoryPath, ["rev-parse", "refs/grom/head^{commit}"], {
      signal: input.signal,
    });
    if (resolved.trim() !== input.sha) {
      throw new Error("fetched Git snapshot does not match the requested SHA");
    }
    const workspacePath = join(root, "workspace");
    await git(
      repositoryPath,
      ["worktree", "add", "--detach", "--force", workspacePath, input.sha],
      { signal: input.signal },
    );
    const gitPointer = join(workspacePath, ".git");
    if (!lstatSync(gitPointer).isFile()) throw new Error("exact-SHA worktree identity is invalid");
    rmSync(gitPointer, { force: true });
    chmodSync(workspacePath, 0o755);
    const { omissions } = await scanWorkspace(
      workspacePath,
      [...input.knownSecrets, ...ephemeralSecrets],
      input.signal,
    );
    const sourcesAdvisory = readLocalSourcesAdvisory(workspacePath);
    let disposed = false;
    return {
      sha: input.sha,
      instructionSnapshot: () =>
        LocalGitInstructionSnapshot.create(repositoryPath, input.sha, input.signal),
      omissions:
        input.localOwnerPid === undefined
          ? omissions
          : [
              ...omissions,
              ...(await gitlinkPaths(repositoryPath, input.sha, input.signal)).map((path) => ({
                path,
                reason: "submodule_unavailable",
              })),
            ],
      workspacePath,
      ...(sourcesAdvisory === undefined ? {} : { sourcesAdvisory }),
      dispose: () => {
        if (disposed) return;
        disposed = true;
        rmSync(root, { recursive: true, force: true });
      },
    };
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

async function workingTreeGitEnvironment(
  originalGitDir: string,
  checkout: readonly string[],
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<NodeJS.ProcessEnv> {
  // Resolve includes and command-line overrides in the original checkout. Only settings for
  // stat comparisons and content conversion belong in the temporary repository.
  const config = await git(
    originalGitDir,
    [
      ...checkout,
      "config",
      "--null",
      "--get-regexp",
      "^(core\\.(attributesfile|autocrlf|checkroundtripencoding|checkstat|eol|filemode|ignorecase|precomposeunicode|safecrlf|symlinks|trustctime)|filter\\.lfs\\..+)$",
    ],
    { env: localGitEnvironment(process.env), signal },
  ).catch((error: unknown) => {
    const failure = error as { code?: unknown; operatorDiagnostic?: string };
    if (failure.code === 1 && failure.operatorDiagnostic === undefined) return "";
    throw error;
  });
  const entries = splitNul(config);
  const workingEnv: NodeJS.ProcessEnv = {
    ...env,
    // Keep the user's default attributes file available while keeping unrelated config isolated.
    HOME: process.env.HOME,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_COUNT: String(entries.length),
  };
  for (const [index, entry] of entries.entries()) {
    const separator = entry.indexOf("\n");
    workingEnv[`GIT_CONFIG_KEY_${index}`] = separator === -1 ? entry : entry.slice(0, separator);
    workingEnv[`GIT_CONFIG_VALUE_${index}`] =
      separator === -1 ? "true" : entry.slice(separator + 1);
  }
  return workingEnv;
}

async function updateWorkingTreeIndex(input: {
  readonly repositoryPath: string;
  readonly workTree: string;
  readonly originalGitDir: string;
  readonly includeUntracked: boolean;
  readonly env: NodeJS.ProcessEnv;
  readonly signal: AbortSignal;
}): Promise<void> {
  const { repositoryPath, workTree, originalGitDir, includeUntracked, env, signal } = input;
  const checkout = [
    "-C",
    workTree,
    `--work-tree=${workTree}`,
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.splitIndex=false",
  ];
  const workingEnv = await workingTreeGitEnvironment(originalGitDir, checkout, env, signal);
  const copiedIndex = join(repositoryPath, "index");
  const indexStat = statSync(copiedIndex);
  // A split index in the original Git directory could refresh the shared index's mtime. Flatten
  // the copied index before letting Git read it with the original checkout's ignore configuration.
  await git(repositoryPath, ["update-index", "--no-split-index"], { env, signal });
  const staged = await git(repositoryPath, ["ls-files", "--unmerged", "-z"], { env, signal });
  if (staged !== "") {
    throw new Error(
      "working tree has unmerged paths; resolve conflicts before reviewing --working-tree",
    );
  }
  const indexEntries = splitNul(
    await git(repositoryPath, ["ls-files", "--stage", "-v", "-z"], { env, signal }),
  );
  const gitlinks = new Set<string>();
  const assumedUnchanged: string[] = [];
  for (const entry of indexEntries) {
    const tab = entry.indexOf("\t");
    const path = entry.slice(tab + 1);
    if (entry.startsWith("160000 ", 2)) gitlinks.add(path);
    else if (entry.startsWith("h ")) assumedUnchanged.push(path);
  }
  // Clear the hint on the copy so Git can compare these paths before deciding what to re-index.
  if (assumedUnchanged.length > 0) {
    await updateIndexPaths(
      repositoryPath,
      checkout,
      ["--no-assume-unchanged"],
      assumedUnchanged,
      workingEnv,
      signal,
    );
  }
  // Index rewrites can advance the timestamp and hide same-mtime, same-size edits.
  utimesSync(copiedIndex, indexStat.atime, indexStat.mtime);
  const modified = await git(repositoryPath, [...checkout, "ls-files", "--modified", "-z"], {
    env: workingEnv,
    signal,
  });
  const tracked = new Set(splitNul(modified).filter((path) => !gitlinks.has(path)));
  const untracked = includeUntracked
    ? await git(originalGitDir, [...checkout, "ls-files", "--others", "--exclude-standard", "-z"], {
        env: {
          ...localGitEnvironment(process.env),
          GIT_INDEX_FILE: env.GIT_INDEX_FILE,
          GIT_OPTIONAL_LOCKS: "0",
        },
        signal,
      })
    : "";
  const paths = [...new Set([...tracked, ...splitNul(untracked)])];
  if (paths.length === 0) return;
  for (const path of paths) {
    const absolute = join(workTree, path);
    if (!inside(workTree, absolute) || path.endsWith("/") || path.includes("\ufffd")) {
      throw workspaceRejection(
        `working tree contains an unsupported path: ${JSON.stringify(path)}`,
      );
    }
    try {
      // Inspect the parent before touching the file. A tracked directory can have been replaced
      // by a symlink, and a new path can be a symlink, device, named pipe, or nested repository.
      let parent = workTree;
      for (const component of path.split("/").slice(0, -1)) {
        parent = join(parent, component);
        if (lstatSync(parent).isSymbolicLink()) {
          throw workspaceRejection(
            `working tree path traverses a symlink: ${JSON.stringify(path)}`,
          );
        }
      }
      const entry = lstatSync(absolute);
      if (entry.isSymbolicLink() && tracked.has(path)) {
        let resolved: string;
        try {
          resolved = realpathSync(absolute);
        } catch {
          throw workspaceRejection(
            `working tree contains a broken symlink: ${JSON.stringify(path)}`,
          );
        }
        if (isAbsolute(readlinkSync(absolute)) || !inside(workTree, resolved)) {
          throw workspaceRejection(
            `working tree contains an unsafe symlink: ${JSON.stringify(path)}`,
          );
        }
        continue;
      }
      if (entry.isDirectory() && !lstatSync(join(absolute, ".git"), { throwIfNoEntry: false })) {
        continue; // Git removes a tracked file that was replaced by a plain directory.
      }
      if (!entry.isFile()) {
        throw workspaceRejection(
          `working tree contains an unsupported entry: ${JSON.stringify(path)}`,
        );
      }
      if (entry.size > maxAnalysisWorkspaceBytes) {
        throw workspaceRejection(
          `working tree file exceeds the review workspace capacity: ${JSON.stringify(path)}`,
        );
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
    }
  }
  await updateIndexPaths(
    repositoryPath,
    checkout,
    ["--add", "--remove", "--replace"],
    paths,
    workingEnv,
    signal,
  );
}

async function updateIndexPaths(
  repositoryPath: string,
  checkout: readonly string[],
  flags: readonly string[],
  paths: readonly string[],
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<void> {
  const args = [...checkout, "update-index", ...flags, "-z", "--stdin"];
  // Git consumes the NUL-delimited list from a file to avoid command line limits and pathspecs.
  const pathList = join(dirname(repositoryPath), "working-tree-paths");
  writeFileSync(pathList, `${paths.join("\0")}\0`, { mode: 0o600 });
  const fd = openSync(pathList, "r");
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn("git", gitArguments(repositoryPath, args), {
        stdio: [fd, "ignore", "ignore"],
        env,
        signal,
      });
      let failure: Error | undefined;
      child.once("error", (error) => {
        failure = error;
      });
      child.once("close", (code, exitSignal) => {
        if (failure !== undefined) reject(gitFailure(["update-index"], failure));
        else if (code === 0) resolve();
        else reject(new Error(`git update-index failed (${String(code ?? exitSignal)})`));
      });
    });
  } finally {
    closeSync(fd);
  }
}

// A file already staged can bypass the on-disk size check. Check the resulting tree before
// fetching it or generating a patch so oversized blobs fail before materialization.
async function assertWorkingTreeBlobSizes(
  repositoryPath: string,
  treeSha: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<void> {
  const entries = await git(repositoryPath, ["ls-tree", "-rlz", treeSha], { env, signal });
  for (const entry of splitNul(entries)) {
    const tab = entry.indexOf("\t");
    const size = Number(entry.slice(0, tab).split(" ").at(-1));
    if (size > maxAnalysisWorkspaceBytes) {
      throw workspaceRejection(
        `working tree file exceeds the review workspace capacity: ${JSON.stringify(entry.slice(tab + 1))}`,
      );
    }
  }
}

export async function createLocalSyntheticSnapshot(input: {
  readonly repositoryPath: string;
  readonly parentSha: string;
  readonly workingTree?: { readonly includeUntracked: boolean };
  readonly signal: AbortSignal;
}): Promise<{
  readonly repositoryPath: string;
  readonly headSha: string;
  readonly treeSha: string;
  dispose(): void;
} | null> {
  const { parentSha, signal } = input;
  assertObjectId(parentSha, "snapshot parent SHA");
  const root = createAnalysisSnapshotDirectory("grom-git-review-");
  const dispose = () => rmSync(root, { recursive: true, force: true });
  try {
    chmodSync(root, 0o700);
    writeLocalOwnerMarker(root);
    const repositoryPath = await initializeBareRepository(
      root,
      signal,
      parentSha.length === 64 ? "sha256" : undefined,
    );
    const paths = await execFileAsync(
      "git",
      [
        "rev-parse",
        "--path-format=absolute",
        "--absolute-git-dir",
        "--git-path",
        "index",
        "--git-path",
        "objects",
        "--git-path",
        "shallow",
        "--git-path",
        "info/attributes",
      ],
      { cwd: input.repositoryPath, env: localGitEnvironment(process.env), signal },
    ).catch((error: unknown) => {
      throw gitFailure(["rev-parse"], error);
    });
    const [gitDir, indexPath, objectsPath, shallowPath, attributesPath] = paths.stdout
      .trimEnd()
      .split("\n");
    if (!gitDir || !indexPath || !objectsPath || !shallowPath || !attributesPath) {
      throw new Error("could not locate the local Git index and objects");
    }

    // write-tree can update the index cache. Copy the index (including split-index backing
    // files) and make the checkout's existing objects readable through an alternate.
    const copiedIndex = join(repositoryPath, "index");
    const copyOptional = (source: string, destination: string): void => {
      try {
        copyFileSync(source, destination);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    };
    const indexStat = statSync(indexPath, { throwIfNoEntry: false });
    if (indexStat !== undefined) {
      copyFileSync(indexPath, copiedIndex);
      utimesSync(copiedIndex, indexStat.atime, indexStat.mtime);
    }
    copyOptional(shallowPath, join(repositoryPath, "shallow"));
    if (input.workingTree !== undefined) {
      copyOptional(attributesPath, join(repositoryPath, "info", "attributes"));
    }
    for (const name of readdirSync(gitDir)) {
      if (/^sharedindex\.[0-9a-f]+$/u.test(name)) {
        copyFileSync(join(gitDir, name), join(repositoryPath, name));
      }
    }
    writeFileSync(join(repositoryPath, "objects", "info", "alternates"), `${objectsPath}\n`);

    const env = {
      ...localGitEnvironment(gitEnvironment(root)),
      GIT_INDEX_FILE: copiedIndex,
    };
    if (input.workingTree !== undefined) {
      if (!lstatSync(env.GIT_INDEX_FILE, { throwIfNoEntry: false })) {
        await git(repositoryPath, ["read-tree", parentSha], { env, signal });
      }
      await updateWorkingTreeIndex({
        repositoryPath,
        workTree: realpathSync(input.repositoryPath),
        originalGitDir: gitDir,
        includeUntracked: input.workingTree.includeUntracked,
        env,
        signal,
      });
    }
    const treeSha = await git(repositoryPath, ["write-tree"], { env, signal }).then(
      (output) => output.trim(),
      async (error: unknown) => {
        const unmerged = await git(repositoryPath, ["ls-files", "--unmerged"], {
          env,
          signal,
        }).catch(() => "");
        if (unmerged.trim().length > 0) {
          throw new Error(
            "staged index has unmerged paths; resolve conflicts before reviewing --staged",
          );
        }
        throw error;
      },
    );
    const parentTree = (
      await git(repositoryPath, ["rev-parse", `${parentSha}^{tree}`], {
        env,
        signal,
      })
    ).trim();
    if (treeSha === parentTree) {
      dispose();
      return null;
    }
    if (input.workingTree !== undefined) {
      await assertWorkingTreeBlobSizes(repositoryPath, treeSha, env, signal);
    }
    const headSha = (
      await git(
        repositoryPath,
        [
          "commit-tree",
          treeSha,
          "-p",
          parentSha,
          "-m",
          input.workingTree === undefined
            ? "GROM staged index snapshot"
            : "GROM working tree snapshot",
        ],
        {
          signal,
          env: {
            ...env,
            GIT_AUTHOR_NAME: "GROM",
            GIT_AUTHOR_EMAIL: "grom@localhost",
            GIT_AUTHOR_DATE: "@0 +0000",
            GIT_COMMITTER_NAME: "GROM",
            GIT_COMMITTER_EMAIL: "grom@localhost",
            GIT_COMMITTER_DATE: "@0 +0000",
          },
        },
      )
    ).trim();
    return { repositoryPath, headSha, treeSha, dispose };
  } catch (error) {
    dispose();
    throw error;
  }
}

export async function createLocalGitSnapshot(input: {
  readonly repositoryPath: string;
  readonly sha: string;
  readonly knownSecrets: readonly string[];
  readonly signal: AbortSignal;
}) {
  const sourcePath = realpathSync(input.repositoryPath);
  return await materializeSnapshot({
    sha: input.sha,
    knownSecrets: input.knownSecrets,
    signal: input.signal,
    localOwnerPid: process.pid,
    acquire: async (repositoryPath, root) => {
      await git(
        repositoryPath,
        [
          "fetch",
          "--no-tags",
          "--no-recurse-submodules",
          sourcePath,
          `+${input.sha}:refs/grom/head`,
        ],
        { env: localGitEnvironment(gitEnvironment(root)), signal: input.signal },
      );
    },
  });
}

export async function createLocalGitReviewSource(input: {
  readonly repositoryPath: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly priorHeadSha?: string;
  readonly knownSecrets?: readonly string[];
  readonly signal?: AbortSignal;
}): Promise<GitReviewSource> {
  const sourcePath = realpathSync(input.repositoryPath);
  if (!statSync(sourcePath).isDirectory()) throw new Error("local Git source is invalid");
  const signal = input.signal ?? new AbortController().signal;
  return await materializeSource({
    baseSha: input.baseSha,
    headSha: input.headSha,
    ...(input.priorHeadSha === undefined ? {} : { priorHeadSha: input.priorHeadSha }),
    knownSecrets: input.knownSecrets ?? [],
    localOwnerPid: process.pid,
    signal,
    acquire: async (repositoryPath, root) => {
      await git(
        repositoryPath,
        [
          "fetch",
          "--no-tags",
          "--force",
          "--update-shallow",
          "--no-recurse-submodules",
          sourcePath,
          `+${input.baseSha}:refs/grom/base`,
          `+${input.headSha}:refs/grom/head`,
        ],
        { env: localGitEnvironment(gitEnvironment(root)), signal },
      );
      if (input.priorHeadSha === undefined) return;
      await git(
        repositoryPath,
        [
          "fetch",
          "--no-tags",
          "--force",
          "--no-recurse-submodules",
          sourcePath,
          `+${input.priorHeadSha}:refs/grom/prior-head`,
        ],
        { env: localGitEnvironment(gitEnvironment(root)), signal },
      ).catch(() => "");
    },
  });
}

export function createGitHubGitReviewSourceFactory(input: {
  readonly tokenProvider: GitHubInstallationTokenSource;
  readonly resolveRepositoryId?: (owner: string, name: string) => string | undefined;
}): GitReviewSourceFactory {
  return async (request) => {
    if (!repositoryCoordinate.test(request.owner) || !repositoryCoordinate.test(request.name)) {
      throw new Error("GitHub repository coordinates are invalid");
    }
    if (!Number.isSafeInteger(request.pullRequestNumber) || request.pullRequestNumber < 1) {
      throw new Error("GitHub pull request number is invalid");
    }
    if (
      request.baseRef.length === 0 ||
      request.baseRef.length > 255 ||
      request.baseRef.startsWith("-") ||
      request.baseRef.includes("..") ||
      request.baseRef.includes("@{") ||
      /[\0-\x20~^:?*[\\]/u.test(request.baseRef)
    ) {
      throw new Error("GitHub base ref is invalid");
    }
    const policyBaseSha =
      request.policyBaseSha === undefined || request.policyBaseSha === request.baseSha
        ? undefined
        : request.policyBaseSha;
    return await materializeSource({
      baseSha: request.baseSha,
      headSha: request.headSha,
      ...(policyBaseSha === undefined ? {} : { policyBaseSha }),
      ...(request.priorHeadSha === undefined ? {} : { priorHeadSha: request.priorHeadSha }),
      knownSecrets: request.knownSecrets,
      signal: request.signal,
      acquire: async (repositoryPath, root, ephemeralSecrets) => {
        const token = await input.tokenProvider.getToken(
          input.resolveRepositoryId?.(request.owner, request.name),
        );
        if (!["read", "write"].includes(token.permissions.contents ?? "")) {
          throw new Error("GitHub contents permission is unavailable");
        }
        ephemeralSecrets.push(token.token);
        const credentialInput = {
          root,
          owner: request.owner,
          name: request.name,
          token: token.token,
        };
        await withTemporaryGitCredentials(credentialInput, async (credentials) => {
          const url = `https://github.com/${request.owner}/${request.name}.git`;
          await git(
            repositoryPath,
            [
              ...credentials,
              "fetch",
              "--no-tags",
              "--force",
              "--no-recurse-submodules",
              url,
              `+${request.baseSha}:refs/grom/base`,
              `+refs/pull/${String(request.pullRequestNumber)}/head:refs/grom/head`,
              ...(policyBaseSha === undefined ? [] : [`+${policyBaseSha}:refs/grom/policy-base`]),
            ],
            { env: gitEnvironment(root) },
          );
          if (request.priorHeadSha !== undefined) {
            await git(
              repositoryPath,
              [
                ...credentials,
                "fetch",
                "--no-tags",
                "--force",
                "--no-recurse-submodules",
                url,
                `+${request.priorHeadSha}:refs/grom/prior-head`,
              ],
              { env: gitEnvironment(root) },
            ).catch(() => "");
          }
        });
        if ((await git(repositoryPath, ["remote"], { env: gitEnvironment(root) })).trim() !== "") {
          throw new Error("controller Git repository retained a remote");
        }
      },
    });
  };
}

export function createGitHubGitSnapshotSourceFactory(input: {
  readonly tokenProvider: GitHubInstallationTokenSource;
  readonly resolveRepositoryId?: (owner: string, name: string) => string | undefined;
}): GitSnapshotSourceFactory {
  return async (request) => {
    if (!repositoryCoordinate.test(request.owner) || !repositoryCoordinate.test(request.name)) {
      throw new Error("GitHub repository coordinates are invalid");
    }
    return await materializeSnapshot({
      sha: request.sha,
      knownSecrets: request.knownSecrets,
      signal: request.signal,
      acquire: async (repositoryPath, root, ephemeralSecrets) => {
        const token = await input.tokenProvider.getToken(
          input.resolveRepositoryId?.(request.owner, request.name),
        );
        if (!["read", "write"].includes(token.permissions.contents ?? "")) {
          throw new Error("GitHub contents permission is unavailable");
        }
        ephemeralSecrets.push(token.token);
        const credentialInput = {
          root,
          owner: request.owner,
          name: request.name,
          token: token.token,
        };
        await withTemporaryGitCredentials(credentialInput, async (credentials) => {
          const url = `https://github.com/${request.owner}/${request.name}.git`;
          await git(
            repositoryPath,
            [
              ...credentials,
              "fetch",
              "--no-tags",
              "--force",
              "--no-recurse-submodules",
              url,
              `+${request.sha}:refs/grom/base`,
              `+${request.sha}:refs/grom/head`,
            ],
            { env: gitEnvironment(root), signal: request.signal },
          );
        });
        if ((await git(repositoryPath, ["remote"], { env: gitEnvironment(root) })).trim() !== "") {
          throw new Error("controller Git repository retained a remote");
        }
      },
    });
  };
}
