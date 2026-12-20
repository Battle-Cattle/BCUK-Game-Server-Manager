import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, mkdirSync, openSync, readSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { Db } from '../db/database.ts';
import { parseLine } from './lines.ts';
import { storedEventMatches, storeEvent } from './log.ts';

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

/** What the quarantine holds, for the supervisor health or status path. Counts only, never a line. */
export interface QuarantineStatus {
  readonly lines: number;
  readonly bytes: number;
}

/** An audit file whose last pass stopped before its end, and why. Names only. */
export interface StalledFile {
  readonly file: string;
  readonly reason: 'quarantine_full';
}

/** What is known about one held line without its text. */
export interface QuarantinedLineInfo {
  /** SHA-256 of the line, the key to export or release it. */
  readonly hash: string;
  readonly bytes: number;
  readonly quarantinedAt: string;
  /** Every audit file it was seen in. */
  readonly files: readonly string[];
}

/** What a replay did. */
export interface ReplayResult {
  /** Lines now stored as events and removed from the quarantine. */
  readonly replayed: number;
  /** Lines whose event was already stored; removed. */
  readonly duplicates: number;
  /** Lines the reader still refuses; kept. */
  readonly remaining: number;
  /** Lines the reader accepts whose event id is stored with different content; kept for review, never released by replay. */
  readonly conflicts: number;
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
 * Lists the audit files whose last pass stopped early, separately from how full the quarantine is.
 * @param db - The open database.
 * @returns The stalled files, by name, with the reason.
 */
export function stalledFiles(db: Db): StalledFile[] {
  const rows = db.prepare('SELECT file, stalled FROM activity_ingest WHERE stalled IS NOT NULL ORDER BY file').all() as { file: string; stalled: StalledFile['reason'] }[];
  return rows.map((row) => ({ file: row.file, reason: row.stalled }));
}

/**
 * Lists the held lines by hash with their size, time and source files, never their text.
 * @param db - The open database.
 * @returns The held lines, oldest first.
 */
export function listQuarantine(db: Db): QuarantinedLineInfo[] {
  const rows = db.prepare('SELECT line_hash, length(line) AS bytes, quarantined_at FROM activity_quarantine ORDER BY quarantined_at, line_hash').all() as {
    line_hash: string;
    bytes: number;
    quarantined_at: string;
  }[];
  const files = db.prepare('SELECT file FROM activity_quarantine_source WHERE line_hash = ? ORDER BY file');
  return rows.map((row) => ({
    hash: row.line_hash,
    bytes: row.bytes,
    quarantinedAt: row.quarantined_at,
    files: (files.all(row.line_hash) as { file: string }[]).map((entry) => entry.file),
  }));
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
  if (db.prepare('SELECT 1 FROM activity_quarantine WHERE line_hash = ?').get(hash) === undefined) {
    const held = quarantineStatus(db);
    const size: number = line.length;
    if (held.lines >= MAX_QUARANTINED_LINES || held.bytes + size > MAX_QUARANTINED_BYTES) throw new QuarantineFullError();
    db.prepare('INSERT INTO activity_quarantine (line_hash, line, quarantined_at) VALUES (?, ?, ?)').run(hash, line, new Date().toISOString());
  }
  db.prepare('INSERT OR IGNORE INTO activity_quarantine_source (line_hash, file) VALUES (?, ?)').run(hash, file); // every file it was seen in, not only the first
}

/**
 * Reads the quarantined lines again with the current reader. A line it now accepts is stored once
 * and removed, unless its event id is already stored with different content: that is an identity
 * conflict, counted and kept. A line it still refuses stays. Run after a reader change that widens
 * what is accepted.
 * @param db - The open database.
 * @returns What was replayed, what remains and what conflicts.
 */
export function replayQuarantine(db: Db): ReplayResult {
  let rows: { line_hash: string; line: Uint8Array }[] = [];
  let replayed = 0;
  let duplicates = 0;
  let conflicts = 0;
  db.transaction(() => {
    rows = db.prepare('SELECT line_hash, line FROM activity_quarantine ORDER BY quarantined_at, line_hash').all() as typeof rows; // read under the write lock: a line released meanwhile is not stored from a stale list
    for (const row of rows) {
      const event = parseLine(Buffer.from(row.line));
      if (event === undefined) continue;
      if (storeEvent(db, event)) replayed += 1;
      else if (storedEventMatches(db, event)) duplicates += 1;
      else {
        conflicts += 1;
        continue; // same id, different content: custody is not released
      }
      db.prepare('DELETE FROM activity_quarantine WHERE line_hash = ?').run(row.line_hash);
    }
  });
  return { replayed, duplicates, conflicts, remaining: rows.length - replayed - duplicates - conflicts };
}

/** What an authorised disposition did. Never includes the line. */
export interface ReleasedLine {
  readonly hash: string;
  readonly bytes: number;
  /** The evidence file the line was copied to. */
  readonly evidenceFile: string;
}

/**
 * Preserves a held line outside the database, then releases its row so the capacity can be used
 * again. The caller authorises this (an operator action): the library only guarantees the order.
 * The line is written to `<dir>/<hash>.line` (owner-only, never overwritten), flushed together with
 * its directory, and read back and compared before the row is removed. Retrying after a failure is
 * safe: an evidence file with the same bytes is accepted.
 * @param db - The open database.
 * @param hash - The held line's hash, from {@link listQuarantine}.
 * @param dir - The evidence directory (created owner-only when absent); a relative path is resolved against the working directory.
 * @returns What was released (`evidenceFile` is the canonical path, symlinks resolved), or undefined when no line has that hash or another call took it first.
 * @throws {Error} When the evidence cannot be written or does not match, in which case the row is kept.
 */
export function exportAndReleaseLine(db: Db, hash: string, dir: string): ReleasedLine | undefined {
  const row = db.prepare('SELECT line FROM activity_quarantine WHERE line_hash = ?').get(hash) as { line: Uint8Array } | undefined;
  if (row === undefined) return undefined;
  const bytes = Buffer.from(row.line);
  const evidenceDir = makeDurableDirectory(resolve(dir)); // the canonical path: the receipt names a path whose every entry was flushed, not one through a symlink
  const evidenceFile = join(evidenceDir, `${hash}.line`);
  writeEvidence(evidenceFile, bytes, evidenceDir);
  const removed = db.prepare('DELETE FROM activity_quarantine WHERE line_hash = ?').run(hash); // its source rows go with it
  return removed.changes === 0 ? undefined : { hash, bytes: bytes.length, evidenceFile }; // another release or replay took it first: nothing was released here
}

/**
 * Creates the evidence directory (owner-only) and flushes its parent and every ancestor above it, on
 * every call, so a retry after a failed flush still makes the whole path durable (it cannot tell
 * which entries an earlier attempt created). Every flush must succeed: a containing directory that
 * cannot be opened keeps the row, so the evidence path is never released unflushed.
 * @param dir - The directory (absolute).
 * @returns Its canonical path, with every symlink in `dir` resolved.
 * @throws {Error} When the directory cannot be created or any directory above it cannot be flushed.
 */
function makeDurableDirectory(dir: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const real = realpathSync(dir); // the entries that name it are in the real chain, not in a symlink's
  const stat = statSync(real);
  const owner = process.getuid?.();
  if ((owner !== undefined && stat.uid !== owner) || (stat.mode & 0o022) !== 0) throw new Error('the evidence directory must be owned by this process and not writable by others; the row was kept');
  for (let parent = dirname(real), child = real; parent !== child; child = parent, parent = dirname(parent)) flushDirectory(parent);
  return real;
}

/**
 * Flushes a directory's entries to disk.
 * @param dir - The directory.
 */
function flushDirectory(dir: string): void {
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Writes the evidence file, or accepts an earlier copy of the same bytes, and flushes the file and
 * its directory. An existing entry must be an owner-only regular file (a symlink is refused).
 * @param path - The file to write.
 * @param bytes - The line's bytes.
 * @param dir - Its directory.
 * @throws {Error} When the file exists with other bytes, other access or another type, or cannot be flushed.
 */
function writeEvidence(path: string, bytes: Buffer, dir: string): void {
  createEvidence(path, bytes);
  verifyExistingEvidence(path, bytes); // a new file is read back too, and an earlier attempt's file is flushed again, as it may not have been
  flushDirectory(dir);
}

/**
 * Creates the evidence file with the line's bytes, unless one is already there (an earlier attempt's,
 * checked afterwards). A file this call created and could not finish writing is removed again, so a
 * partial write does not make every retry refuse; a crash can still leave one (see the schema guide).
 * @param path - The file to create.
 * @param bytes - The line's bytes.
 * @throws {Error} When the file cannot be created, written or flushed.
 */
function createEvidence(path: string, bytes: Buffer): void {
  let fd: number;
  try {
    fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'EEXIST') return;
    throw error;
  }
  let failure: Error | undefined;
  try {
    writeFileSync(fd, bytes); // writes all of it or throws
    fsyncSync(fd);
  } catch (error) {
    failure = asError(error);
  }
  try {
    closeSync(fd);
  } catch (error) {
    failure ??= asError(error); // the write's own error, if there was one, is the one to report
  }
  if (failure === undefined) return;
  try {
    rmSync(path, { force: true }); // created here, so it is ours to remove
  } catch (cleanup) {
    throw new Error(`${errorMessage(failure)}; the partial evidence file could not be removed (${errorMessage(cleanup)}); isolate it before retrying`, { cause: cleanup });
  }
  throw failure;
}

/**
 * A thrown value as an Error.
 * @param error - What was thrown.
 * @returns It, or an Error holding its text.
 */
function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/**
 * The message of a thrown value.
 * @param error - What was thrown.
 * @returns Its message.
 */
function errorMessage(error: unknown): string {
  return asError(error).message;
}

/**
 * Reads an evidence file back through one descriptor, checks it, and flushes it.
 * @param path - The file.
 * @param bytes - The bytes it must hold.
 * @throws {Error} When it is not an owner-only regular file of this process with exactly these bytes (its size is checked before it is read).
 */
function verifyExistingEvidence(path: string, bytes: Buffer): void {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); // a symlink fails here, and a pipe opens at once so the type check below rejects it
  try {
    const stat = fstatSync(fd);
    const owner = process.getuid?.();
    if (!stat.isFile() || (stat.mode & 0o077) !== 0 || (owner !== undefined && stat.uid !== owner)) throw new Error('the evidence file is not an owner-only regular file of this process; the row was kept');
    const expected: number = bytes.length; // annotated: a Buffer's length is untyped under Qlty's lint, which refuses `+` on it
    if (stat.size !== expected || !readAtMost(fd, expected + 1).equals(bytes)) throw new Error('the evidence file does not match the held line; the row was kept');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Reads up to `limit` bytes from a descriptor, so a file that grows while it is read is never
 * loaded whole.
 * @param fd - The open file.
 * @param limit - The most bytes to read.
 * @returns What was read (shorter at end of file).
 */
function readAtMost(fd: number, limit: number): Buffer {
  const buffer = Buffer.alloc(limit);
  let filled = 0;
  while (filled < limit) {
    const count: number = readSync(fd, buffer, filled, limit - filled, filled);
    if (count === 0) break;
    filled += count;
  }
  return buffer.subarray(0, filled);
}
