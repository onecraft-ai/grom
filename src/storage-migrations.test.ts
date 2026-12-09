import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import {
  applyMigrations,
  defaultMigrationDirectory,
  initialMigrations,
  loadMigration,
  loadMigrationStream,
  type Migration,
  migrationStreamDirectory,
} from "./storage/migrations.js";

const installationId = "10001";
const repositoryId = "20002";
const baseSha = "a".repeat(40);
const headSha = "b".repeat(40);
const mergeBaseSha = "c".repeat(40);
const digest = (character: string): string => `sha256:${character.repeat(64)}`;
const latestMigrationVersion = initialMigrations.at(-1)?.version ?? 0;

const expectedTables = [
  "admission_batch_deliveries",
  "admission_batches",
  "admission_events",
  "attempts",
  "command_routes",
  "coordinator_ownership",
  "deliveries",
  "engine_provider_assignments",
  "evidence",
  "finding_evidence",
  "finding_inline_artifacts",
  "finding_structural_issues",
  "findings",
  "issue_analysis_results",
  "issue_specifications",
  "model_invocation_tool_events",
  "model_invocations",
  "policy_citation_quarantine_evidence",
  "policy_citation_quarantines",
  "publication_outbox",
  "publications",
  "quota_observations",
  "review_analysis_records",
  "review_discussions",
  "review_pass_rejections",
  "review_snapshots",
  "review_validation_failures",
  "run_status_comment_events",
  "run_status_comments",
  "run_transition_events",
  "runs",
  "schema_migrations",
];

function tableNames(database: Database.Database): string[] {
  return (
    database
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all() as Array<{ name: string }>
  ).map(({ name }) => name);
}

function withDatabase(run: (database: Database.Database) => void): void {
  const database = new Database(":memory:");
  try {
    run(database);
  } finally {
    database.close();
  }
}

function assertSqliteConstraint(action: () => void, expectedCodes: string | string[]): void {
  let caught: unknown;
  try {
    action();
  } catch (error) {
    caught = error;
  }
  const codes = Array.isArray(expectedCodes) ? expectedCodes : [expectedCodes];
  assert.ok(caught instanceof Error, `expected one of ${codes.join(", ")}`);
  assert.ok(codes.includes((caught as Error & { code?: string }).code ?? ""));
}

function insertDelivery(
  database: Database.Database,
  options: {
    id?: string;
    githubDeliveryId?: string;
    disposition?: "duplicate" | "ignored" | "coalesced" | "admitted";
    duplicateOf?: string | null;
    reasonCode?: string | null;
    installation?: string;
    repository?: string;
    subjectNumber?: number;
    eventName?: "issues" | "pull_request";
    subjectType?: "issue" | "pull_request";
  } = {},
): void {
  database
    .prepare(
      `INSERT INTO deliveries (
        id, github_delivery_id, installation_id, repository_id, event_name,
        subject_type, subject_number, payload_json, payload_digest, disposition,
        reason_code, duplicate_of_delivery_id, received_at_ms
      ) VALUES (
        @id, @githubDeliveryId, @installation, @repository, @eventName,
        @subjectType, @subjectNumber, '{}', @payloadDigest, @disposition,
        @reasonCode, @duplicateOf, 1
      )`,
    )
    .run({
      id: options.id ?? "delivery-1",
      githubDeliveryId: options.githubDeliveryId ?? "github-delivery-1",
      installation: options.installation ?? installationId,
      repository: options.repository ?? repositoryId,
      subjectNumber: options.subjectNumber ?? 42,
      eventName: options.eventName ?? "pull_request",
      subjectType: options.subjectType ?? "pull_request",
      payloadDigest: digest("1"),
      disposition: options.disposition ?? "admitted",
      reasonCode: options.reasonCode ?? null,
      duplicateOf: options.duplicateOf ?? null,
    });
}

function insertRun(
  database: Database.Database,
  options: {
    id?: string;
    deliveryId?: string;
    idempotencyKey?: string;
    installation?: string;
    repository?: string;
    subjectNumber?: number;
    head?: string;
    policyHash?: string;
    state?: "queued" | "validating" | "publishing";
    workflow?: "issue_triage" | "pull_request_review";
    subjectType?: "issue" | "pull_request";
  } = {},
): void {
  database
    .prepare(
      `INSERT INTO runs (
        id, delivery_id, workflow, installation_id, repository_id,
        subject_type, subject_number, state, base_sha, head_sha, merge_base_sha,
        policy_hash, configuration_hash, idempotency_key,
        available_at_ms, created_at_ms, updated_at_ms
      ) VALUES (
        @id, @deliveryId, @workflow, @installation, @repository,
        @subjectType, @subjectNumber, @state, @baseSha, @headSha, @mergeBaseSha,
        @policyHash, @configurationHash, @idempotencyKey,
        1, 1, 1
      )`,
    )
    .run({
      id: options.id ?? "run-1",
      deliveryId: options.deliveryId ?? "delivery-1",
      installation: options.installation ?? installationId,
      repository: options.repository ?? repositoryId,
      subjectNumber: options.subjectNumber ?? 42,
      workflow: options.workflow ?? "pull_request_review",
      subjectType: options.subjectType ?? "pull_request",
      baseSha,
      headSha: options.workflow === "issue_triage" ? null : (options.head ?? headSha),
      mergeBaseSha: options.workflow === "issue_triage" ? null : mergeBaseSha,
      policyHash: options.policyHash ?? digest("2"),
      state: options.state ?? "queued",
      configurationHash: digest("3"),
      idempotencyKey: options.idempotencyKey ?? "review:10001:20002:42:bbbb",
    });
}

function insertFinding(database: Database.Database, id: string, runId: string): void {
  database
    .prepare(
      `INSERT INTO findings (
        id, run_id, local_id, severity, category, title, body, suggestion,
        location_type, location_json,
        confidence, evidence_status, lifecycle_status, created_at_ms, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      runId,
      `local-${id}`,
      "high",
      "reliability",
      "Duplicate publication",
      "A retry creates a duplicate publication.",
      "Verify existing publication before create.",
      "diff",
      '{"type":"diff","path":"src/publisher.ts","side":"RIGHT","line":42}',
      0.95,
      "candidate",
      "open",
      1,
      1,
    );
}

function insertPublication(
  database: Database.Database,
  options: {
    id: string;
    state: "planned" | "active";
    key: string;
    runId?: string;
    subjectNumber?: number;
    head?: string;
    policyHash?: string;
    predecessor?: string | null;
  },
): void {
  database
    .prepare(
      `INSERT INTO publications (
        id, run_id, installation_id, repository_id, subject_number, head_sha,
        policy_hash, kind, state, github_artifact_id, idempotency_key,
        predecessor_publication_id, payload_digest,
        created_at_ms, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'review', ?, ?, ?, ?, ?, 1, 1)`,
    )
    .run(
      options.id,
      options.runId ?? "run-1",
      installationId,
      repositoryId,
      options.subjectNumber ?? 42,
      options.head ?? headSha,
      options.policyHash ?? digest("2"),
      options.state,
      options.state === "active" ? `github-${options.id}` : null,
      options.key,
      options.predecessor ?? null,
      digest("5"),
    );
}

function insertOutbox(
  database: Database.Database,
  options: {
    id: string;
    key: string;
    operation?: "create" | "update" | string;
    runId?: string;
    publicationId?: string;
    subjectNumber?: number;
    head?: string;
    policyHash?: string;
  },
): void {
  database
    .prepare(
      `INSERT INTO publication_outbox (
        id, run_id, publication_id, installation_id, repository_id,
        subject_number, head_sha, policy_hash, operation, state,
        idempotency_key, payload_json, payload_digest,
        available_at_ms, created_at_ms, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, '{}', ?, 1, 1, 1)`,
    )
    .run(
      options.id,
      options.runId ?? "run-1",
      options.publicationId ?? "publication-1",
      installationId,
      repositoryId,
      options.subjectNumber ?? 42,
      options.head ?? headSha,
      options.policyHash ?? digest("2"),
      options.operation ?? "create",
      options.key,
      digest("6"),
    );
}

test("migrations create the complete strict durability schema", () => {
  withDatabase((database) => {
    assert.deepEqual(
      applyMigrations(database),
      initialMigrations.map(({ version }) => version),
    );
    assert.deepEqual(tableNames(database), expectedTables);
    assert.equal(database.pragma("foreign_keys", { simple: true }), 1);
    assert.equal(database.pragma("user_version", { simple: true }), latestMigrationVersion);
    assert.deepEqual(database.pragma("foreign_key_check"), []);
    assert.deepEqual(database.pragma("quick_check"), [{ quick_check: "ok" }]);
    const strictTables = (database.pragma("table_list") as Array<{ name: string; strict: number }>)
      .filter(({ name }) => expectedTables.includes(name))
      .map(({ name, strict }) => ({ name, strict }))
      .sort((left, right) => left.name.localeCompare(right.name));
    assert.deepEqual(
      strictTables,
      expectedTables.map((name) => ({ name, strict: 1 })),
    );

    const applied = database
      .prepare("SELECT version, name, checksum FROM schema_migrations WHERE version = 1")
      .get() as { version: number; name: string; checksum: string };
    assert.equal(applied.version, 1);
    assert.equal(applied.name, "initial");
    assert.match(applied.checksum, /^sha256:[0-9a-f]{64}$/);
  });
});

test("effort migration preserves existing invocations, their referenced events and indexes", () => {
  withDatabase((database) => {
    applyMigrations(database, [loadMigration(1, "initial")]);
    const insertInvocation = (id: string, effort: string | null) =>
      database
        .prepare(`INSERT INTO model_invocations (
        id, run_id, installation_id, repository_id, workflow, state, quota_visibility,
        usage_status, reserved_at_ms, provider, effort
      ) VALUES (?, 'run-1', ?, ?, 'pull_request_review', 'reserved', 'readable',
        'pending', 1, 'codex', ?)`)
        .run(id, installationId, repositoryId, effort);
    insertInvocation("legacy", "high");
    insertInvocation("unknown-effort", null);
    assertSqliteConstraint(() => insertInvocation("new", "low"), "SQLITE_CONSTRAINT_CHECK");
    database
      .prepare(`INSERT INTO model_invocation_tool_events (
      invocation_id, ordinal, run_id, head_sha, call_id, tool, arguments_digest,
      response_digest, success, started_at_ms, finished_at_ms
    ) VALUES ('legacy', 0, 'run-1', ?, 'call-1', 'repo_read', ?, ?, 1, 1, 2)`)
      .run(headSha, digest("a"), digest("b"));

    const invocations = database.prepare("SELECT * FROM model_invocations ORDER BY id");
    const events = database.prepare("SELECT * FROM model_invocation_tool_events");
    const indexDefinitions = () =>
      (
        database
          .prepare(`SELECT sql FROM sqlite_schema
      WHERE type = 'index' AND tbl_name = 'model_invocations' AND sql IS NOT NULL ORDER BY name`)
          .pluck()
          .all() as string[]
      ).map((definition) => definition.replace(/\s+/gu, " "));
    const before = {
      invocations: invocations.all(),
      events: events.all(),
      indexes: indexDefinitions(),
    };
    assert.deepEqual(applyMigrations(database), [2]);
    assert.deepEqual(invocations.all(), before.invocations);
    assert.deepEqual(events.all(), before.events);
    assert.deepEqual(indexDefinitions(), before.indexes);
    assert.deepEqual(database.pragma("foreign_key_check"), []);
    assertSqliteConstraint(
      () => database.prepare("DELETE FROM model_invocations WHERE id = 'legacy'").run(),
      ["SQLITE_CONSTRAINT_TRIGGER", "SQLITE_CONSTRAINT_FOREIGNKEY"],
    );
    insertInvocation("new", "low");
    assert.equal(
      database.prepare("SELECT effort FROM model_invocations WHERE id = 'new'").pluck().get(),
      "low",
    );
    assertSqliteConstraint(() => insertInvocation("empty", ""), "SQLITE_CONSTRAINT_CHECK");
  });
});

test("migration is idempotent and checksum-verified after reopen", () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-migration-"));
  const path = join(directory, "grom.sqlite");
  try {
    const first = new Database(path);
    applyMigrations(first);
    insertDelivery(first);
    first.close();

    const reopened = new Database(path);
    try {
      assert.deepEqual(applyMigrations(reopened), []);
      assert.equal(
        reopened.prepare("SELECT COUNT(*) FROM schema_migrations").pluck().get(),
        initialMigrations.length,
      );
      assert.equal(reopened.prepare("SELECT COUNT(*) FROM deliveries").pluck().get(), 1);
      const initial = initialMigrations[0];
      assert.ok(initial);
      assert.throws(
        () => applyMigrations(reopened, [{ ...initial, sql: `${initial.sql}\nSELECT 1;` }]),
        /does not match this build/,
      );
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("delivery dedupe is canonical and only admitted delivery owns a run", () => {
  withDatabase((database) => {
    applyMigrations(database);
    insertDelivery(database);
    assertSqliteConstraint(
      () => insertDelivery(database, { id: "delivery-second-original" }),
      "SQLITE_CONSTRAINT_UNIQUE",
    );
    insertDelivery(database, {
      id: "delivery-duplicate",
      disposition: "duplicate",
      duplicateOf: "delivery-1",
    });
    assertSqliteConstraint(
      () =>
        insertDelivery(database, {
          id: "delivery-self",
          githubDeliveryId: "github-delivery-self",
          disposition: "duplicate",
          duplicateOf: "delivery-self",
        }),
      ["SQLITE_CONSTRAINT_CHECK", "SQLITE_CONSTRAINT_TRIGGER"],
    );
    assertSqliteConstraint(
      () =>
        insertDelivery(database, {
          id: "delivery-chain",
          disposition: "duplicate",
          duplicateOf: "delivery-duplicate",
        }),
      "SQLITE_CONSTRAINT_TRIGGER",
    );

    insertDelivery(database, {
      id: "delivery-ignored",
      githubDeliveryId: "github-delivery-ignored",
      disposition: "ignored",
      reasonCode: "draft",
    });
    assertSqliteConstraint(
      () =>
        insertRun(database, {
          id: "run-ignored",
          deliveryId: "delivery-ignored",
          idempotencyKey: "run:ignored",
        }),
      "SQLITE_CONSTRAINT_FOREIGNKEY",
    );

    database
      .prepare(
        `INSERT INTO deliveries (
          id, github_delivery_id, installation_id, repository_id, event_name,
          subject_type, subject_number, payload_json, payload_digest,
          admission_state, received_at_ms
        ) VALUES (
          'delivery-pending', 'github-delivery-pending', ?, ?, 'pull_request',
          'pull_request', 42, '{}', ?, 'pending', 1
        )`,
      )
      .run(installationId, repositoryId, digest("9"));
    assertSqliteConstraint(
      () =>
        insertRun(database, {
          id: "run-pending",
          deliveryId: "delivery-pending",
          idempotencyKey: "run:pending",
        }),
      "SQLITE_CONSTRAINT_FOREIGNKEY",
    );
    insertDelivery(database, {
      id: "delivery-pending-redelivery",
      githubDeliveryId: "github-delivery-pending",
      disposition: "duplicate",
      duplicateOf: "delivery-pending",
    });
    assertSqliteConstraint(
      () =>
        database
          .prepare(
            "UPDATE deliveries SET payload_json = '{\"changed\":true}' WHERE id = 'delivery-pending'",
          )
          .run(),
      "SQLITE_CONSTRAINT_TRIGGER",
    );
    database
      .prepare(
        `UPDATE deliveries SET admission_state = 'decided', disposition = 'ignored',
          reason_code = 'draft' WHERE id = 'delivery-pending'`,
      )
      .run();
    assert.deepEqual(
      database
        .prepare(
          "SELECT admission_state, disposition, reason_code FROM deliveries WHERE id = 'delivery-pending'",
        )
        .get(),
      { admission_state: "decided", disposition: "ignored", reason_code: "draft" },
    );
    assertSqliteConstraint(
      () =>
        database
          .prepare("UPDATE deliveries SET disposition = 'admitted' WHERE id = 'delivery-pending'")
          .run(),
      "SQLITE_CONSTRAINT_TRIGGER",
    );
    assertSqliteConstraint(
      () =>
        database
          .prepare("UPDATE deliveries SET policy_hash = ? WHERE id = 'delivery-pending'")
          .run(digest("8")),
      "SQLITE_CONSTRAINT_TRIGGER",
    );

    insertDelivery(database, {
      id: "delivery-invalid-sha",
      githubDeliveryId: "github-delivery-invalid-sha",
    });
    assertSqliteConstraint(
      () =>
        insertRun(database, {
          id: "run-invalid-sha",
          deliveryId: "delivery-invalid-sha",
          idempotencyKey: "run:invalid-sha",
          head: "G".repeat(40),
        }),
      "SQLITE_CONSTRAINT_CHECK",
    );

    insertDelivery(database, {
      id: "delivery-target-42",
      githubDeliveryId: "github-delivery-target-42",
    });
    assertSqliteConstraint(
      () =>
        insertRun(database, {
          id: "run-target-999",
          deliveryId: "delivery-target-42",
          idempotencyKey: "run:target-999",
          subjectNumber: 999,
        }),
      "SQLITE_CONSTRAINT_FOREIGNKEY",
    );
  });
});

test("schema enforces state, exact publication identity and outbox idempotency", () => {
  withDatabase((database) => {
    applyMigrations(database);
    insertDelivery(database);
    insertRun(database);

    assertSqliteConstraint(
      () =>
        database
          .prepare("UPDATE runs SET state = 'preparing', state_version = 1 WHERE id = 'run-1'")
          .run(),
      "SQLITE_CONSTRAINT_TRIGGER",
    );
    assertSqliteConstraint(
      () => database.prepare("UPDATE runs SET max_attempts = 99 WHERE id = 'run-1'").run(),
      "SQLITE_CONSTRAINT_TRIGGER",
    );

    database
      .prepare(
        `INSERT INTO attempts (
          id, run_id, installation_id, repository_id,
          attempt_number, state, created_at_ms
        ) VALUES ('attempt-active-1', 'run-1', ?, ?, 1, 'queued', 1)`,
      )
      .run(installationId, repositoryId);
    assertSqliteConstraint(
      () =>
        database
          .prepare(
            `INSERT INTO attempts (
              id, run_id, installation_id, repository_id,
              attempt_number, state, created_at_ms, started_at_ms
            ) VALUES ('attempt-active-2', 'run-1', ?, ?, 2, 'running', 1, 1)`,
          )
          .run(installationId, repositoryId),
      "SQLITE_CONSTRAINT_UNIQUE",
    );
    assertSqliteConstraint(
      () =>
        database
          .prepare("UPDATE attempts SET state = 'completed' WHERE id = 'attempt-active-1'")
          .run(),
      "SQLITE_CONSTRAINT_TRIGGER",
    );

    assertSqliteConstraint(
      () =>
        database
          .prepare(
            `INSERT INTO attempts (
              id, run_id, installation_id, repository_id,
              attempt_number, state, created_at_ms
            ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run("attempt-1", "missing-run", installationId, repositoryId, 1, "queued", 1),
      "SQLITE_CONSTRAINT_FOREIGNKEY",
    );
    assertSqliteConstraint(
      () =>
        database
          .prepare(
            `INSERT INTO findings (
              id, run_id, local_id, severity, category, title, body, suggestion,
              location_type, location_json,
              confidence, evidence_status, lifecycle_status, created_at_ms, updated_at_ms
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            "finding-invalid",
            "run-1",
            "local-invalid",
            "blocker",
            "correctness",
            "Invalid severity",
            "This row must fail.",
            "Reject the row.",
            "diff",
            "{}",
            0.9,
            "candidate",
            "open",
            1,
            1,
          ),
      "SQLITE_CONSTRAINT_CHECK",
    );
    assertSqliteConstraint(
      () =>
        insertPublication(database, {
          id: "publication-wrong-target",
          state: "planned",
          key: "publication-wrong-target",
          subjectNumber: 999,
        }),
      "SQLITE_CONSTRAINT_TRIGGER",
    );

    insertDelivery(database, {
      id: "delivery-other-target",
      githubDeliveryId: "github-delivery-other-target",
      subjectNumber: 43,
    });
    insertRun(database, {
      id: "run-other-target",
      deliveryId: "delivery-other-target",
      idempotencyKey: "run:other-target",
      subjectNumber: 43,
    });
    insertPublication(database, {
      id: "publication-other-target",
      state: "planned",
      key: "publication-other-target",
      runId: "run-other-target",
      subjectNumber: 43,
    });
    assertSqliteConstraint(
      () =>
        insertPublication(database, {
          id: "publication-wrong-predecessor",
          state: "planned",
          key: "publication-wrong-predecessor",
          predecessor: "publication-other-target",
        }),
      "SQLITE_CONSTRAINT_TRIGGER",
    );

    insertPublication(database, { id: "publication-1", state: "active", key: "publication-1" });
    assertSqliteConstraint(
      () =>
        insertPublication(database, {
          id: "publication-2",
          state: "active",
          key: "publication-2",
        }),
      "SQLITE_CONSTRAINT_UNIQUE",
    );
    insertOutbox(database, { id: "outbox-1", key: "outbox:review:create" });
    assertSqliteConstraint(
      () => insertOutbox(database, { id: "outbox-2", key: "outbox:review:create" }),
      "SQLITE_CONSTRAINT_UNIQUE",
    );
    assertSqliteConstraint(
      () =>
        insertOutbox(database, {
          id: "outbox-reconcile-rejected",
          key: "outbox:reconcile",
          operation: "reconcile",
        }),
      "SQLITE_CONSTRAINT_CHECK",
    );
    assertSqliteConstraint(
      () =>
        insertOutbox(database, {
          id: "outbox-wrong-head",
          key: "outbox:wrong-head",
          head: "d".repeat(40),
        }),
      "SQLITE_CONSTRAINT_FOREIGNKEY",
    );
  });
});

test("finding evidence and outbox cannot cross run ownership", () => {
  withDatabase((database) => {
    applyMigrations(database);
    insertDelivery(database);
    insertRun(database);
    insertDelivery(database, {
      id: "delivery-2",
      githubDeliveryId: "github-delivery-2",
      subjectNumber: 43,
    });
    insertRun(database, {
      id: "run-2",
      deliveryId: "delivery-2",
      idempotencyKey: "review:10001:20002:42:cccc",
      subjectNumber: 43,
    });
    insertFinding(database, "finding-2", "run-2");
    database
      .prepare(
        `INSERT INTO evidence (
          id, run_id, local_id, provenance_class, verification_status,
          claim, source, content_digest, created_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "evidence-1",
        "run-1",
        "local-evidence-1",
        "repository_observation",
        "candidate",
        "The code lacks an idempotency lookup.",
        "src/publisher.ts",
        digest("7"),
        1,
      );

    assertSqliteConstraint(
      () =>
        database
          .prepare(
            "INSERT INTO finding_evidence (run_id, finding_id, evidence_id) VALUES (?, ?, ?)",
          )
          .run("run-2", "finding-2", "evidence-1"),
      "SQLITE_CONSTRAINT_FOREIGNKEY",
    );
    insertPublication(database, {
      id: "publication-1",
      state: "planned",
      key: "publication-1",
    });
    assertSqliteConstraint(
      () =>
        insertOutbox(database, {
          id: "outbox-cross-run",
          key: "outbox:cross-run",
          runId: "run-2",
        }),
      "SQLITE_CONSTRAINT_FOREIGNKEY",
    );
  });
});

test("publication and outbox intent roll back together", () => {
  withDatabase((database) => {
    applyMigrations(database);
    insertDelivery(database);
    insertRun(database);
    const writePublication = database.transaction(() => {
      insertPublication(database, {
        id: "publication-rollback",
        state: "planned",
        key: "publication-rollback",
      });
      insertOutbox(database, {
        id: "outbox-rollback",
        key: "outbox:rollback",
        publicationId: "publication-rollback",
      });
      throw new Error("forced rollback");
    });

    assert.throws(writePublication, /forced rollback/);
    assert.equal(database.prepare("SELECT COUNT(*) FROM publications").pluck().get(), 0);
    assert.equal(database.prepare("SELECT COUNT(*) FROM publication_outbox").pluck().get(), 0);
  });
});

test("a failed later migration remains rolled back after reopen", () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-failed-migration-"));
  const path = join(directory, "grom.sqlite");
  try {
    const database = new Database(path);
    applyMigrations(database);
    insertDelivery(database);
    const brokenMigration: Migration = {
      version: latestMigrationVersion + 1,
      name: "broken",
      sql: "CREATE TABLE leaked (id INTEGER PRIMARY KEY); INVALID SQL;",
    };
    assert.throws(() => applyMigrations(database, [...initialMigrations, brokenMigration]));
    database.close();

    const reopened = new Database(path);
    try {
      assert.deepEqual(applyMigrations(reopened), []);
      assert.deepEqual(tableNames(reopened), expectedTables);
      assert.equal(reopened.pragma("user_version", { simple: true }), latestMigrationVersion);
      assert.equal(
        reopened.prepare("SELECT COUNT(*) FROM schema_migrations").pluck().get(),
        initialMigrations.length,
      );
      assert.equal(reopened.prepare("SELECT COUNT(*) FROM deliveries").pluck().get(), 1);
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("migration runner rejects user_version drift", () => {
  withDatabase((database) => {
    applyMigrations(database);
    database.pragma("user_version = 0");
    assert.throws(() => applyMigrations(database), /does not match migration history/);
  });
});

test("migration runner rejects a version gap before writing DDL", () => {
  withDatabase((database) => {
    const gapped: Migration = {
      version: (initialMigrations.at(-1)?.version ?? 0) + 2,
      name: "gap",
      sql: "CREATE TABLE gap (id INTEGER PRIMARY KEY) STRICT;",
    };
    assert.throws(
      () => applyMigrations(database, [...initialMigrations, gapped]),
      /must be contiguous/,
    );
    assert.deepEqual(tableNames(database), []);
    assert.equal(database.pragma("user_version", { simple: true }), 0);
  });
});

test("the default migration stream loads exactly the published initial history", () => {
  assert.deepEqual(loadMigrationStream(), initialMigrations);
  assert.deepEqual(loadMigrationStream(defaultMigrationDirectory), initialMigrations);
});

test("migration stream names resolve below the migrations directory and reject traversal", () => {
  assert.equal(
    migrationStreamDirectory("queue").href,
    new URL("queue/", defaultMigrationDirectory).href,
  );
  for (const stream of ["", "..", "../queue", "queue/extra", "Queue", "-queue"]) {
    assert.throws(() => migrationStreamDirectory(stream), /migration stream/, stream);
  }
});

test("a separate migration stream directory loads in version order and applies on its own", () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-migration-stream-"));
  try {
    const schemaMigrations = `CREATE TABLE schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  checksum TEXT NOT NULL,
  applied_at_ms INTEGER NOT NULL
) STRICT;
CREATE TABLE ledger (id INTEGER PRIMARY KEY) STRICT;
`;
    writeFileSync(join(directory, "0002_second_step.sql"), "ALTER TABLE ledger ADD COLUMN v TEXT;");
    writeFileSync(join(directory, "0001_initial.sql"), schemaMigrations);
    writeFileSync(join(directory, "README.md"), "foreign files are ignored");
    mkdirSync(join(directory, "nested"));
    writeFileSync(join(directory, "nested", "0003_nested.sql"), "SELECT 1;");
    const stream = loadMigrationStream(pathToFileURL(`${directory}/`));
    assert.deepEqual(
      stream.map(({ version, name }) => ({ version, name })),
      [
        { version: 1, name: "initial" },
        { version: 2, name: "second_step" },
      ],
    );
    assert.equal(stream[0]?.sql, schemaMigrations);
    const streamDirectory = pathToFileURL(`${directory}/`);
    assert.deepEqual(loadMigration(2, "second_step", streamDirectory), stream[1]);
    withDatabase((database) => {
      assert.deepEqual(applyMigrations(database, stream), [1, 2]);
      assert.deepEqual(tableNames(database), ["ledger", "schema_migrations"]);
      assert.equal(database.pragma("user_version", { simple: true }), 2);
      assert.deepEqual(applyMigrations(database, stream), []);
      // A database owned by one stream refuses another stream's history.
      assert.throws(() => applyMigrations(database), /does not match this build/);
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a migration directory URL without a trailing slash still loads from that directory", () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-migration-slash-"));
  try {
    writeFileSync(join(directory, "0001_initial.sql"), "SELECT 'stream';");
    assert.equal(loadMigration(1, "initial", pathToFileURL(directory)).sql, "SELECT 'stream';");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

function schemaSnapshot(database: Database.Database) {
  const normalizeSql = (sql: string | null) =>
    sql === null ? null : sql.replace(/\s+/gu, " ").trim();
  const tables = (
    database
      .prepare(
        "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all() as Array<{ name: string; sql: string | null }>
  ).map(({ name, sql }) => ({
    name,
    sql: normalizeSql(sql),
    columns: database.prepare(`PRAGMA table_info(${name})`).all(),
  }));
  const indexes = (
    database
      .prepare(
        "SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all() as Array<{ name: string; tbl_name: string; sql: string | null }>
  ).map(({ name, tbl_name, sql }) => ({
    name,
    tbl_name,
    sql: normalizeSql(sql),
  }));
  const triggersAndViews = (
    database
      .prepare(
        "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE type IN ('trigger', 'view') ORDER BY type, name",
      )
      .all() as Array<{ type: string; name: string; tbl_name: string; sql: string | null }>
  ).map(({ type, name, tbl_name, sql }) => ({
    type,
    name,
    tbl_name,
    sql: normalizeSql(sql),
  }));
  return { tables, indexes, triggersAndViews };
}

function insertLegacyModelInvocation(
  database: Database.Database,
  options: {
    readonly id: string;
    readonly workflow: "pull_request_review" | "issue_implementation";
    readonly legacyPassValue: "reference_repair" | null;
  },
): void {
  database
    .prepare(
      `INSERT INTO model_invocations (
        id, run_id, installation_id, repository_id, workflow, state,
        quota_visibility, usage_status, usage_json, response_digest,
        reserved_at_ms, finished_at_ms, provider, effort, correction_pass
      ) VALUES (
        ?, 'run-1', ?, ?, ?, 'completed',
        'readable', 'measured', '{}', ?,
        1, 2, 'codex', 'high', ?
      )`,
    )
    .run(
      options.id,
      installationId,
      repositoryId,
      options.workflow,
      digest("4"),
      options.legacyPassValue,
    );
}

test("migration 0002 upgrades legacy pre-0.16 databases to match a fresh schema", () => {
  const legacySchema = readFileSync(
    new URL("../fixtures/migrations/legacy-pre-0.16/schema.sql", import.meta.url),
    "utf8",
  );
  const fresh = new Database(":memory:");
  const legacy = new Database(":memory:");
  try {
    applyMigrations(fresh);
    legacy.exec(legacySchema);
    insertLegacyModelInvocation(legacy, {
      id: "inv-keep",
      workflow: "pull_request_review",
      legacyPassValue: "reference_repair",
    });
    legacy
      .prepare(
        `INSERT INTO review_analysis_records (
          invocation_id, run_id, context_manifest_json, context_manifest_digest,
          inventory_json, inventory_digest, changed_count, diff_digest,
          request_prompt_digest, provider_prompt_digest, tool_trace_digest,
          analysis_status, created_at_ms, finished_at_ms
        ) VALUES ('inv-keep', 'run-1', '{}', ?, '[]', ?, 0, ?, ?, ?, ?, 'complete', 1, 2)`,
      )
      .run(digest("1"), digest("2"), digest("3"), digest("4"), digest("5"), digest("6"));
    insertLegacyModelInvocation(legacy, {
      id: "inv-retired",
      workflow: "issue_implementation",
      legacyPassValue: null,
    });

    assert.deepEqual(applyMigrations(legacy), [2]);
    assert.deepEqual(applyMigrations(legacy), []);
    assert.equal(legacy.pragma("user_version", { simple: true }), latestMigrationVersion);
    assert.deepEqual(legacy.pragma("foreign_key_check"), []);
    assert.deepEqual(schemaSnapshot(legacy), schemaSnapshot(fresh));

    const kept = legacy
      .prepare("SELECT id, workflow, provider, model, effort FROM model_invocations ORDER BY id")
      .all() as Array<{
      id: string;
      workflow: string;
      provider: string;
      model: string | null;
      effort: string | null;
    }>;
    assert.deepEqual(kept, [
      {
        id: "inv-keep",
        workflow: "pull_request_review",
        provider: "codex",
        model: null,
        effort: "high",
      },
    ]);
    assert.equal(legacy.prepare("SELECT COUNT(*) FROM review_analysis_records").pluck().get(), 1);
  } finally {
    fresh.close();
    legacy.close();
  }
});

test("migration 0002 rolls back cleanly when a retired issue_implementation row is referenced by FK", () => {
  const legacySchema = readFileSync(
    new URL("../fixtures/migrations/legacy-pre-0.16/schema.sql", import.meta.url),
    "utf8",
  );
  withDatabase((database) => {
    database.exec(legacySchema);
    insertLegacyModelInvocation(database, {
      id: "inv-retired-fk",
      workflow: "issue_implementation",
      legacyPassValue: null,
    });
    database
      .prepare(
        `INSERT INTO review_analysis_records (
          invocation_id, run_id, context_manifest_json, context_manifest_digest,
          inventory_json, inventory_digest, changed_count, diff_digest,
          request_prompt_digest, provider_prompt_digest, tool_trace_digest,
          analysis_status, created_at_ms, finished_at_ms
        ) VALUES ('inv-retired-fk', 'run-1', '{}', ?, '[]', ?, 0, ?, ?, ?, ?, 'complete', 1, 2)`,
      )
      .run(digest("1"), digest("2"), digest("3"), digest("4"), digest("5"), digest("6"));

    assert.throws(() => applyMigrations(database), /violated foreign keys/u);
    assert.throws(() => applyMigrations(database), /violated foreign keys/u);
    assert.equal(database.pragma("user_version", { simple: true }), 1);
    assert.equal(database.pragma("foreign_keys", { simple: true }), 1);
    assert.equal(database.prepare("SELECT COUNT(*) FROM schema_migrations").pluck().get(), 1);
    assert.equal(database.prepare("SELECT COUNT(*) FROM model_invocations").pluck().get(), 1);
    const columns = (
      database.prepare("PRAGMA table_info(model_invocations)").all() as Array<{ name: string }>
    ).map(({ name }) => name);
    assert.equal(columns.includes("correction_pass"), true);
  });
});

test("migration 0002 fails closed when model_invocations has an unknown or missing column", () => {
  const legacySchema = readFileSync(
    new URL("../fixtures/migrations/legacy-pre-0.16/schema.sql", import.meta.url),
    "utf8",
  );
  withDatabase((database) => {
    database.exec(legacySchema);
    database.exec("ALTER TABLE model_invocations ADD COLUMN unknown_extra TEXT;");
    assert.throws(
      () => applyMigrations(database),
      /cannot normalize model_invocations.*unknown_extra/u,
    );
    assert.equal(database.pragma("user_version", { simple: true }), 1);
  });
  withDatabase((database) => {
    database.exec(legacySchema);
    database.exec("ALTER TABLE model_invocations DROP COLUMN accepted_output_json;");
    assert.throws(
      () => applyMigrations(database),
      /cannot normalize model_invocations.*missing: \[accepted_output_json\]/u,
    );
    assert.equal(database.pragma("user_version", { simple: true }), 1);
  });
});
