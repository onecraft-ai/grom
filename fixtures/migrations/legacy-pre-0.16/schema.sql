-- Sanitized legacy pre-0.16.0 schema fixture with correction_pass and issue_implementation.
-- GROM canonical SQLite durability schema.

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

-- [table] coordinator_ownership
CREATE TABLE coordinator_ownership (
  singleton_id INTEGER PRIMARY KEY CHECK (singleton_id = 1),
  owner_token TEXT NOT NULL CHECK (length(owner_token) > 0),
  acquired_at_ms INTEGER NOT NULL CHECK (acquired_at_ms >= 0)
) STRICT;

-- [table] deliveries
CREATE TABLE deliveries (
  id TEXT PRIMARY KEY CHECK (length(id) > 0),
  github_delivery_id TEXT NOT NULL CHECK (length(github_delivery_id) > 0),
  installation_id TEXT NOT NULL CHECK (length(installation_id) > 0),
  repository_id TEXT NOT NULL CHECK (length(repository_id) > 0),
  event_name TEXT NOT NULL CHECK (length(event_name) > 0),
  action TEXT,
  subject_type TEXT NOT NULL CHECK (subject_type IN ('issue', 'pull_request')),
  subject_number INTEGER NOT NULL CHECK (subject_number > 0),
  actor_id TEXT,
  actor_login TEXT,
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  payload_digest TEXT NOT NULL CHECK (
    length(payload_digest) = 71 AND substr(payload_digest, 1, 7) = 'sha256:' AND
    substr(payload_digest, 8) NOT GLOB '*[^0-9a-f]*'
  ),
  admission_state TEXT NOT NULL DEFAULT 'decided' CHECK (
    admission_state IN ('pending', 'decided')
  ),
  disposition TEXT CHECK (
    disposition IS NULL OR disposition IN ('duplicate', 'ignored', 'coalesced', 'admitted')
  ),
  reason_code TEXT,
  policy_hash TEXT CHECK (
    policy_hash IS NULL OR (
      length(policy_hash) = 71 AND substr(policy_hash, 1, 7) = 'sha256:' AND
      substr(policy_hash, 8) NOT GLOB '*[^0-9a-f]*'
    )
  ),
  debounce_key TEXT,
  duplicate_of_delivery_id TEXT,
  surviving_run_id TEXT,
  received_at_ms INTEGER NOT NULL CHECK (received_at_ms >= 0),
  UNIQUE (id, installation_id, repository_id),
  UNIQUE (id, installation_id, repository_id, disposition),
  UNIQUE (
    id,
    installation_id,
    repository_id,
    disposition,
    subject_type,
    subject_number
  ),
  FOREIGN KEY (
    duplicate_of_delivery_id,
    installation_id,
    repository_id
  ) REFERENCES deliveries (id, installation_id, repository_id) ON DELETE RESTRICT,
  FOREIGN KEY (
    surviving_run_id,
    installation_id,
    repository_id,
    subject_type,
    subject_number
  ) REFERENCES runs (
    id,
    installation_id,
    repository_id,
    subject_type,
    subject_number
  ) ON DELETE RESTRICT,
  CHECK (
    (admission_state = 'pending' AND disposition IS NULL AND reason_code IS NULL AND
      duplicate_of_delivery_id IS NULL AND surviving_run_id IS NULL) OR
    (admission_state = 'decided' AND disposition IS NOT NULL)
  ),
  CHECK (
    (disposition = 'duplicate' AND duplicate_of_delivery_id IS NOT NULL) OR
    (disposition IS NULL OR disposition <> 'duplicate') AND duplicate_of_delivery_id IS NULL
  ),
  CHECK (duplicate_of_delivery_id IS NULL OR duplicate_of_delivery_id <> id),
  CHECK (disposition <> 'coalesced' OR surviving_run_id IS NOT NULL),
  CHECK (disposition <> 'ignored' OR reason_code IS NOT NULL),
  CHECK (
    disposition IS NULL OR
    (disposition = 'duplicate' AND reason_code IS NULL AND
      duplicate_of_delivery_id IS NOT NULL AND surviving_run_id IS NULL) OR
    (disposition = 'ignored' AND reason_code IS NOT NULL AND
      duplicate_of_delivery_id IS NULL AND surviving_run_id IS NULL) OR
    (disposition = 'coalesced' AND reason_code IS NULL AND
      duplicate_of_delivery_id IS NULL AND surviving_run_id IS NOT NULL) OR
    (disposition = 'admitted' AND reason_code IS NULL AND
      duplicate_of_delivery_id IS NULL AND surviving_run_id IS NULL)
  )
) STRICT;

-- [table] runs
CREATE TABLE runs (
  id TEXT PRIMARY KEY CHECK (length(id) > 0),
  delivery_id TEXT NOT NULL UNIQUE CHECK (length(delivery_id) > 0),
  delivery_disposition TEXT NOT NULL DEFAULT 'admitted' CHECK (
    delivery_disposition = 'admitted'
  ),
  workflow TEXT NOT NULL CHECK (workflow IN ('pull_request_review', 'issue_triage')),
  installation_id TEXT NOT NULL CHECK (length(installation_id) > 0),
  repository_id TEXT NOT NULL CHECK (length(repository_id) > 0),
  subject_type TEXT NOT NULL CHECK (subject_type IN ('issue', 'pull_request')),
  subject_number INTEGER NOT NULL CHECK (subject_number > 0),
  state TEXT NOT NULL CHECK (
    state IN (
      'queued',
      'preparing',
      'running',
      'validating',
      'publishing',
      'completed',
      'superseded',
      'degraded',
      'failed',
      'cancelled'
    )
  ),
  state_version INTEGER NOT NULL DEFAULT 0 CHECK (state_version >= 0),
  max_attempts INTEGER NOT NULL DEFAULT 1 CHECK (max_attempts > 0),
  max_retry_backoff_ms INTEGER NOT NULL DEFAULT 0 CHECK (max_retry_backoff_ms >= 0),
  base_sha TEXT NOT NULL CHECK (
    length(base_sha) IN (40, 64) AND base_sha NOT GLOB '*[^0-9a-f]*'
  ),
  head_sha TEXT CHECK (
    head_sha IS NULL OR (
      length(head_sha) IN (40, 64) AND head_sha NOT GLOB '*[^0-9a-f]*'
    )
  ),
  merge_base_sha TEXT CHECK (
    merge_base_sha IS NULL OR (
      length(merge_base_sha) IN (40, 64) AND merge_base_sha NOT GLOB '*[^0-9a-f]*'
    )
  ),
  policy_hash TEXT NOT NULL CHECK (
    length(policy_hash) = 71 AND substr(policy_hash, 1, 7) = 'sha256:' AND
    substr(policy_hash, 8) NOT GLOB '*[^0-9a-f]*'
  ),
  configuration_hash TEXT NOT NULL CHECK (
    length(configuration_hash) = 71 AND substr(configuration_hash, 1, 7) = 'sha256:' AND
    substr(configuration_hash, 8) NOT GLOB '*[^0-9a-f]*'
  ),
  idempotency_key TEXT NOT NULL UNIQUE CHECK (length(idempotency_key) > 0),
  reason_code TEXT,
  retry_after_ms INTEGER CHECK (retry_after_ms IS NULL OR retry_after_ms >= 0),
  available_at_ms INTEGER NOT NULL CHECK (available_at_ms >= 0),
  lease_owner TEXT,
  lease_expires_at_ms INTEGER CHECK (
    lease_expires_at_ms IS NULL OR lease_expires_at_ms >= 0
  ),
  budgets_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(budgets_json)),
  usage_json TEXT CHECK (usage_json IS NULL OR json_valid(usage_json)),
  context_manifest_digest TEXT CHECK (
    context_manifest_digest IS NULL OR (
      length(context_manifest_digest) = 71 AND
      substr(context_manifest_digest, 1, 7) = 'sha256:' AND
      substr(context_manifest_digest, 8) NOT GLOB '*[^0-9a-f]*'
    )
  ),
  result_digest TEXT CHECK (
    result_digest IS NULL OR (
      length(result_digest) = 71 AND substr(result_digest, 1, 7) = 'sha256:' AND
      substr(result_digest, 8) NOT GLOB '*[^0-9a-f]*'
    )
  ),
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
  updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= created_at_ms),
  completed_at_ms INTEGER CHECK (
    completed_at_ms IS NULL OR completed_at_ms >= created_at_ms
  ), effective_output_language TEXT
CHECK (effective_output_language IS NULL OR effective_output_language IN ('en', 'ru')), target_revision_digest TEXT CHECK (
  target_revision_digest IS NULL OR (
    length(target_revision_digest) = 71 AND
    substr(target_revision_digest, 1, 7) = 'sha256:' AND
    substr(target_revision_digest, 8) NOT GLOB '*[^0-9a-f]*'
  )
), project_key TEXT
  CHECK (project_key IS NULL OR project_key GLOB '[a-z]*'), project_organization TEXT, project_control_repository_id TEXT, project_source_sha TEXT CHECK (
  project_source_sha IS NULL OR (
    length(project_source_sha) = 40 AND project_source_sha NOT GLOB '*[^0-9a-f]*'
  )
), project_schema_digest TEXT CHECK (
  project_schema_digest IS NULL OR (
    length(project_schema_digest) = 71 AND substr(project_schema_digest, 1, 7) = 'sha256:' AND
    substr(project_schema_digest, 8) NOT GLOB '*[^0-9a-f]*'
  )
), project_manifest_digest TEXT CHECK (
  project_manifest_digest IS NULL OR (
    length(project_manifest_digest) = 71 AND substr(project_manifest_digest, 1, 7) = 'sha256:' AND
    substr(project_manifest_digest, 8) NOT GLOB '*[^0-9a-f]*'
  )
), project_resolution_digest TEXT CHECK (
  project_resolution_digest IS NULL OR (
    length(project_resolution_digest) = 71 AND substr(project_resolution_digest, 1, 7) = 'sha256:' AND
    substr(project_resolution_digest, 8) NOT GLOB '*[^0-9a-f]*'
  )
), project_ownership_reason TEXT CHECK (
  project_ownership_reason IS NULL OR project_ownership_reason IN (
    'explicit', 'membership', 'default', 'candidate', 'linked_issue'
  )
), verdict TEXT CHECK (
  verdict IS NULL OR verdict IN (
    'CLEAN',
    'NO_BLOCKERS',
    'CHANGES_REQUIRED',
    'CHANGES_SUGGESTED',
    'HUMAN_REVIEW_REQUIRED',
    'INSUFFICIENT_EVIDENCE'
  )
), duplicate_evidence_json TEXT
CHECK (
  duplicate_evidence_json IS NULL OR
  (json_valid(duplicate_evidence_json) AND json_type(duplicate_evidence_json) = 'array')
), duplicate_evidence_retrieved_at_ms INTEGER
CHECK (duplicate_evidence_retrieved_at_ms IS NULL OR duplicate_evidence_retrieved_at_ms >= 0), fallback_provider TEXT
CHECK (fallback_provider IS NULL OR fallback_provider IN ('codex', 'claude')), fallback_claimed_at_ms INTEGER
CHECK (fallback_claimed_at_ms IS NULL OR fallback_claimed_at_ms >= 0),
  UNIQUE (id, installation_id, repository_id),
  UNIQUE (id, installation_id, repository_id, subject_type, subject_number),
  UNIQUE (id, installation_id, repository_id, subject_number, head_sha, policy_hash),
  FOREIGN KEY (
    delivery_id,
    installation_id,
    repository_id,
    delivery_disposition,
    subject_type,
    subject_number
  ) REFERENCES deliveries (
    id,
    installation_id,
    repository_id,
    disposition,
    subject_type,
    subject_number
  ) ON DELETE RESTRICT,
  CHECK (
    (workflow = 'pull_request_review' AND subject_type = 'pull_request' AND
      head_sha IS NOT NULL AND merge_base_sha IS NOT NULL) OR
    (workflow = 'issue_triage' AND subject_type = 'issue' AND
      head_sha IS NULL AND merge_base_sha IS NULL)
  ),
  CHECK (
    (lease_owner IS NULL AND lease_expires_at_ms IS NULL) OR
    (lease_owner IS NOT NULL AND lease_expires_at_ms IS NOT NULL)
  ),
  CHECK (
    (state IN ('completed', 'superseded', 'degraded', 'failed', 'cancelled') AND
      completed_at_ms IS NOT NULL) OR
    (state NOT IN ('completed', 'superseded', 'degraded', 'failed', 'cancelled') AND
      completed_at_ms IS NULL)
  )
) STRICT;

-- [table] run_transition_events
CREATE TABLE run_transition_events (
  id TEXT PRIMARY KEY CHECK (length(id) > 0),
  run_id TEXT NOT NULL REFERENCES runs (id) ON DELETE RESTRICT,
  sequence INTEGER NOT NULL CHECK (sequence > 0),
  event_kind TEXT NOT NULL CHECK (event_kind IN ('transition', 'retry')),
  from_state TEXT NOT NULL CHECK (
    from_state IN ('queued', 'preparing', 'running', 'validating', 'publishing',
      'completed', 'superseded', 'degraded', 'failed', 'cancelled')
  ),
  to_state TEXT NOT NULL CHECK (
    to_state IN ('queued', 'preparing', 'running', 'validating', 'publishing',
      'completed', 'superseded', 'degraded', 'failed', 'cancelled')
  ),
  reason_code TEXT,
  attempt_id TEXT,
  observed_base_sha TEXT NOT NULL CHECK (
    length(observed_base_sha) IN (40, 64) AND observed_base_sha NOT GLOB '*[^0-9a-f]*'
  ),
  observed_head_sha TEXT CHECK (
    observed_head_sha IS NULL OR (
      length(observed_head_sha) IN (40, 64) AND observed_head_sha NOT GLOB '*[^0-9a-f]*'
    )
  ),
  observed_merge_base_sha TEXT CHECK (
    observed_merge_base_sha IS NULL OR (
      length(observed_merge_base_sha) IN (40, 64) AND
      observed_merge_base_sha NOT GLOB '*[^0-9a-f]*'
    )
  ),
  observed_policy_hash TEXT NOT NULL CHECK (
    length(observed_policy_hash) = 71 AND substr(observed_policy_hash, 1, 7) = 'sha256:' AND
    substr(observed_policy_hash, 8) NOT GLOB '*[^0-9a-f]*'
  ),
  target_eligible INTEGER NOT NULL CHECK (target_eligible IN (0, 1)),
  occurred_at_ms INTEGER NOT NULL CHECK (occurred_at_ms >= 0), observation_available INTEGER NOT NULL DEFAULT 1
CHECK (observation_available IN (0, 1)),
  UNIQUE (run_id, sequence),
  UNIQUE (run_id, id),
  FOREIGN KEY (run_id, attempt_id) REFERENCES attempts (run_id, id) ON DELETE RESTRICT,
  CHECK (
    (event_kind = 'transition' AND from_state <> to_state) OR
    (event_kind = 'retry' AND from_state = 'running' AND to_state = 'running')
  )
) STRICT;

-- [table] attempts
CREATE TABLE attempts (
  id TEXT PRIMARY KEY CHECK (length(id) > 0),
  run_id TEXT NOT NULL CHECK (length(run_id) > 0),
  installation_id TEXT NOT NULL CHECK (length(installation_id) > 0),
  repository_id TEXT NOT NULL CHECK (length(repository_id) > 0),
  attempt_number INTEGER NOT NULL CHECK (attempt_number > 0),
  role TEXT NOT NULL DEFAULT 'primary' CHECK (role IN ('primary', 'secondary', 'fallback')),
  state TEXT NOT NULL CHECK (
    state IN ('queued', 'running', 'completed', 'retryable_failed', 'failed', 'cancelled')
  ),
  quota_visibility TEXT CHECK (
    quota_visibility IS NULL OR quota_visibility IN ('readable', 'unreadable', 'not_applicable')
  ),
  failure_class TEXT,
  reason_code TEXT,
  retry_after_ms INTEGER CHECK (retry_after_ms IS NULL OR retry_after_ms >= 0),
  usage_json TEXT CHECK (usage_json IS NULL OR json_valid(usage_json)),
  result_digest TEXT CHECK (
    result_digest IS NULL OR (
      length(result_digest) = 71 AND substr(result_digest, 1, 7) = 'sha256:' AND
      substr(result_digest, 8) NOT GLOB '*[^0-9a-f]*'
    )
  ),
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
  started_at_ms INTEGER CHECK (started_at_ms IS NULL OR started_at_ms >= created_at_ms),
  finished_at_ms INTEGER CHECK (finished_at_ms IS NULL OR finished_at_ms >= created_at_ms), operator_diagnostic TEXT CHECK (
  operator_diagnostic IS NULL OR (
    length(operator_diagnostic) <= 256 AND
    operator_diagnostic NOT GLOB '*[^ A-Za-z0-9_=.:;/,()-]*'
  )
), provider_retry_after_ms INTEGER CHECK (
  provider_retry_after_ms IS NULL OR provider_retry_after_ms >= 0
), engine_failure_code TEXT CHECK (
  engine_failure_code IS NULL OR engine_failure_code IN (
    'cancelled', 'timeout', 'budget_exhausted', 'rate_limited', 'transient_capacity',
    'provider_unavailable', 'invalid_output', 'process_failed', 'unsupported_contract',
    'coordinator_error', 'storage_error', 'provider_transport_error', 'publication_error'
  )
),
  UNIQUE (run_id, attempt_number),
  UNIQUE (run_id, id),
  FOREIGN KEY (
    run_id,
    installation_id,
    repository_id
  ) REFERENCES runs (id, installation_id, repository_id) ON DELETE RESTRICT,
  CHECK (
    (state = 'queued' AND started_at_ms IS NULL AND finished_at_ms IS NULL AND
      result_digest IS NULL) OR
    (state = 'running' AND started_at_ms IS NOT NULL AND finished_at_ms IS NULL AND
      result_digest IS NULL) OR
    (state = 'completed' AND started_at_ms IS NOT NULL AND finished_at_ms IS NOT NULL AND
      result_digest IS NOT NULL) OR
    (state IN ('retryable_failed', 'failed') AND started_at_ms IS NOT NULL AND
      finished_at_ms IS NOT NULL AND result_digest IS NULL) OR
    (state = 'cancelled' AND finished_at_ms IS NOT NULL AND result_digest IS NULL)
  )
) STRICT;

-- [table] finding_inline_artifacts
CREATE TABLE finding_inline_artifacts (
  finding_id TEXT NOT NULL CHECK (length(finding_id) > 0),
  installation_id TEXT NOT NULL CHECK (length(installation_id) > 0),
  repository_id TEXT NOT NULL CHECK (length(repository_id) > 0),
  subject_number INTEGER NOT NULL CHECK (subject_number > 0),
  head_sha TEXT NOT NULL CHECK (
    length(head_sha) = 40 AND head_sha NOT GLOB '*[^0-9a-f]*'
  ),
  review_id TEXT NOT NULL CHECK (length(review_id) > 0),
  comment_id TEXT NOT NULL CHECK (length(comment_id) > 0),
  state TEXT NOT NULL CHECK (state IN ('active', 'superseded')),
  updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0),
  PRIMARY KEY (finding_id, head_sha),
  UNIQUE (installation_id, repository_id, comment_id)
) STRICT;

-- [table] admission_batches
CREATE TABLE admission_batches (
  id TEXT PRIMARY KEY CHECK (length(id) > 0),
  installation_id TEXT NOT NULL CHECK (length(installation_id) > 0),
  repository_id TEXT NOT NULL CHECK (length(repository_id) > 0),
  workflow TEXT NOT NULL CHECK (workflow IN ('pull_request_review', 'issue_triage')),
  subject_type TEXT NOT NULL CHECK (subject_type IN ('pull_request', 'issue')),
  subject_number INTEGER NOT NULL CHECK (subject_number > 0),
  state TEXT NOT NULL CHECK (state IN ('open', 'admitted', 'terminal')),
  first_receipt_at_ms INTEGER NOT NULL CHECK (first_receipt_at_ms >= 0),
  latest_receipt_at_ms INTEGER NOT NULL CHECK (latest_receipt_at_ms >= first_receipt_at_ms),
  quiet_deadline_at_ms INTEGER NOT NULL CHECK (quiet_deadline_at_ms >= first_receipt_at_ms),
  hard_deadline_at_ms INTEGER NOT NULL CHECK (hard_deadline_at_ms >= first_receipt_at_ms),
  selected_delivery_id TEXT REFERENCES deliveries (id) ON DELETE RESTRICT,
  selected_trigger_kind TEXT CHECK (
    selected_trigger_kind IS NULL OR selected_trigger_kind IN ('automatic', 'manual')
  ),
  admitted_run_id TEXT REFERENCES runs (id) ON DELETE RESTRICT,
  terminal_reason TEXT,
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
  updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= created_at_ms),
  CHECK (quiet_deadline_at_ms <= hard_deadline_at_ms),
  CHECK (
    (state = 'open' AND admitted_run_id IS NULL AND terminal_reason IS NULL) OR
    (state = 'admitted' AND admitted_run_id IS NOT NULL AND terminal_reason IS NULL) OR
    (state = 'terminal' AND terminal_reason IS NOT NULL)
  )
) STRICT;

-- [table] admission_batch_deliveries
CREATE TABLE admission_batch_deliveries (
  batch_id TEXT NOT NULL REFERENCES admission_batches (id) ON DELETE RESTRICT,
  delivery_id TEXT NOT NULL UNIQUE REFERENCES deliveries (id) ON DELETE RESTRICT,
  relation TEXT NOT NULL CHECK (
    relation IN ('automatic', 'manual', 'selected', 'coalesced', 'manual_joined')
  ),
  linked_run_id TEXT REFERENCES runs (id) ON DELETE RESTRICT,
  linked_at_ms INTEGER NOT NULL CHECK (linked_at_ms >= 0),
  PRIMARY KEY (batch_id, delivery_id)
) STRICT;

-- [table] admission_events
CREATE TABLE admission_events (
  id TEXT PRIMARY KEY CHECK (length(id) > 0),
  sequence INTEGER NOT NULL CHECK (sequence > 0),
  batch_id TEXT REFERENCES admission_batches (id) ON DELETE RESTRICT,
  delivery_id TEXT REFERENCES deliveries (id) ON DELETE RESTRICT,
  run_id TEXT REFERENCES runs (id) ON DELETE RESTRICT,
  installation_id TEXT NOT NULL CHECK (length(installation_id) > 0),
  repository_id TEXT NOT NULL CHECK (length(repository_id) > 0),
  workflow TEXT NOT NULL CHECK (workflow IN ('pull_request_review', 'issue_triage')),
  subject_type TEXT NOT NULL CHECK (subject_type IN ('pull_request', 'issue')),
  subject_number INTEGER NOT NULL CHECK (subject_number > 0),
  event TEXT NOT NULL CHECK (length(event) > 0),
  action TEXT NOT NULL CHECK (length(action) > 0),
  phase TEXT CHECK (phase IS NULL OR length(phase) > 0),
  reason_code TEXT CHECK (reason_code IS NULL OR length(reason_code) > 0),
  duration_ms INTEGER CHECK (duration_ms IS NULL OR duration_ms >= 0),
  item_count INTEGER CHECK (item_count IS NULL OR item_count >= 0),
  occurred_at_ms INTEGER NOT NULL CHECK (occurred_at_ms >= 0),
  UNIQUE (batch_id, sequence)
) STRICT;

-- [table] run_status_comment_events
CREATE TABLE run_status_comment_events (
  sequence INTEGER PRIMARY KEY,
  installation_id TEXT NOT NULL CHECK (length(installation_id) > 0),
  repository_id TEXT NOT NULL CHECK (length(repository_id) > 0),
  subject_type TEXT NOT NULL CHECK (subject_type IN ('pull_request', 'issue')),
  subject_number INTEGER NOT NULL CHECK (subject_number > 0),
  run_id TEXT NOT NULL CHECK (length(run_id) > 0),
  event TEXT NOT NULL CHECK (event IN ('planned', 'active', 'resolved', 'publish_failed')),
  reason_code TEXT NOT NULL CHECK (length(reason_code) > 0),
  mutation_attempts INTEGER NOT NULL CHECK (mutation_attempts >= 0),
  occurred_at_ms INTEGER NOT NULL CHECK (occurred_at_ms >= 0)
) STRICT;

-- [table] command_routes
CREATE TABLE command_routes (
  id TEXT PRIMARY KEY CHECK (length(id) > 0),
  delivery_id TEXT NOT NULL UNIQUE REFERENCES deliveries (id) ON DELETE RESTRICT,
  installation_id TEXT NOT NULL CHECK (length(installation_id) > 0),
  repository_id TEXT NOT NULL CHECK (length(repository_id) > 0),
  subject_type TEXT NOT NULL CHECK (subject_type IN ('issue', 'pull_request')),
  subject_number INTEGER NOT NULL CHECK (subject_number > 0),
  comment_id TEXT NOT NULL CHECK (length(comment_id) > 0),
  actor_id TEXT NOT NULL CHECK (length(actor_id) > 0),
  actor_login TEXT NOT NULL CHECK (length(actor_login) > 0),
  raw_command_digest TEXT NOT NULL CHECK (
    length(raw_command_digest) = 71 AND substr(raw_command_digest, 1, 7) = 'sha256:' AND
    substr(raw_command_digest, 8) NOT GLOB '*[^0-9a-f]*'
  ),
  route TEXT NOT NULL CHECK (route IN ('review', 'triage', 'spec_approve', 'unsupported', 'unrecognized')),
  authorization TEXT NOT NULL DEFAULT 'pending' CHECK (
    authorization IN ('pending', 'allowed', 'denied', 'not_applicable')
  ),
  permission TEXT,
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
  authorized_at_ms INTEGER CHECK (authorized_at_ms IS NULL OR authorized_at_ms >= created_at_ms),
  CHECK (
    (authorization = 'pending' AND permission IS NULL AND authorized_at_ms IS NULL) OR
    (authorization <> 'pending' AND authorized_at_ms IS NOT NULL)
  )
) STRICT;

-- [table] issue_specifications
CREATE TABLE issue_specifications (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 128),
  run_id TEXT REFERENCES runs (id) ON DELETE RESTRICT,
  installation_id TEXT NOT NULL CHECK (length(installation_id) > 0),
  repository_id TEXT NOT NULL CHECK (length(repository_id) > 0),
  issue_number INTEGER NOT NULL CHECK (issue_number > 0),
  revision INTEGER NOT NULL CHECK (revision > 0),
  specification_digest TEXT NOT NULL CHECK (length(specification_digest) = 71),
  issue_digest TEXT NOT NULL CHECK (length(issue_digest) = 71),
  base_sha TEXT NOT NULL CHECK (length(base_sha) = 40 AND base_sha NOT GLOB '*[^0-9a-f]*'),
  instruction_manifest_digest TEXT NOT NULL CHECK (length(instruction_manifest_digest) = 71),
  configuration_hash TEXT NOT NULL CHECK (length(configuration_hash) = 71),
  policy_hash TEXT NOT NULL CHECK (length(policy_hash) = 71),
  readiness TEXT NOT NULL CHECK (readiness IN ('AUTOMATION_READY', 'ASSIGNMENT_READY', 'DECISION_REQUIRED')),
  state TEXT NOT NULL CHECK (state IN ('current', 'approved', 'superseded', 'stale', 'rejected')),
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
  superseded_at_ms INTEGER,
  UNIQUE (installation_id, repository_id, issue_number, revision),
  UNIQUE (installation_id, repository_id, issue_number, specification_digest)
) STRICT;

-- [table] model_invocations
CREATE TABLE model_invocations (
  id TEXT PRIMARY KEY CHECK (length(id) > 0),
  run_id TEXT,
  installation_id TEXT NOT NULL CHECK (length(installation_id) > 0),
  repository_id TEXT NOT NULL CHECK (length(repository_id) > 0),
  workflow TEXT NOT NULL CHECK (workflow IN (
    'pull_request_review', 'issue_triage', 'issue_triage_preflight', 'issue_specification',
    'issue_implementation'
  )),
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
  CHECK (effort IS NULL OR effort IN ('medium', 'high', 'xhigh')), invocation_role TEXT NOT NULL DEFAULT 'primary'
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
ALTER TABLE model_invocations ADD COLUMN correction_pass TEXT CHECK (correction_pass IS NULL OR correction_pass = 'reference_repair');

-- [table] quota_observations
CREATE TABLE quota_observations (
  id TEXT PRIMARY KEY CHECK (length(id) > 0),
  invocation_id TEXT NOT NULL CHECK (length(invocation_id) > 0),
  run_id TEXT NOT NULL CHECK (length(run_id) > 0),
  installation_id TEXT NOT NULL CHECK (length(installation_id) > 0),
  repository_id TEXT NOT NULL CHECK (length(repository_id) > 0),
  workflow TEXT NOT NULL CHECK (workflow IN (
    'pull_request_review', 'issue_triage', 'issue_triage_preflight', 'issue_specification'
  )),
  visibility TEXT NOT NULL CHECK (visibility IN ('readable', 'unreadable', 'not_applicable')),
  used_percent INTEGER CHECK (used_percent BETWEEN 0 AND 100),
  resets_at_ms INTEGER CHECK (resets_at_ms >= 0),
  limit_reached INTEGER CHECK (limit_reached IN (0, 1)),
  reason_code TEXT CHECK (reason_code IS NULL OR length(reason_code) BETWEEN 1 AND 64),
  observed_at_ms INTEGER NOT NULL CHECK (observed_at_ms >= 0)
, provider TEXT NOT NULL
  CHECK (provider IN ('codex', 'claude')), phase TEXT NOT NULL DEFAULT 'before'
  CHECK (phase IN ('before', 'after'))) STRICT;

-- [table] engine_provider_assignments
CREATE TABLE engine_provider_assignments (
  id TEXT PRIMARY KEY CHECK (length(id) = 71 AND substr(id, 1, 7) = 'sha256:'),
  installation_id TEXT NOT NULL CHECK (length(installation_id) > 0),
  repository_id TEXT NOT NULL CHECK (length(repository_id) > 0),
  workflow TEXT NOT NULL CHECK (workflow IN (
    'pull_request_review', 'issue_triage', 'issue_triage_preflight', 'issue_specification'
  )),
  subject_type TEXT NOT NULL CHECK (subject_type IN ('issue', 'pull_request')),
  subject_number INTEGER NOT NULL CHECK (subject_number > 0),
  routing_mode TEXT NOT NULL CHECK (routing_mode IN ('fixed', 'weighted')),
  provider TEXT NOT NULL CHECK (provider IN ('codex', 'claude')),
  codex_weight INTEGER CHECK (codex_weight IS NULL OR codex_weight >= 0),
  claude_weight INTEGER CHECK (claude_weight IS NULL OR claude_weight >= 0),
  configuration_hash TEXT NOT NULL CHECK (
    length(configuration_hash) = 71 AND substr(configuration_hash, 1, 7) = 'sha256:'
  ),
  assigned_at_ms INTEGER NOT NULL CHECK (assigned_at_ms >= 0),
  UNIQUE (installation_id, repository_id, workflow, subject_type, subject_number)
) STRICT;

-- [table] evidence
CREATE TABLE evidence (
  id TEXT PRIMARY KEY CHECK (length(id) > 0),
  run_id TEXT NOT NULL REFERENCES runs (id) ON DELETE RESTRICT,
  local_id TEXT NOT NULL CHECK (length(local_id) > 0),
  provenance_class TEXT NOT NULL CHECK (
    provenance_class IN (
      'repository_observation',
      'reproduced_test',
      'local_experiment',
      'ci_result',
      'official_documentation',
      'dependency_source',
      'security_advisory',
      'independent_engine',
      'authorized_human',
      'inference'
    )
  ),
  verification_status TEXT NOT NULL CHECK (
    verification_status IN ('candidate', 'verified', 'unverified', 'rejected')
  ),
  claim TEXT NOT NULL CHECK (length(claim) > 0),
  source TEXT NOT NULL CHECK (length(source) > 0),
  source_version TEXT,
  retrieved_at_ms INTEGER CHECK (retrieved_at_ms IS NULL OR retrieved_at_ms >= 0),
  exit_status INTEGER CHECK (exit_status IS NULL OR exit_status >= 0),
  content_digest TEXT NOT NULL CHECK (
    length(content_digest) = 71 AND substr(content_digest, 1, 7) = 'sha256:' AND
    substr(content_digest, 8) NOT GLOB '*[^0-9a-f]*'
  ),
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
  UNIQUE (run_id, local_id),
  UNIQUE (run_id, id)
) STRICT;

-- [table] findings
CREATE TABLE findings (
  id TEXT PRIMARY KEY CHECK (length(id) > 0),
  run_id TEXT NOT NULL REFERENCES runs (id) ON DELETE RESTRICT,
  local_id TEXT NOT NULL CHECK (length(local_id) > 0),
  finding_id TEXT,
  normalized_fingerprint TEXT CHECK (
    normalized_fingerprint IS NULL OR (
      length(normalized_fingerprint) = 71 AND
      substr(normalized_fingerprint, 1, 7) = 'sha256:' AND
      substr(normalized_fingerprint, 8) NOT GLOB '*[^0-9a-f]*'
    )
  ),
  severity TEXT NOT NULL CHECK (severity IN ('low', 'medium', 'high', 'critical')),
  category TEXT NOT NULL CHECK (
    category IN (
      'correctness', 'security', 'reliability', 'performance', 'maintainability',
      'testing', 'documentation', 'policy'
    )
  ),
  title TEXT NOT NULL CHECK (length(title) > 0),
  body TEXT NOT NULL CHECK (length(body) > 0),
  suggestion TEXT,
  location_type TEXT NOT NULL CHECK (
    location_type IN ('diff', 'file', 'pull_request', 'repository')
  ),
  location_json TEXT NOT NULL CHECK (json_valid(location_json)),
  confidence REAL NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
  evidence_status TEXT NOT NULL CHECK (
    evidence_status IN ('candidate', 'structurally_valid', 'verified', 'unverified', 'rejected')
  ),
  lifecycle_status TEXT NOT NULL CHECK (
    lifecycle_status IN ('open', 'resolved', 'dismissed', 'superseded')
  ),
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
  updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= created_at_ms), actionability TEXT CHECK (
  actionability IS NULL OR actionability IN ('informational', 'suggested', 'required')
),
  UNIQUE (run_id, local_id),
  UNIQUE (run_id, id)
) STRICT;

-- [table] finding_evidence
CREATE TABLE finding_evidence (
  run_id TEXT NOT NULL,
  finding_id TEXT NOT NULL,
  evidence_id TEXT NOT NULL,
  PRIMARY KEY (run_id, finding_id, evidence_id),
  FOREIGN KEY (run_id, finding_id) REFERENCES findings (run_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (run_id, evidence_id) REFERENCES evidence (run_id, id) ON DELETE RESTRICT
) STRICT;

-- [table] finding_structural_issues
CREATE TABLE finding_structural_issues (
  run_id TEXT NOT NULL,
  finding_id TEXT NOT NULL,
  code TEXT NOT NULL CHECK (
    code IN ('diff_anchor_invalid', 'evidence_ref_invalid', 'file_location_invalid')
  ),
  path TEXT NOT NULL CHECK (length(path) > 0),
  PRIMARY KEY (run_id, finding_id, code),
  FOREIGN KEY (run_id, finding_id) REFERENCES findings (run_id, id) ON DELETE RESTRICT
) STRICT;

-- [table] issue_analysis_results
CREATE TABLE issue_analysis_results (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 128),
  delivery_id TEXT NOT NULL UNIQUE REFERENCES deliveries (id) ON DELETE RESTRICT,
  run_id TEXT NOT NULL CHECK (length(run_id) > 0),
  installation_id TEXT NOT NULL CHECK (length(installation_id) > 0),
  repository_id TEXT NOT NULL CHECK (length(repository_id) > 0),
  issue_number INTEGER NOT NULL CHECK (issue_number > 0),
  base_sha TEXT NOT NULL CHECK (
    length(base_sha) = 40 AND base_sha NOT GLOB '*[^0-9a-f]*'
  ),
  target_revision_digest TEXT CHECK (
    target_revision_digest IS NULL OR
    (length(target_revision_digest) = 71 AND substr(target_revision_digest, 1, 7) = 'sha256:')
  ),
  policy_hash TEXT CHECK (
    policy_hash IS NULL OR
    (length(policy_hash) = 71 AND substr(policy_hash, 1, 7) = 'sha256:')
  ),
  configuration_hash TEXT CHECK (
    configuration_hash IS NULL OR
    (length(configuration_hash) = 71 AND substr(configuration_hash, 1, 7) = 'sha256:')
  ),
  disposition TEXT NOT NULL CHECK (disposition IN (
    'ready_for_specification', 'needs_clarification', 'needs_human',
    'needs_decomposition', 'duplicate', 'no_action'
  )),
  specification_required INTEGER NOT NULL CHECK (specification_required IN (0, 1)),
  project_size_result_json TEXT CHECK (
    project_size_result_json IS NULL OR json_valid(project_size_result_json)
  ),
  payload_json TEXT NOT NULL CHECK (
    json_valid(payload_json) AND
    json_extract(payload_json, '$.schema_version') = 'issue-analysis.v1' AND
    json_extract(payload_json, '$.disposition') = disposition
  ),
  body TEXT NOT NULL CHECK (length(body) > 0),
  body_digest TEXT NOT NULL CHECK (
    length(body_digest) = 71 AND substr(body_digest, 1, 7) = 'sha256:'
  ),
  response_digest TEXT CHECK (
    response_digest IS NULL OR
    (length(response_digest) = 71 AND substr(response_digest, 1, 7) = 'sha256:')
  ),
  invocation_id TEXT CHECK (invocation_id IS NULL OR length(invocation_id) > 0),
  weighted_tokens INTEGER NOT NULL CHECK (weighted_tokens >= 0),
  tool_calls INTEGER CHECK (tool_calls IS NULL OR tool_calls >= 0),
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0), duplicate_evidence_json TEXT
CHECK (
  duplicate_evidence_json IS NULL OR
  (json_valid(duplicate_evidence_json) AND json_type(duplicate_evidence_json) = 'array')
), duplicate_evidence_retrieved_at_ms INTEGER
CHECK (duplicate_evidence_retrieved_at_ms IS NULL OR duplicate_evidence_retrieved_at_ms >= 0),
  CHECK (specification_required = 0 OR disposition = 'ready_for_specification')
) STRICT;

-- [table] review_analysis_records
CREATE TABLE "review_analysis_records" (
  invocation_id TEXT PRIMARY KEY REFERENCES model_invocations (id) ON DELETE RESTRICT,
  run_id TEXT NOT NULL CHECK (length(run_id) > 0),
  context_manifest_json TEXT NOT NULL CHECK (
    json_valid(context_manifest_json) AND json_type(context_manifest_json) = 'object'
  ),
  context_manifest_digest TEXT NOT NULL CHECK (
    length(context_manifest_digest) = 71 AND
    substr(context_manifest_digest, 1, 7) = 'sha256:' AND
    substr(context_manifest_digest, 8) NOT GLOB '*[^0-9a-f]*'
  ),
  inventory_json TEXT NOT NULL CHECK (
    json_valid(inventory_json) AND json_type(inventory_json) = 'array'
  ),
  inventory_digest TEXT NOT NULL CHECK (
    length(inventory_digest) = 71 AND
    substr(inventory_digest, 1, 7) = 'sha256:' AND
    substr(inventory_digest, 8) NOT GLOB '*[^0-9a-f]*'
  ),
  changed_count INTEGER NOT NULL CHECK (
    changed_count >= 0 AND changed_count = json_array_length(inventory_json)
  ),
  diff_digest TEXT NOT NULL CHECK (
    length(diff_digest) = 71 AND substr(diff_digest, 1, 7) = 'sha256:' AND
    substr(diff_digest, 8) NOT GLOB '*[^0-9a-f]*'
  ),
  request_prompt_digest TEXT NOT NULL CHECK (
    length(request_prompt_digest) = 71 AND
    substr(request_prompt_digest, 1, 7) = 'sha256:' AND
    substr(request_prompt_digest, 8) NOT GLOB '*[^0-9a-f]*'
  ),
  provider_prompt_digest TEXT CHECK (
    provider_prompt_digest IS NULL OR (
      length(provider_prompt_digest) = 71 AND
      substr(provider_prompt_digest, 1, 7) = 'sha256:' AND
      substr(provider_prompt_digest, 8) NOT GLOB '*[^0-9a-f]*'
    )
  ),
  tool_trace_digest TEXT CHECK (
    tool_trace_digest IS NULL OR (
      length(tool_trace_digest) = 71 AND substr(tool_trace_digest, 1, 7) = 'sha256:' AND
      substr(tool_trace_digest, 8) NOT GLOB '*[^0-9a-f]*'
    )
  ),
  analysis_status TEXT NOT NULL CHECK (
    analysis_status IN ('running', 'complete', 'incomplete', 'failed')
  ),
  analysis_reason TEXT,
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
  finished_at_ms INTEGER CHECK (finished_at_ms IS NULL OR finished_at_ms >= created_at_ms),
  CHECK (
    (analysis_status = 'running' AND analysis_reason IS NULL AND finished_at_ms IS NULL AND
      provider_prompt_digest IS NULL AND tool_trace_digest IS NULL) OR
    (analysis_status = 'complete' AND analysis_reason IS NULL AND finished_at_ms IS NOT NULL AND
      provider_prompt_digest IS NOT NULL AND tool_trace_digest IS NOT NULL) OR
    (analysis_status = 'incomplete' AND length(analysis_reason) > 0 AND
      finished_at_ms IS NOT NULL) OR
    (analysis_status = 'failed' AND length(analysis_reason) > 0 AND finished_at_ms IS NOT NULL)
  )
) STRICT;

-- [table] model_invocation_tool_events
CREATE TABLE "model_invocation_tool_events" (
  invocation_id TEXT NOT NULL REFERENCES model_invocations (id) ON DELETE RESTRICT,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  run_id TEXT NOT NULL CHECK (length(run_id) > 0),
  head_sha TEXT NOT NULL CHECK (
    length(head_sha) IN (40, 64) AND head_sha NOT GLOB '*[^0-9a-f]*'
  ),
  call_id TEXT NOT NULL CHECK (length(call_id) > 0),
  tool TEXT NOT NULL CHECK (
    length(tool) > 0 AND length(tool) <= 64 AND
    tool GLOB '[a-z]*' AND tool NOT GLOB '*[^a-z0-9_]*'
  ),
  arguments_digest TEXT NOT NULL CHECK (
    length(arguments_digest) = 71 AND substr(arguments_digest, 1, 7) = 'sha256:' AND
    substr(arguments_digest, 8) NOT GLOB '*[^0-9a-f]*'
  ),
  visible_arguments_json TEXT CHECK (
    visible_arguments_json IS NULL OR (
      json_valid(visible_arguments_json) AND json_type(visible_arguments_json) = 'object'
    )
  ),
  response_digest TEXT NOT NULL CHECK (
    length(response_digest) = 71 AND substr(response_digest, 1, 7) = 'sha256:' AND
    substr(response_digest, 8) NOT GLOB '*[^0-9a-f]*'
  ),
  success INTEGER NOT NULL CHECK (success IN (0, 1)),
  failure_code TEXT CHECK (failure_code IS NULL OR failure_code = 'tool_failed'),
  observation_json TEXT CHECK (observation_json IS NULL OR json_valid(observation_json)),
  observation_digest TEXT CHECK (
    observation_digest IS NULL OR (
      length(observation_digest) = 71 AND
      substr(observation_digest, 1, 7) = 'sha256:' AND
      substr(observation_digest, 8) NOT GLOB '*[^0-9a-f]*'
    )
  ),
  started_at_ms INTEGER NOT NULL CHECK (started_at_ms >= 0),
  finished_at_ms INTEGER NOT NULL CHECK (finished_at_ms >= started_at_ms),
  PRIMARY KEY (invocation_id, ordinal),
  UNIQUE (invocation_id, call_id),
  CHECK ((success = 1 AND failure_code IS NULL) OR (success = 0 AND failure_code IS NOT NULL)),
  CHECK ((observation_json IS NULL) = (observation_digest IS NULL))
) STRICT;

-- [table] review_validation_failures
CREATE TABLE review_validation_failures (
  run_id TEXT PRIMARY KEY REFERENCES runs (id) ON DELETE RESTRICT,
  stage TEXT NOT NULL CHECK (length(stage) BETWEEN 1 AND 64),
  issues_json TEXT NOT NULL CHECK (
    json_valid(issues_json) AND json_type(issues_json) = 'array' AND
    json_array_length(issues_json) >= 1
  ),
  recorded_at_ms INTEGER NOT NULL CHECK (recorded_at_ms >= 0)
) STRICT;

-- [table] review_discussions
CREATE TABLE review_discussions (
  run_id TEXT PRIMARY KEY REFERENCES runs(id),
  source_run_id TEXT REFERENCES runs(id),
  discussion_digest TEXT NOT NULL CHECK (
    length(discussion_digest) = 71 AND substr(discussion_digest, 1, 7) = 'sha256:' AND
    substr(discussion_digest, 8) NOT GLOB '*[^0-9a-f]*'
  ),
  discussion_json TEXT NOT NULL CHECK (
    json_valid(discussion_json) AND json_type(discussion_json) = 'array'
  ),
  UNIQUE (source_run_id, discussion_digest)
) STRICT;

-- [table] review_snapshots
CREATE TABLE review_snapshots (
  run_id TEXT PRIMARY KEY REFERENCES runs(id),
  snapshot_json TEXT NOT NULL CHECK (
    json_valid(snapshot_json) AND json_type(snapshot_json) = 'object' AND
    json_type(snapshot_json, '$.review') IS 'object' AND
    json_type(snapshot_json, '$.observations') IS 'array'
  ),
  snapshot_digest TEXT NOT NULL CHECK (
    length(snapshot_digest) = 71 AND substr(snapshot_digest, 1, 7) = 'sha256:' AND
    substr(snapshot_digest, 8) NOT GLOB '*[^0-9a-f]*'
  )
) STRICT;

-- [table] run_status_comments
CREATE TABLE "run_status_comments" (
  installation_id TEXT NOT NULL CHECK (length(installation_id) > 0),
  repository_id TEXT NOT NULL CHECK (length(repository_id) > 0),
  subject_type TEXT NOT NULL CHECK (subject_type IN ('pull_request', 'issue')),
  subject_number INTEGER NOT NULL CHECK (subject_number > 0),
  status_key TEXT NOT NULL CHECK (
    status_key = 'subject' OR (substr(status_key, 1, 8) = 'command:' AND length(status_key) > 8)
  ),
  kind TEXT NOT NULL DEFAULT 'run_status_comment' CHECK (kind = 'run_status_comment'),
  -- 'resolved' is retained for schema compatibility with historical status rows.
  state TEXT NOT NULL CHECK (state IN ('planned', 'active', 'resolved', 'publish_failed')),
  run_id TEXT NOT NULL CHECK (length(run_id) > 0),
  failure_reason TEXT NOT NULL CHECK (length(failure_reason) > 0),
  outcome TEXT NOT NULL DEFAULT 'failed' CHECK (
    outcome IN ('completed', 'reused', 'rejected', 'cancelled', 'superseded', 'failed')
  ),
  usage_status TEXT NOT NULL CHECK (
    usage_status IN ('not_started', 'measured', 'unavailable', 'unavailable_after_cancel')
  ),
  body TEXT,
  body_digest TEXT NOT NULL CHECK (
    length(body_digest) = 71 AND substr(body_digest, 1, 7) = 'sha256:' AND
    substr(body_digest, 8) NOT GLOB '*[^0-9a-f]*'
  ),
  github_comment_id TEXT,
  mutation_attempts INTEGER NOT NULL DEFAULT 0 CHECK (mutation_attempts >= 0),
  last_error_code TEXT,
  retry_at_ms INTEGER CHECK (retry_at_ms IS NULL OR retry_at_ms >= 0),
  lease_owner TEXT CHECK (lease_owner IS NULL OR length(lease_owner) > 0),
  lease_token TEXT CHECK (lease_token IS NULL OR length(lease_token) > 0),
  lease_expires_at_ms INTEGER CHECK (lease_expires_at_ms IS NULL OR lease_expires_at_ms >= 0),
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
  updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= created_at_ms),
  PRIMARY KEY (installation_id, repository_id, subject_type, subject_number, status_key),
  CHECK (state <> 'active' OR github_comment_id IS NOT NULL)
) STRICT;

-- [table] review_pass_rejections
CREATE TABLE review_pass_rejections (
  id TEXT PRIMARY KEY CHECK (length(id) > 0),
  run_id TEXT NOT NULL REFERENCES runs (id) ON DELETE RESTRICT,
  attempt_id TEXT NOT NULL CHECK (length(attempt_id) > 0),
  pass_number INTEGER NOT NULL CHECK (pass_number > 0),
  reason_code TEXT NOT NULL CHECK (length(reason_code) BETWEEN 1 AND 128),
  detail_json TEXT NOT NULL CHECK (
    json_valid(detail_json) AND json_type(detail_json) = 'object'
  ),
  recorded_at_ms INTEGER NOT NULL CHECK (recorded_at_ms >= 0)
) STRICT;

-- [table] policy_citation_quarantines
CREATE TABLE policy_citation_quarantines (
  run_id TEXT NOT NULL,
  finding_id TEXT NOT NULL,
  reason_code TEXT NOT NULL CHECK (length(reason_code) BETWEEN 1 AND 64),
  recorded_at_ms INTEGER NOT NULL CHECK (recorded_at_ms >= 0),
  PRIMARY KEY (run_id, finding_id),
  FOREIGN KEY (run_id, finding_id) REFERENCES findings (run_id, id) ON DELETE RESTRICT
) STRICT;

-- [table] policy_citation_quarantine_evidence
CREATE TABLE policy_citation_quarantine_evidence (
  run_id TEXT NOT NULL,
  finding_id TEXT NOT NULL,
  evidence_index INTEGER NOT NULL CHECK (evidence_index >= 0),
  source TEXT NOT NULL CHECK (length(source) > 0),
  content_digest TEXT NOT NULL CHECK (length(content_digest) > 0),
  -- NULL when secret scanning matched a credential in claim; other evidence metadata is retained.
  claim TEXT,
  digest_known INTEGER NOT NULL CHECK (digest_known IN (0, 1)),
  path_matched INTEGER NOT NULL CHECK (path_matched IN (0, 1)),
  PRIMARY KEY (run_id, finding_id, evidence_index),
  FOREIGN KEY (run_id, finding_id) REFERENCES policy_citation_quarantines (run_id, finding_id)
    ON DELETE RESTRICT
) STRICT;

-- [table] publications
CREATE TABLE "publications" (
  id TEXT PRIMARY KEY CHECK (length(id) > 0),
  run_id TEXT NOT NULL CHECK (length(run_id) > 0),
  installation_id TEXT NOT NULL CHECK (length(installation_id) > 0),
  repository_id TEXT NOT NULL CHECK (length(repository_id) > 0),
  subject_number INTEGER NOT NULL CHECK (subject_number > 0),
  head_sha TEXT NOT NULL CHECK (
    length(head_sha) IN (40, 64) AND head_sha NOT GLOB '*[^0-9a-f]*'
  ),
  policy_hash TEXT NOT NULL CHECK (
    length(policy_hash) = 71 AND substr(policy_hash, 1, 7) = 'sha256:' AND
    substr(policy_hash, 8) NOT GLOB '*[^0-9a-f]*'
  ),
  kind TEXT NOT NULL CHECK (kind IN ('review', 'check_run', 'issue_comment')),
  state TEXT NOT NULL CHECK (state IN ('planned', 'active', 'superseded', 'dismissed', 'failed')),
  github_artifact_id TEXT,
  review_event TEXT CHECK (
    review_event IS NULL OR review_event IN ('COMMENT', 'APPROVE', 'REQUEST_CHANGES')
  ),
  check_conclusion TEXT CHECK (
    check_conclusion IS NULL OR check_conclusion IN ('success', 'neutral', 'failure', 'action_required')
  ),
  idempotency_key TEXT NOT NULL UNIQUE CHECK (length(idempotency_key) > 0),
  predecessor_publication_id TEXT REFERENCES "publications" (id) ON DELETE RESTRICT,
  payload_digest TEXT NOT NULL CHECK (
    length(payload_digest) = 71 AND substr(payload_digest, 1, 7) = 'sha256:' AND
    substr(payload_digest, 8) NOT GLOB '*[^0-9a-f]*'
  ),
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
  updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= created_at_ms),
  UNIQUE (id, installation_id, repository_id),
  UNIQUE (id, installation_id, repository_id, subject_number, head_sha, kind),
  UNIQUE (id, run_id, installation_id, repository_id),
  UNIQUE (id, run_id, installation_id, repository_id, subject_number, head_sha, policy_hash),
  FOREIGN KEY (run_id, installation_id, repository_id)
    REFERENCES runs (id, installation_id, repository_id) ON DELETE RESTRICT,
  CHECK (state <> 'active' OR github_artifact_id IS NOT NULL)
) STRICT;

-- [table] publication_outbox
CREATE TABLE "publication_outbox" (
  id TEXT PRIMARY KEY CHECK (length(id) > 0),
  run_id TEXT NOT NULL CHECK (length(run_id) > 0),
  publication_id TEXT NOT NULL CHECK (length(publication_id) > 0),
  installation_id TEXT NOT NULL CHECK (length(installation_id) > 0),
  repository_id TEXT NOT NULL CHECK (length(repository_id) > 0),
  subject_number INTEGER NOT NULL CHECK (subject_number > 0),
  head_sha TEXT NOT NULL CHECK (
    length(head_sha) IN (40, 64) AND head_sha NOT GLOB '*[^0-9a-f]*'
  ),
  policy_hash TEXT NOT NULL CHECK (
    length(policy_hash) = 71 AND substr(policy_hash, 1, 7) = 'sha256:' AND
    substr(policy_hash, 8) NOT GLOB '*[^0-9a-f]*'
  ),
  operation TEXT NOT NULL CHECK (operation IN ('create', 'update')),
  state TEXT NOT NULL CHECK (
    state IN ('pending', 'leased', 'delivered', 'retryable_failed', 'terminal_failed')
  ),
  idempotency_key TEXT NOT NULL UNIQUE CHECK (length(idempotency_key) > 0),
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  payload_digest TEXT NOT NULL CHECK (
    length(payload_digest) = 71 AND substr(payload_digest, 1, 7) = 'sha256:' AND
    substr(payload_digest, 8) NOT GLOB '*[^0-9a-f]*'
  ),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  authority_failure_count INTEGER NOT NULL DEFAULT 0 CHECK (authority_failure_count >= 0),
  available_at_ms INTEGER NOT NULL CHECK (available_at_ms >= 0),
  lease_owner TEXT,
  lease_token TEXT,
  lease_expires_at_ms INTEGER CHECK (lease_expires_at_ms IS NULL OR lease_expires_at_ms >= 0),
  last_error TEXT,
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
  updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= created_at_ms),
  delivered_at_ms INTEGER CHECK (delivered_at_ms IS NULL OR delivered_at_ms >= created_at_ms),
  FOREIGN KEY (run_id, installation_id, repository_id)
    REFERENCES runs (id, installation_id, repository_id) ON DELETE RESTRICT,
  FOREIGN KEY (
    publication_id, run_id, installation_id, repository_id, subject_number, head_sha, policy_hash
  ) REFERENCES "publications" (
    id, run_id, installation_id, repository_id, subject_number, head_sha, policy_hash
  ) ON DELETE RESTRICT,
  CHECK (
    (lease_owner IS NULL AND lease_expires_at_ms IS NULL) OR
    (lease_owner IS NOT NULL AND lease_expires_at_ms IS NOT NULL)
  ),
  CHECK (
    (state = 'delivered' AND delivered_at_ms IS NOT NULL) OR
    (state <> 'delivered' AND delivered_at_ms IS NULL)
  )
) STRICT;

-- [index] deliveries_one_original_github_delivery
CREATE UNIQUE INDEX deliveries_one_original_github_delivery
ON deliveries (github_delivery_id)
WHERE disposition IS NULL OR disposition <> 'duplicate';

-- [index] deliveries_subject_received
CREATE INDEX deliveries_subject_received
ON deliveries (
  installation_id,
  repository_id,
  subject_type,
  subject_number,
  received_at_ms
);

-- [index] deliveries_surviving_run
CREATE INDEX deliveries_surviving_run
ON deliveries (surviving_run_id)
WHERE surviving_run_id IS NOT NULL;

-- [index] runs_scheduler
CREATE INDEX runs_scheduler
ON runs (state, available_at_ms);

-- [index] runs_lease_expiry
CREATE INDEX runs_lease_expiry
ON runs (lease_expires_at_ms)
WHERE lease_expires_at_ms IS NOT NULL;

-- [index] runs_target
CREATE INDEX runs_target
ON runs (installation_id, repository_id, subject_type, subject_number, head_sha);

-- [index] attempts_one_active_per_run
CREATE UNIQUE INDEX attempts_one_active_per_run
ON attempts (run_id)
WHERE state IN ('queued', 'running');

-- [index] runs_one_active_per_subject
CREATE UNIQUE INDEX runs_one_active_per_subject
ON runs (installation_id, repository_id, subject_type, subject_number)
WHERE state IN ('queued', 'preparing', 'running', 'validating', 'publishing');

-- [index] admission_batches_one_open_subject
CREATE UNIQUE INDEX admission_batches_one_open_subject
ON admission_batches (installation_id, repository_id, workflow, subject_number)
WHERE state = 'open';

-- [index] admission_batches_due
CREATE INDEX admission_batches_due
ON admission_batches (state, quiet_deadline_at_ms, hard_deadline_at_ms);

-- [index] admission_batch_deliveries_run
CREATE INDEX admission_batch_deliveries_run
ON admission_batch_deliveries (linked_run_id);

-- [index] admission_events_scope_time
CREATE INDEX admission_events_scope_time
ON admission_events (installation_id, repository_id, workflow, subject_number, occurred_at_ms);

-- [index] run_status_comment_events_time
CREATE INDEX run_status_comment_events_time ON run_status_comment_events (occurred_at_ms);

-- [index] run_status_comment_events_subject
CREATE INDEX run_status_comment_events_subject ON run_status_comment_events (
  installation_id, repository_id, subject_type, subject_number, occurred_at_ms
);

-- [index] command_routes_subject
CREATE INDEX command_routes_subject
ON command_routes (installation_id, repository_id, subject_type, subject_number, created_at_ms);

-- [index] issue_specifications_one_authoritative
CREATE UNIQUE INDEX issue_specifications_one_authoritative
ON issue_specifications (installation_id, repository_id, issue_number)
WHERE state IN ('current', 'approved');

-- [index] model_invocations_rolling_scope
CREATE INDEX model_invocations_rolling_scope
ON model_invocations (installation_id, repository_id, reserved_at_ms);

-- [index] model_invocations_rolling_instance
CREATE INDEX model_invocations_rolling_instance
ON model_invocations (reserved_at_ms);

-- [index] quota_observations_scope_time
CREATE INDEX quota_observations_scope_time ON quota_observations (
  installation_id, repository_id, observed_at_ms
);

-- [index] model_invocations_provider_scope
CREATE INDEX model_invocations_provider_scope
ON model_invocations (provider, installation_id, repository_id, reserved_at_ms);

-- [index] model_invocations_provider_instance
CREATE INDEX model_invocations_provider_instance
ON model_invocations (provider, reserved_at_ms);

-- [index] quota_observations_provider_scope_time
CREATE INDEX quota_observations_provider_scope_time ON quota_observations (
  provider, installation_id, repository_id, observed_at_ms
);

-- [index] runs_project_scope_identity
CREATE UNIQUE INDEX runs_project_scope_identity
ON runs (id, installation_id, repository_id);

-- [index] model_invocations_attempt
CREATE INDEX model_invocations_attempt ON model_invocations (attempt_id);

-- [index] model_invocations_run_identity
CREATE UNIQUE INDEX model_invocations_run_identity
ON model_invocations (run_id, id);

-- [index] findings_public_identity
CREATE INDEX findings_public_identity ON findings (finding_id) WHERE finding_id IS NOT NULL;

-- [index] finding_structural_issues_code
CREATE INDEX finding_structural_issues_code ON finding_structural_issues (code);

-- [index] issue_analysis_results_subject
CREATE INDEX issue_analysis_results_subject
ON issue_analysis_results (
  installation_id, repository_id, issue_number, created_at_ms
);

-- [index] run_status_comments_run
CREATE INDEX run_status_comments_run ON run_status_comments (run_id);

-- [index] run_status_comments_recovery
CREATE INDEX run_status_comments_recovery ON run_status_comments (
  state, retry_at_ms, lease_expires_at_ms, updated_at_ms
);

-- [index] review_pass_rejections_by_run
CREATE INDEX review_pass_rejections_by_run ON review_pass_rejections (run_id);

-- [index] publications_one_active_canonical
CREATE UNIQUE INDEX publications_one_active_canonical
ON publications (installation_id, repository_id, subject_number, head_sha, kind)
WHERE state = 'active' AND kind IN ('review', 'check_run');

-- [index] publications_one_active_issue_comment
CREATE UNIQUE INDEX publications_one_active_issue_comment
ON publications (installation_id, repository_id, subject_number, kind)
WHERE state = 'active' AND kind = 'issue_comment';

-- [index] publications_remote_artifact
CREATE UNIQUE INDEX publications_remote_artifact
ON publications (installation_id, repository_id, kind, github_artifact_id)
WHERE state = 'active' AND github_artifact_id IS NOT NULL;

-- [index] publications_one_planned_canonical
CREATE UNIQUE INDEX publications_one_planned_canonical
ON publications (installation_id, repository_id, subject_number, head_sha, kind)
WHERE state = 'planned' AND kind IN ('review', 'check_run');

-- [index] publications_one_planned_issue_comment
CREATE UNIQUE INDEX publications_one_planned_issue_comment
ON publications (installation_id, repository_id, subject_number, kind)
WHERE state = 'planned' AND kind = 'issue_comment';

-- [index] publication_outbox_scheduler
CREATE INDEX publication_outbox_scheduler ON publication_outbox (state, available_at_ms);

-- [index] publication_outbox_lease_expiry
CREATE INDEX publication_outbox_lease_expiry ON publication_outbox (lease_expires_at_ms)
WHERE lease_expires_at_ms IS NOT NULL;

-- [trigger] deliveries_duplicate_requires_original
CREATE TRIGGER deliveries_duplicate_requires_original
BEFORE INSERT ON deliveries
WHEN NEW.disposition = 'duplicate'
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1
    FROM deliveries AS original
    WHERE original.id = NEW.duplicate_of_delivery_id
      AND original.installation_id = NEW.installation_id
      AND original.repository_id = NEW.repository_id
      AND original.github_delivery_id = NEW.github_delivery_id
      AND (original.disposition IS NULL OR original.disposition <> 'duplicate')
  ) THEN RAISE(ABORT, 'duplicate delivery must reference its original receipt') END;
END;

-- [trigger] deliveries_duplicate_update_requires_original
CREATE TRIGGER deliveries_duplicate_update_requires_original
BEFORE UPDATE OF disposition, duplicate_of_delivery_id ON deliveries
WHEN NEW.disposition = 'duplicate'
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1
    FROM deliveries AS original
    WHERE original.id = NEW.duplicate_of_delivery_id
      AND original.installation_id = NEW.installation_id
      AND original.repository_id = NEW.repository_id
      AND original.github_delivery_id = NEW.github_delivery_id
      AND (original.disposition IS NULL OR original.disposition <> 'duplicate')
  ) THEN RAISE(ABORT, 'duplicate delivery must reference its original receipt') END;
END;

-- [trigger] deliveries_decision_is_single_assignment
CREATE TRIGGER deliveries_decision_is_single_assignment
BEFORE UPDATE OF
  admission_state,
  disposition,
  reason_code,
  policy_hash,
  debounce_key,
  duplicate_of_delivery_id,
  surviving_run_id
ON deliveries
WHEN NOT (
  OLD.admission_state = 'pending' AND OLD.disposition IS NULL AND
  NEW.admission_state = 'decided' AND NEW.disposition IS NOT NULL
)
BEGIN
  SELECT RAISE(ABORT, 'delivery decision can be assigned only once');
END;

-- [trigger] run_transition_events_are_append_only
CREATE TRIGGER run_transition_events_are_append_only
BEFORE UPDATE ON run_transition_events
BEGIN
  SELECT RAISE(ABORT, 'run transition events are append-only');
END;

-- [trigger] run_transition_events_cannot_be_deleted
CREATE TRIGGER run_transition_events_cannot_be_deleted
BEFORE DELETE ON run_transition_events
BEGIN
  SELECT RAISE(ABORT, 'run transition events are append-only');
END;

-- [trigger] runs_state_change_requires_event
CREATE TRIGGER runs_state_change_requires_event
BEFORE UPDATE OF state, state_version ON runs
BEGIN
  SELECT CASE WHEN
    NEW.state_version <> OLD.state_version + 1 OR NOT EXISTS (
      SELECT 1 FROM run_transition_events AS event
      WHERE event.run_id = OLD.id
        AND event.sequence = NEW.state_version
        AND event.from_state = OLD.state
        AND event.to_state = NEW.state
    )
  THEN RAISE(ABORT, 'run state change requires its append-only event') END;
END;

-- [trigger] runs_state_change_is_legal
CREATE TRIGGER runs_state_change_is_legal
BEFORE UPDATE OF state ON runs
WHEN NOT (
  (OLD.state = 'queued' AND NEW.state = 'preparing') OR
  (OLD.state = 'preparing' AND NEW.state = 'running') OR
  (OLD.state = 'running' AND NEW.state = 'validating') OR
  (OLD.state = 'validating' AND NEW.state = 'publishing') OR
  (OLD.state = 'publishing' AND NEW.state = 'completed') OR
  (OLD.state IN ('queued', 'preparing', 'running', 'validating', 'publishing') AND
    NEW.state IN ('superseded', 'degraded', 'failed', 'cancelled'))
)
BEGIN
  SELECT RAISE(ABORT, 'invalid durable run state transition');
END;

-- [trigger] runs_pinned_identity_and_budgets_are_immutable
CREATE TRIGGER runs_pinned_identity_and_budgets_are_immutable
BEFORE UPDATE OF
  delivery_id,
  workflow,
  installation_id,
  repository_id,
  subject_type,
  subject_number,
  max_attempts,
  max_retry_backoff_ms,
  base_sha,
  head_sha,
  merge_base_sha,
  policy_hash,
  configuration_hash,
  idempotency_key,
  budgets_json
ON runs
BEGIN
  SELECT RAISE(ABORT, 'run pinned identity and budgets are immutable');
END;

-- [trigger] attempts_identity_is_immutable
CREATE TRIGGER attempts_identity_is_immutable
BEFORE UPDATE OF
  id,
  run_id,
  installation_id,
  repository_id,
  attempt_number
ON attempts
BEGIN
  SELECT RAISE(ABORT, 'attempt identity is immutable');
END;

-- [trigger] attempts_state_change_is_legal
CREATE TRIGGER attempts_state_change_is_legal
BEFORE UPDATE OF state ON attempts
WHEN NOT (
  (OLD.state = 'queued' AND NEW.state IN ('running', 'cancelled')) OR
  (OLD.state = 'running' AND NEW.state IN (
    'completed', 'retryable_failed', 'failed', 'cancelled'
  ))
)
BEGIN
  SELECT RAISE(ABORT, 'invalid durable attempt state transition');
END;

-- [trigger] deliveries_receipt_is_immutable
CREATE TRIGGER deliveries_receipt_is_immutable
BEFORE UPDATE OF
  id,
  github_delivery_id,
  installation_id,
  repository_id,
  event_name,
  action,
  subject_type,
  subject_number,
  actor_id,
  actor_login,
  payload_digest,
  received_at_ms
ON deliveries
BEGIN
  SELECT RAISE(ABORT, 'delivery receipt is immutable');
END;

-- [trigger] deliveries_payload_can_only_be_redacted
CREATE TRIGGER deliveries_payload_can_only_be_redacted
BEFORE UPDATE OF payload_json
ON deliveries
WHEN NOT (
  NEW.payload_json = '{"retained":"digest_only"}' AND
  NEW.payload_digest = OLD.payload_digest AND
  NEW.admission_state = 'decided' AND
  OLD.admission_state IN ('pending', 'decided')
)
BEGIN
  SELECT RAISE(ABORT, 'delivery payload can only be redacted');
END;

-- [trigger] review_validation_failures_are_append_only
CREATE TRIGGER review_validation_failures_are_append_only
BEFORE UPDATE ON review_validation_failures
BEGIN
  SELECT RAISE(ABORT, 'review validation failures are append-only');
END;

-- [trigger] review_validation_failures_cannot_be_deleted
CREATE TRIGGER review_validation_failures_cannot_be_deleted
BEFORE DELETE ON review_validation_failures
BEGIN
  SELECT RAISE(ABORT, 'review validation failures are append-only');
END;

-- [trigger] review_pass_rejections_are_append_only
CREATE TRIGGER review_pass_rejections_are_append_only
BEFORE UPDATE ON review_pass_rejections
WHEN NOT (
  NEW.id = OLD.id AND
  NEW.run_id = OLD.run_id AND
  NEW.attempt_id = OLD.attempt_id AND
  NEW.pass_number = OLD.pass_number AND
  NEW.reason_code = OLD.reason_code AND
  NEW.recorded_at_ms = OLD.recorded_at_ms AND
  NEW.detail_json = json_remove(OLD.detail_json, '$.output')
)
BEGIN
  SELECT RAISE(ABORT, 'review pass rejections are append-only');
END;

-- [trigger] review_pass_rejections_cannot_be_deleted
CREATE TRIGGER review_pass_rejections_cannot_be_deleted
BEFORE DELETE ON review_pass_rejections
BEGIN
  SELECT RAISE(ABORT, 'review pass rejections are append-only');
END;

-- [trigger] policy_citation_quarantines_are_append_only
CREATE TRIGGER policy_citation_quarantines_are_append_only
BEFORE UPDATE ON policy_citation_quarantines
BEGIN
  SELECT RAISE(ABORT, 'policy citation quarantines are append-only');
END;

-- [trigger] policy_citation_quarantines_cannot_be_deleted
CREATE TRIGGER policy_citation_quarantines_cannot_be_deleted
BEFORE DELETE ON policy_citation_quarantines
BEGIN
  SELECT RAISE(ABORT, 'policy citation quarantines are append-only');
END;

-- [trigger] policy_citation_quarantine_evidence_are_append_only
CREATE TRIGGER policy_citation_quarantine_evidence_are_append_only
BEFORE UPDATE ON policy_citation_quarantine_evidence
WHEN NOT (
  NEW.run_id = OLD.run_id AND
  NEW.finding_id = OLD.finding_id AND
  NEW.evidence_index = OLD.evidence_index AND
  NEW.source = OLD.source AND
  NEW.content_digest = OLD.content_digest AND
  NEW.claim IS NULL AND
  NEW.digest_known = OLD.digest_known AND
  NEW.path_matched = OLD.path_matched
)
BEGIN
  SELECT RAISE(ABORT, 'policy citation quarantine evidence is append-only');
END;

-- [trigger] policy_citation_quarantine_evidence_cannot_be_deleted
CREATE TRIGGER policy_citation_quarantine_evidence_cannot_be_deleted
BEFORE DELETE ON policy_citation_quarantine_evidence
BEGIN
  SELECT RAISE(ABORT, 'policy citation quarantine evidence is append-only');
END;

-- [trigger] publications_require_exact_run_target
CREATE TRIGGER publications_require_exact_run_target
BEFORE INSERT ON publications
WHEN NOT EXISTS (
  SELECT 1 FROM runs
  WHERE runs.id = NEW.run_id
    AND runs.installation_id = NEW.installation_id
    AND runs.repository_id = NEW.repository_id
    AND runs.subject_number = NEW.subject_number
    AND runs.policy_hash = NEW.policy_hash
    AND (
      (NEW.kind IN ('review', 'check_run') AND runs.workflow = 'pull_request_review'
        AND runs.head_sha = NEW.head_sha) OR
      (NEW.kind = 'issue_comment' AND runs.workflow = 'issue_triage'
        AND runs.base_sha = NEW.head_sha)
    )
)
BEGIN
  SELECT RAISE(ABORT, 'publication target does not match its run');
END;

-- [trigger] publications_require_exact_predecessor_scope
CREATE TRIGGER publications_require_exact_predecessor_scope
BEFORE INSERT ON publications
WHEN NEW.predecessor_publication_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM publications AS predecessor
  WHERE predecessor.id = NEW.predecessor_publication_id
    AND predecessor.installation_id = NEW.installation_id
    AND predecessor.repository_id = NEW.repository_id
    AND predecessor.subject_number = NEW.subject_number
    AND predecessor.kind = NEW.kind
    AND (
      (NEW.kind IN ('review', 'check_run') AND predecessor.head_sha = NEW.head_sha) OR
      NEW.kind = 'issue_comment'
    )
)
BEGIN
  SELECT RAISE(ABORT, 'publication predecessor scope does not match');
END;

-- [trigger] runs_state_change_requires_facts
CREATE TRIGGER runs_state_change_requires_facts
BEFORE UPDATE OF state ON runs
BEGIN
  SELECT CASE
    WHEN OLD.state = 'preparing' AND NEW.state = 'running' AND NOT EXISTS (
      SELECT 1 FROM attempts WHERE run_id = OLD.id AND state = 'running'
    ) THEN RAISE(ABORT, 'running run requires an active attempt')
    WHEN OLD.state = 'running' AND NEW.state = 'validating' AND (
      NEW.result_digest IS NULL OR NOT EXISTS (
        SELECT 1 FROM attempts WHERE run_id = OLD.id AND state = 'completed'
          AND result_digest = NEW.result_digest
      )
    ) THEN RAISE(ABORT, 'validating run requires a completed attempt result')
    WHEN OLD.state = 'validating' AND NEW.state = 'publishing' AND (
      NEW.result_digest IS NULL OR
      (OLD.workflow = 'pull_request_review' AND NEW.verdict IS NULL) OR
      (OLD.workflow = 'issue_triage' AND (
        SELECT COUNT(*) FROM issue_analysis_results
        WHERE delivery_id = OLD.delivery_id AND run_id = OLD.id
      ) <> 1)
    ) THEN RAISE(ABORT, 'publishing run requires a validated workflow outcome')
    WHEN OLD.state = 'publishing' AND NEW.state = 'completed'
      AND OLD.workflow = 'pull_request_review' AND (
        SELECT COUNT(DISTINCT publication.kind)
        FROM publications AS publication
        JOIN publication_outbox AS outbox ON outbox.publication_id = publication.id
        WHERE publication.run_id = OLD.id AND publication.state = 'active'
          AND publication.kind IN ('review', 'check_run') AND outbox.state = 'delivered'
      ) <> 2
    THEN RAISE(ABORT, 'completed review run requires delivered Review and Check Run')
    WHEN OLD.state = 'publishing' AND NEW.state = 'completed'
      AND OLD.workflow = 'issue_triage'
      AND NOT EXISTS (
        SELECT 1 FROM publications AS publication
        JOIN publication_outbox AS outbox ON outbox.publication_id = publication.id
        WHERE publication.run_id = OLD.id AND publication.state = 'active'
          AND publication.kind = 'issue_comment' AND outbox.state = 'delivered'
      )
    THEN RAISE(ABORT, 'completed triage run requires delivered canonical issue artifact')
    WHEN NEW.state IN ('superseded', 'degraded', 'failed', 'cancelled') AND EXISTS (
      SELECT 1 FROM attempts WHERE run_id = OLD.id AND state IN ('queued', 'running')
    ) THEN RAISE(ABORT, 'terminal run cannot retain an active attempt')
  END;
END;


INSERT INTO schema_migrations (version, name, checksum, applied_at_ms) VALUES (
  1,
  'initial',
  'sha256:173fb7592894981c625444ee40f8ab7d1ec4ad5968d9198de3e5fc63ebd2ca27',
  1
);
PRAGMA user_version = 1;
