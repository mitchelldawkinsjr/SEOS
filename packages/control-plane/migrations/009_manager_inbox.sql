-- Shared inbox for the agents that manage work (Claude, ChatGPT) and the workers that do it.
-- `events` and `inbox_deliveries` need an epic for every row and record no sender, so messages
-- between managers, sender identity and receipts live here. A message never changes a stream.
CREATE TABLE IF NOT EXISTS inbox_messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  org_id TEXT NOT NULL,
  workstream_id TEXT REFERENCES workstreams(id),
  sender_kind TEXT NOT NULL,            -- manager | worker
  sender TEXT NOT NULL,                 -- manager id (from the sign-in) or worker id (from the held launch)
  via TEXT,                             -- host the manager signed in through
  launch_id TEXT,                       -- the launch a worker held when it wrote
  recipient TEXT NOT NULL,              -- stream | managers | a manager id
  kind TEXT NOT NULL,                   -- guidance | question | note | reply | blocker
  body TEXT NOT NULL,
  decision TEXT,                        -- blocker only: the decision the worker needs
  reply_to TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_inbox_messages_ws ON inbox_messages(workstream_id, seq);
CREATE INDEX IF NOT EXISTS idx_inbox_messages_recipient ON inbox_messages(org_id, recipient, seq);

-- One receipt per message: who has it, and whether someone said they handled it.
-- Stream messages keep the launch they last reached, so a reassigned stream gets them again.
CREATE TABLE IF NOT EXISTS inbox_receipts (
  message_id TEXT PRIMARY KEY REFERENCES inbox_messages(id),
  delivered_at TEXT,
  launch_id TEXT,
  worker_id TEXT,
  acked_at TEXT,
  acked_by TEXT
);

-- Which manager looks after a stream. Coordination only: it grants nothing.
CREATE TABLE IF NOT EXISTS stream_managers (
  workstream_id TEXT PRIMARY KEY REFERENCES workstreams(id),
  org_id TEXT NOT NULL,
  manager TEXT NOT NULL,
  note TEXT,
  taken_at TEXT NOT NULL,
  renewed_at TEXT NOT NULL
);
