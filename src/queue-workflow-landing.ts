import type { GromConfig } from "./grom-config.js";
import type { QueueLandingRequest } from "./queue-landing.js";

// The landing path of a pull request that changes `.github/workflows/` under
// `queue.workflowChanges: isolated`, as named in the outbox payload, logs, and Check Run.
export const queueWorkflowIsolatedPath = "workflow_isolated" as const;

/** Whether a change touches `.github/workflows/`, which needs GitHub's `workflows` permission. */
export function touchesQueueWorkflows(paths: readonly string[]): boolean {
  return paths.some(
    (path) => path === ".github/workflows" || path.startsWith(".github/workflows/"),
  );
}

/**
 * Which write a landing may use. A change touching `.github/workflows/` lands only under
 * `queue.workflowChanges: isolated`, planned as an isolated landing, and only with the workflow
 * landing token: a single member at its own exact head on the fast path, a single local member's
 * isolated speculative candidate, or a native stack's prefix through GitHub's atomic stack merge
 * at its top head. Every other landing uses the standard landing token, which has no workflow grant.
 */
export function queueLandingWriteAuthority(input: {
  readonly workflowChanges: GromConfig["queue"]["workflowChanges"];
  readonly touchesWorkflows: boolean;
  readonly request: Pick<QueueLandingRequest, "mode" | "members" | "candidateSha" | "path">;
}): "standard" | "workflow" | "refused" {
  const { request } = input;
  const planned = request.path === queueWorkflowIsolatedPath;
  if (!input.touchesWorkflows) return planned ? "refused" : "standard";
  if (!planned || input.workflowChanges !== "isolated") return "refused";
  const [member, ...rest] = request.members;
  const single =
    request.mode === "fast_path" &&
    member !== undefined &&
    rest.length === 0 &&
    member.headSha === request.candidateSha;
  const speculativeSingleton =
    request.mode === "speculative" && member !== undefined && rest.length === 0;
  const stack =
    request.mode === "stack" && request.members.at(-1)?.headSha === request.candidateSha;
  return single || speculativeSingleton || stack ? "workflow" : "refused";
}
