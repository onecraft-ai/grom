import { statSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import type { GromConfig } from "./grom-config.js";
import { QueueCanary, type QueueRefPublisher } from "./queue-canary.js";
import { serializeQueueFlightRecord } from "./queue-flight-recorder.js";
import { isQueueGitOid, QueueGitMirror } from "./queue-git-mirror.js";
import { partitionQueueLanes } from "./queue-lanes.js";
import { isQueueLandingActive, QueueLander, type QueueLanderOptions } from "./queue-landing.js";
import { planQueueBatch, shadowBatchSizes } from "./queue-policy.js";
import { verifyQueueReplay } from "./queue-state-machine.js";
import { assertHostVisiblePath, resolveHostStatePath } from "./runtime-paths.js";
import {
  buildQueueReport,
  formatQueueReportJson,
  formatQueueReportText,
} from "./storage/queue-report-storage.js";
import { openQueueRepository } from "./storage/queue-sqlite-repository.js";

const usage = `Usage:
  grom queue serve
  grom queue replay --verify
  grom queue report --since <duration> [--json]
  grom queue plan <mirror-path> <base-sha> <pr-number>=<head-sha>...
`;

export function createQueueCanary(
  policy: Pick<GromConfig["queue"], "enabled" | "mode" | "batch" | "lanes">,
  publisher: QueueRefPublisher,
): QueueCanary | null {
  return policy.enabled && policy.mode === "canary" ? new QueueCanary(publisher, policy) : null;
}

// Only the resolved `active` mode, which both the instance and the repository must opt into,
// may construct the component that advances a target branch.
export function createQueueLander(
  policy: Pick<GromConfig["queue"], "enabled" | "mode">,
  options: QueueLanderOptions,
): QueueLander | null {
  return isQueueLandingActive(policy) ? new QueueLander(options) : null;
}

async function replay(): Promise<number> {
  const configured = process.env.GROM_HOST_STATE_PATH;
  if (!configured || !isAbsolute(configured)) {
    throw new Error("GROM_HOST_STATE_PATH must be set to an absolute path");
  }
  await mkdir(configured, { recursive: true, mode: 0o700 });
  const statePath = resolveHostStatePath();
  const database = join(configured, "queue", "grom-queue.sqlite");
  assertHostVisiblePath(database, statePath, "Queue database");
  await mkdir(dirname(database), { mode: 0o700, recursive: true });
  const repository = await openQueueRepository(database);
  try {
    const report = verifyQueueReplay(repository, (seq, event, plan) => {
      process.stderr.write(
        `Expected transition record: ${serializeQueueFlightRecord({ seq, event, plan })}\n`,
      );
    });
    process.stdout.write(
      `Queue replay: ${report.eventCount} events, ${report.transitionCount} transitions, ${report.mismatches.length} mismatches\n`,
    );
    return report.mismatches.length === 0 ? 0 : 1;
  } finally {
    await repository.close();
  }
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

// The report only reads the ledger: a state directory that does not exist yet is an empty ledger.
function printReport({ since, json }: NonNullable<ReturnType<typeof parseReportArguments>>): void {
  const configured = process.env.GROM_HOST_STATE_PATH;
  if (!configured || !isAbsolute(configured)) {
    throw new Error("GROM_HOST_STATE_PATH must be set to an absolute path");
  }
  const database = join(configured, "queue", "grom-queue.sqlite");
  const statePath = statSync(configured, { throwIfNoEntry: false }) ? resolveHostStatePath() : null;
  assertHostVisiblePath(database, statePath, "Queue database");
  const result = buildQueueReport({ databasePath: database, since });
  process.stdout.write(json ? formatQueueReportJson(result) : formatQueueReportText(result));
}

export async function runQueueCommand(args: readonly string[]): Promise<number> {
  const [command, ...options] = args;
  if (args.length === 1 && (command === "--help" || command === "-h")) {
    process.stdout.write(usage);
    return 0;
  }
  try {
    if (command === "serve" && options.length === 0) {
      const { loadQueueConfig } = await import("./queue-config.js");
      const { serveQueueShadow } = await import("./queue-shadow-runner.js");
      const config = loadQueueConfig();
      const controller = new AbortController();
      const shutdown = () => controller.abort();
      process.on("SIGTERM", shutdown);
      process.on("SIGINT", shutdown);
      try {
        await serveQueueShadow(config, controller.signal);
      } finally {
        process.off("SIGTERM", shutdown);
        process.off("SIGINT", shutdown);
      }
      return 0;
    }
    if (command === "replay" && options.length === 1 && options[0] === "--verify") {
      return await replay();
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
