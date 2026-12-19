-- The activity and audit log (#21, spec 11 and 18): append-only. `id` is the recorder's UUID, so an
-- event ingested twice is stored once. There is deliberately no foreign key to `servers`: history
-- must outlive the server it describes. `details` is redacted JSON; no secret is ever stored.
CREATE TABLE activity_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  occurred_at TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('api', 'supervisor')),
  type TEXT NOT NULL,
  server_id TEXT,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('user', 'service', 'recovery', 'system')),
  actor_id TEXT,
  via TEXT CHECK (via IS NULL OR via IN ('browser', 'bot')),
  outcome TEXT NOT NULL CHECK (outcome IN ('success', 'failure', 'denied')),
  request_id TEXT,
  details TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(details))
) STRICT;

CREATE INDEX activity_events_server ON activity_events (server_id, seq);
CREATE INDEX activity_events_type ON activity_events (type, seq);

-- Append-only: rows are never changed or removed. Retention (ADR 0001 D8) is a later migration
-- that replaces the delete trigger deliberately.
CREATE TRIGGER activity_events_no_update BEFORE UPDATE ON activity_events
BEGIN SELECT RAISE(ABORT, 'activity_events is append-only'); END;
CREATE TRIGGER activity_events_no_delete BEFORE DELETE ON activity_events
BEGIN SELECT RAISE(ABORT, 'activity_events is append-only'); END;

-- How far each supervisor audit file has been ingested, so reconciliation reads only new lines, and
-- which file that was: its inode and a hash of its first `head_len` bytes. A file that is replaced
-- (even by one of equal size) fails that check and is read again from the start; event ids
-- de-duplicate the replay.
CREATE TABLE activity_ingest (
  file TEXT PRIMARY KEY,
  byte_offset INTEGER NOT NULL CHECK (byte_offset >= 0),
  inode TEXT NOT NULL,
  head_len INTEGER NOT NULL CHECK (head_len >= 0),
  head_hash TEXT NOT NULL
) STRICT;
