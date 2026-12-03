-- Per-launch liveness: worker heartbeats carry launchId; reclaim on silence, renew lease.
ALTER TABLE remote_launches ADD COLUMN heartbeat_at TEXT;
