CREATE TABLE queue_outbox (
  id TEXT PRIMARY KEY CHECK (length(id) > 0),
  repository_id TEXT NOT NULL CHECK (length(repository_id) > 0),
  batch_id TEXT NOT NULL CHECK (length(batch_id) > 0),
  kind TEXT NOT NULL CHECK (length(kind) BETWEEN 1 AND 64 AND kind NOT GLOB '*[^a-z0-9_]*'),
  target_ref TEXT NOT NULL CHECK (length(target_ref) > 11 AND substr(target_ref, 1, 11) = 'refs/heads/'),
  expected_old_sha TEXT NOT NULL CHECK (length(expected_old_sha) = 40 AND expected_old_sha NOT GLOB '*[^0-9a-f]*'),
  new_sha TEXT NOT NULL CHECK (length(new_sha) = 40 AND new_sha NOT GLOB '*[^0-9a-f]*' AND new_sha <> expected_old_sha),
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  payload_digest TEXT NOT NULL CHECK (length(payload_digest) = 71 AND substr(payload_digest, 1, 7) = 'sha256:' AND substr(payload_digest, 8) NOT GLOB '*[^0-9a-f]*'),
  status TEXT NOT NULL CHECK (length(status) BETWEEN 1 AND 64 AND status NOT GLOB '*[^a-z0-9_]*'),
  observed_sha TEXT CHECK (observed_sha IS NULL OR (length(observed_sha) = 40 AND observed_sha NOT GLOB '*[^0-9a-f]*')),
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
  updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= created_at_ms),
  resolved_at_ms INTEGER CHECK (resolved_at_ms IS NULL OR resolved_at_ms = updated_at_ms),
  UNIQUE (repository_id, batch_id, kind)
) STRICT;

-- One unresolved mutation per target branch: a new landing waits until the previous intent is
-- reconciled against live GitHub state.
CREATE UNIQUE INDEX queue_outbox_unresolved_target
  ON queue_outbox (repository_id, target_ref) WHERE resolved_at_ms IS NULL;

CREATE INDEX queue_outbox_repository_created
  ON queue_outbox (repository_id, created_at_ms);

-- REPLACE conflict resolution deletes rows without firing delete triggers, so a conflicting
-- insert must abort instead of silently overwriting a recorded intent.
CREATE TRIGGER queue_outbox_no_replace BEFORE INSERT ON queue_outbox
WHEN EXISTS (
  SELECT 1 FROM queue_outbox
  WHERE id = NEW.id
    OR (repository_id = NEW.repository_id AND batch_id = NEW.batch_id AND kind = NEW.kind)
    OR (
      NEW.resolved_at_ms IS NULL AND resolved_at_ms IS NULL
      AND repository_id = NEW.repository_id AND target_ref = NEW.target_ref
    )
)
BEGIN
  SELECT RAISE(ABORT, 'queue_outbox rows are never replaced');
END;

CREATE TRIGGER queue_outbox_intent_immutable
BEFORE UPDATE OF id, repository_id, batch_id, kind, target_ref, expected_old_sha, new_sha,
  payload_json, payload_digest, created_at_ms ON queue_outbox
BEGIN
  SELECT RAISE(ABORT, 'queue_outbox intents are immutable');
END;

CREATE TRIGGER queue_outbox_resolution_final
BEFORE UPDATE ON queue_outbox WHEN OLD.resolved_at_ms IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'queue_outbox resolutions are final');
END;

CREATE TRIGGER queue_outbox_append_only
BEFORE DELETE ON queue_outbox
BEGIN
  SELECT RAISE(ABORT, 'queue_outbox is append-only');
END;
