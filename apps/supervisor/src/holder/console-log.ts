import { closeSync, constants, fchmodSync, fstatSync, lstatSync, openSync, readdirSync, readSync, renameSync, unlinkSync, writeSync } from 'node:fs';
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
 * @param most - How many bytes at most.
 * @returns The end of the file.
 */
function tail(fd: number, size: number, most = TAIL_BYTES): Buffer {
  const buffer = Buffer.alloc(Math.min(size, most));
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
 * Puts new contents in place of a file in one step, so it is never seen empty or half written.
 * @param path - The file.
 * @param data - Its contents.
 */
function replace(path: string, data: Buffer): void {
  const temporary = `${path}.tmp`;
  const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | SAFE, FILE_MODE);
  try {
    fchmodSync(fd, FILE_MODE);
    writeAll({ fd, size: 0 }, data);
  } finally {
    closeSync(fd);
  }
  renameSync(temporary, path);
}

/**
 * Cuts a file that is over a cap the policy has since lowered down to its last whole lines that fit.
 * @param path - A log file.
 * @param limit - The most bytes it may have.
 */
function trim(path: string, limit: number): void {
  const fd = openSync(path, constants.O_RDONLY | SAFE);
  let kept: Buffer;
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile() || stats.size === 0) return;
    // One byte more than fits, to tell whether the cut falls between two lines.
    let end = tail(fd, stats.size, limit + 1);
    // An unfinished line is ended when the file is next opened, so that newline has to fit too.
    const unfinished = end.at(-1) !== 0x0a;
    if (stats.size + Number(unfinished) <= limit) return;
    if (unfinished) end = Buffer.concat([end, Buffer.from('\n')]).subarray(-(limit + 1));
    kept = end.subarray(end.indexOf(0x0a) + 1);
  } finally {
    closeSync(fd);
  }
  replace(path, kept);
}

/**
 * Brings what an earlier run left within the current caps.
 * @param directory - The server's log directory.
 * @param caps - The policy's caps.
 */
function fit(directory: string, caps: Pick<Caps, 'logFileBytes' | 'logFiles'>): void {
  const kept: string[] = [];
  // Removed first: cutting a file uses the name a leftover may have.
  for (const name of readdirSync(directory)) {
    const file = /^console(?:\.(\d+))?\.log(\.tmp)?$/u.exec(name);
    if (file === null) continue;
    const path = join(directory, name);
    // A leftover of an interrupted replacement, or a file beyond the count.
    if (file[2] !== undefined || Number(file[1] ?? 0) >= caps.logFiles) unlinkSync(path);
    else kept.push(path);
  }
  for (const path of kept) {
    if (lstatSync(path).isFile()) trim(path, caps.logFileBytes);
  }
}

/**
 * Makes room for a new `console.log`, dropping the oldest file. With one file there is nothing to move.
 * @param path - The path of each file, by its age.
 * @param logFiles - How many files may exist.
 * @throws {Error} When a file cannot be moved.
 */
function shift(path: (index: number) => string, logFiles: number): void {
  for (let index = logFiles - 2; index >= 0; index -= 1) {
    ifPresent(() => {
      renameSync(path(index), path(index + 1));
    });
  }
}

/**
 * The files of a log, written as one: `console.log` is rotated before it would pass its cap.
 * @param path - The path of each file, by its age.
 * @param caps - The policy's caps.
 * @returns `write` and `close`.
 * @throws {Error} When `console.log` cannot be opened.
 */
function rotatingFile(path: (index: number) => string, caps: Pick<Caps, 'logFileBytes' | 'logFiles'>): { write: (data: Buffer) => void; close: () => void } {
  let file: Current | undefined = openCurrent(path(0));
  const close = (): void => {
    if (file === undefined) return;
    const { fd } = file;
    file = undefined;
    closeSync(fd);
  };
  return {
    close,
    write: (data) => {
      file ??= openCurrent(path(0));
      if (file.size > 0 && file.size + data.length > caps.logFileBytes) {
        close();
        // With one file the line takes its place whole, so the last number is never lost.
        if (caps.logFiles === 1) {
          replace(path(0), data);
          return;
        }
        // Throws when a file cannot be moved, so the current one does not grow past its cap.
        shift(path, caps.logFiles);
        file = openCurrent(path(0));
      }
      try {
        writeAll(file, data);
      } catch (error) {
        // Part of the line may be there: opening again ends it, so the next one can be read.
        close();
        throw error;
      }
    },
  };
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
  // A link here would have files removed and written somewhere else.
  for (const each of [logs, directory]) {
    if (!lstatSync(each).isDirectory()) throw new Error('the console log directory is not a directory');
  }
  const path = (index: number): string => join(directory, index === 0 ? 'console.log' : `console.${String(index)}.log`);
  fit(directory, caps);
  const file = rotatingFile(path, caps);
  let seq = (lastSeq(path(0)) ?? lastSeq(path(1)) ?? -1) + 1;
  let failing = false;

  return {
    append: (text) => {
      const entry: HolderLine = { seq, at: new Date().toISOString(), text };
      seq += 1;
      try {
        file.write(Buffer.from(`${JSON.stringify(entry)}\n`));
        failing = false;
      } catch (error) {
        // Once per failure, not once per line.
        if (!failing) log.error({ err: error }, 'console output cannot be logged');
        failing = true;
      }
    },
    close: file.close,
  };
}
