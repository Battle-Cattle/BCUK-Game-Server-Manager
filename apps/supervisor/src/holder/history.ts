import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { setImmediate as yieldToLoop } from 'node:timers/promises';
import { parseHolderLine, type HolderLine } from '@gsm/contract/launch';
import { SAFE, tail } from './log-file.ts';

/**
 * Reading back a server's console log, by the holder that writes it and by the supervisor, which may only
 * read it.
 */

const CHUNK_BYTES = 64 * 1024;
/** Above any whole entry: a longer run without a line break is not one and is not kept. */
const MAX_ENTRY_BYTES = 64 * 1024;
/** The most files any policy allows, and a gap that a rotation leaves. */
const MAX_FILES = 101;
/** Linux `O_PATH`, which Node does not export. Such a handle needs only search permission on the way. */
const O_PATH = 0o10000000;
/** A directory and nothing else: a link is not followed, and so is not a directory. */
const DIRECTORY = O_PATH | constants.O_DIRECTORY | constants.O_NOFOLLOW;

/** An open log file and how much of it was there when it was opened. */
interface Opened {
  readonly fd: number;
  readonly size: number;
}

/** How much of a log is read, and for how long. */
export interface HistoryLimits {
  /** The most files opened. */
  readonly files?: number;
  /** The most read of one file, from its end. */
  readonly fileBytes?: number;
  /** Aborts the reading, which then closes the files. */
  readonly signal?: AbortSignal;
}

/**
 * A server's log directory.
 * @param gameStateDir - The holder's state directory.
 * @param serverId - A valid server ID.
 * @returns The path.
 */
export function logDirectory(gameStateDir: string, serverId: string): string {
  return join(gameStateDir, 'logs', serverId);
}

/**
 * Opens one log file for reading, without following a link.
 * @param path - The file.
 * @returns The file, `absent` when there is none, or undefined when it is not a file that can be read.
 */
function openFile(path: string): Opened | 'absent' | undefined {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | SAFE);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : undefined;
  }
  let size: number | undefined;
  try {
    const stats = fstatSync(fd);
    size = stats.isFile() ? stats.size : undefined;
  } finally {
    if (size === undefined) closeSync(fd);
  }
  return size === undefined ? undefined : { fd, size };
}

/**
 * Holds a server's log directory open, with neither level of it a link. What is then opened below the
 * handle stays in that directory, whatever the game's user puts at its path meanwhile.
 * @param directory - The server's log directory.
 * @returns The handle, or undefined when there is no such directory.
 */
function openDirectory(directory: string): number | undefined {
  try {
    const logs = openSync(dirname(directory), DIRECTORY);
    try {
      // Node has no `openat`; the kernel resolves this link to the open directory itself.
      return openSync(`/proc/self/fd/${String(logs)}/${basename(directory)}`, DIRECTORY);
    } finally {
      closeSync(logs);
    }
  } catch {
    return undefined;
  }
}

/**
 * The number of a file's last line, as far as its end tells. Only the end is looked at, in one piece and a
 * few lines of it: the game writes these files, and this runs before anything else can.
 * @param file - The file.
 * @returns The number, or undefined when the end does not tell.
 */
function endSeq(file: Opened): number | undefined {
  // The very last line may still be being written.
  const lines = tail(file.fd, file.size).toString('utf8').split('\n').slice(-3);
  return lines.map(parseHolderLine).findLast((line) => line !== undefined)?.seq;
}

/**
 * Adds a file to those to be read, unless it and so every older one holds nothing wanted.
 * @param files - The files to be read, newest first.
 * @param file - The next older file, closed here when it is not kept.
 * @param afterSeq - Lines up to this number are not wanted.
 * @returns False when no older file is wanted.
 */
function keepFile(files: Opened[], file: Opened, afterSeq: number): boolean {
  let wanted = false;
  try {
    const last = endSeq(file);
    wanted = last === undefined || last > afterSeq;
  } finally {
    if (!wanted) closeSync(file.fd);
  }
  if (wanted) files.push(file);
  return wanted;
}

/**
 * Opens the files of a held directory that may hold lines after a number, the newest first, so that a
 * rotation meanwhile shows a file twice rather than not at all. A rotation moves one file at a time, so one
 * missing name is passed over and only two in a row end the search.
 * @param directory - A path to the server's log directory that keeps naming it.
 * @param afterSeq - Lines up to this number are not wanted.
 * @param most - How many names are looked at.
 * @returns The files, newest first.
 */
function scan(directory: string, afterSeq: number, most: number): Opened[] {
  const files: Opened[] = [];
  let missing = 0;
  try {
    for (let index = 0; index < most && missing < 2; index += 1) {
      const file = openFile(join(directory, index === 0 ? 'console.log' : `console.${String(index)}.log`));
      missing = file === 'absent' ? missing + 1 : 0;
      if (file === 'absent' || file === undefined) continue;
      if (!keepFile(files, file, afterSeq)) break;
    }
  } catch (error) {
    for (const file of files) closeSync(file.fd);
    throw error;
  }
  return files;
}

/**
 * Opens the files of a server's log that may hold lines after a number.
 * @param directory - The server's log directory.
 * @param afterSeq - Lines up to this number are not wanted.
 * @param most - How many names are looked at.
 * @returns The files, newest first; none when there is no such directory.
 */
function openFiles(directory: string, afterSeq: number, most: number): Opened[] {
  const held = openDirectory(directory);
  if (held === undefined) return [];
  try {
    return scan(`/proc/self/fd/${String(held)}`, afterSeq, most);
  } finally {
    closeSync(held);
  }
}

/**
 * The lines of one open file, as far as it went when it was opened. Other work of the process runs between
 * two chunks: the game writes these files, so how long reading them takes is not ours to say.
 * @param file - The file.
 * @param limits - How much of it is read, and for how long.
 * @yields Each line's text, without its line break.
 */
async function* textLines(file: Opened, limits: HistoryLimits): AsyncGenerator<string> {
  let held: Buffer = Buffer.alloc(0);
  // A line cut at the start is no entry, and is passed over as one.
  for (let position = Math.max(0, file.size - (limits.fileBytes ?? file.size)); position < file.size && limits.signal?.aborted !== true; ) {
    const chunk = Buffer.alloc(Math.min(CHUNK_BYTES, file.size - position));
    const length = readSync(file.fd, chunk, 0, chunk.length, position);
    if (length === 0) break;
    position += length;
    let data = Buffer.concat([held, chunk.subarray(0, length)]);
    for (let end = data.indexOf(0x0a); end >= 0; end = data.indexOf(0x0a)) {
      yield data.subarray(0, end).toString('utf8');
      data = data.subarray(end + 1);
    }
    held = data.length > MAX_ENTRY_BYTES ? Buffer.alloc(0) : data;
    await yieldToLoop();
  }
}

/**
 * The entries of one file, which is closed when they have been read or left.
 * @param file - The file.
 * @param limits - How much of it is read, and for how long.
 * @yields Each entry.
 */
async function* entriesOf(file: Opened, limits: HistoryLimits): AsyncGenerator<HolderLine, void> {
  try {
    for await (const text of textLines(file, limits)) {
      const line = parseHolderLine(text);
      if (line !== undefined) yield line;
    }
  } finally {
    closeSync(file.fd);
  }
}

/**
 * The entries of some files, one file after another.
 * @param files - The files, newest first.
 * @param limits - How much is read, and for how long.
 * @yields Each entry, oldest first.
 */
async function* allEntries(files: Opened[], limits: HistoryLimits): AsyncGenerator<HolderLine, void> {
  for (let file = files.pop(); file !== undefined; file = files.pop()) yield* entriesOf(file, limits);
}

/**
 * The entries of some files with rising numbers. Its first value is nothing, and `readHistory` takes it:
 * a generator returned before it has started would run no `finally`.
 * @param files - The files, newest first.
 * @param afterSeq - Only later entries are given.
 * @param limits - How much is read, and for how long.
 * @yields Nothing once, then each entry once, oldest first.
 */
async function* entries(files: Opened[], afterSeq: number, limits: HistoryLimits): AsyncGenerator<HolderLine | undefined, void> {
  try {
    yield undefined;
    let seq = afterSeq;
    for await (const line of allEntries(files, limits)) {
      if (line.seq <= seq) continue;
      seq = line.seq;
      yield line;
    }
  } finally {
    // Those not reached.
    for (const file of files.splice(0)) closeSync(file.fd);
  }
}

/**
 * What a server's log holds now, after a number. The files are opened at once, so what is written or
 * rotated later does not change what is read. The result must be read or returned, which closes them.
 * @param directory - The server's log directory.
 * @param afterSeq - Lines up to this number are left out; -1 for all.
 * @param limits - How much is read, and for how long.
 * @returns The lines, oldest first; none when there is no log.
 */
export function readHistory(directory: string, afterSeq: number, limits: HistoryLimits = {}): AsyncGenerator<HolderLine, void> {
  const lines = entries(openFiles(directory, afterSeq, limits.files ?? MAX_FILES), afterSeq, limits);
  // Runs as far as the first value before this returns; what the caller asks for comes after it.
  void lines.next();
  return lines as AsyncGenerator<HolderLine, void>;
}
