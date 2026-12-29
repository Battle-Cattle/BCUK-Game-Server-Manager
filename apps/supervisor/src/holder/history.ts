import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseHolderLine, type HolderLine } from '@gsm/contract/launch';
import { lastEntry, SAFE } from './log-file.ts';

/**
 * Reading back a server's console log, by the holder that writes it and by the supervisor, which may only
 * read it.
 */

const CHUNK_BYTES = 64 * 1024;
/** Above any whole entry: a longer run without a line break is not one and is not kept. */
const MAX_ENTRY_BYTES = 64 * 1024;
/** More files than any policy allows are not looked for. */
const MAX_FILES = 1000;

/** An open log file and how much of it was there when it was opened. */
interface Opened {
  readonly fd: number;
  readonly size: number;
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
  const stats = fstatSync(fd);
  if (stats.isFile()) return { fd, size: stats.size };
  closeSync(fd);
  return undefined;
}

/**
 * Whether neither level of a log directory is a link, which the game's user could put there.
 * @param directory - The server's log directory.
 * @returns False also when it is not there.
 */
function isLogDirectory(directory: string): boolean {
  try {
    return [dirname(directory), directory].every((each) => lstatSync(each).isDirectory());
  } catch {
    return false;
  }
}

/**
 * Opens the files that may hold lines after a number, the newest first, so that a rotation meanwhile
 * shows a file twice rather than not at all.
 * @param directory - The server's log directory.
 * @param afterSeq - Lines up to this number are not wanted.
 * @returns The files, newest first.
 */
function openFiles(directory: string, afterSeq: number): Opened[] {
  const files: Opened[] = [];
  for (let index = 0; index < MAX_FILES; index += 1) {
    const file = openFile(join(directory, index === 0 ? 'console.log' : `console.${String(index)}.log`));
    // `console.log` is briefly not there during a rotation; the older ones are still wanted.
    if (file === 'absent' && index > 0) break;
    if (file === 'absent' || file === undefined) continue;
    const last = lastEntry(file.fd, file.size)?.seq;
    if (last !== undefined && last <= afterSeq) {
      closeSync(file.fd);
      break;
    }
    files.push(file);
  }
  return files;
}

/**
 * The lines of one open file, as far as it went when it was opened.
 * @param file - The file.
 * @yields Each line's text, without its line break.
 */
function* textLines(file: Opened): Generator<string> {
  let held: Buffer = Buffer.alloc(0);
  for (let position = 0; position < file.size; ) {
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
  }
}

/**
 * The entries of one file, which is closed when they have been read or left.
 * @param file - The file.
 * @yields Each entry.
 */
function* entriesOf(file: Opened): Generator<HolderLine, void> {
  try {
    for (const text of textLines(file)) {
      const line = parseHolderLine(text);
      if (line !== undefined) yield line;
    }
  } finally {
    closeSync(file.fd);
  }
}

/**
 * The entries of some files, one file after another, closing those not reached too.
 * @param files - The files, newest first.
 * @yields Each entry, oldest first.
 */
function* allEntries(files: Opened[]): Generator<HolderLine, void> {
  try {
    for (let file = files.pop(); file !== undefined; file = files.pop()) yield* entriesOf(file);
  } finally {
    for (const file of files.splice(0)) closeSync(file.fd);
  }
}

/**
 * The entries of some files with rising numbers.
 * @param files - The files, newest first.
 * @param afterSeq - Only later entries are given.
 * @yields Each entry once, oldest first.
 */
function* entries(files: Opened[], afterSeq: number): Generator<HolderLine, void> {
  let seq = afterSeq;
  for (const line of allEntries(files)) {
    if (line.seq <= seq) continue;
    seq = line.seq;
    yield line;
  }
}

/**
 * What a server's log holds now, after a number. The files are opened at once, so what is written or
 * rotated later does not change what is read. The result must be read or returned, which closes them.
 * @param directory - The server's log directory.
 * @param afterSeq - Lines up to this number are left out; -1 for all.
 * @returns The lines, oldest first; none when there is no log.
 */
export function readHistory(directory: string, afterSeq: number): Generator<HolderLine, void> {
  return entries(isLogDirectory(directory) ? openFiles(directory, afterSeq) : [], afterSeq);
}
