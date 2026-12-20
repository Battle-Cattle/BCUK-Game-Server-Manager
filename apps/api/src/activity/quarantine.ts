import { createHash } from 'node:crypto';
import type { Db } from '../db/database.ts';
import { parseLine } from './lines.ts';
import { storeEvent } from './log.ts';

/** The most refused lines kept at once. */
export const MAX_QUARANTINED_LINES = 1000;

/** The most bytes of refused lines kept at once. */
const MAX_QUARANTINED_BYTES = 8 * 1024 * 1024;

/** Raised when the quarantine is full, so reconciliation holds its checkpoint instead of dropping a line. */
export class QuarantineFullError extends Error {
  readonly code = 'quarantine_full';

  /** Builds the error; the message never includes a line. */
  constructor() {
    super('the audit quarantine is full; replay or review it before more lines can be skipped');
    this.name = 'QuarantineFullError';
  }
}

/** What the quarantine holds, for the supervisor health or status path. */
export interface QuarantineStatus {
  readonly lines: number;
  readonly bytes: number;
}

/** What a replay did. */
export interface ReplayResult {
  /** Lines now stored as events and removed from the quarantine. */
  readonly replayed: number;
  /** Lines whose event was already stored; removed. */
  readonly duplicates: number;
  /** Lines the reader still refuses; kept. */
  readonly remaining: number;
}

/**
 * Reports how much the quarantine holds.
 * @param db - The open database.
 * @returns The line and byte counts.
 */
export function quarantineStatus(db: Db): QuarantineStatus {
  const row = db.prepare('SELECT count(*) AS lines, coalesce(sum(length(line)), 0) AS bytes FROM activity_quarantine').get() as {
    lines: number;
    bytes: number;
  };
  return { lines: row.lines, bytes: row.bytes };
}

/**
 * Whether a byte is ASCII whitespace (space, tab, line feed, vertical tab, form feed, carriage return).
 * @param byte - The byte.
 * @returns True when it is.
 */
function isAsciiSpace(byte: number): boolean {
  return byte === 0x20 || (byte >= 0x09 && byte <= 0x0d);
}

/**
 * Keeps a refused line. Call inside the transaction that moves the checkpoint. A blank line is not
 * kept, and a line already kept is not kept twice.
 * @param db - The open database.
 * @param file - The audit file it came from.
 * @param line - The refused line's original bytes.
 * @throws {QuarantineFullError} When keeping it would pass the row or byte bound.
 */
export function quarantineLine(db: Db, file: string, line: Buffer): void {
  if (line.every(isAsciiSpace)) return; // only ASCII whitespace is blank: any other byte, valid UTF-8 or not, is kept
  const hash = createHash('sha256').update(line).digest('hex');
  if (db.prepare('SELECT 1 FROM activity_quarantine WHERE line_hash = ?').get(hash) !== undefined) return;
  const held = quarantineStatus(db);
  const size: number = line.length;
  if (held.lines >= MAX_QUARANTINED_LINES || held.bytes + size > MAX_QUARANTINED_BYTES) throw new QuarantineFullError();
  db.prepare('INSERT INTO activity_quarantine (line_hash, file, line, quarantined_at) VALUES (?, ?, ?, ?)').run(hash, file, line, new Date().toISOString());
}

/**
 * Reads the quarantined lines again with the current reader. A line it now accepts is stored once
 * and removed; one it still refuses stays. Run after a reader change that widens what is accepted.
 * @param db - The open database.
 * @returns What was replayed and what remains.
 */
export function replayQuarantine(db: Db): ReplayResult {
  const rows = db.prepare('SELECT line_hash, line FROM activity_quarantine ORDER BY quarantined_at, line_hash').all() as { line_hash: string; line: Uint8Array }[];
  let replayed = 0;
  let duplicates = 0;
  db.transaction(() => {
    for (const row of rows) {
      const event = parseLine(Buffer.from(row.line));
      if (event === undefined) continue;
      if (storeEvent(db, event)) replayed += 1;
      else duplicates += 1;
      db.prepare('DELETE FROM activity_quarantine WHERE line_hash = ?').run(row.line_hash);
    }
  });
  return { replayed, duplicates, remaining: rows.length - replayed - duplicates };
}
