import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, renameSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { type Caps, parseHolderLine } from '@gsm/contract/launch';
import { lastEntry, lastSeq, replace, SAFE, tail } from './log-file.ts';

/** Keeping a server's set of console log files within the policy's caps. */

/**
 * Cuts a file that is over a cap the policy has since lowered down to its last whole lines that fit. When those
 * hold no entry, only the last entry before them is kept, so its number is not lost.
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
    if (kept.toString('utf8').split('\n').every((line) => parseHolderLine(line) === undefined)) {
      const last = lastEntry(fd, stats.size);
      if (last !== undefined) kept = Buffer.from(`${JSON.stringify(last)}\n`);
    }
  } finally {
    closeSync(fd);
  }
  replace(path, kept);
}

/**
 * With only one file allowed, keeps the previous one in place of a current one that has no entry, as after an
 * interrupted rotation: otherwise the sequence numbers would start again.
 * @param directory - The server's log directory.
 */
function keepLastEntry(directory: string): void {
  const current = join(directory, 'console.log');
  const previous = join(directory, 'console.1.log');
  if (lastSeq(current) === undefined && lastSeq(previous) !== undefined) renameSync(previous, current);
}

/**
 * Brings what an earlier run left within the current caps.
 * @param directory - The server's log directory.
 * @param caps - The policy's caps.
 */
export function fit(directory: string, caps: Pick<Caps, 'logFileBytes' | 'logFiles'>): void {
  if (caps.logFiles === 1) keepLastEntry(directory);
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
 * Makes room for a new `console.log`, dropping the oldest file. With one file there is nothing to move.
 * @param path - The path of each file, by its age.
 * @param logFiles - How many files may exist.
 * @throws {Error} When a file cannot be moved.
 */
export function shift(path: (index: number) => string, logFiles: number): void {
  for (let index = logFiles - 2; index >= 0; index -= 1) {
    ifPresent(() => {
      renameSync(path(index), path(index + 1));
    });
  }
}
