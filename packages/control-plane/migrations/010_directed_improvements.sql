-- Directed improvements share the legacy global lease/cadence but have durable owner decisions.
CREATE TABLE IF NOT EXISTS directed_improvements (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  repo TEXT NOT NULL,
  title_key TEXT NOT NULL,
  pr_number INTEGER,
  priority INTEGER NOT NULL CHECK(priority BETWEEN 0 AND 1000),
  state TEXT NOT NULL CHECK(state IN ('queued','blocked','paused','claimed','review_ready','landed','failed','cancelled')),
  version INTEGER NOT NULL DEFAULT 1 CHECK(version > 0),
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_directed_improvement_title ON directed_improvements(org_id, repo, title_key)
  WHERE state NOT IN ('failed','cancelled','landed');
CREATE UNIQUE INDEX IF NOT EXISTS idx_directed_improvement_pr ON directed_improvements(org_id, repo, pr_number)
  WHERE pr_number IS NOT NULL AND state NOT IN ('failed','cancelled','landed');
CREATE INDEX IF NOT EXISTS idx_directed_improvement_order ON directed_improvements(org_id, state, priority, created_at, id);
CREATE TABLE IF NOT EXISTS directed_improvement_previews (
  token_hash TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  actor TEXT NOT NULL,
  digest TEXT NOT NULL,
  operation_json TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
