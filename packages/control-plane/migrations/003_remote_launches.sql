-- V2 remote execution: VPS claims/schedules; attached Mac/Linux worker runs CLIs.
CREATE TABLE IF NOT EXISTS worker_heartbeats (
  id TEXT PRIMARY KEY,
  capabilities_json TEXT NOT NULL DEFAULT '[]',
  busy INTEGER NOT NULL DEFAULT 0,
  last_seen_at TEXT NOT NULL,
  meta_json TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS remote_launches (
  id TEXT PRIMARY KEY,
  workstream_id TEXT NOT NULL REFERENCES workstreams(id),
  epic_id TEXT NOT NULL REFERENCES epics(id),
  correlation_id TEXT NOT NULL UNIQUE,
  lease_id TEXT,
  attempt_id TEXT,
  state TEXT NOT NULL,
  intent_json TEXT NOT NULL,
  claimed_by TEXT,
  claimed_at TEXT,
  result_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_remote_launches_state ON remote_launches(state);
CREATE INDEX IF NOT EXISTS idx_remote_launches_ws ON remote_launches(workstream_id);
