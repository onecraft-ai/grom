-- GROM Queue ledger: a separate database file and migration stream from the Review coordinator.
-- States, event kinds, readiness classes, reasons, and entity types are mutable vocabularies owned
-- by src/queue-state-machine.ts; columns holding them are constrained structurally, never by a
-- closed enum. The only IN lists below are boolean flags.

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

-- [table] queue_ownership
CREATE TABLE queue_ownership (
  singleton_id INTEGER PRIMARY KEY CHECK (singleton_id = 1),
  product TEXT NOT NULL CHECK (product = 'grom-queue'),
  owner_token TEXT NOT NULL CHECK (length(owner_token) > 0),
  acquired_at_ms INTEGER NOT NULL CHECK (acquired_at_ms >= 0)
) STRICT;

-- [table] queue_events
CREATE TABLE queue_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE CHECK (length(event_id) > 0),
  repository_id TEXT NOT NULL CHECK (length(repository_id) > 0),
  kind TEXT NOT NULL CHECK (length(kind) BETWEEN 1 AND 64 AND kind NOT GLOB '*[^a-z0-9_]*'),
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  payload_digest TEXT NOT NULL CHECK (
    length(payload_digest) = 71 AND substr(payload_digest, 1, 7) = 'sha256:' AND
    substr(payload_digest, 8) NOT GLOB '*[^0-9a-f]*'
  ),
  observed_at_ms INTEGER NOT NULL CHECK (observed_at_ms >= 0),
  simulated INTEGER NOT NULL CHECK (simulated IN (0, 1))
) STRICT;

CREATE TRIGGER queue_events_append_only_update BEFORE UPDATE ON queue_events
BEGIN
  SELECT RAISE(ABORT, 'queue_events is append-only');
END;

CREATE TRIGGER queue_events_append_only_delete BEFORE DELETE ON queue_events
BEGIN
  SELECT RAISE(ABORT, 'queue_events is append-only');
END;

-- REPLACE bypasses DELETE triggers when recursive_triggers is off. Preserve insert-once
-- behavior for event IDs so the writer can compare the duplicate's observation.
CREATE TRIGGER queue_events_append_only_insert BEFORE INSERT ON queue_events
BEGIN
  SELECT RAISE(ABORT, 'queue_events is append-only')
    WHERE EXISTS (SELECT 1 FROM queue_events WHERE seq = NEW.seq);
  SELECT RAISE(IGNORE)
    WHERE EXISTS (SELECT 1 FROM queue_events WHERE event_id = NEW.event_id);
END;

-- [table] poll_cycles
CREATE TABLE poll_cycles (
  id TEXT PRIMARY KEY CHECK (length(id) > 0),
  repository_id TEXT NOT NULL CHECK (length(repository_id) > 0),
  target_ref TEXT NOT NULL CHECK (length(target_ref) > 0),
  scope TEXT NOT NULL CHECK (length(scope) BETWEEN 1 AND 64 AND scope NOT GLOB '*[^a-z0-9_]*'),
  started_at_ms INTEGER NOT NULL CHECK (started_at_ms >= 0),
  finished_at_ms INTEGER CHECK (finished_at_ms IS NULL OR finished_at_ms >= started_at_ms),
  outcome TEXT NOT NULL CHECK (
    length(outcome) BETWEEN 1 AND 64 AND outcome NOT GLOB '*[^a-z0-9_]*'
  ),
  http_200 INTEGER NOT NULL DEFAULT 0 CHECK (http_200 >= 0),
  http_304 INTEGER NOT NULL DEFAULT 0 CHECK (http_304 >= 0),
  http_err INTEGER NOT NULL DEFAULT 0 CHECK (http_err >= 0),
  partial INTEGER NOT NULL CHECK (partial IN (0, 1)),
  detail_json TEXT CHECK (detail_json IS NULL OR json_valid(detail_json))
) STRICT;

CREATE INDEX poll_cycles_repository_started
  ON poll_cycles (repository_id, started_at_ms);

-- [table] pr_snapshots
CREATE TABLE pr_snapshots (
  id TEXT PRIMARY KEY CHECK (length(id) > 0),
  repository_id TEXT NOT NULL CHECK (length(repository_id) > 0),
  pr_number INTEGER NOT NULL CHECK (pr_number > 0),
  head_sha TEXT NOT NULL CHECK (length(head_sha) = 40 AND head_sha NOT GLOB '*[^0-9a-f]*'),
  base_ref TEXT NOT NULL CHECK (length(base_ref) > 0),
  draft INTEGER NOT NULL CHECK (draft IN (0, 1)),
  -- GitHub-owned value: stored as observed, without a local vocabulary.
  mergeable_state TEXT CHECK (mergeable_state IS NULL OR length(mergeable_state) > 0),
  readiness TEXT NOT NULL CHECK (
    length(readiness) BETWEEN 1 AND 64 AND readiness NOT GLOB '*[^a-z0-9_]*'
  ),
  readiness_reason TEXT CHECK (
    readiness_reason IS NULL OR (
      length(readiness_reason) BETWEEN 1 AND 64 AND readiness_reason NOT GLOB '*[^a-z0-9_]*'
    )
  ),
  merged_at_ms INTEGER CHECK (merged_at_ms IS NULL OR merged_at_ms >= 0),
  merge_commit_sha TEXT CHECK (
    merge_commit_sha IS NULL OR (
      length(merge_commit_sha) = 40 AND merge_commit_sha NOT GLOB '*[^0-9a-f]*'
    )
  ),
  observed_at_ms INTEGER NOT NULL CHECK (observed_at_ms >= 0)
) STRICT;

CREATE INDEX pr_snapshots_repository_pr_observed
  ON pr_snapshots (repository_id, pr_number, observed_at_ms);

-- [table] queue_items
CREATE TABLE queue_items (
  id TEXT PRIMARY KEY CHECK (length(id) > 0),
  repository_id TEXT NOT NULL CHECK (length(repository_id) > 0),
  pr_number INTEGER NOT NULL CHECK (pr_number > 0),
  generation INTEGER NOT NULL CHECK (generation > 0),
  head_sha TEXT NOT NULL CHECK (length(head_sha) = 40 AND head_sha NOT GLOB '*[^0-9a-f]*'),
  base_ref TEXT NOT NULL CHECK (length(base_ref) > 0),
  state TEXT NOT NULL CHECK (length(state) BETWEEN 1 AND 64 AND state NOT GLOB '*[^a-z0-9_]*'),
  lane_key TEXT NOT NULL CHECK (length(lane_key) > 0),
  priority INTEGER NOT NULL DEFAULT 0,
  eligible_at_ms INTEGER CHECK (eligible_at_ms IS NULL OR eligible_at_ms >= 0),
  enqueued_at_ms INTEGER NOT NULL CHECK (enqueued_at_ms >= 0),
  bypass_count INTEGER NOT NULL DEFAULT 0 CHECK (bypass_count >= 0),
  state_version INTEGER NOT NULL DEFAULT 1 CHECK (state_version > 0),
  terminal_reason TEXT CHECK (
    terminal_reason IS NULL OR (
      length(terminal_reason) BETWEEN 1 AND 64 AND terminal_reason NOT GLOB '*[^a-z0-9_]*'
    )
  ),
  terminal_at_ms INTEGER CHECK (terminal_at_ms IS NULL OR terminal_at_ms >= 0),
  simulated INTEGER NOT NULL CHECK (simulated IN (0, 1)),
  CHECK (terminal_reason IS NULL OR terminal_at_ms IS NOT NULL),
  UNIQUE (repository_id, pr_number, generation)
) STRICT;

-- At most one active generation per pull request.
CREATE UNIQUE INDEX queue_items_active_generation
  ON queue_items (repository_id, pr_number) WHERE terminal_at_ms IS NULL;

-- [table] queue_batches
CREATE TABLE queue_batches (
  id TEXT PRIMARY KEY CHECK (length(id) > 0),
  repository_id TEXT NOT NULL CHECK (length(repository_id) > 0),
  target_ref TEXT NOT NULL CHECK (length(target_ref) > 0),
  scenario_id TEXT NOT NULL CHECK (
    length(scenario_id) BETWEEN 1 AND 64 AND scenario_id NOT GLOB '*[^a-z0-9_]*'
  ),
  attempt_kind TEXT NOT NULL CHECK (
    length(attempt_kind) BETWEEN 1 AND 64 AND attempt_kind NOT GLOB '*[^a-z0-9_]*'
  ),
  lane_key TEXT NOT NULL CHECK (length(lane_key) > 0),
  parent_batch_id TEXT REFERENCES queue_batches (id),
  base_sha TEXT NOT NULL CHECK (length(base_sha) = 40 AND base_sha NOT GLOB '*[^0-9a-f]*'),
  tree_sha TEXT CHECK (
    tree_sha IS NULL OR (length(tree_sha) = 40 AND tree_sha NOT GLOB '*[^0-9a-f]*')
  ),
  batch_sha TEXT CHECK (
    batch_sha IS NULL OR (length(batch_sha) = 40 AND batch_sha NOT GLOB '*[^0-9a-f]*')
  ),
  state TEXT NOT NULL CHECK (length(state) BETWEEN 1 AND 64 AND state NOT GLOB '*[^a-z0-9_]*'),
  state_version INTEGER NOT NULL DEFAULT 1 CHECK (state_version > 0),
  member_count INTEGER NOT NULL CHECK (member_count > 0),
  depth INTEGER NOT NULL DEFAULT 0 CHECK (depth >= 0),
  author_date_ms INTEGER NOT NULL CHECK (author_date_ms >= 0),
  ort_duration_ms INTEGER CHECK (ort_duration_ms IS NULL OR ort_duration_ms >= 0),
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
  finished_at_ms INTEGER CHECK (finished_at_ms IS NULL OR finished_at_ms >= created_at_ms),
  failure_reason TEXT CHECK (
    failure_reason IS NULL OR (
      length(failure_reason) BETWEEN 1 AND 64 AND failure_reason NOT GLOB '*[^a-z0-9_]*'
    )
  ),
  simulated INTEGER NOT NULL CHECK (simulated IN (0, 1))
) STRICT;

CREATE INDEX queue_batches_repository_scenario_created
  ON queue_batches (repository_id, scenario_id, created_at_ms);
CREATE INDEX queue_batches_repository_lane_state
  ON queue_batches (repository_id, lane_key, state);

-- [table] queue_batch_members
CREATE TABLE queue_batch_members (
  batch_id TEXT NOT NULL REFERENCES queue_batches (id),
  item_id TEXT NOT NULL REFERENCES queue_items (id),
  position INTEGER NOT NULL CHECK (position >= 0),
  pr_head_sha TEXT NOT NULL CHECK (
    length(pr_head_sha) = 40 AND pr_head_sha NOT GLOB '*[^0-9a-f]*'
  ),
  step_outcome TEXT NOT NULL CHECK (
    length(step_outcome) BETWEEN 1 AND 64 AND step_outcome NOT GLOB '*[^a-z0-9_]*'
  ),
  PRIMARY KEY (batch_id, position),
  UNIQUE (batch_id, item_id)
) STRICT;

CREATE INDEX queue_batch_members_item ON queue_batch_members (item_id);

-- [table] queue_transitions
CREATE TABLE queue_transitions (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  event_seq INTEGER NOT NULL REFERENCES queue_events (seq),
  entity_type TEXT NOT NULL CHECK (
    length(entity_type) BETWEEN 1 AND 64 AND entity_type NOT GLOB '*[^a-z0-9_]*'
  ),
  entity_id TEXT NOT NULL CHECK (length(entity_id) > 0),
  from_state TEXT CHECK (
    from_state IS NULL OR (
      length(from_state) BETWEEN 1 AND 64 AND from_state NOT GLOB '*[^a-z0-9_]*'
    )
  ),
  to_state TEXT NOT NULL CHECK (
    length(to_state) BETWEEN 1 AND 64 AND to_state NOT GLOB '*[^a-z0-9_]*'
  ),
  reason TEXT CHECK (
    reason IS NULL OR (length(reason) BETWEEN 1 AND 64 AND reason NOT GLOB '*[^a-z0-9_]*')
  ),
  at_ms INTEGER NOT NULL CHECK (at_ms >= 0)
) STRICT;

CREATE INDEX queue_transitions_event ON queue_transitions (event_seq);
CREATE INDEX queue_transitions_entity ON queue_transitions (entity_type, entity_id, seq);

CREATE TRIGGER queue_transitions_append_only_update BEFORE UPDATE ON queue_transitions
BEGIN
  SELECT RAISE(ABORT, 'queue_transitions is append-only');
END;

CREATE TRIGGER queue_transitions_append_only_delete BEFORE DELETE ON queue_transitions
BEGIN
  SELECT RAISE(ABORT, 'queue_transitions is append-only');
END;

CREATE TRIGGER queue_transitions_append_only_insert BEFORE INSERT ON queue_transitions
WHEN EXISTS (SELECT 1 FROM queue_transitions WHERE seq = NEW.seq)
BEGIN
  SELECT RAISE(ABORT, 'queue_transitions is append-only');
END;

-- [table] ci_observations
CREATE TABLE ci_observations (
  id TEXT PRIMARY KEY CHECK (length(id) > 0),
  repository_id TEXT NOT NULL CHECK (length(repository_id) > 0),
  sha TEXT NOT NULL CHECK (length(sha) = 40 AND sha NOT GLOB '*[^0-9a-f]*'),
  check_run_id INTEGER CHECK (check_run_id IS NULL OR check_run_id > 0),
  workflow_run_id INTEGER CHECK (workflow_run_id IS NULL OR workflow_run_id > 0),
  run_attempt INTEGER CHECK (run_attempt IS NULL OR run_attempt > 0),
  name TEXT NOT NULL CHECK (length(name) > 0),
  app_id INTEGER CHECK (app_id IS NULL OR app_id > 0),
  -- GitHub-owned values: stored as observed, without a local vocabulary.
  event_name TEXT CHECK (event_name IS NULL OR length(event_name) > 0),
  status TEXT NOT NULL CHECK (length(status) > 0),
  conclusion TEXT CHECK (conclusion IS NULL OR length(conclusion) > 0),
  head_sha TEXT CHECK (
    head_sha IS NULL OR (length(head_sha) = 40 AND head_sha NOT GLOB '*[^0-9a-f]*')
  ),
  merge_sha TEXT CHECK (
    merge_sha IS NULL OR (length(merge_sha) = 40 AND merge_sha NOT GLOB '*[^0-9a-f]*')
  ),
  started_at_ms INTEGER CHECK (started_at_ms IS NULL OR started_at_ms >= 0),
  completed_at_ms INTEGER CHECK (completed_at_ms IS NULL OR completed_at_ms >= 0),
  observed_at_ms INTEGER NOT NULL CHECK (observed_at_ms >= 0)
) STRICT;

CREATE INDEX ci_observations_repository_sha_observed
  ON ci_observations (repository_id, sha, observed_at_ms);
CREATE INDEX ci_observations_repository_workflow_attempt
  ON ci_observations (repository_id, workflow_run_id, run_attempt);
