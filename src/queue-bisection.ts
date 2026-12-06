import type { QueueCiGateResult } from "./queue-ci-gate.js";
import { partitionQueueLanes, type QueueLaneItem } from "./queue-lanes.js";
import { planQueueBatch, type QueueCandidate } from "./queue-policy.js";
import type { QueueBisectionReason, QueueInfraFailureReason } from "./queue-state-machine.js";

// Plan the next batch for one target ref. Global order decides which lane can run first
// and where a barrier cuts off selection. Only skips within the selected lane accrue bypasses.
export function planSpeculativeQueueBatch<T extends QueueCandidate & QueueLaneItem>(
  items: readonly T[],
  options: {
    readonly batch: { readonly maxSize: number };
    readonly lanes?: Parameters<typeof partitionQueueLanes>[1];
    readonly nowMs: number;
    readonly agingStepMs: number;
    readonly maxBypass?: number;
  },
) {
  const { maxSize } = options.batch;
  if (!Number.isSafeInteger(maxSize) || maxSize < 1) {
    throw new RangeError("Invalid speculative batch size");
  }

  const candidates = partitionQueueLanes(items, options.lanes).flatMap((lane) =>
    lane.items.map((item) => ({ ...item, item, laneKey: lane.key, barrier: lane.barrier })),
  );
  const { members: beforeBarrier } = planQueueBatch(candidates, {
    ...options,
    size: Math.max(1, candidates.length),
  });
  const head = beforeBarrier[0];
  if (!head) return { laneKey: null, members: [], bypassed: [] };

  const members = beforeBarrier.filter(({ laneKey }) => laneKey === head.laneKey).slice(0, maxSize);
  const selected = new Set(members);
  return {
    laneKey: head.laneKey,
    members: members.map(({ item }) => item),
    bypassed: candidates
      .filter((entry) => entry.laneKey === head.laneKey && !selected.has(entry))
      .map(({ prNumber, bypassCount }) => ({ prNumber, bypassCount: bypassCount + 1 })),
  };
}

interface QueueBatchSelection<T> {
  readonly baseSha: string;
  readonly members: readonly T[];
}

interface QueueTestCandidate<T> extends QueueBatchSelection<T> {
  readonly candidateSha: string;
}

type TerminalGateResult = Exclude<QueueCiGateResult, { status: "pending" }>;

type QueueBatchDiagnosis<T> =
  | { readonly status: "passed"; readonly candidate: QueueTestCandidate<T> }
  | { readonly status: "culprit"; readonly member: T; readonly candidateSha: string }
  | {
      readonly status: Extract<QueueBisectionReason, "interaction">;
      readonly candidate: QueueTestCandidate<T>;
    }
  | {
      readonly status: "infra_failure";
      readonly reason: QueueInfraFailureReason;
      readonly candidate: QueueTestCandidate<T>;
    }
  | {
      readonly status: "checks_missing" | "inconclusive";
      readonly reason:
        | Extract<TerminalGateResult, { status: "checks_missing" | "inconclusive" }>["reason"]
        | Extract<QueueBisectionReason, "multiple_failing_halves">;
      readonly candidate: QueueTestCandidate<T>;
    };

interface CheckedCandidate<T> {
  readonly candidate: QueueTestCandidate<T>;
  readonly gate: TerminalGateResult;
}

function blockedDiagnosis<T>(
  checked: CheckedCandidate<T>,
): Exclude<QueueBatchDiagnosis<T>, { status: "passed" | "culprit" | "interaction" }> | null {
  const { candidate, gate } = checked;
  switch (gate.status) {
    case "infra_failure":
    case "checks_missing":
    case "inconclusive":
      return { ...gate, candidate };
    default:
      return null;
  }
}

// The caller binds the adapter to a single repository and ruleset. Each check waits for a
// terminal observation on the supplied SHA and, on retry, waits for the new CI attempt.
export async function testSpeculativeQueueBatch<
  T extends { readonly prNumber: number; readonly headSha: string },
>(
  root: QueueTestCandidate<T>,
  adapter: {
    readonly assemble: (selection: QueueBatchSelection<T>) => Promise<string>;
    readonly check: (
      candidate: QueueTestCandidate<T>,
      attempt: 0 | 1,
    ) => Promise<TerminalGateResult>;
  },
  infraRetryBudget: 0 | 1 = 0,
): Promise<QueueBatchDiagnosis<T>> {
  if (root.members.length === 0 || (infraRetryBudget !== 0 && infraRetryBudget !== 1)) {
    throw new RangeError("Invalid speculative batch or infrastructure retry budget");
  }

  async function check(candidate: QueueTestCandidate<T>): Promise<CheckedCandidate<T>> {
    let gate = await adapter.check(candidate, 0);
    if (gate.status === "infra_failure" && infraRetryBudget === 1) {
      gate = await adapter.check(candidate, 1);
    }
    return { candidate, gate };
  }

  async function probe(members: readonly T[]): Promise<CheckedCandidate<T>> {
    const selection = { baseSha: root.baseSha, members };
    const candidateSha = await adapter.assemble(selection);
    return check({ ...selection, candidateSha });
  }

  let current = await check({ ...root, members: [...root.members] });
  const blocked = blockedDiagnosis(current);
  if (blocked) return blocked;
  if (current.gate.status === "passed") return { status: "passed", candidate: current.candidate };

  while (true) {
    const { candidate } = current;
    const { members, candidateSha } = candidate;
    const [first] = members;
    if (!first) throw new Error("Missing speculative batch member");
    if (members.length === 1) return { status: "culprit", member: first, candidateSha };

    // Independent halves on the same base distinguish a failing change from an interaction.
    // Running them in one round halves the search space even when the prefix passes.
    const mid = Math.floor(members.length / 2);
    const [left, right] = await Promise.all([
      probe(members.slice(0, mid)),
      probe(members.slice(mid)),
    ]);
    const unresolved = blockedDiagnosis(left) ?? blockedDiagnosis(right);
    if (unresolved) return unresolved;
    if (left.gate.status === "passed" && right.gate.status === "passed") {
      return { status: "interaction", candidate };
    }
    if (left.gate.status === "failed" && right.gate.status === "failed") {
      const singleton = [left, right].find(({ candidate }) => candidate.members.length === 1);
      if (!singleton) {
        return { status: "inconclusive", reason: "multiple_failing_halves", candidate };
      }
      current = singleton;
      continue;
    }
    current = left.gate.status === "failed" ? left : right;
  }
}
