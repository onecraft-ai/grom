CREATE TABLE queue_deliveries (
  id TEXT PRIMARY KEY CHECK (length(id) > 0),
  github_delivery_id TEXT NOT NULL UNIQUE CHECK (length(github_delivery_id) > 0),
  installation_id TEXT NOT NULL CHECK (length(installation_id) > 0),
  repository_id TEXT NOT NULL CHECK (length(repository_id) > 0),
  event_name TEXT NOT NULL CHECK (length(event_name) BETWEEN 1 AND 64 AND event_name NOT GLOB '*[^a-z0-9_]*'),
  action TEXT CHECK (action IS NULL OR (length(action) BETWEEN 1 AND 64 AND action NOT GLOB '*[^a-z0-9_]*')),
  subject_number INTEGER CHECK (subject_number IS NULL OR subject_number > 0),
  head_sha TEXT CHECK (head_sha IS NULL OR (length(head_sha) = 40 AND head_sha NOT GLOB '*[^0-9a-f]*')),
  payload_digest TEXT NOT NULL CHECK (length(payload_digest) = 71 AND substr(payload_digest, 1, 7) = 'sha256:' AND substr(payload_digest, 8) NOT GLOB '*[^0-9a-f]*'),
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  disposition TEXT NOT NULL CHECK (length(disposition) BETWEEN 1 AND 64 AND disposition NOT GLOB '*[^a-z0-9_]*'),
  reason_code TEXT CHECK (reason_code IS NULL OR (length(reason_code) BETWEEN 1 AND 64 AND reason_code NOT GLOB '*[^a-z0-9_]*')),
  received_at_ms INTEGER NOT NULL CHECK (received_at_ms >= 0),
  processed_at_ms INTEGER CHECK (processed_at_ms IS NULL OR processed_at_ms >= received_at_ms)
) STRICT;

CREATE INDEX queue_deliveries_repository_disposition_received
  ON queue_deliveries (repository_id, disposition, received_at_ms);

CREATE INDEX queue_deliveries_disposition_received
  ON queue_deliveries (disposition, received_at_ms);
