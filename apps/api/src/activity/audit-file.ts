import { createHash, type Hash } from 'node:crypto';
import { closeSync, constants, openSync, readSync, type Stats } from 'node:fs';
import { feedLines, newLineState, type LineSink } from './lines.ts';

/** What was recorded about a file when it was last ingested. */
export interface Checkpoint {
  readonly offset: number;
  readonly inode: string;
  /** SHA-256 of the first `offset` bytes. */
  readonly prefixHash: string;
}

/** Bytes read from the file at a time; with `MAX_LINE_BYTES` this bounds the memory of one pass. */
export const CHUNK_BYTES = 64 * 1024;

/**
 * Opens a file for reading without following a symlink or waiting on a pipe.
 * @param path - The file.
 * @returns The descriptor, or undefined when the file is gone or is a symlink.
 */
export function openPlainFile(path: string): number | undefined {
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
export function isErrno(error: unknown, codes: readonly string[]): boolean {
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
export function startingPoint(fd: number, stat: Stats, saved: Checkpoint | undefined, buffer: Buffer): { start: number; hash: Hash } {
  if (saved?.inode === String(stat.ino) && stat.size >= saved.offset) {
    const hash = hashPrefix(fd, saved.offset, buffer);
    if (hash?.copy().digest('hex') === saved.prefixHash) return { start: saved.offset, hash };
  }
  return { start: 0, hash: createHash('sha256') };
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
 * @param sink - Receives each complete line; returning false stops the read.
 * @returns The offset after the last newline and the hash of the bytes before it (when the sink stopped the read, the start of the line it stopped at and the hash of the bytes before it).
 */
export function readNewLines(fd: number, end: number, from: { start: number; hash: Hash }, sink: LineSink): { offset: number; digest: string; stopped: boolean } {
  const buffer = Buffer.alloc(CHUNK_BYTES);
  const state = newLineState();
  const { hash } = from;
  let committed = hash.copy();
  let offset = from.start;
  let position = from.start;
  while (position < end) {
    const read: number = readSync(fd, buffer, 0, Math.min(CHUNK_BYTES, end - position), position);
    if (read === 0) break;
    const data = buffer.subarray(0, read);
    if (!feedLines(state, data, sink)) return stoppedAt(from.start + state.lineStart, position, data, hash, committed);
    const lastNewline: number = data.lastIndexOf(0x0a);
    const upToNewline: number = lastNewline + 1;
    hash.update(data.subarray(0, upToNewline));
    if (upToNewline > 0) {
      committed = hash.copy();
      offset = position + upToNewline;
    }
    hash.update(data.subarray(upToNewline));
    position += read;
  }
  return { offset, digest: committed.digest('hex'), stopped: false };
}

/**
 * The checkpoint when the sink stopped the read at the start of a line: the offset and the hash of
 * exactly the bytes before it, taken from the bytes that were read, never from a later read of the file.
 * @param lineStart - The offset where the stopping line began.
 * @param position - The offset of the current chunk.
 * @param data - The current chunk (not yet hashed).
 * @param hash - The running hash of every byte before the chunk.
 * @param committed - The hash as of the last newline before the chunk.
 * @returns The offset and digest.
 */
function stoppedAt(lineStart: number, position: number, data: Buffer, hash: Hash, committed: Hash): { offset: number; digest: string; stopped: true } {
  const inChunk: number = lineStart - position;
  const digest = inChunk <= 0 ? committed.digest('hex') : hash.update(data.subarray(0, inChunk)).digest('hex'); // a line begun in an earlier chunk starts at the last newline there
  return { offset: lineStart, digest, stopped: true };
}

/**
 * Closes a read-only descriptor. A close error must not discard a pass that already committed.
 * @param fd - The descriptor.
 */
export function closeQuietly(fd: number): void {
  try {
    closeSync(fd);
  } catch {
    // Nothing is written through this descriptor and the data is already read and stored.
  }
}

