-- Advisor diagnosis store for confirmed singleton queue failures.
-- Kept in its own SQLite database (`grom-queue-advisor.sqlite`) so the core
-- queue ledger (`grom-queue.sqlite`) remains schema-compatible with prior releases.

-- [table] schema_migrations
CREATE TABLE schema_migrations (
  version INTEGER PRIMARY KEY CHECK (version > 0),
  name TEXT NOT NULL UNIQUE CHECK (length(name) > 0),
  checksum TEXT NOT NULL CHECK (
    length(checksum) = 71 AND substr(checksum, 1, 7) = 'sha256:' AND
    substr(checksum, 8) NOT GLOB '*[^0-9a-f]*'
  ),
  applied_at_ms INTEGER NOT NULL CHECK (applied_at_ms >= 0)
) STRICT;

-- [table] queue_diagnoses
CREATE TABLE queue_diagnoses (
  id TEXT PRIMARY KEY CHECK (length(id) > 0),
  repository_id TEXT NOT NULL CHECK (length(repository_id) > 0),
  pr_number INTEGER NOT NULL CHECK (pr_number > 0),
  head_sha TEXT NOT NULL CHECK (length(head_sha) = 40 AND head_sha NOT GLOB '*[^0-9a-f]*'),
  batch_id TEXT NOT NULL DEFAULT '',
  cache_key TEXT NOT NULL UNIQUE CHECK (length(cache_key) > 0),
  failing_run_ids_json TEXT NOT NULL CHECK (json_valid(failing_run_ids_json)),
  status TEXT NOT NULL CHECK (status IN ('pending', 'completed', 'failed', 'budget_exhausted')),
  category TEXT CHECK (
    category IS NULL OR
    category IN ('test_failure', 'build_error', 'lint_or_format', 'infra_or_flaky', 'dependency_or_env', 'unknown')
  ),
  summary TEXT,
  evidence_json TEXT CHECK (evidence_json IS NULL OR json_valid(evidence_json)),
  suggested_action TEXT,
  confidence TEXT CHECK (confidence IS NULL OR confidence IN ('high', 'medium', 'low')),
  error_code TEXT,
  model TEXT,
  input_tokens INTEGER CHECK (input_tokens IS NULL OR input_tokens >= 0),
  output_tokens INTEGER CHECK (output_tokens IS NULL OR output_tokens >= 0),
  duration_ms INTEGER CHECK (duration_ms IS NULL OR duration_ms >= 0),
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
  completed_at_ms INTEGER CHECK (completed_at_ms IS NULL OR completed_at_ms >= created_at_ms)
) STRICT;

CREATE INDEX queue_diagnoses_repo_pr_head
  ON queue_diagnoses (repository_id, pr_number, head_sha, created_at_ms DESC);

CREATE INDEX queue_diagnoses_created
  ON queue_diagnoses (created_at_ms DESC);
