-- A single row per pull request preserves evidence for exact-head command binding. The
-- previous different head disqualifies commands predating a push away and back.
CREATE TABLE queue_listed_heads (
  repository_id TEXT NOT NULL CHECK (length(repository_id) > 0),
  pr_number INTEGER NOT NULL CHECK (pr_number > 0),
  head_sha TEXT NOT NULL CHECK (length(head_sha) = 40 AND head_sha NOT GLOB '*[^0-9a-f]*'),
  first_seen_at_ms INTEGER NOT NULL CHECK (first_seen_at_ms >= 0),
  last_seen_at_ms INTEGER NOT NULL CHECK (last_seen_at_ms >= first_seen_at_ms),
  previous_head_sha TEXT CHECK (
    length(previous_head_sha) = 40 AND previous_head_sha NOT GLOB '*[^0-9a-f]*'
  ),
  previous_seen_at_ms INTEGER CHECK (previous_seen_at_ms BETWEEN 0 AND first_seen_at_ms),
  CHECK ((previous_head_sha IS NULL) = (previous_seen_at_ms IS NULL)),
  PRIMARY KEY (repository_id, pr_number)
) STRICT;

CREATE TABLE queue_tracked_checks (
  repository_id TEXT NOT NULL CHECK (length(repository_id) > 0),
  target_ref TEXT NOT NULL CHECK (length(target_ref) > 0),
  pr_number INTEGER NOT NULL CHECK (pr_number > 0),
  PRIMARY KEY (repository_id, target_ref, pr_number)
) STRICT;

-- Queue item state alone cannot distinguish a waiting opt-in from an unrelated open PR.
-- An opt-out observation did not prove the check was withdrawn. Recheck each open head
-- with prior participation once, including waiting, evicted and opted-out heads.
WITH latest AS (
  SELECT MAX(seq) AS seq
  FROM queue_events
  WHERE simulated = 1 AND kind IN ('pr_observed', 'pr_closed')
  GROUP BY repository_id, json_extract(payload_json, '$.prNumber')
)
INSERT INTO queue_tracked_checks (repository_id, target_ref, pr_number)
SELECT e.repository_id, json_extract(e.payload_json, '$.baseRef'), json_extract(e.payload_json, '$.prNumber')
FROM latest JOIN queue_events AS e USING (seq)
WHERE e.kind = 'pr_observed'
  AND EXISTS (
    SELECT 1 FROM queue_events AS prior
    WHERE prior.simulated = 1 AND prior.kind IN ('pr_observed', 'pr_closed')
      AND prior.repository_id = e.repository_id
      AND json_extract(prior.payload_json, '$.prNumber') = json_extract(e.payload_json, '$.prNumber')
      AND json_extract(prior.payload_json, '$.headSha') = json_extract(e.payload_json, '$.headSha')
      AND json_extract(prior.payload_json, '$.readinessReason') IS NOT 'not_opted_in'
  )
  AND (SELECT terminal_at_ms IS NULL OR state IN ('evicted', 'withdrawn')
       FROM queue_items
       WHERE repository_id = e.repository_id AND pr_number = json_extract(e.payload_json, '$.prNumber')
       ORDER BY generation DESC LIMIT 1);
