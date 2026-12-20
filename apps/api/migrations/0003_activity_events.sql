-- The activity and audit log (#21, spec 11 and 18): append-only. `id` is the recorder's UUID, so an
-- event ingested twice is stored once. There is deliberately no foreign key to `servers`: history
-- must outlive the server it describes. `details` is redacted JSON; no secret is ever stored.
CREATE TABLE activity_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  occurred_at TEXT NOT NULL,
  -- `occurred_at` as epoch milliseconds: the order readers see (#113). `seq` only breaks ties, so an
  -- event ingested late (an earlier audit file that failed and recovered) still appears where the
  -- supervisor wrote it.
  occurred_ms INTEGER NOT NULL,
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

CREATE INDEX activity_events_time ON activity_events (occurred_ms, seq);
CREATE INDEX activity_events_server ON activity_events (server_id, occurred_ms, seq);
CREATE INDEX activity_events_type ON activity_events (type, occurred_ms, seq);

-- Append-only: rows are never changed or removed. Retention (ADR 0001 D8) is a later migration
-- that replaces the delete trigger deliberately.
CREATE TRIGGER activity_events_no_update BEFORE UPDATE ON activity_events
BEGIN SELECT RAISE(ABORT, 'activity_events is append-only'); END;
CREATE TRIGGER activity_events_no_delete BEFORE DELETE ON activity_events
BEGIN SELECT RAISE(ABORT, 'activity_events is append-only'); END;

-- How far each supervisor audit file has been ingested, so reconciliation reads only new lines, and
-- which file that was: its inode and a SHA-256 of every byte ingested so far. A file that is
-- replaced or rewritten in place (even by one of equal size) fails that check and is read again
-- from the start; event ids de-duplicate the replay.
CREATE TABLE activity_ingest (
  file TEXT PRIMARY KEY,
  byte_offset INTEGER NOT NULL CHECK (byte_offset >= 0),
  inode TEXT NOT NULL,
  prefix_hash TEXT NOT NULL
) STRICT;

-- Complete audit lines that reconciliation refused (#111), kept so they can be replayed by a reader
-- that accepts them. The line is written in the same transaction that moves the ingest checkpoint
-- past it, so a consumed line is never lost. `line_hash` (SHA-256 of its bytes) makes a re-read of
-- the same line keep one copy. Rows are removed only by a replay that stores the event. The text is
-- the refused line's original bytes (it failed validation, so treat it as untrusted and never log it);
-- the table is bounded by the reader (rows and bytes), which refuses to advance past a line when
-- the bound is reached.
CREATE TABLE activity_quarantine (
  line_hash TEXT PRIMARY KEY,
  file TEXT NOT NULL,
  line BLOB NOT NULL,
  quarantined_at TEXT NOT NULL
) STRICT;
