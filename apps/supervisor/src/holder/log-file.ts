import { closeSync, constants, fchmodSync, fstatSync, openSync, readSync, renameSync, rmSync, writeSync } from 'node:fs';
import { type HolderLine, parseHolderLine } from '@gsm/contract/launch';

/** Reading and writing one console log file. */

/** Readable by the supervisor's group, like the run records (ADR 0002 section 4). */
const FILE_MODE = 0o640;
/** A link is not followed and a FIFO does not block; the game runs as this user and could leave either. */
export const SAFE = constants.O_NOFOLLOW | constants.O_NONBLOCK;
/** Read at a time: enough to hold any whole line, which is under 25 KiB even when every character is escaped. */
const TAIL_BYTES = 64 * 1024;

/** The open `console.log`. */
export interface Current {
  readonly fd: number;
  size: number;
}

/**
 * The last bytes of an open file.
 * @param fd - The file.
 * @param size - Its size.
 * @param most - How many bytes at most.
 * @returns The end of the file.
 */
export function tail(fd: number, size: number, most = TAIL_BYTES): Buffer {
  const buffer = Buffer.alloc(Math.min(size, most));
  const length = readSync(fd, buffer, 0, buffer.length, size - buffer.length);
  return buffer.subarray(0, length);
}

/**
 * Reads an open file backwards, a piece at a time, so a large one is never held whole.
 * @param fd - The file.
 * @param size - Its size.
 * @returns Its last whole entry, or undefined when it has none.
 */
export function lastEntry(fd: number, size: number): HolderLine | undefined {
  let carried = Buffer.alloc(0);
  for (let end = size; end > 0; end -= TAIL_BYTES) {
    const data = Buffer.concat([tail(fd, end), carried]);
    // Up to its first line break a piece may hold the end of a line that begins in the one before.
    const begins = end > TAIL_BYTES ? data.indexOf(0x0a) + 1 : 0;
    const lines = data.subarray(begins).toString('utf8').split('\n');
    const last = lines.map(parseHolderLine).findLast((line) => line !== undefined);
    if (last !== undefined) return last;
    // More than a piece without a break is no entry, and is not kept.
    carried = data.subarray(0, begins > TAIL_BYTES ? 0 : begins);
  }
  return undefined;
}

/**
 * The sequence number of a file's last whole entry, looking further back while the end holds none.
 * @param path - A log file.
 * @returns The number, or undefined when there is no file or no entry in it.
 * @throws {Error} When the file is there but cannot be read, so its numbers are not started again.
 */
export function lastSeq(path: string): number | undefined {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | SAFE);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile()) return undefined;
    return lastEntry(fd, stats.size)?.seq;
  } finally {
    closeSync(fd);
  }
}

/**
 * Writes all of a buffer, counting what reached the file even when the rest fails.
 * @param file - The open log.
 * @param data - What to write.
 */
export function writeAll(file: Current, data: Buffer): void {
  for (let written = 0; written < data.length; ) {
    const count = writeSync(file.fd, data, written);
    written += count;
    file.size += count;
  }
}

/**
 * Opens `console.log` for appending, ending a line that an earlier holder left unfinished.
 * @param path - The file.
 * @returns The open file.
 * @throws {Error} When it cannot be opened or is not a regular file.
 */
export function openCurrent(path: string): Current {
  const fd = openSync(path, constants.O_RDWR | constants.O_APPEND | constants.O_CREAT | SAFE, FILE_MODE);
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile()) throw new Error('the console log is not a regular file');
    fchmodSync(fd, FILE_MODE);
    const file = { fd, size: stats.size };
    if (file.size > 0 && tail(fd, file.size).at(-1) !== 0x0a) writeAll(file, Buffer.from('\n'));
    return file;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

/**
 * Runs a clean-up after a failure, without letting it take the place of that failure.
 * @param cleanUp - The clean-up.
 */
export function quietly(cleanUp: () => void): void {
  try {
    cleanUp();
  } catch {
    // The first failure says more.
  }
}

/**
 * Puts new contents in place of a file in one step, so it is never seen empty or half written.
 * @param path - The file.
 * @param data - Its contents.
 */
export function replace(path: string, data: Buffer): void {
  const temporary = `${path}.tmp`;
  const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | SAFE, FILE_MODE);
  try {
    try {
      fchmodSync(fd, FILE_MODE);
      writeAll({ fd, size: 0 }, data);
    } catch (error) {
      quietly(() => {
        closeSync(fd);
      });
      throw error;
    }
    closeSync(fd);
    renameSync(temporary, path);
  } catch (error) {
    // Left there it would be a file beyond the count; the next start removes what cannot be removed now.
    quietly(() => {
      rmSync(temporary, { force: true });
    });
    throw error;
  }
}
