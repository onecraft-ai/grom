-- An asynchronous GitHub mutation (the atomic stack merge) answers with a request identifier
-- that later reads resolve. It is stored once, outside the immutable intent columns.
ALTER TABLE queue_outbox ADD COLUMN receipt_ref TEXT
  CHECK (receipt_ref IS NULL OR (
    length(receipt_ref) BETWEEN 1 AND 128 AND receipt_ref NOT GLOB '*[^A-Za-z0-9-]*'
  ));

-- The target tip a landed stack merge was built on, when it can be proved. It differs from
-- expected_old_sha when the target moved between verification and GitHub's execution.
ALTER TABLE queue_outbox ADD COLUMN landed_base_sha TEXT
  CHECK (landed_base_sha IS NULL OR (
    length(landed_base_sha) = 40 AND landed_base_sha NOT GLOB '*[^0-9a-f]*'
  ));

CREATE TRIGGER queue_outbox_receipt_once
BEFORE UPDATE OF receipt_ref ON queue_outbox
WHEN OLD.receipt_ref IS NOT NULL AND NEW.receipt_ref IS NOT OLD.receipt_ref
BEGIN
  SELECT RAISE(ABORT, 'queue_outbox receipts are recorded once');
END;
