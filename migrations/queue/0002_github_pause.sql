CREATE TABLE queue_github_pause (
  installation_id TEXT PRIMARY KEY,
  until_ms INTEGER NOT NULL CHECK (until_ms >= 0)
) STRICT;
