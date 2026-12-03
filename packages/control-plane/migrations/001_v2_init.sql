PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS organizations (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS repositories (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  full_name TEXT NOT NULL,
  allowlisted INTEGER NOT NULL DEFAULT 1,
  UNIQUE(org_id, full_name)
);

CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  role TEXT NOT NULL,
  display_name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'idle'
);

CREATE TABLE IF NOT EXISTS epics (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  repo_id TEXT NOT NULL REFERENCES repositories(id),
  title TEXT NOT NULL,
  objective TEXT NOT NULL,
  state TEXT NOT NULL,
  github_issue_ref TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS plan_revisions (
  id TEXT PRIMARY KEY,
  epic_id TEXT NOT NULL REFERENCES epics(id),
  revision INTEGER NOT NULL,
  digest TEXT NOT NULL,
  plan_json TEXT NOT NULL,
  approved INTEGER NOT NULL DEFAULT 0,
  approved_by TEXT,
  approved_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(epic_id, revision),
  UNIQUE(epic_id, digest)
);

CREATE TABLE IF NOT EXISTS workstreams (
  id TEXT PRIMARY KEY,
  epic_id TEXT NOT NULL REFERENCES epics(id),
  org_id TEXT NOT NULL REFERENCES organizations(id),
  key TEXT NOT NULL,
  title TEXT NOT NULL,
  role TEXT NOT NULL,
  state TEXT NOT NULL,
  agent_id TEXT REFERENCES agents(id),
  scope_globs TEXT NOT NULL DEFAULT '[]',
  base_sha TEXT,
  branch TEXT,
  pr_ref TEXT,
  fence_token INTEGER NOT NULL DEFAULT 0,
  version INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(epic_id, key)
);

CREATE TABLE IF NOT EXISTS dependency_edges (
  id TEXT PRIMARY KEY,
  epic_id TEXT NOT NULL REFERENCES epics(id),
  from_workstream_id TEXT NOT NULL REFERENCES workstreams(id),
  to_workstream_id TEXT NOT NULL REFERENCES workstreams(id),
  condition TEXT NOT NULL DEFAULT 'merged',
  UNIQUE(from_workstream_id, to_workstream_id)
);

CREATE TABLE IF NOT EXISTS scope_locks (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  repo_id TEXT NOT NULL,
  resource_key TEXT NOT NULL,
  workstream_id TEXT NOT NULL REFERENCES workstreams(id),
  lease_id TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(org_id, repo_id, resource_key)
);

CREATE TABLE IF NOT EXISTS leases (
  id TEXT PRIMARY KEY,
  workstream_id TEXT NOT NULL UNIQUE REFERENCES workstreams(id),
  holder TEXT NOT NULL,
  fence_token INTEGER NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS attempts (
  id TEXT PRIMARY KEY,
  workstream_id TEXT NOT NULL REFERENCES workstreams(id),
  correlation_id TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL,
  external_run_ref TEXT,
  fence_token INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  epic_id TEXT NOT NULL REFERENCES epics(id),
  workstream_id TEXT,
  sequence INTEGER NOT NULL,
  type TEXT NOT NULL,
  visibility TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(epic_id, sequence),
  UNIQUE(epic_id, id)
);

CREATE TABLE IF NOT EXISTS inbox_deliveries (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL REFERENCES events(id),
  recipient_agent_id TEXT NOT NULL,
  state TEXT NOT NULL,
  wake_dedupe_key TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(wake_dedupe_key)
);

CREATE TABLE IF NOT EXISTS outbox (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  dedupe_key TEXT NOT NULL UNIQUE,
  payload_json TEXT NOT NULL,
  state TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS webhook_receipts (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  delivery_id TEXT NOT NULL,
  received_at TEXT NOT NULL,
  UNIQUE(source, delivery_id)
);

CREATE TABLE IF NOT EXISTS reservations (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  workstream_id TEXT NOT NULL REFERENCES workstreams(id),
  amount_micros INTEGER NOT NULL,
  state TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS usage_observations (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  external_event_id TEXT NOT NULL,
  attempt_id TEXT,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(org_id, external_event_id)
);

CREATE TABLE IF NOT EXISTS budget_ledger (
  org_id TEXT PRIMARY KEY,
  metered_remaining_micros INTEGER NOT NULL,
  unknown_exposure_micros INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS context_manifests (
  digest TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS session_bindings (
  id TEXT PRIMARY KEY,
  workstream_id TEXT NOT NULL REFERENCES workstreams(id),
  agent_id TEXT NOT NULL,
  session_ref TEXT NOT NULL,
  status TEXT NOT NULL,
  ack_cursor INTEGER NOT NULL DEFAULT 0,
  manifest_digest TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS checkpoints (
  id TEXT PRIMARY KEY,
  workstream_id TEXT NOT NULL REFERENCES workstreams(id),
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_log (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  details_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_workstreams_epic ON workstreams(epic_id);
CREATE INDEX IF NOT EXISTS idx_events_epic_seq ON events(epic_id, sequence);
CREATE INDEX IF NOT EXISTS idx_outbox_state ON outbox(state);
