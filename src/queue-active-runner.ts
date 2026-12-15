import { createHash } from "node:crypto";
import type { QueueFlightRecorder } from "./queue-flight-recorder.js";
import { type QueueLander, type QueueLandingOutcome, queueLandingModes } from "./queue-landing.js";
import { planQueueBatch } from "./queue-policy.js";
import type {
  QueueCandidateInLane,
  QueueModeCycle,
  QueueModeRunner,
  QueueStackCandidate,
  QueueStackLandingNote,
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
  // Set when the landing was a native stack's atomic merge led by `prNumber`.
  readonly stackNumber?: number;
  readonly outcome?: QueueLandingOutcome;
  readonly path?: LandingPath;
  readonly skipped: readonly { readonly prNumber: number; readonly reason: string }[];
}

// A fast-path entry is a single pull request, or a native stack ranked by its top member.
type FastPathEntry = QueueCandidateInLane & { readonly stack?: QueueStackCandidate };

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
    // A resolved contradiction released the target; it concerns the stack's own members.
    case "contradicted":
      return outcome.status;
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

// Why a stack landing attempt did not land, for its members' check runs; null clears the note.
function stackAttemptReason(outcome: QueueLandingOutcome): QueueReason | null {
  switch (outcome.status) {
    case "rejected":
      return "stack_merge_rejected";
    case "contradicted":
      return "stack_merge_contradicted";
    case "superseded":
      return outcome.reason;
    case "not_ready":
      return outcome.reason === "candidate_not_fast_forward"
        ? "behind_base"
        : landingCancelReason(outcome);
    case "blocked":
    case "checks_unsatisfied":
      return landingCancelReason(outcome);
    default:
      return null;
  }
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
      readonly flight?: QueueFlightRecorder;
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
    const workflowBatchInFlight =
      this.options.speculation.hasInFlightWorkflowIsolated?.(this.mode) === true;
    // Native stacks rank among fast-path candidates by their top member. A stack never holds a
    // barrier, and while one holds no stack lands, like any other non-member.
    const stacks: FastPathEntry[] = (prepared.stacks ?? []).map((stack) => ({
      ...stack.top,
      stack,
    }));
    const fastPathCandidates = workflowBatchInFlight
      ? []
      : holding.size > 0
        ? prepared.isolated.filter(({ prNumber }) => holding.has(prNumber))
        : [...prepared.candidates, ...prepared.isolated, ...stacks];
    const isolated = new Set(prepared.isolated.map(({ id }) => id));
    if ((holding.size > 0 || workflowBatchInFlight) && stacks.length > 0) {
      cycle.detail.stacksHeld = {
        reason: workflowBarrierReason,
        stacks: stacks.flatMap(({ stack }) => (stack === undefined ? [] : [stack.stackNumber])),
      };
    }
    const landed = await cycle.attemptRead("landing", () =>
      this.#landFastPath(
        cycle.baseSha,
        fastPathCandidates,
        isolated,
        cycle.startedAtMs,
        {
          agingStepMs: cycle.policy.batch.agingStepMs,
          maxBypass: cycle.policy.batch.maxBypass,
          fastPathAttempts: cycle.policy.landing.fastPathAttempts,
        },
        cycle.noteStackLanding,
      ),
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
    if (holding.size > 0 || workflowBatchInFlight) return;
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
    const isWorkflowIsolated = batch.laneKey === queueWorkflowIsolatedPath && members.length === 1;
    const landingPath = isWorkflowIsolated ? queueWorkflowIsolatedPath : undefined;
    const barrier = await this.#workflowBarrier(cycle);
    if (barrier.length > 0 && !isWorkflowIsolated) {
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
      ...(landingPath === undefined ? {} : { path: landingPath }),
      members: members.map(({ prNumber, headSha }) => ({ prNumber, headSha })),
    });
    onLanding?.(outcome, landingPath);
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
    member: Pick<FastPathEntry, "prNumber" | "headSha" | "stack">,
    fastPathAttempts: number,
  ): string | null {
    const { repository, repositoryId, targetRef } = this.options;
    // A stack's identity is its whole prefix: any moved member head is a new landing.
    const identity =
      member.stack === undefined
        ? [String(repositoryId), targetRef, baseSha, member.prNumber, member.headSha]
        : [
            String(repositoryId),
            targetRef,
            baseSha,
            "stack",
            member.stack.stackNumber,
            ...member.stack.members.flatMap(({ prNumber, headSha }) => [prNumber, headSha]),
          ];
    const digest = createHash("sha256").update(JSON.stringify(identity)).digest("hex");
    const prefix = member.stack === undefined ? "fast-path" : "stack";
    for (let attempt = 1; attempt <= fastPathAttempts; attempt++) {
      const batchId = `${prefix}-${digest}-${attempt}`;
      const prior = repository.getOutboxIntent(
        String(repositoryId),
        queueLandingIntentId(String(repositoryId), batchId),
      );
      if (
        prior === undefined ||
        (prior.status !== queueOutboxStatuses.notApplied &&
          prior.status !== queueOutboxStatuses.rejected &&
          prior.status !== queueOutboxStatuses.contradicted)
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
    candidates: readonly FastPathEntry[],
    isolated: ReadonlySet<string>,
    nowMs: number,
    policy: {
      readonly agingStepMs: number;
      readonly maxBypass: number;
      readonly fastPathAttempts: number;
    } = { agingStepMs: 60_000, maxBypass: 3, fastPathAttempts: defaultFastPathAttempts },
    noteStackLanding?: QueueModeCycle["noteStackLanding"],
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
      if (member.stack !== undefined) {
        const outcome = await this.#landStack(baseSha, batchId, member.stack, noteStackLanding);
        const own = candidateRefusal(outcome);
        if (own === null) {
          return {
            prNumber: member.prNumber,
            stackNumber: member.stack.stackNumber,
            outcome,
            ...(member.stack.path === undefined ? {} : { path: member.stack.path }),
            skipped,
          };
        }
        skipped.push({ prNumber: member.prNumber, reason: own });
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

  // Lands a native stack's whole prefix through GitHub's atomic stack merge. Every attempt goes
  // to the flight log with the stack and its members.
  async #landStack(
    baseSha: string,
    batchId: string,
    stack: QueueStackCandidate,
    noteStackLanding?: QueueModeCycle["noteStackLanding"],
  ): Promise<QueueLandingOutcome> {
    const { lander, targetRef, onLanding, flight, repositoryId } = this.options;
    const top = stack.members.at(-1);
    if (top === undefined) throw new Error("A queue stack candidate has no members");
    const outcome = await lander.land({
      batchId,
      targetBranch: targetRef,
      baseSha,
      candidateSha: top.headSha,
      mode: queueLandingModes.stack,
      stack: { number: stack.stackNumber },
      members: stack.members,
      ...(stack.path === undefined ? {} : { path: stack.path }),
    });
    onLanding?.(outcome, stack.path);
    flight?.stackLanding({
      repositoryId: String(repositoryId),
      targetRef,
      stackNumber: stack.stackNumber,
      ...(stack.path === undefined ? {} : { path: stack.path }),
      members: stack.members,
      baseSha,
      status: outcome.status,
      intentId: "intentId" in outcome ? outcome.intentId : null,
      ...(outcome.status === "landed"
        ? {
            landedSha: outcome.landedSha,
            landedOnMovedBase: outcome.landedOnMovedBase ?? null,
          }
        : {}),
    });
    const reasonCode = stackAttemptReason(outcome);
    const note: QueueStackLandingNote | null =
      reasonCode === null
        ? null
        : {
            members: stack.members,
            reasonCode,
            ...(outcome.status === "rejected" && outcome.message !== undefined
              ? { githubMessage: outcome.message }
              : {}),
          };
    noteStackLanding?.(stack.stackNumber, note);
    return outcome;
  }
}
