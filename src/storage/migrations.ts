import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import type Database from "better-sqlite3";

export interface Migration {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
}

const migrationFilePattern = /^([0-9]{4})_([a-z0-9_]+)\.sql$/u;

// Each stream owns its own database file: `schema_migrations` and `user_version` describe exactly
// one contiguous history, so two streams must never be applied to the same database.
export const defaultMigrationDirectory = new URL("../../migrations/", import.meta.url);

export function migrationStreamDirectory(stream: string): URL {
  if (!/^[a-z][a-z0-9-]*$/u.test(stream)) {
    throw new Error(`migration stream ${stream} is invalid`);
  }
  return new URL(`${stream}/`, defaultMigrationDirectory);
}

export function loadMigration(
  version: number,
  name: string,
  directory: URL = defaultMigrationDirectory,
): Migration {
  const filename = `${String(version).padStart(4, "0")}_${name}.sql`;
  // Without a trailing slash `new URL` resolves against the parent directory.
  const base = directory.pathname.endsWith("/") ? directory : new URL(`${directory.href}/`);
  return { version, name, sql: readFileSync(new URL(filename, base), "utf8") };
}

// Loads every `NNNN_name.sql` file of one stream in version order; subdirectories (other streams)
// and foreign files are ignored, and `applyMigrations` validates contiguity.
export function loadMigrationStream(directory: URL = defaultMigrationDirectory): Migration[] {
  return readdirSync(directory, { withFileTypes: true })
    .flatMap((entry) => {
      const match = entry.isFile() ? migrationFilePattern.exec(entry.name) : null;
      if (match === null) return [];
      return [loadMigration(Number(match[1]), match[2] as string, directory)];
    })
    .sort((left, right) => left.version - right.version);
}

export const initialMigrations: readonly Migration[] = [
  loadMigration(1, "initial"),
  loadMigration(2, "effort_low"),
];

interface AppliedMigration {
  readonly version: number;
  readonly name: string;
  readonly checksum: string;
}

function checksum(sql: string): string {
  return `sha256:${createHash("sha256").update(sql).digest("hex")}`;
}

function validateMigrationList(migrations: readonly Migration[]): void {
  if (migrations[0]?.version !== 1) {
    throw new Error("migration history must start at version 1");
  }
  let previousVersion = 0;
  const names = new Set<string>();
  for (const migration of migrations) {
    if (!Number.isSafeInteger(migration.version) || migration.version !== previousVersion + 1) {
      throw new Error("migration versions must be contiguous safe integers from version 1");
    }
    if (migration.name.length === 0 || migration.sql.length === 0) {
      throw new Error(`migration ${migration.version} must have a name and SQL`);
    }
    if (names.has(migration.name)) {
      throw new Error(`migration name ${migration.name} is duplicated`);
    }
    names.add(migration.name);
    previousVersion = migration.version;
  }
}

function readAppliedMigrations(database: Database.Database): AppliedMigration[] {
  const metadataExists = database
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'")
    .pluck()
    .get();
  if (metadataExists === undefined) {
    return [];
  }
  return database
    .prepare("SELECT version, name, checksum FROM schema_migrations ORDER BY version")
    .all() as AppliedMigration[];
}

function verifyAppliedMigrations(
  database: Database.Database,
  applied: readonly AppliedMigration[],
  migrations: readonly Migration[],
): void {
  for (const [index, appliedMigration] of applied.entries()) {
    if (appliedMigration.version !== index + 1) {
      throw new Error("database migration history is not contiguous from version 1");
    }
    const migration = migrations.find(({ version }) => version === appliedMigration.version);
    if (migration === undefined) {
      throw new Error(`database migration ${appliedMigration.version} is newer than this build`);
    }
    if (
      migration.name !== appliedMigration.name ||
      checksum(migration.sql) !== appliedMigration.checksum
    ) {
      throw new Error(`database migration ${appliedMigration.version} does not match this build`);
    }
  }
  const recordedVersion = applied.at(-1)?.version ?? 0;
  const userVersion = database.pragma("user_version", { simple: true });
  if (userVersion !== recordedVersion) {
    throw new Error(
      `database user_version ${String(userVersion)} does not match migration history ${recordedVersion}`,
    );
  }
}

const initialModelInvocationColumns: readonly string[] = [
  "id",
  "run_id",
  "installation_id",
  "repository_id",
  "workflow",
  "state",
  "quota_visibility",
  "usage_status",
  "usage_json",
  "response_digest",
  "failure_code",
  "terminal_reason",
  "reserved_at_ms",
  "execution_started_at_ms",
  "cancel_requested_at_ms",
  "finished_at_ms",
  "assignment_id",
  "provider",
  "model",
  "effort",
  "invocation_role",
  "primary_invocation_id",
  "fallback_reason",
  "usage_version",
  "prompt_chars",
  "stable_prefix_chars",
  "ttft_ms",
  "provider_duration_ms",
  "wall_duration_ms",
  "attempt_id",
  "output_contract_version",
  "tool_trace_digest",
  "tool_trace_json",
  "evidence_observations_json",
  "analysis_condition",
  "accepted_output_json",
];

// Legacy pre-0.16 databases carried a retired `correction_pass` column and `issue_implementation`
// rows; normalize both before running `0002_effort_low.sql` without altering its published SQL.
function normalizeLegacyModelInvocationsBeforeEffortLow(database: Database.Database): void {
  const columns = (
    database.prepare("PRAGMA table_info(model_invocations)").all() as Array<{ name: string }>
  ).map(({ name }) => name);
  const expectedSet = new Set(initialModelInvocationColumns);
  const actualSet = new Set(columns);
  const missing = initialModelInvocationColumns.filter((name) => !actualSet.has(name));
  const extra = columns.filter((name) => !expectedSet.has(name));
  if (missing.length > 0 || extra.some((name) => name !== "correction_pass")) {
    throw new Error(
      `migration 2 cannot normalize model_invocations (missing: [${missing.join(", ")}], unexpected: [${extra.join(", ")}])`,
    );
  }
  if (extra.includes("correction_pass")) {
    database.exec("ALTER TABLE model_invocations DROP COLUMN correction_pass;");
  }
  const normalizedColumns = (
    database.prepare("PRAGMA table_info(model_invocations)").all() as Array<{ name: string }>
  ).map(({ name }) => name);
  if (
    normalizedColumns.length !== initialModelInvocationColumns.length ||
    normalizedColumns.some((name, index) => name !== initialModelInvocationColumns[index])
  ) {
    throw new Error(
      "migration 2 cannot normalize model_invocations because column order does not match 0001_initial.sql",
    );
  }
  database.prepare("DELETE FROM model_invocations WHERE workflow = 'issue_implementation'").run();
}

function applyMigration(
  database: Database.Database,
  migration: Migration,
  appliedAtMs: number,
): void {
  // SQLite requires foreign keys to be off before rebuilding a referenced table.
  const rebuildsReferencedTable = migration.version === 2 && migration.name === "effort_low";
  if (rebuildsReferencedTable) database.pragma("foreign_keys = OFF");
  try {
    database.exec("BEGIN EXCLUSIVE");
    if (rebuildsReferencedTable) {
      normalizeLegacyModelInvocationsBeforeEffortLow(database);
    }
    database.exec(migration.sql);
    if (
      rebuildsReferencedTable &&
      database.prepare("PRAGMA foreign_key_check").get() !== undefined
    ) {
      throw new Error(`migration ${migration.version} violated foreign keys`);
    }
    database
      .prepare(
        "INSERT INTO schema_migrations (version, name, checksum, applied_at_ms) VALUES (?, ?, ?, ?)",
      )
      .run(migration.version, migration.name, checksum(migration.sql), appliedAtMs);
    database.pragma(`user_version = ${migration.version}`);
    database.exec("COMMIT");
  } catch (error) {
    if (database.inTransaction) {
      database.exec("ROLLBACK");
    }
    throw error;
  } finally {
    if (rebuildsReferencedTable) database.pragma("foreign_keys = ON");
  }
}

export function applyMigrations(
  database: Database.Database,
  migrations: readonly Migration[] = initialMigrations,
): number[] {
  if (database.inTransaction) {
    throw new Error("migrations cannot run inside an existing transaction");
  }
  validateMigrationList(migrations);
  database.pragma("foreign_keys = ON");
  const applied = readAppliedMigrations(database);
  verifyAppliedMigrations(database, applied, migrations);
  const appliedVersions = new Set(applied.map(({ version }) => version));
  const newlyApplied: number[] = [];

  for (const migration of migrations) {
    if (appliedVersions.has(migration.version)) {
      continue;
    }
    applyMigration(database, migration, Date.now());
    newlyApplied.push(migration.version);
  }

  return newlyApplied;
}
