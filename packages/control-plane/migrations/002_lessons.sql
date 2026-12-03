-- A8 knowledge/lessons ledger (versioned acceptance lessons; no Bedrock dependency)
CREATE TABLE IF NOT EXISTS lessons (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  epic_id TEXT,
  workstream_id TEXT,
  kind TEXT NOT NULL,
  summary TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  rule_version TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_lessons_org ON lessons(org_id, created_at);
CREATE INDEX IF NOT EXISTS idx_lessons_ws ON lessons(workstream_id);
