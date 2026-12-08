import type { GitHubRestApi } from "./github-publication.js";
import type { JsonObject } from "./storage/repository.js";

type GitHubAcknowledgementTarget =
  | { readonly kind: "subject"; readonly number: number }
  | { readonly kind: "comment"; readonly id: string };

function pathSegment(value: string): string {
  return encodeURIComponent(value);
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && !Array.isArray(value) && typeof value === "object"
    ? (value as Record<string, unknown>)
    : undefined;
}

function decimalId(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  if (typeof value === "string" && /^[1-9][0-9]*$/.test(value)) return value;
  return undefined;
}

export function acknowledgementTargetForDelivery(delivery: {
  readonly eventName: string;
  readonly subjectNumber: number;
  readonly payload: JsonObject;
}): GitHubAcknowledgementTarget {
  if (delivery.eventName !== "issue_comment") {
    return { kind: "subject", number: delivery.subjectNumber };
  }
  const commentId = decimalId(record(delivery.payload.comment)?.id);
  if (commentId === undefined) throw new Error("review command comment ID is invalid");
  return { kind: "comment", id: commentId };
}

export async function acknowledgeGitHubWork(input: {
  readonly api: GitHubRestApi;
  readonly appSlug: string;
  readonly owner: string;
  readonly repository: string;
  readonly target: GitHubAcknowledgementTarget;
}): Promise<
  | { readonly disposition: "existing"; readonly reactionId: string }
  | { readonly disposition: "created"; readonly reactionId: string }
> {
  const repositoryPath = `/repos/${pathSegment(input.owner)}/${pathSegment(input.repository)}`;
  const targetPath =
    input.target.kind === "comment"
      ? `${repositoryPath}/issues/comments/${pathSegment(input.target.id)}`
      : `${repositoryPath}/issues/${pathSegment(String(input.target.number))}`;
  const basePath = `${targetPath}/reactions?content=eyes&per_page=100`;
  const botLogin = `${input.appSlug}[bot]`;
  for (let page = 1; ; page += 1) {
    const reactions = await input.api.request(
      "GET",
      page === 1 ? basePath : `${basePath}&page=${String(page)}`,
    );
    if (!Array.isArray(reactions)) throw new Error("GitHub reactions response is invalid");
    for (const candidate of reactions) {
      const reaction = record(candidate);
      const user = record(reaction?.user);
      const reactionId = decimalId(reaction?.id);
      if (reaction?.content === "eyes" && user?.login === botLogin && reactionId !== undefined) {
        return { disposition: "existing", reactionId };
      }
    }
    if (reactions.length < 100) break;
  }
  const created = record(
    await input.api.request("POST", `${targetPath}/reactions`, {
      content: "eyes",
    }),
  );
  const reactionId = decimalId(created?.id);
  if (
    created?.content !== "eyes" ||
    record(created.user)?.login !== botLogin ||
    reactionId === undefined
  ) {
    throw new Error("GitHub created reaction identity is invalid");
  }
  return { disposition: "created", reactionId };
}
