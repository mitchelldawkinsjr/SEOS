-- Org-wide notices already sent (e.g. Slack), so restarts never repost.
CREATE TABLE IF NOT EXISTS notices (
  key TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  created_at TEXT NOT NULL
);
