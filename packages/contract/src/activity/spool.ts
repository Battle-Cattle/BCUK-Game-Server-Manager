import { closeSync, constants, existsSync, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, readSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { redactDetails } from './redact.ts';
import { isValidActivityEvent } from './details.ts';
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

/**
 * Appends one event to the supervisor's append-only JSONL audit directory, so a supervisor event
 * is kept even when the API is down; the API reconciles the files when it returns (#21). One
 * supervisor process writes this directory, synchronously. The record goes in append mode and is
 * flushed; if an earlier crash left a final line without its newline, a newline is written first so
 * the new event is never joined to it (the reader rejects the broken line and keeps the new one).
 * A short write is completed or reported as an error, never acknowledged. The file is opened without
 * following a symlink, as the reader skips one. The directory entries of the file and of the audit
 * directory are flushed on every append, not only when this call created them: a path that exists is no
 * proof an earlier flush finished, and the file or directory may have been deleted and recreated, so an
 * acknowledged record survives a power cut. An event whose `details` do not match its type's closed
 * schema is refused before anything is written, and `details` is redacted here too.
 * @param dir - The audit directory (created owner-only when absent; its parent must already exist, as the deployment provides it, so no ancestor of unknown durability is ever created here).
 * @param event - The event; its `source` should be `supervisor`.
 * @param write - The write call; tests replace it to simulate short writes.
 * @throws {Error} When the event does not match its schema; the message never includes its values.
 */
export function appendAuditLine(dir: string, event: ActivityEvent, write: WriteFn = (fd, bytes) => writeSync(fd, bytes)): void {
  if (!isValidActivityEvent(event)) throw new Error('event does not match the activity schema');
  if (!existsSync(dir)) mkdirSync(dir, { mode: 0o750 });
  const safe: ActivityEvent = event.details === undefined ? event : { ...event, details: redactDetails(event.details) };
  const file = join(dir, spoolFileName(event.occurredAt));
  const fd = openSync(file, constants.O_RDWR | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o640);
  try {
    const line = Buffer.from(`${JSON.stringify(safe)}\n`);
    writeAll(fd, hasUnfinishedTail(fd) ? Buffer.concat([Buffer.from('\n'), line]) : line, write);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  syncDirectory(dir);
  syncDirectory(dirname(dir));
}

/**
 * Whether a line of a file is the event with an ID.
 * @param line - The line.
 * @param id - The event's ID.
 * @returns True for a whole JSON record with that ID.
 */
function isEvent(line: string, id: string): boolean {
  try {
    return (JSON.parse(line) as { readonly id?: unknown } | null)?.id === id;
  } catch {
    return false;
  }
}

/**
 * Makes sure an event appended earlier, perhaps by a call that then failed, is ended and durable: the
 * reader takes only a line with its newline, and a written line may not have been flushed. Nothing is
 * appended but a missing newline.
 * @param dir - The audit directory.
 * @param event - The event.
 * @returns False when its file holds no whole record of it.
 * @throws {Error} When the file cannot be read or flushed.
 */
export function confirmAuditLine(dir: string, event: Pick<ActivityEvent, 'id' | 'occurredAt'>): boolean {
  let fd: number;
  try {
    fd = openSync(join(dir, spoolFileName(event.occurredAt)), constants.O_RDWR | constants.O_APPEND | constants.O_NOFOLLOW);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw error;
  }
  try {
    const lines = readFileSync(fd, 'utf8').split('\n');
    const found = lines.findIndex((line) => isEvent(line, event.id));
    if (found === -1) return false;
    if (found === lines.length - 1) writeAll(fd, Buffer.from('\n'), (handle, bytes) => writeSync(handle, bytes));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  syncDirectory(dir);
  syncDirectory(dirname(dir));
  return true;
}
