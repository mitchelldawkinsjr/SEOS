-- Everything a launch has changed on its branch so far, as one bounded diff (console Changes tab).
-- One row per launch: each update from the worker replaces the last.
CREATE TABLE IF NOT EXISTS remote_launch_changes (
  launch_id TEXT PRIMARY KEY,
  rev INTEGER NOT NULL DEFAULT 1,
  at TEXT NOT NULL,
  files INTEGER NOT NULL DEFAULT 0,
  added INTEGER NOT NULL DEFAULT 0,
  removed INTEGER NOT NULL DEFAULT 0,
  changes_json TEXT NOT NULL
);
