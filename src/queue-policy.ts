import { partitionQueueLanes, type QueueLaneItem } from "./queue-lanes.js";
import type { queueBlockedReasons, queueUnknownReasons } from "./queue-state-machine.js";

interface CheckIdentity {
  readonly name: string;
  readonly appId: number;
}

export interface QueueReadinessInput {
  readonly open: boolean;
  readonly draft: boolean;
  readonly mergeability: "clean" | "conflict" | "behind" | "pending";
  readonly coverageComplete: boolean;
  readonly approvalsSatisfied: boolean | null;
  readonly requiredChecks: readonly CheckIdentity[] | null;
  // The coordinator supplies the latest observation per check identity on the exact head.
  readonly checks: readonly (CheckIdentity & {
    readonly conclusion: "success" | "pending" | "skipped" | "neutral" | "failure";
  })[];
  readonly simulateBehindBase?: boolean;
}

export function evaluateQueueEligibility(
  input: QueueReadinessInput,
):
  | { readonly status: "eligible" }
  | { readonly status: "blocked"; readonly reason: (typeof queueBlockedReasons)[number] }
  | { readonly status: "unknown"; readonly reason: (typeof queueUnknownReasons)[number] } {
  if (!input.open) return { status: "blocked", reason: "closed" } as const;
  if (input.draft) return { status: "blocked", reason: "draft" } as const;
  if (input.mergeability === "conflict")
    return { status: "blocked", reason: "merge_conflict" } as const;
  if (input.mergeability === "behind" && !input.simulateBehindBase) {
    return { status: "blocked", reason: "behind_base" } as const;
  }
  if (!input.coverageComplete) return { status: "unknown", reason: "coverage_partial" } as const;
  if (input.mergeability === "pending")
    return { status: "unknown", reason: "mergeability_pending" } as const;
  if (input.requiredChecks === null)
    return { status: "unknown", reason: "required_checks_unreadable" } as const;
  if (input.approvalsSatisfied === null)
    return { status: "unknown", reason: "approvals_unreadable" } as const;
  if (!input.approvalsSatisfied) return { status: "blocked", reason: "missing_approval" } as const;

  const conclusions = input.requiredChecks.flatMap(({ name, appId }) => {
    const matching = input.checks.filter((check) => check.name === name && check.appId === appId);
    return matching.length === 0 ? [undefined] : matching.map(({ conclusion }) => conclusion);
  });
  if (
    conclusions.includes("failure") ||
    conclusions.includes("skipped") ||
    conclusions.includes("neutral")
  ) {
    return { status: "blocked", reason: "required_check_failed" } as const;
  }
  if (conclusions.includes(undefined))
    return { status: "unknown", reason: "check_never_reported" } as const;
  if (conclusions.includes("pending"))
    return { status: "blocked", reason: "required_check_pending" } as const;
  return { status: "eligible" } as const;
}

export interface QueueCandidate {
  readonly prNumber: number;
  readonly priority: number;
  readonly enqueuedAtMs: number;
  readonly bypassCount: number;
  readonly barrier?: boolean;
}

export const shadowBatchSizes = [1, 3] as const;
export const shadowBatchScenarioIds = { 1: "b1", 3: "b3" } as const;

export function orderQueueCandidates<T extends QueueCandidate>(
  candidates: readonly T[],
  nowMs: number,
  agingStepMs: number,
): T[] {
  if (!Number.isSafeInteger(agingStepMs) || agingStepMs < 1)
    throw new RangeError("Invalid aging step");
  const effectivePriority = ({ priority, enqueuedAtMs }: QueueCandidate) =>
    priority + Math.floor(Math.max(0, nowMs - enqueuedAtMs) / agingStepMs);
  return [...candidates].sort(
    (a, b) =>
      effectivePriority(b) - effectivePriority(a) ||
      a.enqueuedAtMs - b.enqueuedAtMs ||
      a.prNumber - b.prNumber,
  );
}

// Each call plans one batch in one queue/lane, using its current eligible candidates.
export function planQueueBatch<T extends QueueCandidate>(
  candidates: readonly T[],
  options: {
    readonly nowMs: number;
    readonly agingStepMs: number;
    readonly size: number;
    readonly maxBypass?: number;
  },
): { members: T[]; bypassed: { prNumber: number; bypassCount: number }[] } {
  const { nowMs, agingStepMs, size, maxBypass = 3 } = options;
  if (
    !Number.isSafeInteger(size) ||
    size < 1 ||
    !Number.isSafeInteger(maxBypass) ||
    maxBypass < 0
  ) {
    throw new RangeError("Invalid batch size or bypass limit");
  }
  const ordered = orderQueueCandidates(candidates, nowMs, agingStepMs);
  const pinned = ordered
    .filter((item) => item.bypassCount >= maxBypass)
    .sort(
      (a, b) =>
        b.bypassCount - a.bypassCount || a.enqueuedAtMs - b.enqueuedAtMs || a.prNumber - b.prNumber,
    );
  const ranked = [...pinned, ...ordered.filter((item) => item.bypassCount < maxBypass)];
  const barrierIndex = ranked.findIndex((item) => item.barrier);
  const limit = barrierIndex === -1 ? size : Math.min(size, Math.max(1, barrierIndex));
  return {
    members: ranked.slice(0, limit),
    bypassed: ranked.slice(limit).map(({ prNumber, bypassCount }) => ({
      prNumber,
      bypassCount: bypassCount + 1,
    })),
  };
}

// Outcomes arrive in chronological order for a single lane.
export function sizeQueueBatchScenario(
  outcomes: readonly ("passed" | "culprit" | "infra_failure" | "flake")[],
  options: {
    readonly window?: number;
    readonly minBatch?: number;
    readonly maxBatch?: number;
    readonly ciConcurrency?: number;
  } = {},
): { size: number; failureProbability: number; sampleSize: number } {
  const { window = 50, minBatch = 1, maxBatch = 6, ciConcurrency = maxBatch } = options;
  if (
    [window, minBatch, maxBatch, ciConcurrency].some(
      (value) => !Number.isSafeInteger(value) || value < 1,
    ) ||
    minBatch > maxBatch
  ) {
    throw new RangeError("Invalid batch scenario bounds");
  }
  const sample = outcomes
    .filter((outcome) => outcome === "passed" || outcome === "culprit")
    .slice(-window);
  const failures = sample.filter((outcome) => outcome === "culprit").length;
  const failureProbability = (1 + failures) / (20 + sample.length);
  const size =
    failureProbability >= 0.3066
      ? 1
      : Math.min(
          maxBatch,
          ciConcurrency,
          Math.max(minBatch, Math.round(1 / Math.sqrt(failureProbability))),
        );
  return { size, failureProbability, sampleSize: sample.length };
}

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
