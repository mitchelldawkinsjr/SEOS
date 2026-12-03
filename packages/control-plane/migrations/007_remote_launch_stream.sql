-- Live CLI transcript lines from Mac workers (Runtime attach panel).
CREATE TABLE IF NOT EXISTS remote_launch_stream (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  launch_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  at TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'log',
  text TEXT NOT NULL,
  UNIQUE (launch_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_remote_launch_stream_launch
  ON remote_launch_stream(launch_id, seq);
