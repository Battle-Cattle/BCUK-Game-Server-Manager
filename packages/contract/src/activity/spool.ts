import { closeSync, existsSync, fstatSync, fsyncSync, mkdirSync, openSync, readSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { redactDetails } from './redact.ts';
import type { ActivityEvent } from './events.ts';

/** The write call, replaceable so a test can make it write short. */
type WriteFn = (fd: number, bytes: Uint8Array) => number;

/**
 * The monthly file an event belongs to, `YYYY-MM.jsonl` (ADR 0002 section 6).
 * @param occurredAt - The event's ISO 8601 time.
 * @returns The file name.
 */
export function spoolFileName(occurredAt: string): string {
  return `${occurredAt.slice(0, 7)}.jsonl`;
}

/**
 * Whether the file ends in the middle of a line, as a crash during an earlier append leaves it.
 * @param fd - The open file.
 * @returns True when the last byte is not a newline.
 */
function hasUnfinishedTail(fd: number): boolean {
  const size = fstatSync(fd).size;
  if (size === 0) return false;
  const last = Buffer.alloc(1);
  readSync(fd, last, 0, 1, size - 1);
  return last[0] !== 0x0a;
}

/**
 * Writes all of the bytes, continuing after a short write and failing when no progress is made.
 * @param fd - The open file.
 * @param bytes - What to write.
 * @param write - The write call.
 * @throws {Error} When the file accepts no more bytes before the record is complete.
 */
function writeAll(fd: number, bytes: Buffer, write: WriteFn): void {
  let done: number = 0;
  while (done < bytes.length) {
    const wrote: number = write(fd, bytes.subarray(done));
    if (wrote <= 0) throw new Error('audit file did not accept the whole record');
    done += wrote;
  }
}

/**
 * Flushes a directory so an entry created in it survives a power cut.
 * @param dir - The directory.
 */
function syncDirectory(dir: string): void {
  const fd = openSync(dir, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Paths whose entry in their parent directory may not be flushed yet; kept until a flush succeeds. */
const unflushed = new Set<string>();

/** Paths this process has already flushed (or has seen flushed), so a later append need not repeat it. */
const flushed = new Set<string>();

/**
 * The directories a recursive create of `dir` would make, innermost first.
 * @param dir - The directory about to be created.
 * @returns Those that do not exist yet.
 */
function missingDirectories(dir: string): string[] {
  const missing: string[] = [];
  let current = dir;
  while (!existsSync(current)) {
    missing.push(current);
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return missing;
}

/**
 * Notes the paths whose parent-directory entry this append must flush: every directory it creates, and
 * the directory and file when this process has not flushed them. Existence alone is no proof: an
 * earlier call may have created a path and then failed before the flush, and a restart forgets that.
 * @param dir - The audit directory.
 * @param file - The monthly file.
 */
function markUnflushed(dir: string, file: string): void {
  for (const path of missingDirectories(dir)) unflushed.add(path);
  for (const path of [dir, file]) if (!flushed.has(path)) unflushed.add(path);
}

/** Flushes the parent directory of each marked path, keeping any whose flush fails marked. */
function flushMarked(): void {
  for (const path of unflushed) {
    syncDirectory(dirname(path));
    unflushed.delete(path);
    flushed.add(path);
  }
}

/**
 * Appends one event to the supervisor's append-only JSONL audit directory, so a supervisor event
 * is kept even when the API is down; the API reconciles the files when it returns (#21). One
 * supervisor process writes this directory, synchronously. The record goes in append mode and is
 * flushed; if an earlier crash left a final line without its newline, a newline is written first so
 * the new event is never joined to it (the reader rejects the broken line and keeps the new one).
 * A short write is completed or reported as an error, never acknowledged. When this call creates the
 * monthly file or any directory, those entries are flushed too (and again on a retry or after a restart,
 * since a path that exists is no proof an earlier flush finished), so an acknowledged first record
 * survives a power cut. `details` is redacted here too.
 * @param dir - The audit directory (created owner-only when absent).
 * @param event - The event; its `source` should be `supervisor`.
 * @param write - The write call; tests replace it to simulate short writes.
 */
export function appendAuditLine(dir: string, event: ActivityEvent, write: WriteFn = (fd, bytes) => writeSync(fd, bytes)): void {
  markUnflushed(dir, join(dir, spoolFileName(event.occurredAt)));
  mkdirSync(dir, { recursive: true, mode: 0o750 });
  const safe: ActivityEvent = event.details === undefined ? event : { ...event, details: redactDetails(event.details) };
  const file = join(dir, spoolFileName(event.occurredAt));
  const fd = openSync(file, 'a+', 0o640);
  try {
    const line = Buffer.from(`${JSON.stringify(safe)}\n`);
    writeAll(fd, hasUnfinishedTail(fd) ? Buffer.concat([Buffer.from('\n'), line]) : line, write);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  flushMarked();
}
