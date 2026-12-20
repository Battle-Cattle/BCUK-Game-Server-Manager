import { fstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Db } from '../db/database.ts';
import { closeQuietly, CHUNK_BYTES, isErrno, openPlainFile, readNewLines, startingPoint, type Checkpoint } from './audit-file.ts';
import { parseLine, type LineSink } from './lines.ts';
import { storeEvent } from './log.ts';
import { quarantineLine, QuarantineFullError, type StalledFile } from './quarantine.ts';

/** The monthly audit files the supervisor writes (`appendAuditLine` in the contract). */
const AUDIT_FILE = /^\d{4}-\d{2}\.jsonl$/;

/** What one reconciliation did. */
export interface ReconcileResult {
  /** Events newly stored. */
  readonly ingested: number;
  /** Events already stored (a replay), skipped. */
  readonly duplicates: number;
  /** Complete lines that were not a valid event, skipped. Never includes their content. A non-blank one within the size limit is kept in the quarantine for replay. */
  readonly rejected: number;
  /** Files that could not be read or stored this pass (names only), present only when there were some. Later files were still ingested. */
  readonly failedFiles?: readonly string[];
  /** Files that were read only as far as the last line that fit, because the quarantine is full (names and reason). Their valid events before that line were stored; present only when there were some. See `stalledFiles` for the stored state. */
  readonly stalled?: readonly StalledFile[];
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

/** Counts for one file, and where it stopped when the quarantine had no room. */
interface PassState {
  ingested: number;
  duplicates: number;
  rejected: number;
  /** Whether the pass stopped at a refused line the quarantine had no room for. */
  stalled: boolean;
}

/**
 * Builds the sink that stores each line of one file: a valid event is stored, a refused line is
 * quarantined before the checkpoint passes it, and a refused line with no room stops the pass at
 * the start of that line.
 * @param db - The open database.
 * @param file - The file name.
 * @param pass - Filled in with the counts.
 * @returns The sink.
 */
function makeSink(db: Db, file: string, pass: PassState): LineSink {
  return (line) => {
    const event = line === undefined ? undefined : parseLine(line);
    if (event !== undefined) {
      if (storeEvent(db, event)) pass.ingested += 1;
      else pass.duplicates += 1;
    } else if (!keepRefused(db, file, line)) {
      pass.stalled = true; // nothing of this line was stored; the reader keeps the checkpoint at its start
      return false;
    } else pass.rejected += 1;
    return true;
  };
}

/**
 * Keeps a refused line in the quarantine.
 * @param db - The open database.
 * @param file - The file name.
 * @param line - The line, or undefined for one over the size limit (counted, never copied).
 * @returns False when the quarantine had no room.
 * @throws {Error} Any error other than a full quarantine.
 */
function keepRefused(db: Db, file: string, line: Buffer | undefined): boolean {
  if (line === undefined) return true;
  try {
    quarantineLine(db, file, line);
    return true;
  } catch (error) {
    if (error instanceof QuarantineFullError) return false;
    throw error;
  }
}

/**
 * Ingests the new complete lines of one audit file in one transaction, then records how far it got
 * and which file that was. The file is read in bounded chunks, never whole. When the quarantine has
 * no room for a refused line, the lines before it are kept and the checkpoint stops at the start
 * of that line, so one file with many refused lines cannot hold back its valid events and the next
 * pass continues from there.
 * @param db - The open database.
 * @param dir - The audit directory.
 * @param file - The file name in it.
 * @returns The counts for this file, and `stalled` when it stopped early.
 */
function ingestFile(db: Db, dir: string, file: string): ReconcileResult {
  const none = { ingested: 0, duplicates: 0, rejected: 0 };
  const fd = openPlainFile(join(dir, file));
  if (fd === undefined) return clearStall(db, [file], none); // no longer a regular file: nothing here can be stalled
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return clearStall(db, [file], none);
    const from = startingPoint(fd, stat, loadCheckpoint(db, file), Buffer.alloc(CHUNK_BYTES));
    const pass: PassState = { ingested: 0, duplicates: 0, rejected: 0, stalled: false };
    db.transaction(() => {
      const { offset, digest } = readNewLines(fd, stat.size, from, makeSink(db, file, pass));
      saveCheckpoint(db, file, { offset, inode: String(stat.ino), prefixHash: digest }, pass.stalled);
    });
    const { ingested, duplicates, rejected, stalled } = pass;
    const counts = { ingested, duplicates, rejected };
    return stalled ? { ...counts, stalled: [{ file, reason: 'quarantine_full' }] } : counts;
  } finally {
    closeQuietly(fd);
  }
}

/**
 * The files with a stored stall.
 * @param db - The open database.
 * @returns Their names.
 */
function storedStalls(db: Db): string[] {
  return (db.prepare('SELECT file FROM activity_ingest WHERE stalled IS NOT NULL').all() as { file: string }[]).map((row) => row.file);
}

/**
 * Forgets the stored stall of files that can no longer be read as audit files, so status does not
 * keep reporting them. The checkpoint stays.
 * @param db - The open database.
 * @param files - The file names.
 * @param result - Returned as is.
 * @returns `result`.
 */
function clearStall<T>(db: Db, files: readonly string[], result: T): T {
  for (const file of files) db.prepare('UPDATE activity_ingest SET stalled = NULL WHERE file = ? AND stalled IS NOT NULL').run(file);
  return result;
}

/**
 * Records how far a file was ingested, and whether the pass stopped early for lack of quarantine room.
 * @param db - The open database.
 * @param file - The file name.
 * @param checkpoint - Where it got to.
 * @param stalled - Whether the pass stopped at a line that did not fit.
 */
function saveCheckpoint(db: Db, file: string, checkpoint: Checkpoint, stalled: boolean): void {
  db.prepare(
    `INSERT INTO activity_ingest (file, byte_offset, inode, prefix_hash, stalled) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (file) DO UPDATE SET byte_offset = excluded.byte_offset, inode = excluded.inode, prefix_hash = excluded.prefix_hash, stalled = excluded.stalled`,
  ).run(file, checkpoint.offset, checkpoint.inode, checkpoint.prefixHash, stalled ? 'quarantine_full' : null);
}

/**
 * Brings the supervisor's append-only audit files into the database. Run at API start and again
 * on a timer: events the supervisor wrote while the API was down appear once it returns, in the
 * order written, and a replay stores nothing twice (the event id is the key).
 * @param db - The open database.
 * @param dir - The supervisor's audit directory; absent is not an error.
 * @returns The totals.
 * @throws {Error} When the directory exists but cannot be read, so a permission problem is not mistaken for no events. A single unreadable file is reported in `failedFiles` instead.
 */
export function reconcileSupervisorAudit(db: Db, dir: string): ReconcileResult {
  let names: string[];
  try {
    names = readdirSync(dir).filter((name) => AUDIT_FILE.test(name)).sort();
  } catch (error) {
    if (isErrno(error, ['ENOENT'])) return clearStall(db, storedStalls(db), { ingested: 0, duplicates: 0, rejected: 0 }); // the supervisor has written nothing yet
    throw error; // an unreadable directory must not look like an idle one
  }
  clearStall(db, storedStalls(db).filter((stored) => !names.includes(stored)), undefined); // a deleted file is not stalled
  const total = { ingested: 0, duplicates: 0, rejected: 0 };
  const failedFiles: string[] = [];
  const stalled: StalledFile[] = [];
  for (const name of names) {
    try {
      const part = ingestFile(db, dir, name);
      total.ingested += part.ingested;
      total.duplicates += part.duplicates;
      total.rejected += part.rejected;
      stalled.push(...(part.stalled ?? []));
    } catch {
      failedFiles.push(name); // a failure before the commit rolled it back, so it is retried next pass; the rest carry on
    }
  }
  return {
    ...total,
    ...(failedFiles.length === 0 ? {} : { failedFiles }),
    ...(stalled.length === 0 ? {} : { stalled }),
  };
}
