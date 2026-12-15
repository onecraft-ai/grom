import type { GitHubRestApi } from "./github-publication.js";
import type { GromConfig } from "./grom-config.js";
import { queueWorkflowIsolatedPath } from "./queue-workflow-landing.js";
import type { QueueDiagnosisStructuredOutput } from "./storage/queue-advisor-storage.js";

export const queueCheckRunName = "grom/queue";

/**
 * The publisher only creates and updates its own check runs. The installation token it receives
 * must be scoped to exactly this permission; landing code is a separate authority.
 */
export const queueCheckRunPermissions = Object.freeze({ checks: "write" } as const);

export const queueCheckRunStates = ["queued", "testing", "landed", "evicted", "blocked"] as const;

export type QueueCheckRunState = (typeof queueCheckRunStates)[number];

type CheckRunStatus = "queued" | "in_progress" | "completed";
type CheckRunConclusion = "success" | "failure" | "neutral" | "action_required";

export interface QueueCheckRunAction {
  readonly label: string;
  readonly description: string;
  readonly identifier: string;
}

export interface QueueCheckRunPayload {
  readonly name: typeof queueCheckRunName;
  readonly external_id: string;
  readonly status: CheckRunStatus;
  readonly conclusion?: CheckRunConclusion;
  readonly started_at?: string;
  readonly output: { readonly title: string; readonly summary: string };
  readonly actions?: readonly QueueCheckRunAction[];
}

export interface QueueCheckRunTarget {
  readonly repositoryId: string;
  readonly prNumber: number;
  readonly headSha: string;
}

export interface QueueCheckRunConflictContext {
  readonly kind: "target_base" | "batch_composition";
  readonly baseSha: string;
  readonly batchId?: string;
  readonly conflictPaths?: readonly string[];
  readonly prefixMembers?: readonly { readonly prNumber: number; readonly headSha: string }[];
}

// Where a pull request sits in its native GitHub stack and how the stack would land.
export interface QueueCheckRunStackContext {
  readonly number: number;
  readonly position: number;
  readonly size: number;
  // The landing prefix from bottom to top; empty while nothing at or above it is opted in.
  readonly prefix: readonly number[];
  // The lowest prefix member that keeps the prefix from landing.
  readonly blocking?: { readonly prNumber: number; readonly reasonCode: string };
  // Why the last landing attempt of this exact prefix did not land.
  readonly lastAttemptReasonCode?: string;
  // GitHub's own untrusted text about the last refused stack merge, shown verbatim.
  readonly githubMessage?: string;
}

export interface QueueCheckRunContent extends QueueCheckRunTarget {
  readonly state: QueueCheckRunState;
  /** A machine reason code such as a barrier or eviction reason. */
  readonly reasonCode?: string;
  readonly batchId?: string;
  readonly startedAt?: string;
  readonly enableRequeueAction?: boolean;
  readonly rejectionNote?: string;
  readonly conflictContext?: QueueCheckRunConflictContext;
  readonly advisorDiagnosis?: QueueDiagnosisStructuredOutput;
  readonly stack?: QueueCheckRunStackContext;
  // A landed native stack's isolated workflow path, shown beside its reason code so a moved base
  // never hides the path.
  readonly landingPath?: typeof queueWorkflowIsolatedPath;
}

const presentation: Readonly<
  Record<
    QueueCheckRunState,
    {
      readonly status: CheckRunStatus;
      readonly conclusion?: CheckRunConclusion;
      readonly title: string;
      readonly summary: string;
    }
  >
> = {
  queued: {
    status: "queued",
    title: "Waiting in the merge queue",
    summary: "is waiting in the merge queue.",
  },
  testing: {
    status: "in_progress",
    title: "Testing the merge batch",
    summary: "is being tested as part of a merge batch.",
  },
  landed: {
    status: "completed",
    conclusion: "success",
    title: "Landed by the merge queue",
    summary: "was landed by the merge queue.",
  },
  evicted: {
    status: "completed",
    conclusion: "failure",
    title: "Removed from the merge queue",
    summary: "was removed from the merge queue.",
  },
  blocked: {
    status: "completed",
    conclusion: "action_required",
    title: "Blocked in the merge queue",
    summary: "cannot proceed in the merge queue until the blocking condition is resolved.",
  },
};

/** What a reason code means for the pull request author, where the code alone does not say. */
const reasonHints: ReadonlyMap<string, string> = new Map([
  [
    "confirming_failure",
    "A required check failed on the first merge candidate. One freshly assembled candidate is being tested before the pull request is removed.",
  ],
  [
    "flake_confirmed",
    "A required check failed on the first merge candidate and passed on a freshly assembled one. The first failure was recorded as a flake.",
  ],
  [
    "workflow_barrier",
    "A pull request that changes `.github/workflows/` is waiting for its own required checks or landing on the current base. Until it lands, fails, falls behind, is refused, or its bounded window closes, the merge queue lands no merge batch and starts none.",
  ],
  [
    "behind_base",
    "This pull request does not contain the current target branch tip. Update the branch (required for native stacks, forks, or repositories requiring linear history) so it can advance.",
  ],
  [
    "stale_head_sha",
    "The previous `/grom queue` command was bound to an earlier commit SHA. Comment `/grom queue` again on this commit to re-enter the merge queue.",
  ],
  [
    queueWorkflowIsolatedPath,
    "This pull request changes `.github/workflows/`. The merge queue handles it alone on the isolated workflow path, outside multi-PR batches.",
  ],
  [
    "singleton_failure_confirmed",
    "A required check failed on two independently assembled merge candidates. The pull request re-enters the queue on a new commit or, where command opt-in is enabled, on a new `/grom queue` comment.",
  ],
  [
    "stack_requires_active",
    "A native stack lands only through GitHub's atomic stack merge, which the queue performs only in `active` mode.",
  ],
  [
    "stack_incomplete",
    "The landing prefix must start with an open pull request based on the target branch and continue without gaps in stack positions.",
  ],
  [
    "stack_merge_rejected",
    "GitHub refused the last atomic stack merge. The stack stays in the queue and is verified again before the next attempt.",
  ],
  [
    "landed_on_moved_base",
    "GitHub merged the stack onto a target commit newer than the one the queue verified, because its stack merge cannot compare-and-swap the target.",
  ],
  [
    "landing_base_unverified",
    "The merge method rewrote the stack, so the target commit GitHub merged it onto cannot be proved.",
  ],
]);

function renderStackContext(stack: QueueCheckRunStackContext): string {
  const lines = [
    `Native stack ${String(stack.number)}: position ${String(stack.position)} of ${String(stack.size)}.`,
    stack.prefix.length === 0
      ? "No pull request at or above this one is opted in, so the stack is not queued."
      : `Landing prefix: ${stack.prefix.map((number) => `#${String(number)}`).join(", ")}, landed together through GitHub's atomic stack merge.`,
  ];
  if (stack.blocking !== undefined) {
    lines.push(`Blocked by #${String(stack.blocking.prNumber)}: \`${stack.blocking.reasonCode}\`.`);
  }
  if (stack.lastAttemptReasonCode !== undefined) {
    lines.push(`Last landing attempt: \`${stack.lastAttemptReasonCode}\`.`);
  }
  if (stack.githubMessage !== undefined && stack.githubMessage.length > 0) {
    lines.push(`GitHub's answer: ${escapeInlineCode(stack.githubMessage)}`);
  }
  return lines.join("\n\n");
}

function assertTarget(target: QueueCheckRunTarget): void {
  if (!/^[1-9][0-9]*$/u.test(target.repositoryId)) {
    throw new Error("queue check run repository ID is invalid");
  }
  if (!Number.isSafeInteger(target.prNumber) || target.prNumber <= 0) {
    throw new Error("queue check run pull request number is invalid");
  }
  if (!/^[0-9a-f]{40}$/u.test(target.headSha)) {
    throw new Error("queue check run head SHA is invalid");
  }
}

export function queueCheckRunExternalId(target: QueueCheckRunTarget): string {
  assertTarget(target);
  return `grom-queue:${target.repositoryId}:${String(target.prNumber)}:${target.headSha}`;
}

const maxCheckRunSummaryChars = 65_535;

function escapeInlineCode(value: string): string {
  const sanitized = value.replaceAll("\r", " ").replaceAll("\n", " ");
  if (!sanitized.includes("`")) return `\`${sanitized}\``;
  const maxRun = Math.max(...[...sanitized.matchAll(/`+/gu)].map((m) => m[0].length));
  const fence = "`".repeat(maxRun + 1);
  return `${fence} ${sanitized} ${fence}`;
}

function omittedPathsFooter(count: number): string {
  const noun = count === 1 ? "path" : "paths";
  return `\n(${String(count)} additional conflicting ${noun} omitted due to GitHub summary size limit)`;
}

function renderConflictContext(
  context: QueueCheckRunConflictContext,
  budgetChars: number,
): string | undefined {
  const headerLines: string[] = [];
  if (context.kind === "target_base") {
    headerLines.push(`Conflicts with target base \`${context.baseSha.slice(0, 12)}\`.`);
  } else {
    const batchPart =
      context.batchId === undefined ? "" : ` in batch \`${context.batchId.slice(0, 12)}\``;
    headerLines.push(`Merge conflict${batchPart} at base \`${context.baseSha.slice(0, 12)}\`.`);
    if (context.prefixMembers !== undefined && context.prefixMembers.length > 0) {
      const membersList = context.prefixMembers
        .map(({ prNumber, headSha }) => `#${String(prNumber)} (\`${headSha.slice(0, 12)}\`)`)
        .join(", ");
      headerLines.push(`Prefix PRs ahead of this step: ${membersList}.`);
    }
  }
  const headerOnly = headerLines.join("\n\n");
  if (headerOnly.length > budgetChars) return undefined;
  const paths = context.conflictPaths ?? [];
  if (paths.length === 0) return headerOnly;

  const header = `${headerOnly}\n\nConflicting paths:\n`;
  if (header.length >= budgetChars) return headerOnly;

  const lines: string[] = [];
  let used = header.length;
  for (let i = 0; i < paths.length; i++) {
    const raw = paths[i];
    if (raw === undefined) continue;
    const line = `- ${escapeInlineCode(raw)}\n`;
    const remainingCount = paths.length - i;
    const footer = omittedPathsFooter(remainingCount);
    if (used + line.length + (remainingCount > 1 ? footer.length : 0) > budgetChars) {
      if (lines.length === 0) return headerOnly;
      lines.push(footer);
      break;
    }
    lines.push(line);
    used += line.length;
  }
  return `${header}${lines.join("").trimEnd()}`;
}

function sanitizeProseLine(value: string): string {
  return value
    .replaceAll("\r", " ")
    .replaceAll("\n", " ")
    .replaceAll("@", "@\u200b")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("![", "!\u200b[")
    .trim();
}

function renderAdvisorDiagnosis(
  diagnosis: QueueDiagnosisStructuredOutput,
  budgetChars: number,
): string | undefined {
  const header = `### Failure diagnosis (\`${diagnosis.category}\`, confidence: \`${diagnosis.confidence}\`)`;
  const summary = sanitizeProseLine(diagnosis.summary);
  const action = `Suggested next step: ${sanitizeProseLine(diagnosis.suggestedAction)}`;
  const core = `${header}\n\n${summary}\n\n${action}`;
  if (core.length > budgetChars) return undefined;
  if (diagnosis.evidence.length === 0) return core;

  const evidenceHeader = "\n\nEvidence:\n";
  const omittedNote = "\n_(additional evidence omitted due to GitHub summary size limit)_";
  const evidenceLines: string[] = [];
  let used = core.length + evidenceHeader.length;
  let omitted = false;
  for (let i = 0; i < diagnosis.evidence.length; i++) {
    const item = diagnosis.evidence[i];
    if (item === undefined) continue;
    const location =
      item.file === undefined
        ? ""
        : item.line === undefined
          ? `${escapeInlineCode(item.file)}: `
          : `${escapeInlineCode(`${item.file}:${String(item.line)}`)}: `;
    const line = `- ${location}${escapeInlineCode(item.snippet)}\n`;
    const reserve = i < diagnosis.evidence.length - 1 ? omittedNote.length : 0;
    if (used + line.length + reserve > budgetChars) {
      omitted = true;
      break;
    }
    evidenceLines.push(line);
    used += line.length;
  }
  if (evidenceLines.length === 0) return core;
  const footer = omitted ? omittedNote : "";
  return `${header}\n\n${summary}${evidenceHeader}${evidenceLines.join("").trimEnd()}${footer}\n\n${action}`;
}

export function buildQueueCheckRun(input: QueueCheckRunContent): QueueCheckRunPayload {
  const view = presentation[input.state];
  if (view === undefined) throw new Error("queue check run state is invalid");
  if (input.reasonCode !== undefined && !/^[a-z0-9_]{1,64}$/u.test(input.reasonCode)) {
    throw new Error("queue check run reason code is invalid");
  }
  if (input.batchId !== undefined && !/^[a-zA-Z0-9_-]{1,128}$/u.test(input.batchId)) {
    throw new Error("queue check run batch ID is invalid");
  }
  if (
    input.startedAt !== undefined &&
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u.test(input.startedAt)
  ) {
    throw new Error("queue check run startedAt is invalid");
  }
  const { stack } = input;
  if (
    stack !== undefined &&
    (![stack.number, stack.position, stack.size, ...stack.prefix].every(
      (value) => Number.isSafeInteger(value) && value > 0,
    ) ||
      (stack.blocking !== undefined &&
        (!Number.isSafeInteger(stack.blocking.prNumber) ||
          !/^[a-z0-9_]{1,64}$/u.test(stack.blocking.reasonCode))) ||
      (stack.lastAttemptReasonCode !== undefined &&
        !/^[a-z0-9_]{1,64}$/u.test(stack.lastAttemptReasonCode)))
  ) {
    throw new Error("queue check run stack context is invalid");
  }
  const hint =
    input.reasonCode === undefined
      ? undefined
      : input.state === "testing" && input.reasonCode === queueWorkflowIsolatedPath
        ? "This pull request changes `.github/workflows/`. The merge queue is testing an isolated candidate on the latest target base while holding other landings."
        : reasonHints.get(input.reasonCode);
  const baseParts = [
    `Pull request #${String(input.prNumber)} at \`${input.headSha}\` ${view.summary}`,
    ...(input.state === "testing" && input.batchId !== undefined
      ? [`Batch: \`${input.batchId.slice(0, 12)}\`.`]
      : []),
    ...(input.reasonCode === undefined ? [] : [`Reason: \`${input.reasonCode}\`.`]),
    ...(hint === undefined ? [] : [hint]),
    ...(stack === undefined ? [] : [renderStackContext(stack)]),
    ...(input.landingPath === undefined
      ? []
      : [
          input.stack !== undefined
            ? `Landing path: \`${input.landingPath}\`. The stack changes \`.github/workflows/\` and landed through GitHub's atomic stack merge with the workflow landing token, outside speculative batches.`
            : `Isolated path: \`${input.landingPath}\`. This pull request changes \`.github/workflows/\` and is handled alone outside multi-PR batches.`,
        ]),
    ...(input.rejectionNote === undefined || input.rejectionNote.length === 0
      ? []
      : [input.rejectionNote]),
  ];
  const baseText = baseParts.join("\n\n");
  const conflictBudget = maxCheckRunSummaryChars - baseText.length - 2;
  const conflictSection =
    input.conflictContext !== undefined && conflictBudget > 80
      ? renderConflictContext(input.conflictContext, conflictBudget)
      : undefined;
  const afterConflict =
    conflictSection === undefined ? baseText : `${baseText}\n\n${conflictSection}`;
  const advisorBudget = maxCheckRunSummaryChars - afterConflict.length - 2;
  const advisorSection =
    input.advisorDiagnosis !== undefined && advisorBudget > 80
      ? renderAdvisorDiagnosis(input.advisorDiagnosis, advisorBudget)
      : undefined;
  const summary =
    advisorSection === undefined ? afterConflict : `${afterConflict}\n\n${advisorSection}`;
  const conclusion =
    input.state === "evicted" &&
    (input.reasonCode === "not_opted_in" ||
      input.reasonCode === "opted_out" ||
      input.reasonCode === "stale_head_sha")
      ? "neutral"
      : view.conclusion;
  const actions: readonly QueueCheckRunAction[] | undefined =
    input.state === "evicted" &&
    input.reasonCode === "singleton_failure_confirmed" &&
    input.enableRequeueAction === true
      ? [{ label: "Re-queue", description: "Re-enter the merge queue", identifier: "requeue" }]
      : undefined;
  return {
    name: queueCheckRunName,
    external_id: queueCheckRunExternalId(input),
    status: view.status,
    ...(conclusion === undefined ? {} : { conclusion }),
    ...(input.state === "testing" && input.startedAt !== undefined
      ? { started_at: input.startedAt }
      : {}),
    output: { title: view.title, summary },
    ...(actions === undefined ? {} : { actions }),
  };
}

export interface PublishQueueCheckRunInput extends QueueCheckRunContent {
  readonly config: Pick<GromConfig, "queue">;
  /** The repository is verified against `repositoryId` before any write. */
  readonly repository: { readonly owner: string; readonly name: string };
  /** Only check runs created by this GitHub App count as owned. */
  readonly appId: number;
  /** When set, the owning App must also carry this slug. */
  readonly appSlug?: string;
  /**
   * With false, only an existing owned check run is updated. Withdrawing a pull request from the
   * queue must not create a check run that never showed it queued.
   */
  readonly createIfMissing?: boolean;
}

type QueueCheckRunSkipReason =
  | "queue_disabled"
  | "not_active"
  | "check_run_disabled"
  | "check_run_absent";

export type PublishQueueCheckRunResult =
  | { readonly status: "skipped"; readonly reason: QueueCheckRunSkipReason }
  | { readonly status: "created" | "updated" | "unchanged"; readonly checkRunId: string };

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function checkRunId(value: unknown): string {
  const id = record(value)?.id;
  if (typeof id === "number" && Number.isSafeInteger(id) && id > 0) return String(id);
  if (typeof id === "string" && /^[1-9][0-9]*$/u.test(id)) return id;
  throw new Error("GitHub check run ID is invalid");
}

function repositoryRoot(repository: { readonly owner: string; readonly name: string }): string {
  const { owner, name } = repository;
  if (owner.length === 0 || name.length === 0) throw new Error("queue repository is invalid");
  return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
}

// A renamed or transferred repository can make the same owner/name path point elsewhere.
async function assertRepositoryIdentity(
  api: GitHubRestApi,
  root: string,
  repositoryId: string,
): Promise<void> {
  const id = record(await api.request("GET", root))?.id;
  if ((typeof id !== "number" && typeof id !== "string") || String(id) !== repositoryId) {
    throw new Error("GitHub repository identity changed");
  }
}

function matches(existing: Record<string, unknown>, desired: QueueCheckRunPayload): boolean {
  const output = record(existing.output);
  return (
    existing.status === desired.status &&
    (existing.conclusion ?? undefined) === desired.conclusion &&
    (desired.started_at === undefined || existing.started_at === desired.started_at) &&
    output?.title === desired.output.title &&
    output?.summary === desired.output.summary
  );
}

export async function findOwnedQueueCheckRun(
  api: GitHubRestApi,
  input: QueueCheckRunTarget & {
    readonly repository: { readonly owner: string; readonly name: string };
    readonly appId: number;
    readonly appSlug?: string;
  },
): Promise<Record<string, unknown> | undefined> {
  const root = repositoryRoot(input.repository);
  const externalId = queueCheckRunExternalId(input);
  const { headSha, appId, appSlug } = input;
  const firstPage = `${root}/commits/${encodeURIComponent(headSha)}/check-runs?check_name=grom%2Fqueue&filter=all&per_page=100`;
  let latest: { run: Record<string, unknown>; id: bigint } | undefined;
  for (let page = 1; ; page += 1) {
    const path = page === 1 ? firstPage : `${firstPage}&page=${String(page)}`;
    const checkRuns = record(await api.request("GET", path))?.check_runs;
    // An unreadable listing must not turn into a duplicate check run.
    if (!Array.isArray(checkRuns)) throw new Error("GitHub check run list is invalid");
    // Another App can create a check run with the same name and external ID; it is never ours.
    for (const candidate of checkRuns) {
      const check = record(candidate);
      const app = record(check?.app);
      if (
        check !== undefined &&
        check.external_id === externalId &&
        check.name === queueCheckRunName &&
        app?.id === appId &&
        (appSlug === undefined || app.slug === appSlug)
      ) {
        const numericId = BigInt(checkRunId(check));
        if (latest === undefined || numericId > latest.id) {
          latest = { run: check, id: numericId };
        }
      }
    }
    if (checkRuns.length < 100) return latest?.run;
  }
}

// Without serialization two publications for one head could both list no check run and both
// create one. The chain only ever holds settled promises, so one failure does not poison the key.
const publicationsInFlight = new Map<string, Promise<void>>();

const settle = () => undefined;

async function serialized<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const previous = publicationsInFlight.get(key) ?? Promise.resolve();
  const current = previous.then(operation);
  const settled = current.then(settle, settle);
  publicationsInFlight.set(key, settled);
  try {
    return await current;
  } finally {
    if (publicationsInFlight.get(key) === settled) publicationsInFlight.delete(key);
  }
}

async function createCheckRun(
  api: GitHubRestApi,
  root: string,
  input: PublishQueueCheckRunInput,
  payload: QueueCheckRunPayload,
): Promise<PublishQueueCheckRunResult> {
  await assertRepositoryIdentity(api, root, input.repositoryId);
  const created = await api.request("POST", `${root}/check-runs`, {
    ...payload,
    head_sha: input.headSha,
  });
  return { status: "created", checkRunId: checkRunId(created) };
}

async function publishSerialized(
  api: GitHubRestApi,
  input: PublishQueueCheckRunInput,
  payload: QueueCheckRunPayload,
): Promise<PublishQueueCheckRunResult> {
  const root = repositoryRoot(input.repository);
  const owned = await findOwnedQueueCheckRun(api, input);
  if (owned === undefined) {
    if (input.createIfMissing === false) return { status: "skipped", reason: "check_run_absent" };
    return createCheckRun(api, root, input, payload);
  }
  const id = checkRunId(owned);
  if (matches(owned, payload)) return { status: "unchanged", checkRunId: id };
  // GitHub does not reliably reopen a completed check run via PATCH; create a fresh run instead.
  if (owned.status === "completed" && payload.status !== "completed") {
    return createCheckRun(api, root, input, payload);
  }
  await assertRepositoryIdentity(api, root, input.repositoryId);
  await api.request("PATCH", `${root}/check-runs/${encodeURIComponent(id)}`, payload);
  return { status: "updated", checkRunId: id };
}

/**
 * Publishes one `grom/queue` check run per pull request head. Republishing the same state is a
 * no-op, and a new state updates the existing check run in place. Canary and active modes
 * can publish the `grom/queue` check run.
 */
export async function publishQueueCheckRun(
  api: GitHubRestApi,
  input: PublishQueueCheckRunInput,
): Promise<PublishQueueCheckRunResult> {
  const { queue } = input.config;
  if (!queue.enabled) return { status: "skipped", reason: "queue_disabled" };
  if (queue.mode === "shadow") return { status: "skipped", reason: "not_active" };
  if (!queue.checkRun.enabled) return { status: "skipped", reason: "check_run_disabled" };
  if (!Number.isSafeInteger(input.appId) || input.appId <= 0) {
    throw new Error("queue check run App ID is invalid");
  }
  const payload = buildQueueCheckRun(input);
  return serialized(payload.external_id, () => publishSerialized(api, input, payload));
}

export interface PublishQueueCheckRunRejectionNoteInput extends QueueCheckRunTarget {
  readonly config: Pick<GromConfig, "queue">;
  readonly repository: { readonly owner: string; readonly name: string };
  readonly appId: number;
  readonly appSlug?: string;
  readonly rejectionNote: string;
}

export type PublishQueueCheckRunRejectionNoteResult =
  | { readonly status: "skipped"; readonly reason: QueueCheckRunSkipReason | "check_run_landed" }
  | { readonly status: "updated" | "unchanged"; readonly checkRunId: string };

/**
 * Updates an existing owned non-landed `grom/queue` check run in place with a command rejection
 * note when issue-comment notification fails. Never creates a new run and never alters status or
 * conclusion.
 */
export async function publishQueueCheckRunRejectionNote(
  api: GitHubRestApi,
  input: PublishQueueCheckRunRejectionNoteInput,
): Promise<PublishQueueCheckRunRejectionNoteResult> {
  const { queue } = input.config;
  if (!queue.enabled) return { status: "skipped", reason: "queue_disabled" };
  if (queue.mode === "shadow") return { status: "skipped", reason: "not_active" };
  if (!queue.checkRun.enabled) return { status: "skipped", reason: "check_run_disabled" };
  if (!Number.isSafeInteger(input.appId) || input.appId <= 0) {
    throw new Error("queue check run App ID is invalid");
  }
  if (input.rejectionNote.length === 0) {
    throw new Error("queue check run rejection note is empty");
  }
  const externalId = queueCheckRunExternalId(input);
  return serialized(externalId, async () => {
    const root = repositoryRoot(input.repository);
    const owned = await findOwnedQueueCheckRun(api, input);
    if (owned === undefined) return { status: "skipped", reason: "check_run_absent" };
    const id = checkRunId(owned);
    if (owned.status === "completed" && owned.conclusion === "success") {
      return { status: "skipped", reason: "check_run_landed" };
    }
    const existingOutput = record(owned.output);
    const existingTitle =
      typeof existingOutput?.title === "string" && existingOutput.title.length > 0
        ? existingOutput.title
        : queueCheckRunName;
    const existingSummary =
      typeof existingOutput?.summary === "string" ? existingOutput.summary : "";
    if (existingSummary.includes(input.rejectionNote)) {
      return { status: "unchanged", checkRunId: id };
    }
    const combined =
      existingSummary.length > 0
        ? `${existingSummary}\n\n${input.rejectionNote}`
        : input.rejectionNote;
    let updatedSummary = combined;
    if (updatedSummary.length > maxCheckRunSummaryChars) {
      const conflictMarker = existingSummary.search(
        /\n\n(?:Conflicts with target base |Merge conflict(?: in batch | at base )|### Failure diagnosis \()/u,
      );
      const trimmedBase =
        conflictMarker >= 0 ? existingSummary.slice(0, conflictMarker) : existingSummary;
      updatedSummary =
        trimmedBase.length > 0 ? `${trimmedBase}\n\n${input.rejectionNote}` : input.rejectionNote;
    }
    await assertRepositoryIdentity(api, root, input.repositoryId);
    await api.request("PATCH", `${root}/check-runs/${encodeURIComponent(id)}`, {
      output: { title: existingTitle, summary: updatedSummary },
    });
    return { status: "updated", checkRunId: id };
  });
}
