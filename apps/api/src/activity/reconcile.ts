import { closeSync, fstatSync, lstatSync, openSync, readdirSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { ActivityEventSchema, type ActivityEvent } from '@gsm/contract';
import Value from 'typebox/value';
import type { Db } from '../db/database.ts';
import { storeEvent } from './log.ts';

/** The monthly audit files the supervisor writes (`appendAuditLine` in the contract). */
const AUDIT_FILE = /^\d{4}-\d{2}\.jsonl$/;

/** What one reconciliation did. */
export interface ReconcileResult {
  /** Events newly stored. */
  readonly ingested: number;
  /** Events already stored (a replay), skipped. */
  readonly duplicates: number;
  /** Complete lines that were not a valid event, skipped. Never includes their content. */
  readonly rejected: number;
}

/**
 * Reads the bytes of one regular file from an offset to its end. A symlink or non-file is refused.
 * @param path - The file.
 * @param offset - Where to start.
 * @returns The bytes and where they start, or undefined when the file is not a regular file.
 */
function readFrom(path: string, offset: number): { bytes: Buffer; start: number } | undefined {
  if (!lstatSync(path).isFile()) return undefined;
  const fd = openSync(path, 'r');
  try {
    const size = fstatSync(fd).size;
    const start = size < offset ? 0 : offset; // the file was replaced or truncated: read it again, ids de-duplicate
    const bytes = Buffer.alloc(size - start);
    readSync(fd, bytes, 0, bytes.length, start);
    return { bytes, start };
  } finally {
    closeSync(fd);
  }
}

/**
 * Parses one line into an event, forcing the source to `supervisor` so a line cannot claim to be the API's.
 * @param line - One JSON line.
 * @returns The event, or undefined when it is not valid.
 */
function parseLine(line: string): ActivityEvent | undefined {
  try {
    const parsed: unknown = JSON.parse(line);
    if (typeof parsed !== 'object' || parsed === null) return undefined;
    const candidate = { ...(parsed as Record<string, unknown>), source: 'supervisor' };
    return Value.Check(ActivityEventSchema, candidate) ? candidate : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Ingests the new complete lines of one audit file in one transaction, then records how far it got.
 * A final line without its newline (a write in progress or cut by a crash) is left for next time.
 * @param db - The open database.
 * @param dir - The audit directory.
 * @param file - The file name in it.
 * @returns The counts for this file.
 */
function ingestFile(db: Db, dir: string, file: string): ReconcileResult {
  const saved = db.prepare('SELECT byte_offset FROM activity_ingest WHERE file = ?').get(file) as { byte_offset: number } | undefined;
  let read: ReturnType<typeof readFrom>;
  try {
    read = readFrom(join(dir, file), saved?.byte_offset ?? 0);
  } catch {
    read = undefined; // the file vanished between listing and reading
  }
  if (read === undefined) return { ingested: 0, duplicates: 0, rejected: 0 };
  const lastNewline: number = read.bytes.lastIndexOf(0x0a);
  const consumed: number = lastNewline + 1; // bytes up to and including the last newline
  const complete = read.bytes.subarray(0, consumed).toString('utf8').trimEnd();
  const start: number = read.start;
  const nextOffset: number = start + consumed;
  const counts = { ingested: 0, duplicates: 0, rejected: 0 };
  db.transaction(() => {
    for (const line of complete === '' ? [] : complete.split('\n')) {
      const event = parseLine(line);
      if (event === undefined) counts.rejected += 1;
      else if (storeEvent(db, event)) counts.ingested += 1;
      else counts.duplicates += 1;
    }
    db.prepare('INSERT INTO activity_ingest (file, byte_offset) VALUES (?, ?) ON CONFLICT (file) DO UPDATE SET byte_offset = excluded.byte_offset').run(
      file,
      nextOffset,
    );
  });
  return counts;
}

/**
 * Brings the supervisor's append-only audit files into the database. Run at API start and again
 * on a timer: events the supervisor wrote while the API was down appear once it returns, in the
 * order written, and a replay stores nothing twice (the event id is the key).
 * @param db - The open database.
 * @param dir - The supervisor's audit directory; absent is not an error.
 * @returns The totals.
 */
export function reconcileSupervisorAudit(db: Db, dir: string): ReconcileResult {
  let names: string[];
  try {
    names = readdirSync(dir).filter((name) => AUDIT_FILE.test(name)).sort();
  } catch {
    return { ingested: 0, duplicates: 0, rejected: 0 };
  }
  const total = { ingested: 0, duplicates: 0, rejected: 0 };
  for (const name of names) {
    const part = ingestFile(db, dir, name);
    total.ingested += part.ingested;
    total.duplicates += part.duplicates;
    total.rejected += part.rejected;
  }
  return total;
}
