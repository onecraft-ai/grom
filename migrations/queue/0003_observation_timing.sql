ALTER TABLE pr_snapshots ADD COLUMN last_seen_at_ms INTEGER
  CHECK (last_seen_at_ms >= observed_at_ms);
UPDATE pr_snapshots SET last_seen_at_ms = observed_at_ms;

ALTER TABLE ci_observations ADD COLUMN last_seen_at_ms INTEGER
  CHECK (last_seen_at_ms >= observed_at_ms);
UPDATE ci_observations SET last_seen_at_ms = observed_at_ms;

CREATE INDEX queue_events_pr_observation ON queue_events (
  repository_id, json_extract(payload_json, '$.prNumber'), seq
) WHERE simulated = 1 AND kind IN ('pr_observed', 'pr_closed');
