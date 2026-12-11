import { id, object, type QueuePullStack, sha } from "./queue-github-observations.js";
import type { evaluateQueueEligibility } from "./queue-policy.js";
import { type QueueOutboxRecord, queueOutboxKinds } from "./storage/queue-repository.js";

type Readiness = ReturnType<typeof evaluateQueueEligibility>;

export type QueueStackMergeMethod = "merge" | "rebase" | "squash";

function isQueueStackMergeMethod(value: unknown): value is QueueStackMergeMethod {
  return value === "merge" || value === "rebase" || value === "squash";
}

// The immutable plan of a recorded stack merge intent.
export function queueStackIntentPayload(intent: Pick<QueueOutboxRecord, "id" | "payloadJson">): {
  readonly stackNumber: number;
  readonly members: readonly { readonly prNumber: number; readonly headSha: string }[];
  readonly mergeMethod: QueueStackMergeMethod;
} {
  const payload = object(JSON.parse(intent.payloadJson));
  const members: unknown = payload.members;
  const mergeMethod = payload.mergeMethod;
  if (
    payload.mode !== "stack" ||
    !Array.isArray(members) ||
    members.length === 0 ||
    !isQueueStackMergeMethod(mergeMethod)
  ) {
    throw new Error(`queue outbox intent ${intent.id} has no stack merge plan`);
  }
  return {
    stackNumber: id(payload.stackNumber),
    members: members.map((value) => {
      const member = object(value);
      return { prNumber: id(member.prNumber), headSha: sha(member.headSha) };
    }),
    mergeMethod,
  };
}

/**
 * Whether a landed stack merge was built on another target tip than the verified one: null
 * when that cannot be proved, and for any landing other than a stack merge.
 */
export function queueLandedOnMovedBase(
  intent: Pick<QueueOutboxRecord, "kind" | "expectedOldSha" | "landedBaseSha">,
): boolean | null {
  if (intent.kind !== queueOutboxKinds.mergeStack || intent.landedBaseSha === null) return null;
  return intent.landedBaseSha !== intent.expectedOldSha;
}

export interface QueueStackMemberInput {
  readonly prNumber: number;
  readonly headSha: string;
  // The pull request's own GitHub base: the target for the bottom, a parent branch above it.
  readonly baseRef: string;
  readonly stack: QueuePullStack;
  // The member's own opt-in decision for its current head.
  readonly optedIn: boolean;
  // Its latest membership command is an explicit `/grom queue remove` or `cancel`.
  readonly optedOut?: boolean;
  // The member's own readiness before the opt-in gate.
  readonly readiness: Readiness;
}

export interface QueueStackMember {
  readonly prNumber: number;
  readonly headSha: string;
  readonly position: number;
}

export interface QueueStackPlan {
  // GitHub's stack number, which identifies the stack within the repository.
  readonly number: number;
  readonly size: number;
  // Every open member whose stack trunk is the target, from bottom to top.
  readonly members: readonly QueueStackMember[];
  // From the lowest open member through the highest opted-in member; empty without an opt-in.
  readonly prefix: readonly QueueStackMember[];
  // The lowest prefix member that keeps the prefix from landing, with its own readiness.
  readonly blocking: { readonly prNumber: number; readonly readiness: Readiness } | null;
  // The readiness every prefix member is recorded with: a prefix lands or waits as one unit.
  readonly readiness: ReadonlyMap<number, Readiness>;
}

/**
 * Groups open native-stack members by stack and decides each stack's landing prefix. Lower members
 * need no opt-in of their own, as with GitHub's own stack merge of a chosen pull request, but every
 * prefix member must be eligible on its own. A prefix that does not start on the target or has a
 * position gap is incomplete. Outside `active` mode no stack is landable.
 */
export function planQueueStacks(
  inputs: readonly QueueStackMemberInput[],
  options: { readonly targetRef: string; readonly active: boolean },
): QueueStackPlan[] {
  const stacks = new Map<number, QueueStackMemberInput[]>();
  for (const input of inputs) {
    if (input.stack.baseRef !== options.targetRef) continue;
    const members = stacks.get(input.stack.number) ?? [];
    members.push(input);
    stacks.set(input.stack.number, members);
  }
  return [...stacks.entries()]
    .sort(([a], [b]) => a - b)
    .map(([number, unsorted]) => {
      const members = [...unsorted].sort(
        (a, b) => a.stack.position - b.stack.position || a.prNumber - b.prNumber,
      );
      const top = members.findLastIndex(({ optedIn }) => optedIn);
      const prefix = top === -1 ? [] : members.slice(0, top + 1);
      const readiness = new Map<number, Readiness>();
      const assign = (value: Readiness) => {
        for (const { prNumber } of prefix) readiness.set(prNumber, value);
      };
      let blocking: QueueStackPlan["blocking"] = null;
      const gap = prefix.findIndex((member, index) =>
        index === 0
          ? member.baseRef !== options.targetRef
          : member.stack.position !== (prefix[index - 1]?.stack.position ?? 0) + 1,
      );
      if (prefix.length === 0) {
        // Nothing is opted in, so each member keeps its own gated readiness.
      } else if (!options.active) {
        assign({ status: "blocked", reason: "stack_requires_active" });
      } else if (gap !== -1) {
        const value = { status: "blocked", reason: "stack_incomplete" } as const;
        blocking = { prNumber: prefix[gap]?.prNumber ?? 0, readiness: value };
        assign(value);
      } else {
        // A lower member needs no opt-in of its own, but an explicit removal withdraws it, and
        // the prefix cannot land without it.
        const own = (member: QueueStackMemberInput): Readiness =>
          member.optedOut === true ? { status: "blocked", reason: "opted_out" } : member.readiness;
        const blocker = prefix.find((member) => own(member).status !== "eligible");
        if (blocker === undefined) {
          assign({ status: "eligible" });
        } else {
          blocking = { prNumber: blocker.prNumber, readiness: own(blocker) };
          assign(own(blocker));
        }
      }
      const view = ({ prNumber, headSha, stack }: QueueStackMemberInput) => ({
        prNumber,
        headSha,
        position: stack.position,
      });
      return {
        number,
        size: Math.max(...members.map(({ stack }) => stack.size)),
        members: members.map(view),
        prefix: prefix.map(view),
        blocking,
        readiness,
      };
    });
}

/** Whether every member of the stack's prefix may land now as one unit. */
export function isLandableQueueStack(plan: QueueStackPlan): boolean {
  return (
    plan.prefix.length > 0 &&
    plan.blocking === null &&
    plan.prefix.every(({ prNumber }) => plan.readiness.get(prNumber)?.status === "eligible")
  );
}
