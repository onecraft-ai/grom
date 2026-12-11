import { createHash } from "node:crypto";
import { type QueueLander, type QueueLandingOutcome, queueLandingModes } from "./queue-landing.js";
import { planQueueBatch } from "./queue-policy.js";
import type {
  QueueCandidateInLane,
  QueueModeCycle,
  QueueModeRunner,
  QueueWorkflowBarrier,
  QueueWorkflowBarrierRelease,
} from "./queue-runner.js";
import type { QueueSpeculation, QueueSpeculativeVerdict } from "./queue-speculation.js";
import type { QueueReason } from "./queue-state-machine.js";
import { queueWorkflowIsolatedPath } from "./queue-workflow-landing.js";
import {
  type QueueBatchComposition,
  type QueueRepository,
  queueLandingIntentId,
  queueOutboxStatuses,
} from "./storage/queue-repository.js";

type ActiveLander = Pick<QueueLander, "selectFastPath" | "land">;

type LandingPath = typeof queueWorkflowIsolatedPath;

interface FastPathAttempt {
  readonly prNumber?: number;
  readonly outcome?: QueueLandingOutcome;
  readonly path?: LandingPath;
  readonly skipped: readonly { readonly prNumber: number; readonly reason: string }[];
}

const workflowBarrierReason: QueueReason = "workflow_barrier";

function barrierKey(
  baseSha: string,
  { prNumber, headSha }: Pick<QueueWorkflowBarrier, "prNumber" | "headSha">,
): string {
  return `${baseSha}:${String(prNumber)}:${headSha}`;
}

// Fast-path landings of one `(base, pull request, head)` that GitHub may refuse before it is
// skipped until the base or the head moves.
const defaultFastPathAttempts = 3;

/**
 * The reason a landing refusal concerns only its own candidate, so the next queued pull request
 * may still land in this cycle; null when the outcome is about the target branch itself (it
 * moved, its state is unknown, its policy forbids landing, or GitHub refused the update).
 */
function candidateRefusal(outcome: QueueLandingOutcome): string | null {
  switch (outcome.status) {
    case "blocked":
      return outcome.reason === "linear_history" ||
        outcome.reason === "missing_approval" ||
        outcome.reason === "workflow_permission_required" ||
        outcome.reason === "merge_conflict" ||
        outcome.reason === "github_merge_blocked"
        ? `blocked:${outcome.reason}`
        : null;
    case "superseded":
    case "invalid_candidate":
      return `${outcome.status}:${outcome.reason}`;
    case "not_ready":
      return outcome.reason === "merge_policy_unreadable" ||
        outcome.reason === "landing_authority_unavailable"
        ? null
        : `not_ready:${outcome.reason}`;
    case "checks_unsatisfied":
      return `checks_unsatisfied:${outcome.gate.status}`;
    default:
      return null;
  }
}
function landingCancelReason(outcome: QueueLandingOutcome): QueueReason {
  if (outcome.status === "checks_unsatisfied") return outcome.gate.reason;
  if (outcome.status === "blocked") {
    switch (outcome.reason) {
      case "merge_conflict":
      case "github_merge_blocked":
      case "missing_approval":
      case "workflow_permission_required":
        return outcome.reason;
      default:
        return "landing_refused";
    }
  }
  if (outcome.status === "not_ready") {
    switch (outcome.reason) {
      case "mergeability_pending":
      case "approvals_unreadable":
        return outcome.reason;
      default:
        return "landing_refused";
    }
  }
  return "landing_refused";
}

/**
 * Fast-path refusals that prove a barrier member cannot land at this head on this tip, so it stops
 * holding the target. Unreadable or transient ones (approvals or ancestry unreadable, the workflow
 * token unavailable, mergeability pending) keep the hold, which its window still bounds.
 */
const barrierReleasingRefusals: ReadonlySet<string> = new Set([
  "attempts_exhausted",
  "member_head_changed",
  "merge_conflict",
  "behind_base",
  "required_check_failed",
  "checks_unsatisfied:failed",
  "blocked:missing_approval",
  "blocked:merge_conflict",
  "blocked:linear_history",
  "blocked:merge_method",
  "blocked:unsupported_ruleset_rule",
  "blocked:workflow_permission_required",
  "superseded:member_head_changed",
  "superseded:member_withdrawn",
  "superseded:base_retargeted",
  "superseded:not_opted_in",
]);

function refusalOf(outcome: QueueLandingOutcome): string {
  switch (outcome.status) {
    case "blocked":
    case "superseded":
      return `${outcome.status}:${outcome.reason}`;
    case "checks_unsatisfied":
      return `checks_unsatisfied:${outcome.gate.status}`;
    default:
      return outcome.status;
  }
}

export class ActiveQueueRunner implements QueueModeRunner, QueueSpeculativeVerdict {
  readonly mode = "active";
  // Barrier members whose own fast path was refused at this head on this tip, keyed by
  // `base:pull:head`; they never hold again until the tip or the head moves.
  readonly #releasedBarriers = new Map<string, string>();

  constructor(
    private readonly options: {
      readonly repositoryId: number;
      readonly repository: QueueRepository;
      readonly targetRef: string;
      readonly signal?: AbortSignal;
      readonly lander: ActiveLander;
      readonly speculation: QueueSpeculation;
      readonly onLanding?: (outcome: QueueLandingOutcome, path?: LandingPath) => void;
    },
  ) {}

  async settle(cycle: QueueModeCycle): Promise<boolean> {
    if (await this.options.speculation.settle(cycle, this)) return true;
    // A workflow barrier still lets its own fast path run while it holds batches in flight.
    return (await this.#workflowBarrier(cycle)).length > 0;
  }

  // Prepared candidates are shared by the whole cycle, so this reads them at most once.
  async #workflowBarrier(cycle: QueueModeCycle): Promise<readonly QueueWorkflowBarrier[]> {
    if (cycle.policy.workflowChanges !== "isolated") return [];
    // Unavailable candidates never lift the barrier: the ledger keeps an unbroken hold.
    const candidates = (await cycle.prepareCandidates())?.barrier ?? cycle.ledgerWorkflowBarrier();
    for (const key of this.#releasedBarriers.keys()) {
      if (!key.startsWith(`${cycle.baseSha}:`)) this.#releasedBarriers.delete(key);
    }
    const held: QueueWorkflowBarrier[] = [];
    const released: QueueWorkflowBarrierRelease[] = [];
    for (const candidate of candidates) {
      const reason =
        this.#releasedBarriers.get(barrierKey(cycle.baseSha, candidate)) ??
        // Exhausted attempts are read from the ledger, so they release even after a restart.
        (this.#fastPathBatchId(cycle.baseSha, candidate, cycle.policy.landing.fastPathAttempts) ===
        null
          ? "attempts_exhausted"
          : undefined);
      if (reason === undefined) held.push(candidate);
      else released.push({ prNumber: candidate.prNumber, headSha: candidate.headSha, reason });
    }
    cycle.holdWorkflowBarrier(held, released);
    return held;
  }

  // A barrier member's own fast path was refused: it stops holding the target at once.
  async #releaseRefusedBarriers(
    cycle: QueueModeCycle,
    barrier: readonly QueueWorkflowBarrier[],
    attempt: FastPathAttempt,
  ): Promise<readonly QueueWorkflowBarrier[]> {
    const refusals = [...attempt.skipped];
    if (attempt.prNumber !== undefined && attempt.outcome !== undefined) {
      refusals.push({ prNumber: attempt.prNumber, reason: refusalOf(attempt.outcome) });
    }
    let released = false;
    for (const { prNumber, reason } of refusals) {
      const member = barrier.find((entry) => entry.prNumber === prNumber);
      if (member === undefined || !barrierReleasingRefusals.has(reason)) continue;
      this.#releasedBarriers.set(barrierKey(cycle.baseSha, member), reason);
      released = true;
    }
    if (!released) return barrier;
    // The released target may move again without waiting for the next poll.
    cycle.requestWake(cycle.startedAtMs);
    return this.#workflowBarrier(cycle);
  }

  async advance(cycle: QueueModeCycle): Promise<void> {
    const prepared = await cycle.prepareCandidates();
    if (prepared === null) return;
    // Isolated workflow changes compete for the fast path with every other candidate, but only
    // there: speculation reads `prepared.paths`, which never contains them. While a workflow
    // barrier holds, only its own members may land: any other landing would put it behind.
    const barrier = await this.#workflowBarrier(cycle);
    const holding = new Set(barrier.map(({ prNumber }) => prNumber));
    const fastPathCandidates =
      holding.size > 0
        ? prepared.isolated.filter(({ prNumber }) => holding.has(prNumber))
        : [...prepared.candidates, ...prepared.isolated];
    const isolated = new Set(prepared.isolated.map(({ id }) => id));
    const landed = await cycle.attemptRead("landing", () =>
      this.#landFastPath(cycle.baseSha, fastPathCandidates, isolated, cycle.startedAtMs, {
        agingStepMs: cycle.policy.batch.agingStepMs,
        maxBypass: cycle.policy.batch.maxBypass,
        fastPathAttempts: cycle.policy.landing.fastPathAttempts,
      }),
    );
    if (landed === null) return;
    cycle.detail.landing = landed;
    if (holding.size > 0) await this.#releaseRefusedBarriers(cycle, barrier, landed);
    // An outcome about the target ends the cycle, including a moved base or unknown receipt.
    if (
      landed.outcome !== undefined ||
      landed.skipped.some(({ reason }) => reason === "base_moved")
    )
      return;
    // The barrier keeps observing but starts no speculative batch for the target.
    if (holding.size > 0) return;
    await this.options.speculation.advance(cycle, this.mode);
  }

  async passed(
    { batch, members }: QueueBatchComposition,
    cycle: QueueModeCycle,
  ): Promise<"continue" | "stop"> {
    const { speculation, lander, targetRef, onLanding } = this.options;
    const { id: batchId, batchSha } = batch;
    if (batchSha === null) throw new Error("Missing built queue batch SHA");
    const payload = { batchId };
    if (batch.state === "testing") speculation.record({ kind: "batch_checks_passed", payload });
    const barrier = await this.#workflowBarrier(cycle);
    if (barrier.length > 0) {
      // The green batch waits in `passed`; it lands once the barrier ends, if still current.
      cycle.detail.speculativeLanding = {
        status: "held",
        reason: workflowBarrierReason,
        batchId,
        barrier: barrier.map(({ prNumber }) => prNumber),
      };
      return "continue";
    }
    speculation.record({ kind: "batch_landing_started", payload });
    const outcome = await lander.land({
      batchId,
      targetBranch: targetRef,
      baseSha: cycle.baseSha,
      candidateSha: batchSha,
      mode: queueLandingModes.speculative,
      members: members.map(({ prNumber, headSha }) => ({ prNumber, headSha })),
    });
    onLanding?.(outcome);
    cycle.detail.speculativeLanding = outcome;
    if (outcome.status === "receipt_pending") {
      speculation.record({ kind: "batch_receipt_pending", payload });
      return "stop";
    }
    await speculation.cleanBeforeFinish(batchId, cycle.detail);
    if (outcome.status === "landed") {
      speculation.record({ kind: "batch_landed", payload });
    } else if (
      outcome.status === "preempted_by_external_merge" ||
      outcome.status === "superseded"
    ) {
      speculation.record({
        kind: "batch_superseded",
        payload: {
          batchId,
          reason: outcome.status === "superseded" ? outcome.reason : "base_moved",
        },
      });
    } else {
      speculation.record({
        kind: "batch_cancelled",
        payload: {
          batchId,
          reason: landingCancelReason(outcome),
        },
      });
    }
    return "stop";
  }

  /**
   * The landing identity for a fast-path attempt on `(base, pull request, head)`. A refusal or an
   * update that never reached GitHub allows a bounded number of new attempts; any other recorded
   * landing is reported again instead of being retried. Null once every attempt was refused.
   */
  #fastPathBatchId(
    baseSha: string,
    member: Pick<QueueCandidateInLane, "prNumber" | "headSha">,
    fastPathAttempts: number,
  ): string | null {
    const { repository, repositoryId, targetRef } = this.options;
    const digest = createHash("sha256")
      .update(
        JSON.stringify([String(repositoryId), targetRef, baseSha, member.prNumber, member.headSha]),
      )
      .digest("hex");
    for (let attempt = 1; attempt <= fastPathAttempts; attempt++) {
      const batchId = `fast-path-${digest}-${attempt}`;
      const prior = repository.getOutboxIntent(
        String(repositoryId),
        queueLandingIntentId(String(repositoryId), batchId),
      );
      if (
        prior === undefined ||
        (prior.status !== queueOutboxStatuses.notApplied &&
          prior.status !== queueOutboxStatuses.rejected)
      ) {
        return batchId;
      }
    }
    return null;
  }

  /**
   * Lands at most one queued pull request per cycle on the fast path: a single member already
   * green on the current base lands at its own head. Each landing re-verifies GitHub live. A
   * candidate whose attempts are exhausted, or whose landing was refused for reasons of its own,
   * is skipped so it never stalls the rest of the queue; an outcome about the target ends the
   * cycle.
   */
  async #landFastPath(
    baseSha: string,
    candidates: readonly QueueCandidateInLane[],
    isolated: ReadonlySet<string>,
    nowMs: number,
    policy: {
      readonly agingStepMs: number;
      readonly maxBypass: number;
      readonly fastPathAttempts: number;
    } = { agingStepMs: 60_000, maxBypass: 3, fastPathAttempts: defaultFastPathAttempts },
  ): Promise<FastPathAttempt> {
    const { lander, targetRef, signal, onLanding } = this.options;
    const skipped: { prNumber: number; reason: string }[] = [];
    let remaining = candidates;
    while (remaining.length > 0) {
      signal?.throwIfAborted();
      const [member] = planQueueBatch(remaining, {
        nowMs,
        agingStepMs: policy.agingStepMs,
        maxBypass: policy.maxBypass,
        size: 1,
      }).members;
      if (member === undefined) break;
      remaining = remaining.filter(({ id }) => id !== member.id);
      const batchId = this.#fastPathBatchId(baseSha, member, policy.fastPathAttempts);
      if (batchId === null) {
        skipped.push({ prNumber: member.prNumber, reason: "attempts_exhausted" });
        continue;
      }
      const members = [{ prNumber: member.prNumber, headSha: member.headSha }];
      const path = isolated.has(member.id) ? queueWorkflowIsolatedPath : undefined;
      if (member.fastPathAllowed === false) {
        skipped.push({ prNumber: member.prNumber, reason: "mergeability_pending" });
        continue;
      }
      const selection = await lander.selectFastPath({ targetBranch: targetRef, baseSha, members });
      if (!selection.eligible) {
        skipped.push({ prNumber: member.prNumber, reason: selection.reason });
        // Every later candidate would see the same moved base.
        if (selection.reason === "base_moved") break;
        continue;
      }
      const outcome = await lander.land({
        batchId,
        targetBranch: targetRef,
        baseSha,
        candidateSha: selection.candidateSha,
        mode: queueLandingModes.fastPath,
        members,
        ...(path === undefined ? {} : { path }),
      });
      onLanding?.(outcome, path);
      const own = candidateRefusal(outcome);
      if (own === null) {
        return {
          prNumber: member.prNumber,
          outcome,
          ...(path === undefined ? {} : { path }),
          skipped,
        };
      }
      skipped.push({ prNumber: member.prNumber, reason: own });
    }
    return { skipped };
  }
}
