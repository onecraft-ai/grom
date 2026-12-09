-- Keep the invocation ledger and its references while moving effort vocabulary to the engine contract.
CREATE TABLE model_invocations_new (
  id TEXT PRIMARY KEY CHECK (length(id) > 0),
  run_id TEXT,
  installation_id TEXT NOT NULL CHECK (length(installation_id) > 0),
  repository_id TEXT NOT NULL CHECK (length(repository_id) > 0),
  workflow TEXT NOT NULL CHECK (length(workflow) > 0),
  state TEXT NOT NULL CHECK (state IN ('reserved', 'completed', 'failed', 'cancelled')),
  quota_visibility TEXT NOT NULL CHECK (
    quota_visibility IN ('readable', 'unreadable', 'not_applicable')
  ),
  usage_status TEXT NOT NULL CHECK (
    usage_status IN ('pending', 'measured', 'unavailable', 'unavailable_after_cancel')
  ),
  usage_json TEXT CHECK (usage_json IS NULL OR json_valid(usage_json)),
  response_digest TEXT CHECK (
    response_digest IS NULL OR (
      length(response_digest) = 71 AND substr(response_digest, 1, 7) = 'sha256:' AND
      substr(response_digest, 8) NOT GLOB '*[^0-9a-f]*'
    )
  ),
  failure_code TEXT,
  terminal_reason TEXT,
  reserved_at_ms INTEGER NOT NULL CHECK (reserved_at_ms >= 0),
  execution_started_at_ms INTEGER CHECK (
    execution_started_at_ms IS NULL OR execution_started_at_ms >= reserved_at_ms
  ),
  cancel_requested_at_ms INTEGER CHECK (
    cancel_requested_at_ms IS NULL OR cancel_requested_at_ms >= reserved_at_ms
  ),
  finished_at_ms INTEGER CHECK (finished_at_ms IS NULL OR finished_at_ms >= reserved_at_ms), assignment_id TEXT, provider TEXT NOT NULL
  CHECK (provider IN ('codex', 'claude')), model TEXT, effort TEXT
  CHECK (effort IS NULL OR length(effort) > 0), invocation_role TEXT NOT NULL DEFAULT 'primary'
  CHECK (invocation_role IN ('primary', 'fallback')), primary_invocation_id TEXT, fallback_reason TEXT, usage_version INTEGER NOT NULL DEFAULT 1
  CHECK (usage_version IN (1, 2)), prompt_chars INTEGER CHECK (prompt_chars >= 0), stable_prefix_chars INTEGER
  CHECK (stable_prefix_chars >= 0), ttft_ms INTEGER CHECK (ttft_ms >= 0), provider_duration_ms INTEGER
  CHECK (provider_duration_ms >= 0), wall_duration_ms INTEGER CHECK (wall_duration_ms >= 0), attempt_id TEXT, output_contract_version TEXT, tool_trace_digest TEXT
  CHECK (
    tool_trace_digest IS NULL OR (
      length(tool_trace_digest) = 71 AND
      substr(tool_trace_digest, 1, 7) = 'sha256:' AND
      substr(tool_trace_digest, 8) NOT GLOB '*[^0-9a-f]*'
    )
  ), tool_trace_json TEXT
  CHECK (
    tool_trace_json IS NULL OR (
      json_valid(tool_trace_json) AND json_type(tool_trace_json) = 'array'
    )
  ), evidence_observations_json TEXT
  CHECK (
    evidence_observations_json IS NULL OR (
      json_valid(evidence_observations_json) AND
      json_type(evidence_observations_json) = 'array'
    )
  ), analysis_condition TEXT
  CHECK (analysis_condition IS NULL OR analysis_condition IN ('complete', 'budget_exhausted')), accepted_output_json TEXT
  CHECK (accepted_output_json IS NULL OR json_valid(accepted_output_json)),
  CHECK (
    (state = 'reserved' AND usage_status = 'pending' AND finished_at_ms IS NULL AND
      usage_json IS NULL AND response_digest IS NULL) OR
    (state = 'completed' AND usage_status = 'measured' AND finished_at_ms IS NOT NULL AND
      usage_json IS NOT NULL AND response_digest IS NOT NULL) OR
    (state IN ('failed', 'cancelled') AND usage_status <> 'pending' AND
      finished_at_ms IS NOT NULL AND response_digest IS NULL)
  ),
  CHECK (usage_status = 'measured' OR usage_json IS NULL)
) STRICT;

INSERT INTO model_invocations_new (
  id,
  run_id,
  installation_id,
  repository_id,
  workflow,
  state,
  quota_visibility,
  usage_status,
  usage_json,
  response_digest,
  failure_code,
  terminal_reason,
  reserved_at_ms,
  execution_started_at_ms,
  cancel_requested_at_ms,
  finished_at_ms,
  assignment_id,
  provider,
  model,
  effort,
  invocation_role,
  primary_invocation_id,
  fallback_reason,
  usage_version,
  prompt_chars,
  stable_prefix_chars,
  ttft_ms,
  provider_duration_ms,
  wall_duration_ms,
  attempt_id,
  output_contract_version,
  tool_trace_digest,
  tool_trace_json,
  evidence_observations_json,
  analysis_condition,
  accepted_output_json
)
SELECT
  id,
  run_id,
  installation_id,
  repository_id,
  workflow,
  state,
  quota_visibility,
  usage_status,
  usage_json,
  response_digest,
  failure_code,
  terminal_reason,
  reserved_at_ms,
  execution_started_at_ms,
  cancel_requested_at_ms,
  finished_at_ms,
  assignment_id,
  provider,
  model,
  effort,
  invocation_role,
  primary_invocation_id,
  fallback_reason,
  usage_version,
  prompt_chars,
  stable_prefix_chars,
  ttft_ms,
  provider_duration_ms,
  wall_duration_ms,
  attempt_id,
  output_contract_version,
  tool_trace_digest,
  tool_trace_json,
  evidence_observations_json,
  analysis_condition,
  accepted_output_json
FROM model_invocations;
DROP TABLE model_invocations;
ALTER TABLE model_invocations_new RENAME TO model_invocations;

CREATE INDEX model_invocations_rolling_scope
ON model_invocations (installation_id, repository_id, reserved_at_ms);

CREATE INDEX model_invocations_rolling_instance
ON model_invocations (reserved_at_ms);

CREATE INDEX model_invocations_provider_scope
ON model_invocations (provider, installation_id, repository_id, reserved_at_ms);

CREATE INDEX model_invocations_provider_instance
ON model_invocations (provider, reserved_at_ms);

CREATE INDEX model_invocations_attempt
ON model_invocations (attempt_id);

CREATE UNIQUE INDEX model_invocations_run_identity
ON model_invocations (run_id, id);
