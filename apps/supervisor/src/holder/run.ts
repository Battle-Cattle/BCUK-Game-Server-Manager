import { spawn, type ChildProcess } from 'node:child_process';
import type { HolderRecord } from '@gsm/contract/launch';
import type { Logger } from '@gsm/contract/runtime';
import { identifyOwnProcess } from '../identity/proc.ts';
import type { CheckedLaunch } from './launch.ts';
import type { RunLog } from './record.ts';

type Exit = NonNullable<HolderRecord['exit']>;

/**
 * Waits for the game to end.
 * @param child - The spawned process.
 * @returns How it ended, or undefined when it never started.
 */
function ending(child: ChildProcess): Promise<Exit | undefined> {
  return new Promise((resolve) => {
    child.once('exit', (code, signal) => {
      const at = new Date().toISOString();
      resolve(signal === null ? { at, code: code ?? 0 } : { at, signal });
    });
    // `error` also reports a failed signal, so only a process without a PID never started.
    child.on('error', () => {
      if (child.pid === undefined) resolve(undefined);
    });
  });
}

/**
 * Adds to the record while the game runs. A failure is logged and reported, never thrown: the game must
 * not lose its holder because a disk is full.
 * @param record - The record.
 * @param change - What is now known.
 * @param log - The holder's logger.
 * @returns False when it was not written.
 */
async function note(record: RunLog, change: Partial<HolderRecord>, log: Logger): Promise<boolean> {
  try {
    await record.add(change);
    return true;
  } catch (error) {
    log.error({ err: error, fields: Object.keys(change) }, 'the run record cannot be updated');
    return false;
  }
}

/**
 * Runs the game without a shell, with exactly the environment of the specification, and records its
 * identity and how it ended. Its input stays open; its output is discarded until the console log of #174.
 * @param launch - The checked start.
 * @param record - The record of this start, already written.
 * @param log - The holder's logger.
 * @returns How the game ended and whether that was recorded, or undefined when it could not be started.
 */
export async function runGame(launch: CheckedLaunch, record: RunLog, log: Logger): Promise<{ exit: Exit; recorded: boolean } | undefined> {
  const { executable, args, environment, shell } = launch.spec;
  // Node adds this to every child's environment when its own process has it (ADR 0002 D5).
  delete process.env['NODE_V8_COVERAGE'];
  const child = spawn(executable, args, { cwd: launch.cwd, env: { ...environment }, shell, stdio: ['pipe', 'ignore', 'ignore'] });
  const ended = ending(child);
  // A game that exits closes its input; that is not the holder's failure.
  child.stdin.on('error', () => undefined);
  // Read now, without yielding: once the child is reaped there is nothing to read.
  const game = child.pid === undefined ? undefined : identifyOwnProcess(child.pid);
  if (game !== undefined) await note(record, { game }, log);
  const exit = await ended;
  if (exit === undefined) return undefined;
  return { exit, recorded: await note(record, { exit }, log) };
}
