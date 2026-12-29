import { closeSync, ftruncateSync, lstatSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import type { Caps, HolderLine } from '@gsm/contract/launch';
import type { Logger } from '@gsm/contract/runtime';
import { ensureDirectory } from '../store/files.ts';
import { lastSeq, openCurrent, quietly, replace, writeAll, type Current } from './log-file.ts';
import { fit, shift } from './log-files.ts';

const DIRECTORY_MODE = 0o750;

/** A server's console log: `console.log` and its predecessors `console.1.log`, `console.2.log` and so on. */
export interface ConsoleLog {
  /**
   * Adds a line. A failure is reported to the holder's log and the line dropped, never thrown: the game
   * must not lose its holder because a disk is full.
   * @param text - A redacted line of at most 4096 characters.
   * @returns The line with its number and time, or undefined when it could not be written: its number may
   *   then be given again by a later holder, so it must not reach a client.
   */
  append(text: string): HolderLine | undefined;
  close(): void;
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
        // A file with no whole line, only what failed writes left, must not push out one that has some.
        // Throws when a file cannot be moved, so the current one does not grow past its cap.
        if (lastSeq(path(0)) === undefined) unlinkSync(path(0));
        else shift(path, caps.logFiles);
        file = openCurrent(path(0));
      }
      const { fd, size } = file;
      try {
        writeAll(file, data);
      } catch (error) {
        // Part of the line may be there. Left, such parts pile up and can push whole lines out; where it cannot
        // be cut off, opening again ends it, so the next line can be read.
        quietly(() => {
          ftruncateSync(fd, size);
        });
        close();
        throw error;
      }
    },
  };
}

/**
 * Opens the log of a directory that is ready, first dropping what is over the caps.
 * @param directory - The server's log directory.
 * @param caps - The policy's caps: at most `logFiles` files of at most `logFileBytes` each.
 * @param log - The holder's logger.
 * @returns The log.
 * @throws {Error} When it cannot be opened, or an earlier number cannot be read.
 */
function openLog(directory: string, caps: Pick<Caps, 'logFileBytes' | 'logFiles'>, log: Logger): ConsoleLog {
  const path = (index: number): string => join(directory, index === 0 ? 'console.log' : `console.${String(index)}.log`);
  fit(directory, caps);
  // Before the file is opened for writing, so a failure leaves nothing open.
  let seq = (lastSeq(path(0)) ?? lastSeq(path(1)) ?? -1) + 1;
  const file = rotatingFile(path, caps);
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
        return undefined;
      }
      return entry;
    },
    close: file.close,
  };
}

/**
 * Makes ready a server's console log under `logs/<id>/` without dropping any output, so a start whose output
 * could not be kept can be refused before anything is changed for it.
 * @param gameStateDir - The holder's state directory, which must exist.
 * @param serverId - A valid server ID.
 * @returns Opens the log, continuing its sequence numbers; only this applies the caps.
 * @throws {Error} When the log cannot be written to.
 */
export async function prepareConsoleLog(gameStateDir: string, serverId: string): Promise<(caps: Pick<Caps, 'logFileBytes' | 'logFiles'>, log: Logger) => ConsoleLog> {
  const logs = join(gameStateDir, 'logs');
  const directory = join(logs, serverId);
  // A link would have files made, removed and written somewhere else, so each level is checked before the next.
  for (const each of [logs, directory]) {
    await ensureDirectory(each, DIRECTORY_MODE);
    if (!lstatSync(each).isDirectory()) throw new Error('the console log directory is not a directory');
  }
  closeSync(openCurrent(join(directory, 'console.log')).fd);
  // The files the numbers continue from have to be readable too.
  for (const name of ['console.log', 'console.1.log']) lastSeq(join(directory, name));
  return (caps, log) => openLog(directory, caps, log);
}
