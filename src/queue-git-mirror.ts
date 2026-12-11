import { chmod, lstat, mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import {
  execFileAsync,
  git,
  gitArguments,
  gitEnvironment,
  gitFailure,
  splitNul,
  withTemporaryGitCredentials,
} from "./git-process.js";

import type { QueueAssemblyStep, QueueEventBody } from "./queue-state-machine.js";

const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

export function queueGitCredentialDirectory(statePath: string, repositoryId: number): string {
  requirePositiveId(repositoryId);
  return resolve(statePath, "queue", "git-credentials", String(repositoryId));
}

export function isQueueGitOid(value: string): boolean {
  return oid.test(value);
}

export async function requireQueueGitVersion(mirrorDirectory: string): Promise<string> {
  const output = await git(mirrorDirectory, ["--version"]).catch((cause: unknown) => {
    throw new Error("Queue mirrors require Git 2.38 or newer", { cause });
  });
  const [, version, major, minor] = /^git version ((\d+)\.(\d+)\S*)/u.exec(output) ?? [];
  if (version === undefined || Number(major) < 2 || (Number(major) === 2 && Number(minor) < 38)) {
    throw new Error("Queue mirrors require Git 2.38 or newer");
  }
  return version;
}

const mirrorConfig = {
  "gc.auto": "0",
  "core.attributesFile": "/dev/null",
  "core.logAllRefUpdates": "false",
  "core.hooksPath": "/dev/null",
  "fetch.writeCommitGraph": "true",
  "merge.renameLimit": "4000",
};

type MergeTreeOutput =
  | { readonly status: "clean"; readonly treeOid: string }
  | { readonly status: "conflict"; readonly paths: readonly string[] };

interface TechnicalError {
  readonly status: "technical_error";
  readonly error: unknown;
}

export type QueueMergeResult = (MergeTreeOutput | TechnicalError) & {
  readonly ortDurationMs: number;
};

type QueueAssemblyResult =
  | (Extract<QueueMergeResult, { status: "clean" }> & { readonly commitOid: string })
  | Exclude<QueueMergeResult, { status: "clean" }>;

export function parseQueueMergeTreeOutput(exitCode: 0 | 1, stdout: string): MergeTreeOutput {
  const [treeOid, ...paths] = splitNul(stdout);
  if (
    !treeOid ||
    !oid.test(treeOid) ||
    !stdout.endsWith("\0") ||
    paths.includes("") ||
    (exitCode === 0 && paths.length > 0)
  ) {
    throw new Error("Malformed merge-tree output");
  }
  return exitCode === 0 ? { status: "clean", treeOid } : { status: "conflict", paths };
}

function requireOid(value: string): void {
  if (!oid.test(value)) throw new Error("Expected a full Git object ID");
}

function requirePositiveId(value: number): void {
  if (!Number.isSafeInteger(value) || value < 1) throw new RangeError("Invalid queue ID");
}

function batchRef(batchId: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/u.test(batchId)) throw new Error("Invalid batch ID");
  return `refs/grom-queue/batch/${batchId}`;
}

export interface QueueFetchInput {
  readonly remote: string;
  readonly credentials?: { readonly owner: string; readonly name: string; readonly token: string };
  readonly base: { readonly ref: string; readonly sha: string };
  readonly candidateBase?: { readonly batchId: string; readonly ref: string; readonly sha: string };
  readonly pulls: readonly { readonly prNumber: number; readonly sha: string }[];
  readonly signal?: AbortSignal;
}

type QueueFetchResult =
  | { readonly status: "fetched" }
  | { readonly status: "stale_input"; readonly error: unknown }
  | TechnicalError;

export class QueueGitMirror {
  // Instances of the same mirror share one operation queue under the coordinator's writer lock.
  static readonly #pending = new Map<string, Promise<unknown>>();

  private constructor(
    readonly path: string,
    readonly credentialDirectory: string,
  ) {}

  static async inspect(path: string): Promise<Pick<QueueGitMirror, "changedPaths">> {
    const mirror = new QueueGitMirror(await realpath(path), "");
    if ((await mirror.#git(["rev-parse", "--is-bare-repository"])).trim() !== "true") {
      throw new Error("Queue mirror must be bare");
    }
    return mirror;
  }

  static async open(
    statePath: string,
    repositoryId: number,
    mirrorDirectory = resolve(statePath, "queue", "mirrors"),
  ): Promise<QueueGitMirror> {
    const credentialDirectory = queueGitCredentialDirectory(statePath, repositoryId);
    const root = mirrorDirectory;
    await mkdir(root, { mode: 0o700, recursive: true });
    const mirror = new QueueGitMirror(
      join(await realpath(root), `${repositoryId}.git`),
      credentialDirectory,
    );
    await mirror.#serialize(async () => {
      await requireQueueGitVersion(mirror.path);
      await mkdir(mirror.path, { mode: 0o700, recursive: true });
      if (!(await lstat(mirror.path)).isDirectory()) throw new Error("Invalid mirror directory");
      await chmod(mirror.path, 0o700);
      await mirror.#git(["init", "--bare", "--template="]);
      if ((await mirror.#git(["rev-parse", "--is-bare-repository"])).trim() !== "true") {
        throw new Error("Queue mirror must be bare");
      }
      await mirror.#assertNoCustomDrivers();
      for (const [key, value] of Object.entries(mirrorConfig)) {
        await mirror.#git(["config", "--local", "--replace-all", key, value]);
      }
    });
    return mirror;
  }

  #environment(): NodeJS.ProcessEnv {
    return {
      ...gitEnvironment(dirname(this.path)),
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_ATTR_NOSYSTEM: "1",
      GIT_NO_REPLACE_OBJECTS: "1",
      GIT_NO_LAZY_FETCH: "1",
      GIT_ALLOW_PROTOCOL: "https:file",
    };
  }

  #git(args: readonly string[], signal?: AbortSignal): Promise<string> {
    return git(this.path, args, { env: this.#environment(), ...(signal && { signal }) });
  }

  async #serialize<T>(operation: () => Promise<T>): Promise<T> {
    const previous = QueueGitMirror.#pending.get(this.path);
    const current = previous ? previous.then(operation, operation) : operation();
    QueueGitMirror.#pending.set(this.path, current);
    try {
      return await current;
    } finally {
      if (QueueGitMirror.#pending.get(this.path) === current)
        QueueGitMirror.#pending.delete(this.path);
    }
  }

  async #assertNoCustomDrivers(signal?: AbortSignal): Promise<void> {
    const keys = await this.#git(
      ["config", "--includes", "--null", "--name-only", "--list"],
      signal,
    );
    if (splitNul(keys).some((key) => key.startsWith("merge.") && key.endsWith(".driver"))) {
      throw new Error("Custom merge drivers are forbidden in queue mirrors");
    }
  }

  async fetch(input: QueueFetchInput): Promise<QueueFetchResult> {
    if (new Set(input.pulls.map(({ prNumber }) => prNumber)).size !== input.pulls.length) {
      return { status: "technical_error", error: new Error("Duplicate PR number in queue fetch") };
    }
    return this.#serialize(async () => {
      const { base, candidateBase, pulls, credentials, remote, signal } = input;
      try {
        await this.#git(["check-ref-format", `refs/heads/${base.ref}`], signal);
        if (candidateBase !== undefined) {
          if (!candidateBase.ref.startsWith("refs/heads/grom-queue/")) {
            throw new Error("Expected an ephemeral queue ref");
          }
          await this.#git(["check-ref-format", candidateBase.ref], signal);
        }
        const pins = [
          ...(candidateBase === undefined
            ? []
            : [
                {
                  ref: batchRef(candidateBase.batchId),
                  sha: candidateBase.sha,
                  source: candidateBase.ref,
                },
              ]),
          { ref: `refs/grom-queue/base/${base.ref}`, sha: base.sha },
          ...pulls.map(({ prNumber, sha }) => {
            requirePositiveId(prNumber);
            return { ref: `refs/grom-queue/pull/${prNumber}`, sha };
          }),
        ];
        for (const { sha } of pins) requireOid(sha);
        const fetchPinned = async (credentialArgs: readonly string[]) => {
          try {
            await this.#git(
              [
                ...credentialArgs,
                "fetch",
                "--atomic",
                "--no-tags",
                "--force",
                "--prune",
                "--no-recurse-submodules",
                "--no-auto-maintenance",
                "--no-write-fetch-head",
                "--",
                remote,
                ...pins.map(({ ref, sha, source }) => `+${source ?? sha}:${ref}`),
              ],
              signal,
            );
          } catch (error) {
            // A failed exact fetch leaves the observed input unconfirmed for this cycle.
            // Keep the Git error so transport and repository failures remain diagnosable.
            if (signal?.aborted || typeof (error as { code?: unknown }).code !== "number")
              throw error;
            return { status: "stale_input", error } as const;
          }

          for (const { ref, sha } of pins) {
            const commit = await this.#git(
              ["rev-parse", "--verify", "--quiet", `${sha}^{commit}`],
              signal,
            ).catch((error: unknown) => {
              if ((error as { code?: unknown }).code === 1) return "";
              throw error;
            });
            const pinned = await this.#git(["rev-parse", "--verify", ref], signal);
            if (commit.trim() !== sha || pinned.trim() !== sha) {
              return {
                status: "stale_input",
                error: new Error("Fetched ref differs from the observed commit"),
              } as const;
            }
          }
          return { status: "fetched" } as const;
        };

        if (!credentials) return await fetchPinned([]);
        if (
          !/^[\w.-]+$/u.test(credentials.owner) ||
          !/^[\w.-]+$/u.test(credentials.name) ||
          remote !== `https://github.com/${credentials.owner}/${credentials.name}.git`
        ) {
          throw new Error("Queue credentials require the matching GitHub repository URL");
        }
        await mkdir(this.credentialDirectory, { mode: 0o700, recursive: true });
        const scratch = await mkdtemp(join(this.credentialDirectory, "fetch-"));
        try {
          return await withTemporaryGitCredentials({ root: scratch, ...credentials }, fetchPinned);
        } finally {
          await rm(scratch, { recursive: true, force: true });
        }
      } catch (error) {
        return { status: "technical_error", error };
      }
    });
  }

  mergeTree(baseSha: string, headSha: string, signal?: AbortSignal): Promise<QueueMergeResult> {
    return this.#serialize(() => this.#mergeTree(baseSha, headSha, signal));
  }

  async #mergeTree(
    baseSha: string,
    headSha: string,
    signal?: AbortSignal,
  ): Promise<QueueMergeResult> {
    let ortStarted: number | undefined;
    const args = [
      "merge-tree",
      "--write-tree",
      "-z",
      "--name-only",
      "--no-messages",
      baseSha,
      headSha,
    ];
    try {
      requireOid(baseSha);
      requireOid(headSha);
      await this.#assertNoCustomDrivers(signal);
      ortStarted = performance.now();
      let exitCode: 0 | 1 = 0;
      let stdout: string;
      try {
        ({ stdout } = await execFileAsync("git", gitArguments(this.path, args), {
          encoding: "utf8",
          env: this.#environment(),
          maxBuffer: 64 * 1024 * 1024,
          signal,
        }));
      } catch (error) {
        const failed = error as { code?: unknown; stdout?: unknown };
        if (failed.code !== 1 || typeof failed.stdout !== "string") throw gitFailure(args, error);
        exitCode = 1;
        stdout = failed.stdout;
      }
      return {
        ...parseQueueMergeTreeOutput(exitCode, stdout),
        ortDurationMs: Math.round(performance.now() - ortStarted),
      };
    } catch (error) {
      return {
        status: "technical_error",
        error,
        ortDurationMs: ortStarted === undefined ? 0 : Math.round(performance.now() - ortStarted),
      };
    }
  }

  async assembleBatch(
    batchId: string,
    baseSha: string,
    candidates: readonly { readonly prNumber: number; readonly headSha: string }[],
    authorDateMs: number,
    signal: AbortSignal | undefined,
  ): Promise<
    Extract<QueueEventBody, { kind: "batch_built" | "batch_conflicted" | "batch_assembly_failed" }>
  > {
    const steps: QueueAssemblyStep[] = [];
    let tip = baseSha;
    let treeSha = baseSha;
    let ortDurationMs = 0;
    for (const [position, member] of candidates.entries()) {
      const result = await this.assembleStep({
        baseSha: tip,
        headSha: member.headSha,
        batchId,
        authorDateMs,
        prNumbers: candidates.slice(0, position + 1).map(({ prNumber }) => prNumber),
        ...(signal && { signal }),
      });
      ortDurationMs += result.ortDurationMs;
      steps.push({
        outcome: result.status,
        ortDurationMs: result.ortDurationMs,
        ...(result.status === "conflict" ? { conflictPaths: result.paths } : {}),
      });
      if (result.status !== "clean") {
        return {
          kind: result.status === "conflict" ? "batch_conflicted" : "batch_assembly_failed",
          payload: { batchId, ortDurationMs, steps },
        };
      }
      tip = result.commitOid;
      treeSha = result.treeOid;
    }
    return {
      kind: "batch_built",
      payload: { batchId, treeSha, batchSha: tip, ortDurationMs, steps },
    };
  }

  assembleStep(input: {
    readonly baseSha: string;
    readonly headSha: string;
    readonly batchId: string;
    readonly prNumbers: readonly number[];
    readonly authorDateMs: number;
    readonly signal?: AbortSignal;
  }): Promise<QueueAssemblyResult> {
    return this.#serialize(async () => {
      const { baseSha, headSha, batchId, prNumbers, authorDateMs, signal } = input;
      const result = await this.#mergeTree(baseSha, headSha, signal);
      if (result.status !== "clean") return result;
      try {
        const ref = batchRef(batchId);
        for (const prNumber of prNumbers) requirePositiveId(prNumber);
        const seconds = Math.floor(authorDateMs / 1000);
        if (!Number.isSafeInteger(authorDateMs) || seconds < 0)
          throw new RangeError("Invalid batch date");
        const identity = "GROM Queue";
        const email = "queue@example.invalid";
        const date = `@${seconds} +0000`;
        const message = `grom-queue: batch ${batchId} (${prNumbers.map((number) => `#${number}`).join(" ")})`;
        const args = [
          "-c",
          "commit.gpgSign=false",
          "commit-tree",
          result.treeOid,
          "-p",
          baseSha,
          "-p",
          headSha,
          "-F",
          "-",
        ];
        const command = execFileAsync("git", gitArguments(this.path, args), {
          encoding: "utf8",
          env: {
            ...this.#environment(),
            GIT_AUTHOR_NAME: identity,
            GIT_AUTHOR_EMAIL: email,
            GIT_AUTHOR_DATE: date,
            GIT_COMMITTER_NAME: identity,
            GIT_COMMITTER_EMAIL: email,
            GIT_COMMITTER_DATE: date,
          },
          signal,
        });
        const stdin = command.child.stdin;
        const [commit, written] = await Promise.allSettled([
          command,
          stdin && pipeline([`${message}\n`], stdin),
        ]);
        if (commit.status === "rejected") throw gitFailure(args, commit.reason);
        if (written.status === "rejected") throw written.reason;
        const commitOid = commit.value.stdout.trim();
        requireOid(commitOid);
        await this.#git(["update-ref", ref, commitOid], signal);
        return { ...result, commitOid };
      } catch (error) {
        return { status: "technical_error", error, ortDurationMs: result.ortDurationMs };
      }
    });
  }

  changedPaths(
    baseSha: string,
    headSha: string,
    signal?: AbortSignal,
  ): Promise<readonly string[] | null> {
    return this.#serialize(async () => {
      try {
        requireOid(baseSha);
        requireOid(headSha);
        const bases = (await this.#git(["merge-base", "--all", baseSha, headSha], signal)).trim();
        if (!oid.test(bases)) return null;
        const output = await this.#git(
          ["diff-tree", "-r", "-z", "--name-only", "--no-renames", bases, headSha],
          signal,
        );
        if (output.includes("\uFFFD") || (output !== "" && !output.endsWith("\0"))) return null;
        return splitNul(output);
      } catch {
        return null;
      }
    });
  }

  // Whether `ancestor` is reachable from `descendant`; null when the mirror cannot tell.
  contains(descendant: string, ancestor: string, signal?: AbortSignal): Promise<boolean | null> {
    return this.#serialize(async () => {
      try {
        requireOid(descendant);
        requireOid(ancestor);
        await this.#git(["merge-base", "--is-ancestor", ancestor, descendant], signal);
        return true;
      } catch (error) {
        return !signal?.aborted && (error as { code?: unknown }).code === 1 ? false : null;
      }
    });
  }

  static async sweepCredentials(directory: string): Promise<void> {
    await mkdir(directory, { mode: 0o700, recursive: true });
    if (!(await lstat(directory)).isDirectory())
      throw new Error("Invalid Queue credential directory");
    await chmod(directory, 0o700);
    for (const entry of await readdir(directory)) {
      if (/^(fetch|push)-[a-zA-Z0-9]+$/u.test(entry)) {
        await rm(join(directory, entry), { recursive: true, force: true });
      }
    }
  }

  sweepPullPins(retained: ReadonlySet<number>): Promise<void> {
    return this.#serialize(async () => {
      const prefix = "refs/grom-queue/pull/";
      const refs = await this.#git(["for-each-ref", "--format=%(refname)", prefix]);
      for (const ref of refs.trim().split("\n")) {
        const match = /^refs\/grom-queue\/pull\/([1-9]\d*)$/u.exec(ref);
        if (match !== null && !retained.has(Number(match[1]))) {
          await this.#git(["update-ref", "-d", ref]);
        }
      }
    });
  }

  sweepBatchPins(): Promise<void> {
    return this.#serialize(async () => {
      const prefix = "refs/grom-queue/batch/";
      const refs = await this.#git(["for-each-ref", "--format=%(refname)", prefix]);
      for (const ref of refs.trim().split("\n")) {
        if (ref.startsWith(prefix)) await this.#git(["update-ref", "-d", ref]);
      }
    });
  }

  releaseBatch(batchId: string): Promise<void> {
    return this.#serialize(async () => {
      await this.#git(["update-ref", "-d", batchRef(batchId)]);
    });
  }

  maintain(): Promise<void> {
    return this.#serialize(async () => {
      await this.#git(["maintenance", "run", "--task=gc"]);
    });
  }
}
