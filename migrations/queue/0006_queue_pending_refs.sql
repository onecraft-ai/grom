-- A testing event precedes the push. Keep its cleanup obligation until GitHub confirms deletion.
CREATE TABLE queue_pending_refs (
  batch_id TEXT PRIMARY KEY NOT NULL REFERENCES queue_batches (id)
) STRICT;

-- Older ledgers did not persist successful deletions. Check their published candidates once.
INSERT INTO queue_pending_refs (batch_id)
SELECT DISTINCT b.id
FROM queue_events AS e
JOIN queue_batches AS b ON b.id = json_extract(e.payload_json, '$.batchId')
WHERE e.kind = 'batch_testing_started' AND e.simulated = 0 AND b.batch_sha IS NOT NULL;
