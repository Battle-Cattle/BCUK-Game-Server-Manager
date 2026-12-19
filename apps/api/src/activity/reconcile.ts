import { createHash } from 'node:crypto';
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

/** What was recorded about a file when it was last ingested. */
interface Checkpoint {
  readonly offset: number;
  readonly inode: string;
  /** SHA-256 of the first `offset` bytes. */
  readonly prefixHash: string;
}

/** A file's bytes and where this pass starts reading them. */
interface Chunk {
  readonly all: Buffer;
  readonly start: number;
  readonly inode: string;
}

/**
 * Hashes bytes.
 * @param bytes - The bytes.
 * @returns A SHA-256 hex digest.
 */
function hashBytes(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * Whether the file is still the one the checkpoint described: same inode, at least as long, and
 * every byte already ingested unchanged. Anything else (a replacement, or a rewrite in place) means
 * it is read again from the start. Audit files are monthly and small, so the whole file is hashed.
 * @param saved - The checkpoint, if any.
 * @param inode - The file's inode now.
 * @param all - The file's bytes now.
 * @returns True when the saved offset can be trusted.
 */
function sameFile(saved: Checkpoint | undefined, inode: string, all: Buffer): boolean {
  if (saved?.inode !== inode || all.length < saved.offset) return false;
  return hashBytes(all.subarray(0, saved.offset)) === saved.prefixHash;
}

/**
 * Reads one regular file and decides where to start. A missing file, a symlink or a non-file is refused.
 * @param path - The file.
 * @param saved - The checkpoint from the last pass, if any.
 * @returns The chunk, or undefined when the file is not a regular file.
 */
function readFrom(path: string, saved: Checkpoint | undefined): Chunk | undefined {
  if (lstatSync(path, { throwIfNoEntry: false })?.isFile() !== true) return undefined; // missing, a symlink or not a regular file
  const fd = openSync(path, 'r');
  try {
    const { size, ino } = fstatSync(fd);
    const all = Buffer.alloc(size);
    readSync(fd, all, 0, size, 0);
    const inode = String(ino);
    return { all, start: sameFile(saved, inode, all) ? (saved?.offset ?? 0) : 0, inode };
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
 * Splits complete text (ending in a newline) into its lines, keeping blank ones so each is judged.
 * @param text - The consumed text.
 * @returns The lines, without the empty piece after the final newline.
 */
function splitLines(text: string): string[] {
  const lines = text.split('\n');
  lines.pop(); // the empty piece after the terminating newline
  return lines;
}

/**
 * Reads the saved checkpoint of a file.
 * @param db - The open database.
 * @param file - The file name.
 * @returns The checkpoint, or undefined for a file not seen before.
 */
function loadCheckpoint(db: Db, file: string): Checkpoint | undefined {
  const row = db.prepare('SELECT byte_offset, inode, prefix_hash FROM activity_ingest WHERE file = ?').get(file) as
    | { byte_offset: number; inode: string; prefix_hash: string }
    | undefined;
  return row === undefined ? undefined : { offset: row.byte_offset, inode: row.inode, prefixHash: row.prefix_hash };
}

/**
 * Ingests the new complete lines of one audit file in one transaction, then records how far it got
 * and which file that was. A final line without its newline (a write in progress or cut by a crash)
 * is left for next time.
 * @param db - The open database.
 * @param dir - The audit directory.
 * @param file - The file name in it.
 * @returns The counts for this file.
 */
function ingestFile(db: Db, dir: string, file: string): ReconcileResult {
  const chunk = readFrom(join(dir, file), loadCheckpoint(db, file));
  if (chunk === undefined) return { ingested: 0, duplicates: 0, rejected: 0 };
  const unread = chunk.all.subarray(chunk.start);
  const lastNewline: number = unread.lastIndexOf(0x0a);
  const consumed: number = lastNewline + 1; // bytes up to and including the last newline
  const start: number = chunk.start;
  const nextOffset: number = start + consumed;
  const counts = { ingested: 0, duplicates: 0, rejected: 0 };
  db.transaction(() => {
    for (const line of splitLines(unread.subarray(0, consumed).toString('utf8'))) {
      const event = parseLine(line);
      if (event === undefined) counts.rejected += 1;
      else if (storeEvent(db, event)) counts.ingested += 1;
      else counts.duplicates += 1;
    }
    db.prepare(
      `INSERT INTO activity_ingest (file, byte_offset, inode, prefix_hash) VALUES (?, ?, ?, ?)
       ON CONFLICT (file) DO UPDATE SET byte_offset = excluded.byte_offset, inode = excluded.inode, prefix_hash = excluded.prefix_hash`,
    ).run(file, nextOffset, chunk.inode, hashBytes(chunk.all.subarray(0, nextOffset)));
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
