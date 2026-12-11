export interface PullRequestStack {
  readonly number: number;
  readonly position: number;
  readonly size: number;
  readonly base: { readonly ref: string; readonly sha: string | null };
}

// A layer above the bottom of a GitHub native stack. Position, size, and the trunk name are
// GitHub metadata; `policyBaseSha` is the verified merge base of the live trunk tip and the head.
export interface PullRequestStackLayer {
  readonly position: number;
  readonly size: number;
  readonly trunkRef: string;
  readonly policyBaseSha: string;
}

export const gitObjectIdPattern = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u;

function invalid(): Error {
  return new Error("GitHub pull request stack is invalid");
}

function positiveInteger(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) throw invalid();
  return value as number;
}

// The same `stack` object arrives in the REST pull request resource and in the `pull_request`
// webhook payload; it is absent or null when the pull request is not part of a stack. Shape:
// docs.github.com/en/pull-requests/reference/stacked-pull-requests-apis-and-webhooks, recorded
// in fixtures/github-pull-request-stack.
export function parsePullRequestStack(
  pullRequest: Readonly<Record<string, unknown>>,
): PullRequestStack | null {
  const value = pullRequest.stack;
  if (value === undefined || value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) throw invalid();
  const stack = value as Record<string, unknown>;
  const base = stack.base;
  if (base === null || typeof base !== "object" || Array.isArray(base)) throw invalid();
  const { ref, sha } = base as Record<string, unknown>;
  const number = positiveInteger(stack.number);
  const position = positiveInteger(stack.position);
  const size = positiveInteger(stack.size);
  if (
    position > size ||
    typeof ref !== "string" ||
    ref.length === 0 ||
    (sha !== null &&
      sha !== undefined &&
      (typeof sha !== "string" || !gitObjectIdPattern.test(sha)))
  ) {
    throw invalid();
  }
  return { number, position, size, base: { ref, sha: typeof sha === "string" ? sha : null } };
}

// The trunk of a layer above the bottom, or null for an ordinary pull request or the bottom layer,
// which targets the trunk itself and so already sits on accepted code.
export function stackLayerTrunk(stack: PullRequestStack | null, baseRef: string): string | null {
  return stack === null || stack.base.ref === baseRef ? null : stack.base.ref;
}
