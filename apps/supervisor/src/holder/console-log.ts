import { closeSync, constants, fchmodSync, fstatSync, openSync, readdirSync, readSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { parseHolderLine, type Caps, type HolderLine } from '@gsm/contract/launch';
import type { Logger } from '@gsm/contract/runtime';
import { ensureDirectory } from '../store/files.ts';

/** Readable by the supervisor's group, like the run records (ADR 0002 section 4). */
const FILE_MODE = 0o640;
const DIRECTORY_MODE = 0o750;
/** A link is not followed and a FIFO does not block; the game runs as this user and could leave either. */
const SAFE = constants.O_NOFOLLOW | constants.O_NONBLOCK;
/** Enough to hold the last whole line, which is under 25 KiB even when every character is escaped. */
const TAIL_BYTES = 64 * 1024;

/** A server's console log: `console.log` and its predecessors `console.1.log`, `console.2.log` and so on. */
export interface ConsoleLog {
  /**
   * Adds a line. A failure is reported to the holder's log and the line dropped, never thrown: the game
   * must not lose its holder because a disk is full.
   * @param text - A redacted line of at most 4096 characters.
   */
  append(text: string): void;
  close(): void;
}

/** The open `console.log`. */
interface Current {
  readonly fd: number;
  size: number;
}

/**
 * The last bytes of an open file.
 * @param fd - The file.
 * @param size - Its size.
 * @returns At most `TAIL_BYTES` of its end.
 */
function tail(fd: number, size: number): Buffer {
  const buffer = Buffer.alloc(Math.min(size, TAIL_BYTES));
  const length = readSync(fd, buffer, 0, buffer.length, size - buffer.length);
  return buffer.subarray(0, length);
}

/**
 * The sequence number of a file's last whole entry.
 * @param path - A log file.
 * @returns The number, or undefined when there is no file or no entry in it.
 */
function lastSeq(path: string): number | undefined {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | SAFE);
  } catch {
    return undefined;
  }
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile()) return undefined;
    const lines = tail(fd, stats.size).toString('utf8').split('\n');
    return lines.map(parseHolderLine).findLast((line) => line !== undefined)?.seq;
  } finally {
    closeSync(fd);
  }
}

/**
 * Writes all of a buffer, counting what reached the file even when the rest fails.
 * @param file - The open log.
 * @param data - What to write.
 */
function writeAll(file: Current, data: Buffer): void {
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
function openCurrent(path: string): Current {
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
 * Runs a file operation for which a missing file is fine.
 * @param operation - The operation.
 */
function ifPresent(operation: () => void): void {
  try {
    operation();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

/**
 * Opens a server's console log under `logs/<id>/`, continuing its sequence numbers.
 * @param gameStateDir - The holder's state directory, which must exist.
 * @param serverId - A valid server ID.
 * @param caps - The policy's caps: at most `logFiles` files of at most `logFileBytes` each.
 * @param log - The holder's logger.
 * @returns The log.
 * @throws {Error} When it cannot be opened.
 */
export async function openConsoleLog(gameStateDir: string, serverId: string, caps: Pick<Caps, 'logFileBytes' | 'logFiles'>, log: Logger): Promise<ConsoleLog> {
  const logs = join(gameStateDir, 'logs');
  const directory = join(logs, serverId);
  await ensureDirectory(logs, DIRECTORY_MODE);
  await ensureDirectory(directory, DIRECTORY_MODE);
  const path = (index: number): string => join(directory, index === 0 ? 'console.log' : `console.${String(index)}.log`);
  // Files beyond a count that the policy has since lowered.
  for (const name of readdirSync(directory)) {
    if (Number(/^console\.(\d+)\.log$/u.exec(name)?.[1] ?? 0) >= caps.logFiles) unlinkSync(join(directory, name));
  }
  let file: Current | undefined = openCurrent(path(0));
  let seq = (lastSeq(path(0)) ?? lastSeq(path(1)) ?? -1) + 1;
  let failing = false;

  const close = (): void => {
    if (file === undefined) return;
    const { fd } = file;
    file = undefined;
    closeSync(fd);
  };
  // Throws when a file cannot be moved, so the current one does not grow past its cap.
  const rotate = (): void => {
    close();
    if (caps.logFiles === 1) ifPresent(() => { unlinkSync(path(0)); });
    for (let index = caps.logFiles - 2; index >= 0; index -= 1) ifPresent(() => { renameSync(path(index), path(index + 1)); });
  };
  const write = (data: Buffer): void => {
    file ??= openCurrent(path(0));
    if (file.size > 0 && file.size + data.length > caps.logFileBytes) {
      rotate();
      file = openCurrent(path(0));
    }
    writeAll(file, data);
  };

  return {
    append: (text) => {
      const entry: HolderLine = { seq, at: new Date().toISOString(), text };
      seq += 1;
      try {
        write(Buffer.from(`${JSON.stringify(entry)}\n`));
        failing = false;
      } catch (error) {
        // Once per failure, not once per line.
        if (!failing) log.error({ err: error }, 'console output cannot be logged');
        failing = true;
      }
    },
    close,
  };
}
