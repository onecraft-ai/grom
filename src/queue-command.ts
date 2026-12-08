import { existsSync, statSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { serializeQueueFlightRecord } from "./queue-flight-recorder.js";
import { isQueueGitOid, QueueGitMirror } from "./queue-git-mirror.js";
import { partitionQueueLanes } from "./queue-lanes.js";
import { planQueueBatch, shadowBatchSizes } from "./queue-policy.js";
import { loadRepositoryRegistry } from "./repository-registry.js";
import { assertHostVisiblePath, resolveHostStatePath } from "./runtime-paths.js";
import {
  type QueueAdvisorReportSummary,
  SqliteQueueAdvisorStorage,
} from "./storage/queue-advisor-storage.js";
import { buildQueueReports, formatQueueReportText } from "./storage/queue-report-storage.js";
import { verifyStoredQueueReplay } from "./storage/queue-sqlite-repository.js";

const usage = `Usage:
  grom queue report --since <duration> [--json] [--repo <owner/name|id>]...
  grom queue replay --verify [--repo <owner/name|id>]
  grom queue plan <mirror-path> <base-sha> <pr-number>=<head-sha>...
`;

const repositoryIdPattern = /^[1-9][0-9]*$/u;
const repositoryNamePattern = /^[\w.-]{1,100}\/[\w.-]{1,100}$/u;

function isRepositorySelector(value: string | undefined): value is string {
  return (
    value !== undefined && (repositoryIdPattern.test(value) || repositoryNamePattern.test(value))
  );
}

function resolveRepositoryIds(selectors: readonly string[]): string[] {
  let registry: ReturnType<typeof loadRepositoryRegistry> | undefined;
  return selectors.map((selector) => {
    if (repositoryIdPattern.test(selector)) return selector;
    if (registry === undefined) {
      const path = process.env.GROM_GITHUB_REPOSITORIES_PATH;
      if (path === undefined) {
        throw new Error("Selecting by owner/name requires GROM_GITHUB_REPOSITORIES_PATH");
      }
      assertHostVisiblePath(
        path,
        existingHostStatePath(),
        "Repository registry",
        "outside-snapshots",
      );
      registry = loadRepositoryRegistry(path);
    }
    const repository = registry.repositories.find(
      ({ owner, name }) => `${owner}/${name}`.toLowerCase() === selector.toLowerCase(),
    );
    if (repository === undefined) {
      throw new Error(
        `Repository ${selector} is absent from repositories.json; use its numeric ID`,
      );
    }
    return repository.repositoryId;
  });
}

function parseReplayArguments(args: readonly string[]) {
  let verify = false;
  let repository: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const value = args[index + 1];
    if (arg === "--verify" && !verify) {
      verify = true;
    } else if (arg === "--repo" && repository === undefined && isRepositorySelector(value)) {
      repository = value;
      index += 1;
    } else {
      return null;
    }
  }
  return verify ? { repository } : null;
}

function replay(repository: string | undefined): number {
  const databasePath = queueDatabasePath();
  const [repositoryId = null] = resolveRepositoryIds(repository === undefined ? [] : [repository]);
  const report = verifyStoredQueueReplay(databasePath, repositoryId, (seq, event, plan) => {
    process.stderr.write(
      `Expected transition record: ${serializeQueueFlightRecord({ seq, event, plan })}\n`,
    );
  });
  process.stdout.write(
    `Queue replay: ${report.eventCount} events, ${report.transitionCount} transitions, ${report.mismatches.length} mismatches\n`,
  );
  return report.mismatches.length === 0 ? 0 : 1;
}

function parsePlanArguments(args: readonly string[]) {
  const [path, baseSha, ...pullArgs] = args;
  if (!path || !baseSha || !isQueueGitOid(baseSha) || pullArgs.length === 0) return null;
  const pulls = new Map<number, string>();
  for (const arg of pullArgs) {
    const match = /^([1-9][0-9]*)=(.+)$/u.exec(arg);
    if (!match) return null;
    const [, number, headSha] = match;
    const prNumber = Number(number);
    if (
      !Number.isSafeInteger(prNumber) ||
      !headSha ||
      !isQueueGitOid(headSha) ||
      pulls.has(prNumber)
    ) {
      return null;
    }
    pulls.set(prNumber, headSha);
  }
  return { path, baseSha, pulls };
}

async function plan({ path, baseSha, pulls }: NonNullable<ReturnType<typeof parsePlanArguments>>) {
  const mirror = await QueueGitMirror.inspect(path);
  const items = [];
  for (const [prNumber, headSha] of pulls) {
    items.push({ prNumber, changedPaths: await mirror.changedPaths(baseSha, headSha) });
  }
  const lanes = partitionQueueLanes(items);
  // The operator supplies eligible heads. Standalone plans have no persisted priority or age.
  const candidates = lanes.flatMap(({ barrier, items }) =>
    items.map(({ prNumber }) => ({
      prNumber,
      barrier,
      priority: 0,
      enqueuedAtMs: 0,
      bypassCount: 0,
    })),
  );
  const scenarios = shadowBatchSizes.map((size) => ({
    size,
    members: planQueueBatch(candidates, { nowMs: 0, agingStepMs: 1, size }).members.map(
      ({ prNumber }) => prNumber,
    ),
  }));
  process.stdout.write(
    `${JSON.stringify({
      baseSha,
      lanes: lanes.map(({ key, barrier, items, barrierReasons }) => ({
        key,
        barrier,
        members: items.map(({ prNumber }) => prNumber),
        ...(barrierReasons && { barrier_reason: barrierReasons }),
      })),
      unavailablePaths: items
        .filter(({ changedPaths }) => changedPaths === null)
        .map(({ prNumber }) => prNumber),
      scenarios,
    })}\n`,
  );
}

function parseReportArguments(args: readonly string[]) {
  let since: string | undefined;
  let json = false;
  const repositories: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const value = args[index + 1];
    if (arg === "--json" && !json) {
      json = true;
    } else if (arg === "--since" && since === undefined && value && !value.startsWith("-")) {
      since = value;
      index += 1;
    } else if (arg === "--repo" && isRepositorySelector(value)) {
      repositories.push(value);
      index += 1;
    } else {
      return null;
    }
  }
  return since === undefined ? null : { since, json, repositories };
}

function existingHostStatePath(): string | null {
  const configured = process.env.GROM_HOST_STATE_PATH;
  return configured && statSync(configured, { throwIfNoEntry: false })
    ? resolveHostStatePath()
    : null;
}

function queueDatabasePath(): string {
  const configured = process.env.GROM_HOST_STATE_PATH;
  if (!configured || !isAbsolute(configured)) {
    throw new Error("GROM_HOST_STATE_PATH must be set to an absolute path");
  }
  const database = join(configured, "queue", "grom-queue.sqlite");
  assertHostVisiblePath(database, existingHostStatePath(), "Queue database");
  return database;
}

function advisorSinceMs(since: string): number | undefined {
  const match = /^([0-9]+)(s|m|h|d|w)$/u.exec(since);
  if (match === null) return undefined;
  const amount = Number(match[1]);
  const unitMs: Record<string, number> = {
    s: 1_000,
    m: 60_000,
    h: 3_600_000,
    d: 86_400_000,
    w: 604_800_000,
  };
  const unit = unitMs[match[2] ?? ""] ?? 0;
  return unit > 0 ? Date.now() - amount * unit : undefined;
}

function readAdvisorSummary(
  queueDbPath: string,
  since: string,
  repositoryId?: string,
): QueueAdvisorReportSummary | undefined {
  const advisorDbPath = join(dirname(queueDbPath), "grom-queue-advisor.sqlite");
  const sinceMs = advisorSinceMs(since);
  if (sinceMs === undefined || !existsSync(advisorDbPath)) return undefined;
  const storage = new SqliteQueueAdvisorStorage(advisorDbPath, { readonly: true });
  try {
    return storage.summarizeSince(sinceMs, repositoryId);
  } finally {
    storage.close();
  }
}

function formatAdvisorText(summary: QueueAdvisorReportSummary): string {
  return `Advisor diagnoses: total=${String(summary.total)} completed=${String(summary.completed)} failed=${String(summary.failed)} budget_exhausted=${String(summary.budget_exhausted)} pending=${String(summary.pending)} tokens_in=${String(summary.input_tokens)} tokens_out=${String(summary.output_tokens)}\n`;
}

function printReport({
  since,
  json,
  repositories,
}: NonNullable<ReturnType<typeof parseReportArguments>>): void {
  const dbPath = queueDatabasePath();
  const reports = buildQueueReports(
    { databasePath: dbPath, since },
    resolveRepositoryIds(repositories),
  );
  const [first, ...rest] = reports;
  if (rest.length === 0) {
    const advisor = readAdvisorSummary(dbPath, since, first.repositoryId ?? undefined);
    if (json) {
      const payload = advisor === undefined ? first.report : { ...first.report, advisor };
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    } else {
      process.stdout.write(
        `${formatQueueReportText(first.report)}${advisor === undefined ? "" : formatAdvisorText(advisor)}`,
      );
    }
  } else {
    process.stdout.write(
      json
        ? `${JSON.stringify(
            {
              repositories: reports.map(({ repositoryId, report }) => {
                const advisor = readAdvisorSummary(dbPath, since, repositoryId ?? undefined);
                return {
                  repositoryId,
                  report: advisor === undefined ? report : { ...report, advisor },
                };
              }),
            },
            null,
            2,
          )}\n`
        : reports
            .map(({ repositoryId, report }) => {
              const advisor = readAdvisorSummary(dbPath, since, repositoryId ?? undefined);
              return `Repository ${repositoryId}\n${formatQueueReportText(report)}${advisor === undefined ? "" : formatAdvisorText(advisor)}`;
            })
            .join("\n"),
    );
  }
}

export async function runQueueCommand(args: readonly string[]): Promise<number> {
  const [command, ...options] = args;
  if (args.length === 1 && (command === "--help" || command === "-h")) {
    process.stdout.write(usage);
    return 0;
  }
  try {
    if (command === "replay") {
      const input = parseReplayArguments(options);
      if (input !== null) return replay(input.repository);
    }
    if (command === "report") {
      const input = parseReportArguments(options);
      if (input !== null) {
        printReport(input);
        return 0;
      }
    }
    if (command === "plan") {
      const input = parsePlanArguments(options);
      if (input !== null) {
        await plan(input);
        return 0;
      }
    }
    process.stderr.write(usage);
    return 2;
  } catch (error) {
    process.stderr.write(
      `Queue command failed: ${error instanceof Error ? error.message : "unknown error"}\n`,
    );
    return 1;
  }
}
