import { statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { serializeQueueFlightRecord } from "./queue-flight-recorder.js";
import { isQueueGitOid, QueueGitMirror } from "./queue-git-mirror.js";
import { partitionQueueLanes } from "./queue-lanes.js";
import { planQueueBatch, shadowBatchSizes } from "./queue-policy.js";
import { assertHostVisiblePath, resolveHostStatePath } from "./runtime-paths.js";
import {
  buildQueueReport,
  formatQueueReportJson,
  formatQueueReportText,
} from "./storage/queue-report-storage.js";
import { verifyStoredQueueReplay } from "./storage/queue-sqlite-repository.js";

const usage = `Usage:
  grom queue report --since <duration> [--json]
  grom queue replay --verify
  grom queue plan <mirror-path> <base-sha> <pr-number>=<head-sha>...
`;

function replay(): number {
  const report = verifyStoredQueueReplay(queueDatabasePath(), (seq, event, plan) => {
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
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const value = args[index + 1];
    if (arg === "--json" && !json) {
      json = true;
    } else if (arg === "--since" && since === undefined && value && !value.startsWith("-")) {
      since = value;
      index += 1;
    } else {
      return null;
    }
  }
  return since === undefined ? null : { since, json };
}

function queueDatabasePath(): string {
  const configured = process.env.GROM_HOST_STATE_PATH;
  if (!configured || !isAbsolute(configured)) {
    throw new Error("GROM_HOST_STATE_PATH must be set to an absolute path");
  }
  const database = join(configured, "queue", "grom-queue.sqlite");
  const statePath = statSync(configured, { throwIfNoEntry: false }) ? resolveHostStatePath() : null;
  assertHostVisiblePath(database, statePath, "Queue database");
  return database;
}

function printReport({ since, json }: NonNullable<ReturnType<typeof parseReportArguments>>): void {
  const result = buildQueueReport({ databasePath: queueDatabasePath(), since });
  process.stdout.write(json ? formatQueueReportJson(result) : formatQueueReportText(result));
}

export async function runQueueCommand(args: readonly string[]): Promise<number> {
  const [command, ...options] = args;
  if (args.length === 1 && (command === "--help" || command === "-h")) {
    process.stdout.write(usage);
    return 0;
  }
  try {
    if (command === "replay" && options.length === 1 && options[0] === "--verify") {
      return replay();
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
