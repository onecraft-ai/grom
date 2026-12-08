import { parseConfiguredActor, verifyConfiguredActorIdentity } from "./github-command-routing.js";
import type { GitHubRestApi } from "./github-publication.js";
import { resolveRepositoryPermission } from "./github-repository-permission.js";
import type { GromConfig } from "./grom-config.js";

export type GromQueueCommand = "enqueue" | "remove" | "cancel" | "status" | "unrecognized";

const queueCommands = new Map<string, Exclude<GromQueueCommand, "unrecognized">>([
  ["/grom queue", "enqueue"],
  ["/grom queue remove", "remove"],
  ["/grom dequeue", "remove"],
  ["/grom queue cancel", "cancel"],
  ["/grom queue status", "status"],
]);

const explicitQueueCommandPattern = /^\/grom queue ([0-9a-fA-F]{40})$/u;

export interface ParsedGromQueueCommand {
  readonly command: GromQueueCommand;
  readonly explicitHeadSha: string | null;
}

/**
 * A comment is a queue command only when its whole body, without surrounding whitespace, is one
 * supported command line. Prose that mentions a command stays an ordinary comment.
 */
export function parseGromQueueCommandDetails(raw: string): ParsedGromQueueCommand {
  const trimmed = raw.trim();
  const exact = queueCommands.get(trimmed);
  if (exact !== undefined) return { command: exact, explicitHeadSha: null };
  const explicit = explicitQueueCommandPattern.exec(trimmed);
  if (explicit?.[1] !== undefined) {
    return { command: "enqueue", explicitHeadSha: explicit[1].toLowerCase() };
  }
  return { command: "unrecognized", explicitHeadSha: null };
}

export function parseGromQueueCommand(raw: string): GromQueueCommand {
  return parseGromQueueCommandDetails(raw).command;
}

/** An authorized command together with the pull request head it was posted for. */
export interface QueueCommandFact {
  readonly command: GromQueueCommand;
  readonly boundHeadSha: string;
}

export interface QueueOptInInput {
  readonly config: Pick<GromConfig, "queue">;
  readonly prHeadSha: string;
  readonly labels: readonly string[];
  /** Authorized commands in comment creation order, with a durable delivery ID tie-breaker. */
  readonly commands: readonly QueueCommandFact[];
}

export type QueueOptInDecision =
  | { readonly eligible: true; readonly via: "label" | "command"; readonly headSha: string }
  | {
      readonly eligible: false;
      readonly reason: "queue_disabled" | "opted_out" | "stale_head_sha" | "not_opted_in";
    };

export function evaluateQueueOptIn(input: QueueOptInInput): QueueOptInDecision {
  const { queue } = input.config;
  if (!queue.enabled) return { eligible: false, reason: "queue_disabled" };
  // The latest membership command is the current human intent; `status` only reads state. With
  // command opt-in disabled, `/grom queue` cannot undo an earlier opt-out, while opting out stays
  // available because it only narrows the queue.
  const latest = input.commands.findLast(
    ({ command }) =>
      (command === "enqueue" && queue.optIn.commands) ||
      command === "remove" ||
      command === "cancel",
  );
  if (latest !== undefined && latest.command !== "enqueue") {
    return { eligible: false, reason: "opted_out" };
  }
  // GitHub label names are unique without regard to case.
  const label = queue.optIn.label.toLowerCase();
  if (input.labels.some((candidate) => candidate.toLowerCase() === label)) {
    return { eligible: true, via: "label", headSha: input.prHeadSha };
  }
  if (latest !== undefined) {
    // A command authorizes the code its author saw, never commits pushed after it.
    return latest.boundHeadSha === input.prHeadSha
      ? { eligible: true, via: "command", headSha: input.prHeadSha }
      : { eligible: false, reason: "stale_head_sha" };
  }
  return { eligible: false, reason: "not_opted_in" };
}

export interface QueueCommandAuthorizationInput {
  readonly repositoryId: string;
  readonly actorId: string;
  readonly actorLogin: string;
  readonly actorType: string;
  /** The resolved instance `admission.commandActors` list. */
  readonly commandActors: readonly string[];
}

const queueCommandPermissions: readonly string[] = ["write", "maintain", "admin"];

export async function authorizeQueueCommand(
  api: GitHubRestApi,
  input: QueueCommandAuthorizationInput,
): Promise<{ readonly allowed: boolean; readonly permission: string }> {
  for (const entry of input.commandActors) {
    const configured = parseConfiguredActor(entry);
    // A login without an identifier grants no configured trust.
    if (configured.actorId !== null && configured.login === input.actorLogin) {
      return verifyConfiguredActorIdentity(api, {
        actorId: input.actorId,
        actorLogin: input.actorLogin,
        configuredActorId: configured.actorId,
      });
    }
  }
  // A bot's repository permission belongs to its installation, not to a person who can be held
  // accountable for landing code, so only the instance operator can grant it queue authority.
  if (input.actorType === "Bot" || input.actorLogin.endsWith("[bot]")) {
    return { allowed: false, permission: "unconfigured_bot_actor" };
  }
  const resolution = await resolveRepositoryPermission(api, {
    repositoryId: input.repositoryId,
    actorId: input.actorId,
    actorLogin: input.actorLogin,
  });
  if (!resolution.verified) return { allowed: false, permission: resolution.reason };
  const { permission } = resolution.value;
  return { allowed: queueCommandPermissions.includes(permission), permission };
}
