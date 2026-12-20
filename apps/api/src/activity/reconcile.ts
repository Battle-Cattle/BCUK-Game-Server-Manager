import { createHash, type Hash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readdirSync, readSync, type Stats } from 'node:fs';
import { join } from 'node:path';
import { isValidActivityEvent, type ActivityEvent } from '@gsm/contract';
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
  /** Files that could not be read or stored this pass (names only), present only when there were some. Later files were still ingested. */
  readonly failedFiles?: readonly string[];
}

/** What was recorded about a file when it was last ingested. */
interface Checkpoint {
  readonly offset: number;
  readonly inode: string;
  /** SHA-256 of the first `offset` bytes. */
  readonly prefixHash: string;
}

/** Bytes read from the file at a time; with `MAX_LINE_BYTES` this bounds the memory of one pass. */
const CHUNK_BYTES = 64 * 1024;

/** The longest line kept for parsing. A longer one is rejected without being held in memory. */
const MAX_LINE_BYTES = 1024 * 1024;

/** Where a pass is in the lines of a file: the unfinished line so far, or skipping an oversize one. */
interface LineState {
  parts: Buffer[];
  bytes: number;
  skipping: boolean;
}

/** Receives each complete line's text, or undefined for a line over the limit. */
type LineSink = (line: string | undefined) => void;

/**
 * Opens a file for reading without following a symlink or waiting on a pipe.
 * @param path - The file.
 * @returns The descriptor, or undefined when the file is gone or is a symlink.
 */
function openPlainFile(path: string): number | undefined {
  try {
    return openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (isErrno(error, ['ENOENT', 'ELOOP', 'ENXIO'])) return undefined; // vanished since it was listed, a symlink, or a socket
    throw error;
  }
}

/**
 * Whether an error is a system error with one of the codes.
 * @param error - The caught value.
 * @param codes - The error codes.
 * @returns True when it matches.
 */
function isErrno(error: unknown, codes: readonly string[]): boolean {
  return error instanceof Error && 'code' in error && typeof error.code === 'string' && codes.includes(error.code);
}

/**
 * Hashes the first `length` bytes of a file in chunks, so the file is never held whole.
 * @param fd - The open file.
 * @param length - How many leading bytes to hash.
 * @param buffer - The reusable read buffer.
 * @returns The running hash, or undefined when the file is shorter than that.
 */
function hashPrefix(fd: number, length: number, buffer: Buffer): Hash | undefined {
  const hash = createHash('sha256');
  let position = 0;
  while (position < length) {
    const read: number = readSync(fd, buffer, 0, Math.min(buffer.length, length - position), position);
    if (read === 0) return undefined;
    hash.update(buffer.subarray(0, read));
    position += read;
  }
  return hash;
}

/**
 * Works out where to start in an open file: after the saved offset when the file is still the one
 * the checkpoint described (same inode, at least as long, every ingested byte unchanged), else at
 * the start. A replacement or an in-place rewrite is therefore read again from the beginning.
 * @param fd - The open file.
 * @param stat - Its stat.
 * @param saved - The checkpoint, if any.
 * @param buffer - The reusable read buffer.
 * @returns The offset to start at and the hash of the bytes before it.
 */
function startingPoint(fd: number, stat: Stats, saved: Checkpoint | undefined, buffer: Buffer): { start: number; hash: Hash } {
  if (saved?.inode === String(stat.ino) && stat.size >= saved.offset) {
    const hash = hashPrefix(fd, saved.offset, buffer);
    if (hash?.copy().digest('hex') === saved.prefixHash) return { start: saved.offset, hash };
  }
  return { start: 0, hash: createHash('sha256') };
}

/**
 * Keeps the end of a chunk that has no newline yet, unless the line is already too long.
 * @param state - The line state.
 * @param tail - The bytes after the last newline in the chunk.
 */
function holdTail(state: LineState, tail: Buffer): void {
  const length: number = tail.length;
  if (state.skipping || length === 0) return;
  if (state.bytes + length > MAX_LINE_BYTES) {
    state.parts = [];
    state.bytes = 0;
    state.skipping = true;
    return;
  }
  state.parts.push(Buffer.from(tail)); // a copy: the read buffer is reused
  state.bytes += length;
}

/**
 * Finishes the current line with the bytes up to a newline.
 * @param state - The line state.
 * @param last - The line's final piece, without the newline.
 * @param sink - Receives the line.
 */
function finishLine(state: LineState, last: Buffer, sink: LineSink): void {
  const length: number = last.length;
  const tooLong = state.skipping || state.bytes + length > MAX_LINE_BYTES;
  sink(tooLong ? undefined : Buffer.concat([...state.parts, last]).toString('utf8'));
  state.parts = [];
  state.bytes = 0;
  state.skipping = false;
}

/**
 * Feeds one chunk of bytes through the line state, sending each completed line to the sink.
 * @param state - The line state.
 * @param data - The chunk.
 * @param sink - Receives each complete line.
 */
function feedLines(state: LineState, data: Buffer, sink: LineSink): void {
  let from = 0;
  for (let newline = data.indexOf(0x0a, from); newline !== -1; newline = data.indexOf(0x0a, from)) {
    finishLine(state, data.subarray(from, newline), sink);
    const next: number = newline;
    from = next + 1;
  }
  holdTail(state, data.subarray(from));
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
    return isValidActivityEvent(candidate) ? candidate : undefined;
  } catch {
    return undefined;
  }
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
 * Reads the new bytes of an open file in chunks, up to its size at the start of the pass, handing
 * complete lines on. Tracks the hash and offset as of the last newline, so a final line without its
 * newline (a write in progress or cut by a crash) is left for next time.
 * @param fd - The open file.
 * @param end - Where to stop reading.
 * @param from - Where to start, with the hash of the bytes before it.
 * @param from.start - The offset to start at.
 * @param from.hash - The hash of the bytes before it.
 * @param sink - Receives each complete line.
 * @returns The offset after the last newline and the hash of the bytes before it.
 */
function readNewLines(fd: number, end: number, from: { start: number; hash: Hash }, sink: LineSink): { offset: number; digest: string } {
  const buffer = Buffer.alloc(CHUNK_BYTES);
  const state: LineState = { parts: [], bytes: 0, skipping: false };
  const { hash } = from;
  let committed = hash.copy();
  let offset = from.start;
  let position = from.start;
  while (position < end) {
    const read: number = readSync(fd, buffer, 0, Math.min(CHUNK_BYTES, end - position), position);
    if (read === 0) break;
    const data = buffer.subarray(0, read);
    const lastNewline: number = data.lastIndexOf(0x0a);
    const upToNewline: number = lastNewline + 1;
    hash.update(data.subarray(0, upToNewline));
    if (upToNewline > 0) {
      committed = hash.copy();
      offset = position + upToNewline;
    }
    hash.update(data.subarray(upToNewline));
    feedLines(state, data, sink);
    position += read;
  }
  return { offset, digest: committed.digest('hex') };
}

/**
 * Ingests the new complete lines of one audit file in one transaction, then records how far it got
 * and which file that was. The file is read in bounded chunks, never whole.
 * @param db - The open database.
 * @param dir - The audit directory.
 * @param file - The file name in it.
 * @returns The counts for this file.
 */
function ingestFile(db: Db, dir: string, file: string): ReconcileResult {
  const counts = { ingested: 0, duplicates: 0, rejected: 0 };
  const fd = openPlainFile(join(dir, file));
  if (fd === undefined) return counts;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return counts;
    const from = startingPoint(fd, stat, loadCheckpoint(db, file), Buffer.alloc(CHUNK_BYTES));
    db.transaction(() => {
      const sink: LineSink = (line) => {
        const event = line === undefined ? undefined : parseLine(line);
        if (event === undefined) counts.rejected += 1;
        else if (storeEvent(db, event)) counts.ingested += 1;
        else counts.duplicates += 1;
      };
      const { offset, digest } = readNewLines(fd, stat.size, from, sink);
      db.prepare(
        `INSERT INTO activity_ingest (file, byte_offset, inode, prefix_hash) VALUES (?, ?, ?, ?)
         ON CONFLICT (file) DO UPDATE SET byte_offset = excluded.byte_offset, inode = excluded.inode, prefix_hash = excluded.prefix_hash`,
      ).run(file, offset, String(stat.ino), digest);
    });
    return counts;
  } finally {
    closeSync(fd);
  }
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
    if (isErrno(error, ['ENOENT'])) return { ingested: 0, duplicates: 0, rejected: 0 }; // the supervisor has written nothing yet
    throw error; // an unreadable directory must not look like an idle one
  }
  const total = { ingested: 0, duplicates: 0, rejected: 0 };
  const failedFiles: string[] = [];
  for (const name of names) {
    try {
      const part = ingestFile(db, dir, name);
      total.ingested += part.ingested;
      total.duplicates += part.duplicates;
      total.rejected += part.rejected;
    } catch {
      failedFiles.push(name); // its transaction rolled back, so it is retried next pass; the rest carry on
    }
  }
  return failedFiles.length === 0 ? total : { ...total, failedFiles };
}
