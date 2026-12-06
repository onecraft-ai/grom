import { createHash, createPrivateKey, randomUUID } from "node:crypto";
import { mkdir, open } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createLogger } from "./logger.js";
import type { QueueConfig } from "./queue-config.js";
import {
  createQueueFlightRecorder,
  type QueueFlightRecorder,
  queueFlightLogDirectory,
} from "./queue-flight-recorder.js";
import {
  id,
  type ObservedPull,
  object,
  observeApprovals,
  observeBranchPolicy,
  observeCi,
  parsePull,
  pullNumbers,
  read,
  sha,
  string,
} from "./queue-github-observations.js";
import { QueueGitHubFatal, QueueGitHubPoller } from "./queue-github-poller.js";
import { QueueGitMirror } from "./queue-git-mirror.js";
import { partitionQueueLanes } from "./queue-lanes.js";
import { evaluateQueueEligibility, planQueueBatch, shadowBatchSizes } from "./queue-policy.js";
import {
  planRecordedQueueStep,
  type QueueAssemblyStep,
  type QueueEvent,
  type QueueEventBody,
  type QueueItemRecord,
  shadowQueueAttemptKind,
  terminalQueueItemStates,
} from "./queue-state-machine.js";
import { assertHostVisiblePath, resolveHostStatePath } from "./runtime-paths.js";
import type { QueueRepository } from "./storage/queue-repository.js";
import { openQueueRepository } from "./storage/queue-sqlite-repository.js";

type Readiness = ReturnType<typeof evaluateQueueEligibility>;
type BranchPolicy = Awaited<ReturnType<typeof observeBranchPolicy>>["policy"];
type Ci = Awaited<ReturnType<typeof observeCi>>;
type Candidate = QueueItemRecord & { readonly barrier: boolean; readonly cohortLane: string };
type MirrorTransport = Pick<Parameters<QueueGitMirror["fetch"]>[0], "remote" | "credentials">;

const partialReadiness = { status: "unknown", reason: "coverage_partial" } as const;

export class QueueShadowRunner {
  readonly #repositoryId: string;
  readonly #root: string;
  readonly #now: () => number;
  #lastBase: string | null = null;
  #policy: BranchPolicy = null;
  #reconcileFromMs: number | null = null;

  constructor(
    private readonly options: {
      readonly owner: string;
      readonly name: string;
      readonly repositoryId: number;
      readonly targetRef: string;
      readonly api: QueueGitHubPoller;
      readonly repository: QueueRepository;
      readonly mirror: QueueGitMirror;
      readonly flight: QueueFlightRecorder;
      readonly mirrorTransport: () => Promise<MirrorTransport>;
      readonly recentClosedMs: number;
      readonly reconciledFromMs?: number | null;
      readonly onIncomplete?: (outcome: string) => void;
      readonly signal?: AbortSignal;
      readonly now?: () => number;
    },
  ) {
    this.#repositoryId = String(options.repositoryId);
    this.#root = `/repos/${options.owner}/${options.name}`;
    this.#now = options.now ?? Date.now;
    this.#reconcileFromMs = options.reconciledFromMs ?? null;
  }

  #record(body: QueueEventBody): void {
    const { repository, flight } = this.options;
    const event: QueueEvent = {
      ...body,
      eventId: randomUUID(),
      observedAtMs: this.#now(),
      repositoryId: this.#repositoryId,
      simulated: true,
    };
    const plan = planRecordedQueueStep(repository.loadSnapshot(), event);
    const result = repository.appendEvent(event, plan);
    if (result.status === "appended") flight.record({ seq: result.seq, event, plan });
  }

  #snapshot(cycleId: string, pull: ObservedPull, readiness: Readiness): void {
    const { prNumber, headSha, baseRef, draft, mergeableState, mergedAtMs } = pull;
    const mergeCommitSha = mergedAtMs === null ? null : pull.mergeCommitSha;
    const readinessReason = "reason" in readiness ? readiness.reason : null;
    this.options.repository.recordPrSnapshot({
      id: `${cycleId}:${prNumber}`,
      repositoryId: this.#repositoryId,
      prNumber,
      headSha,
      baseRef,
      draft,
      mergeableState,
      readiness: readiness.status,
      readinessReason,
      mergedAtMs,
      mergeCommitSha,
      observedAtMs: this.#now(),
    });
    this.#record(
      pull.open
        ? {
            kind: "pr_observed",
            payload: {
              prNumber,
              headSha,
              baseRef,
              draft,
              readiness: readiness.status,
              readinessReason,
              laneKey: "fifo",
              priority: 0,
            },
          }
        : { kind: "pr_closed", payload: { prNumber, mergedAtMs, mergeCommitSha } },
    );
  }

  async #assemble(baseSha: string, candidates: readonly Candidate[], size: number): Promise<void> {
    const { repository, mirror, signal, targetRef } = this.options;
    const members = candidates.map(({ id }) => id);
    const batchId = createHash("sha256")
      .update(JSON.stringify([this.#repositoryId, targetRef, baseSha, size, members]))
      .digest("hex");
    if (repository.loadSnapshot().batches.has(batchId)) return;
    const lane = candidates[0]?.cohortLane ?? "fifo";
    const authorDateMs = this.#now();
    this.#record({
      kind: "batch_assembly_started",
      payload: {
        batchId,
        targetRef,
        baseSha,
        authorDateMs,
        memberItemIds: members,
        scenarioId: `b${size}`,
        attemptKind: shadowQueueAttemptKind,
        laneKey: candidates.every(({ cohortLane }) => cohortLane === lane) ? lane : "mixed",
        parentBatchId: null,
        depth: 0,
      },
    });
    const steps: QueueAssemblyStep[] = [];
    let tip = baseSha;
    let treeSha = baseSha;
    let ortDurationMs = 0;
    try {
      for (const [position, member] of candidates.entries()) {
        const result = await mirror.assembleStep({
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
          this.#record({
            kind: result.status === "conflict" ? "batch_conflicted" : "batch_assembly_failed",
            payload: { batchId, ortDurationMs, steps },
          });
          return;
        }
        tip = result.commitOid;
        treeSha = result.treeOid;
      }
      this.#record({
        kind: "batch_built",
        payload: { batchId, treeSha, batchSha: tip, ortDurationMs, steps },
      });
    } finally {
      await mirror.releaseBatch(batchId);
    }
  }

  async finishInterruptedAttempts(): Promise<void> {
    for (const batch of this.options.repository.loadSnapshot().batches.values()) {
      if (batch.repositoryId !== this.#repositoryId || batch.attemptKind !== shadowQueueAttemptKind)
        continue;
      if (batch.state === "assembling") {
        this.#record({
          kind: "batch_assembly_failed",
          payload: { batchId: batch.id, ortDurationMs: null, steps: [] },
        });
        await this.options.mirror.releaseBatch(batch.id);
      }
    }
  }

  async cycle(reconcile: boolean, counts: { http200: number; http304: number; httpErr: number }) {
    const { api, repository, mirror, targetRef, signal } = this.options;
    const cycleId = randomUUID();
    const startedAtMs = this.#now();
    const detail: Record<string, unknown> = {};
    api.pruneCache();
    let partial = false;
    let outcome = "ok";
    const attemptRead = async <T>(operation: () => Promise<T>): Promise<T | null> => {
      try {
        signal?.throwIfAborted();
        return await operation();
      } catch (error) {
        if (error instanceof QueueGitHubFatal || signal?.aborted) throw error;
        partial = true;
        return null;
      }
    };
    try {
      const base = await attemptRead(() =>
        read(
          api,
          `${this.#root}/git/ref/heads/${targetRef.split("/").map(encodeURIComponent).join("/")}`,
          (body) => sha(object(object(body).object).sha),
        ),
      );
      if (base !== null && base !== this.#lastBase) {
        this.#record({ kind: "base_advanced", payload: { targetRef, sha: base } });
        this.#lastBase = base;
      }
      if (reconcile || this.#policy === null) {
        const result = await attemptRead(() => observeBranchPolicy(api, this.#root, targetRef));
        this.#policy = result?.policy ?? null;
        if (!result?.complete) partial = true;
      }
      const filters = `base=${encodeURIComponent(targetRef)}&direction=desc`;
      const open = await api.pages(
        `${this.#root}/pulls?state=open&${filters}&sort=created`,
        pullNumbers,
      );
      partial ||= !open.complete;
      const cutoff = this.#reconcileFromMs ?? startedAtMs - this.options.recentClosedMs;
      const closed = reconcile
        ? await api.pages(`${this.#root}/pulls?state=closed&${filters}&sort=updated`, pullNumbers, {
            cutoffMs: cutoff,
            number: (pull) => pull.number,
            updatedAtMs: (pull) => pull.updatedAtMs,
          })
        : { items: [], complete: true };
      partial ||= !closed.complete;
      const numbers = new Set([
        ...open.items.map((pull) => pull.number),
        ...closed.items.filter((pull) => pull.updatedAtMs >= cutoff).map((pull) => pull.number),
      ]);
      for (const item of repository.loadSnapshot().items.values()) {
        if (item.repositoryId === this.#repositoryId && !terminalQueueItemStates.has(item.state))
          numbers.add(item.prNumber);
      }

      const ci = new Map<string, Ci | null>();
      const observations = new Map<ObservedPull, Readiness>();
      for (const number of numbers) {
        const path = `${this.#root}/pulls/${number}`;
        const pull = await attemptRead(() =>
          read(api, path, (body) => {
            const value = parsePull(body);
            if (value.prNumber !== number || value.baseRepositoryId !== this.options.repositoryId) {
              throw new Error("Queue pull identity mismatch");
            }
            return value;
          }),
        );
        if (pull === null) continue;
        if (pull.baseRef !== targetRef) {
          this.#snapshot(
            cycleId,
            pull,
            pull.open ? partialReadiness : { status: "blocked", reason: "closed" },
          );
          continue;
        }
        const revisions = new Set([pull.headSha]);
        if (pull.open && pull.mergeCommitSha) revisions.add(pull.mergeCommitSha);
        for (const oid of revisions) {
          if (!ci.has(oid)) ci.set(oid, await attemptRead(() => observeCi(api, this.#root, oid)));
          if (!ci.get(oid)?.complete) partial = true;
        }
        const approvals = await attemptRead(() =>
          observeApprovals(api, this.#root, pull, this.#policy),
        );
        if (!approvals?.complete) partial = true;
        const observed = ci.get(pull.headSha);
        const mergeability =
          pull.mergeable === false || pull.mergeableState === "dirty"
            ? "conflict"
            : pull.mergeable === true && pull.mergeableState === "behind"
              ? "behind"
              : pull.mergeable === true &&
                  ["clean", "blocked", "unstable"].includes(pull.mergeableState ?? "")
                ? "clean"
                : "pending";
        let readiness = evaluateQueueEligibility({
          open: pull.open,
          draft: pull.draft,
          mergeability,
          coverageComplete: base !== null && open.complete && !!observed?.checksComplete,
          requiredChecks: this.#policy?.requiredChecks ?? null,
          approvalsSatisfied: approvals?.satisfied ?? null,
          checks: observed?.readinessChecks ?? [],
          simulateBehindBase: true,
        });
        if (
          readiness.status === "eligible" &&
          (pull.mergeableState === "blocked" || pull.mergeableState === "unstable")
        ) {
          readiness = { status: "unknown", reason: "mergeability_pending" };
        }
        observations.set(pull, readiness);
      }

      for (const [oid, observed] of ci) {
        if (observed === null) continue;
        const owners = [...observations.keys()].filter(
          (pull) => pull.headSha === oid || (pull.open && pull.mergeCommitSha === oid),
        );
        const pull = owners.length === 1 ? owners[0] : undefined;
        for (const [index, fact] of observed.facts.entries()) {
          repository.recordCiObservation({
            ...fact,
            id: `${cycleId}:${oid}:${index}`,
            repositoryId: this.#repositoryId,
            headSha: pull?.headSha ?? null,
            mergeSha: pull && pull.headSha !== oid ? oid : null,
            observedAtMs: this.#now(),
          });
        }
      }

      for (const [pull, readiness] of observations) this.#snapshot(cycleId, pull, readiness);
      if (base === null) return;
      // A pull response can carry an older base SHA. Assembly uses the observed branch tip.
      const baseShaMismatches = [...observations.keys()]
        .filter((pull) => pull.open && pull.baseSha !== base)
        .map((pull) => ({ prNumber: pull.prNumber, reportedBaseSha: pull.baseSha }));
      if (baseShaMismatches.length > 0) detail.baseShaMismatches = baseShaMismatches;
      const eligible = new Set(
        [...observations]
          .filter(([, readiness]) => readiness.status === "eligible")
          .map(([pull]) => pull.prNumber),
      );
      const queued = [...repository.loadSnapshot().items.values()].filter(
        (item) =>
          item.simulated &&
          item.repositoryId === this.#repositoryId &&
          item.state === "queued" &&
          item.baseRef === targetRef &&
          eligible.has(item.prNumber),
      );
      const transport = await attemptRead(this.options.mirrorTransport);
      if (transport === null) return;
      const fetched = await mirror.fetch({
        ...transport,
        base: { ref: targetRef, sha: base },
        pulls: queued.map(({ prNumber, headSha }) => ({ prNumber, sha: headSha })),
        ...(signal && { signal }),
      });
      detail.mirror = fetched.status;
      if (fetched.status !== "fetched") {
        partial = true;
        return;
      }
      const paths = [];
      for (const item of queued) {
        paths.push({
          ...item,
          changedPaths: await mirror.changedPaths(base, item.headSha, signal),
        });
      }
      const lanes = partitionQueueLanes(paths);
      detail.lanes = lanes.map(({ key, barrier, items }) => ({
        key,
        barrier,
        members: items.map(({ prNumber }) => prNumber),
      }));
      detail.submoduleOrLfsConfig = paths
        .filter(({ changedPaths }) =>
          changedPaths?.some((path) => /(?:^|\/)[.]git(?:modules|attributes)$/u.test(path)),
        )
        .map(({ prNumber }) => prNumber);
      const candidates = lanes.flatMap(({ key, barrier, items }) =>
        items.map((item) => ({ ...item, barrier, cohortLane: key })),
      );
      for (const size of shadowBatchSizes) {
        let remaining = candidates;
        while (remaining.length > 0) {
          signal?.throwIfAborted();
          const { members } = planQueueBatch(remaining, {
            nowMs: startedAtMs,
            agingStepMs: 60_000,
            size,
          });
          await this.#assemble(base, members, size);
          const selected = new Set(members.map(({ id }) => id));
          remaining = remaining.filter(({ id }) => !selected.has(id));
        }
      }
    } catch (error) {
      outcome = signal?.aborted ? "cancelled" : "failed";
      partial = true;
      throw error;
    } finally {
      if (reconcile && !partial) this.#reconcileFromMs = startedAtMs;
      if (partial && outcome === "ok")
        outcome = api.pauseUntilMs > this.#now() ? "paused" : "partial";
      if (partial) this.options.onIncomplete?.(outcome);
      repository.recordPollCycle({
        ...counts,
        id: cycleId,
        repositoryId: this.#repositoryId,
        targetRef,
        scope: reconcile ? "reconcile" : "poll",
        startedAtMs,
        finishedAtMs: this.#now(),
        outcome,
        partial,
        detail,
      });
    }
  }
}

export async function serveQueueShadow(config: QueueConfig, signal: AbortSignal): Promise<void> {
  const logger = createLogger();
  let privateKey: ReturnType<typeof createPrivateKey>;
  {
    await using keyFile = await open(config.privateKeyPath, "r");
    const metadata = await keyFile.stat();
    if (!metadata.isFile() || (metadata.mode & 0o077) !== 0) {
      throw new Error("Queue App private key must be a private regular file");
    }
    privateKey = createPrivateKey(await keyFile.readFile());
  }
  if (privateKey.asymmetricKeyType !== "rsa")
    throw new Error("Queue requires an RSA App private key");
  await mkdir(config.statePath, { recursive: true, mode: 0o700 });
  const statePath = resolveHostStatePath({ GROM_HOST_STATE_PATH: config.statePath });
  const database = join(config.statePath, "queue", "grom-queue.sqlite");
  const directory = queueFlightLogDirectory(config.statePath);
  assertHostVisiblePath(database, statePath, "Queue database");
  assertHostVisiblePath(directory, statePath, "Queue flight recorder");
  assertHostVisiblePath(
    config.mirrorDirectory,
    statePath,
    "Queue mirror directory",
    "outside-snapshots",
  );
  await mkdir(dirname(database), { mode: 0o700, recursive: true });
  const repository = await openQueueRepository(database);
  let flight: QueueFlightRecorder | undefined;
  try {
    let counts = { http200: 0, http304: 0, httpErr: 0 };
    const api = new QueueGitHubPoller({
      appId: config.appId,
      installationId: config.installationId,
      privateKey,
      signal,
      pauseUntilMs: repository.loadGitHubPause(config.installationId),
      onPause: (untilMs) => repository.recordGitHubPause(config.installationId, untilMs),
      onNetworkError: () => {
        counts.httpErr++;
      },
      onResponse: (status) => {
        if (status === 200) counts.http200++;
        else if (status === 304) counts.http304++;
        else if (status >= 300) counts.httpErr++;
      },
    });
    const root = `/repos/${config.owner}/${config.name}`;
    const wait = (ms: number) => sleep(Math.min(ms, 2_147_483_647), undefined, { signal });
    let identity: { repositoryId: number; targetRef: string } | undefined;
    while (!identity) {
      try {
        identity = await read(api, root, (body) => {
          const value = object(body);
          if (
            string(value.full_name).toLowerCase() !== `${config.owner}/${config.name}`.toLowerCase()
          ) {
            throw new Error("Queue repository identity mismatch");
          }
          return { repositoryId: id(value.id), targetRef: string(value.default_branch) };
        });
      } catch (error) {
        const delay = api.pauseUntilMs - Date.now();
        if (error instanceof QueueGitHubFatal || delay <= 0) throw error;
        await wait(delay);
      }
    }
    const mirror = await QueueGitMirror.open(
      config.statePath,
      identity.repositoryId,
      config.mirrorDirectory,
    );
    flight = createQueueFlightRecorder({
      directory,
      maxFileBytes: 32 * 1024 ** 2,
      maxFiles: 16,
      maxTotalBytes: 512 * 1024 ** 2,
      onFailure: () => logger.warn("queue.flight_recorder_failed"),
    });
    const runner = new QueueShadowRunner({
      ...config,
      ...identity,
      repository,
      mirror,
      flight,
      api,
      signal,
      recentClosedMs: config.reconcileIntervalMs,
      onIncomplete: (outcome) => logger.warn("queue.poll_incomplete", { status: outcome }),
      reconciledFromMs: repository.lastCompleteReconcile(
        String(identity.repositoryId),
        identity.targetRef,
      ),
      mirrorTransport: async () => ({
        remote: `https://github.com/${config.owner}/${config.name}.git`,
        credentials: { owner: config.owner, name: config.name, token: await api.tokenForMirror() },
      }),
    });
    await runner.finishInterruptedAttempts();
    let nextReconcile = 0;
    while (!signal.aborted) {
      const pause = api.pauseUntilMs - Date.now();
      if (pause > 0) {
        await wait(pause);
        continue;
      }
      const start = Date.now();
      const reconcile = start >= nextReconcile;
      counts = { http200: 0, http304: 0, httpErr: 0 };
      await runner.cycle(reconcile, counts);
      if (reconcile) nextReconcile = start + config.reconcileIntervalMs;
      const interval = Math.max(config.pollIntervalMs, api.pollIntervalMs);
      // Space cycle starts even when GitHub gives many identical installations the same interval.
      await wait(
        Math.max(0, start + interval + Math.floor(Math.random() * interval * 0.1) - Date.now()),
      );
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    try {
      flight?.close();
    } finally {
      await repository.close();
    }
  }
}
