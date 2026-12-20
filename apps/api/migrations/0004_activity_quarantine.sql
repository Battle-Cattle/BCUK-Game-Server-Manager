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
