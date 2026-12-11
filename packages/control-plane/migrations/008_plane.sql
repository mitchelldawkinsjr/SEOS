-- Plane integration (one-way GitHub → Plane). Identity lives in Plane (external_source/external_id);
-- these tables hold operator choices and the run ledger only.
CREATE TABLE IF NOT EXISTS plane_repos (
  repo TEXT PRIMARY KEY,                -- owner/name, chosen explicitly by the operator
  include_bodies INTEGER NOT NULL DEFAULT 0,
  identifier TEXT,
  paused INTEGER NOT NULL DEFAULT 0,
  enrolled_at TEXT NOT NULL,
  enrolled_by TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS plane_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repo TEXT NOT NULL,
  trigger TEXT NOT NULL,                -- manual | scheduled
  status TEXT NOT NULL,                 -- running | ok | partial | failed | interrupted
  started_at TEXT NOT NULL,
  finished_at TEXT,
  counts_json TEXT,
  warnings_json TEXT,
  errors_json TEXT,
  url TEXT
);
CREATE INDEX IF NOT EXISTS plane_runs_repo ON plane_runs(repo, id);
-- Durable lock: at most one running write per repo across manual and scheduled runs.
CREATE UNIQUE INDEX IF NOT EXISTS plane_runs_one_running ON plane_runs(repo) WHERE status = 'running';
