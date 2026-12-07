import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import test from "node:test";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { gitEnvironment } from "./git-process.js";
import { planRecordedQueueStep, type QueueEvent } from "./queue-state-machine.js";
import { openQueueRepository } from "./storage/queue-sqlite-repository.js";

const cli = fileURLToPath(new URL("./cli.js", import.meta.url));

function runCli(state: string, ...args: string[]) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GROM_HOST_STATE_PATH: state,
      GROM_GITHUB_REPOSITORIES_PATH: existsSync(join(state, "repositories.json"))
        ? join(state, "repositories.json")
        : undefined,
    },
  });
  assert.ifError(result.error);
  return result;
}

function temporaryDirectory(t: TestContext): string {
  const path = mkdtempSync(join(tmpdir(), "grom-queue-command-"));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

test("queue replay leaves missing state untouched, reads a live ledger, and reports drift", async (t) => {
  const state = join(temporaryDirectory(t), "state");
  const empty = runCli(state, "queue", "replay", "--verify");
  assert.equal(empty.status, 0, empty.stderr);
  assert.match(empty.stdout, /0 events, 0 transitions, 0 mismatches/u);

  assert.equal(existsSync(state), false);
  mkdirSync(join(state, "queue"), { recursive: true });
  const path = join(state, "queue", "grom-queue.sqlite");
  const repository = await openQueueRepository(path);
  const event: QueueEvent = {
    eventId: "observed-1",
    repositoryId: "1",
    kind: "pr_observed",
    observedAtMs: 1,
    simulated: true,
    payload: {
      prNumber: 1,
      headSha: "a".repeat(40),
      baseRef: "main",
      draft: false,
      readiness: "eligible",
      readinessReason: null,
      laneKey: "src",
      priority: 0,
    },
  };
  try {
    repository.appendEvent(
      event,
      planRecordedQueueStep(repository.loadSnapshot(event.repositoryId), event),
    );
    const valid = runCli(state, "queue", "replay", "--verify");
    assert.equal(valid.status, 0, valid.stderr);
    assert.match(valid.stdout, /1 events, 2 transitions, 0 mismatches/u);
    const scoped = runCli(state, "queue", "replay", "--repo", "1", "--verify");
    assert.equal(scoped.status, 0, scoped.stderr);
    assert.equal(scoped.stdout, valid.stdout);
  } finally {
    await repository.close();
  }
  const db = new Database(path);
  try {
    db.exec(`INSERT INTO queue_transitions (event_seq, entity_type, entity_id, to_state, at_ms)
      SELECT event_seq, entity_type, entity_id, to_state, at_ms FROM queue_transitions LIMIT 1`);
  } finally {
    db.close();
  }
  const drift = runCli(state, "queue", "replay", "--verify");
  assert.equal(drift.status, 1, drift.stderr);
  assert.match(drift.stdout, /1 events, 3 transitions, 1 mismatches/u);
  assert.match(drift.stderr, /"schema_version":"grom-queue-flight.v1"/u);
});

test("queue replay verifies only the selected repository's events, transitions, and projections", async (t) => {
  const state = temporaryDirectory(t);
  mkdirSync(join(state, "queue"));
  writeFileSync(
    join(state, "repositories.json"),
    JSON.stringify({
      version: 1,
      repositories: [{ owner: "octocat", name: "current", repositoryId: "1", installationId: "9" }],
    }),
    { mode: 0o600 },
  );
  const path = join(state, "queue", "grom-queue.sqlite");
  const repository = await openQueueRepository(path);
  try {
    for (const repositoryId of ["1", "2"]) {
      const event: QueueEvent = {
        eventId: `observed-${repositoryId}`,
        repositoryId,
        kind: "pr_observed",
        observedAtMs: 1,
        simulated: true,
        payload: {
          prNumber: 1,
          headSha: "a".repeat(40),
          baseRef: "main",
          draft: false,
          readiness: "eligible",
          readinessReason: null,
          laneKey: "src",
          priority: 0,
        },
      };
      repository.appendEvent(
        event,
        planRecordedQueueStep(repository.loadSnapshot(repositoryId), event),
      );
    }

    const valid = runCli(state, "queue", "replay", "--verify", "--repo", "2");
    assert.equal(valid.status, 0, valid.stderr);
    assert.match(valid.stdout, /1 events, 2 transitions, 0 mismatches/u);

    const db = new Database(path);
    try {
      db.exec(`UPDATE queue_items SET priority = 1 WHERE repository_id = '2';
        INSERT INTO queue_transitions (event_seq, entity_type, entity_id, to_state, at_ms)
        SELECT event_seq, entity_type, entity_id, to_state, at_ms
        FROM queue_transitions JOIN queue_events ON queue_events.seq = event_seq
        WHERE repository_id = '2' LIMIT 1`);
    } finally {
      db.close();
    }
    const current = runCli(state, "queue", "replay", "--verify", "--repo", "Octocat/Current");
    assert.equal(current.status, 0, current.stderr);
    assert.match(current.stdout, /1 events, 2 transitions, 0 mismatches/u);
    const historical = runCli(state, "queue", "replay", "--verify", "--repo", "2");
    assert.equal(historical.status, 1, historical.stderr);
    assert.match(historical.stdout, /1 events, 3 transitions, 2 mismatches/u);
    const all = runCli(state, "queue", "replay", "--verify");
    assert.equal(all.status, 1, all.stderr);
    assert.match(all.stdout, /2 events, 5 transitions, 2 mismatches/u);
  } finally {
    await repository.close();
  }
});

test("queue plan reads real mirror paths and applies lane and barrier policy without writes", (t) => {
  const root = temporaryDirectory(t);
  const work = join(root, "work");
  const mirror = join(root, "mirror.git");
  const state = join(root, "unused-state");
  const env = {
    ...gitEnvironment(root),
    GIT_AUTHOR_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  };
  const git = (...args: string[]) => {
    const result = spawnSync("git", args, { env, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git("init", "--initial-branch=main", work);
  git("-C", work, "commit", "--allow-empty", "-m", "Base");
  const base = git("-C", work, "rev-parse", "HEAD");
  const commit = (file: string) => {
    writeFileSync(join(work, file), "fixture\n");
    git("-C", work, "add", file);
    git("-C", work, "commit", "-m", "Change");
    return git("-C", work, "rev-parse", "HEAD");
  };
  const ordinary = commit("feature.txt");
  const barrier = commit(".toolrc");
  git("clone", "--bare", work, mirror);
  const mirrorConfig = readFileSync(join(mirror, "config"), "utf8");
  const refs = git(`--git-dir=${mirror}`, "show-ref");
  const objects = git(`--git-dir=${mirror}`, "count-objects", "-v");

  const result = runCli(
    state,
    "queue",
    "plan",
    mirror,
    base,
    `4=${ordinary}`,
    `3=${barrier}`,
    `2=${ordinary}`,
  );
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    baseSha: base,
    lanes: [
      { key: "/", barrier: false, members: [2, 4] },
      {
        key: "global",
        barrier: true,
        members: [3],
        barrier_reason: [{ prNumber: 3, reason: "barrier_glob", matchedPath: ".toolrc" }],
      },
    ],
    unavailablePaths: [],
    scenarios: [
      { size: 1, members: [2] },
      { size: 3, members: [2] },
    ],
  });
  assert.equal(existsSync(state), false);
  assert.equal(readFileSync(join(mirror, "config"), "utf8"), mirrorConfig);
  assert.equal(git(`--git-dir=${mirror}`, "show-ref"), refs);
  assert.equal(git(`--git-dir=${mirror}`, "count-objects", "-v"), objects);
});

test("queue validates its arguments and top-level mutation verbs still exit 3", (t) => {
  const state = join(temporaryDirectory(t), "unused-state");
  for (const args of [["--help"], ["queue", "--help"]]) {
    const help = runCli(state, ...args);
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /grom queue report/u);
    assert.match(help.stdout, /grom queue replay --verify/u);
    assert.match(help.stdout, /grom queue plan/u);
    assert.doesNotMatch(help.stdout, /grom queue serve/u);
  }
  assert.equal(runCli(state, "queue", "serve").status, 2);
  assert.equal(runCli(state, "queue", "replay").status, 2);
  assert.equal(runCli(state, "queue", "replay", "--verify", "--repo").status, 2);
  assert.equal(
    runCli(state, "queue", "replay", "--verify", "--repo", "1", "--repo", "2").status,
    2,
  );
  assert.equal(runCli(state, "queue", "plan", "missing", "a".repeat(40), "wrong").status, 2);
  for (const verb of ["merge", "push"]) {
    assert.equal(runCli(state, verb).status, 3);
  }
  assert.equal(existsSync(state), false);
});
