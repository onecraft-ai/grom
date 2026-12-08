-- Historical digests were calculated from the full parsed body reserialized as JSON.
ALTER TABLE queue_deliveries ADD COLUMN digest_is_raw INTEGER NOT NULL DEFAULT 0
  CHECK (digest_is_raw IN (0, 1));

-- Only command parsing and push wake-ups read payload fields after receipt. The other
-- delivery facts, including PR head history and redelivery identity, live in columns.
UPDATE queue_deliveries
SET payload_json = CASE
  WHEN event_name = 'issue_comment' AND (
    reason_code = 'command_authorized' OR (
      action = 'created' AND coalesce(reason_code, '') NOT IN (
        'not_queue_command', 'not_pull_request', 'unsupported_action'
      )
    )
  ) THEN json_object('comment', json_object(
    'id', CASE WHEN json_type(payload_json, '$.comment.id') IN ('integer', 'real', 'text')
      THEN payload_json -> '$.comment.id' END,
    'body', CASE WHEN json_type(payload_json, '$.comment.body') = 'text'
      THEN payload_json -> '$.comment.body' END,
    'created_at', CASE WHEN json_type(payload_json, '$.comment.created_at') = 'text'
      THEN payload_json -> '$.comment.created_at' END,
    'user', json_object(
      'id', CASE WHEN json_type(payload_json, '$.comment.user.id') IN ('integer', 'real', 'text')
        THEN payload_json -> '$.comment.user.id' END,
      'login', CASE WHEN json_type(payload_json, '$.comment.user.login') = 'text'
        THEN payload_json -> '$.comment.user.login' END,
      'type', CASE WHEN json_type(payload_json, '$.comment.user.type') = 'text'
        THEN payload_json -> '$.comment.user.type' END
    )
  ))
  WHEN event_name = 'push' AND reason_code IS NOT 'branch_deleted'
    AND json_type(payload_json, '$.ref') = 'text'
    THEN json_object('ref', payload_json -> '$.ref')
  ELSE '{}'
END
WHERE payload_json <> '{}';
