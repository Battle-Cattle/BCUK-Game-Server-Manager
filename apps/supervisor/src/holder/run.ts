import { spawn, type ChildProcess } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import type { HolderRecord } from '@gsm/contract/launch';
import type { Logger } from '@gsm/contract/runtime';
import { identifyOwnProcess } from '../identity/proc.ts';
import type { CheckedLaunch } from './launch.ts';
import { readLines, type Scan } from './lines.ts';
import type { RunLog } from './record.ts';

type Exit = NonNullable<HolderRecord['exit']>;

/** What running a game needs: how to run it, and its working directory, held open. */
export type OpenedLaunch = Pick<CheckedLaunch, 'spec'> & { readonly cwd: string };

/** The waits between the first tries at recording something, after which the holder goes on at the last one. */
const RETRY_MS = [100, 500, 2000];
const LATER_RETRY_MS = 10_000;
/** How long output is still read after the game has ended: a process it left behind can hold the pipe open. */
const DRAIN_MS = 2000;

/**
 * The game's input. There is no pipe at all when the spawn failed for want of descriptors, which the type
 * of a spawn with a piped input does not say.
 * @param child - The spawned process.
 * @returns Its input, if it has one.
 */
function inputOf(child: ChildProcess): ChildProcess['stdin'] {
  return child.stdin;
}

/**
 * Starts the game without a shell, with exactly the environment of the specification, and pipes for its
 * input and output.
 * @param launch - The checked start.
 * @param log - The holder's logger.
 * @returns The process, or undefined when `spawn` threw, as it does for some paths; other failures come
 *   later, as its `error` event.
 */
function startGame(launch: OpenedLaunch, log: Logger): ChildProcess | undefined {
  const { executable, args, environment, shell } = launch.spec;
  try {
    return spawn(executable, args, { cwd: launch.cwd, env: { ...environment }, shell, stdio: ['pipe', 'pipe', 'pipe'] });
  } catch (error) {
    log.error({ err: error }, 'the game cannot be spawned');
    return undefined;
  }
}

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
 * Records the game's identity, which the supervisor needs to adopt or stop the run: tried again until it
 * is on disk or the game has ended.
 * @param child - The spawned process.
 * @param ended - Settles when the game ends.
 * @param record - The record.
 * @param log - The holder's logger.
 */
async function recordGame(child: ChildProcess, ended: Promise<unknown>, record: RunLog, log: Logger): Promise<void> {
  const { pid } = child;
  for (let attempt = 0; pid !== undefined && child.exitCode === null && child.signalCode === null; attempt += 1) {
    // In the same turn as the check above, so the child is not reaped and the PID is still its own.
    const game = identifyOwnProcess(pid);
    if (game !== undefined && (await note(record, { game }, log))) return;
    // Not on the first try, where a game that has just exited looks the same.
    if (game === undefined && attempt === 1) log.warn({ pid }, 'the game cannot be identified yet');
    await Promise.race([ended, sleep(RETRY_MS[attempt] ?? LATER_RETRY_MS, undefined, { ref: false })]);
  }
}

/**
 * Records how the game ended, which tells an expected restart from a crash. The tries are bounded, so a
 * storage fault cannot keep the unit of a game that is gone active for ever.
 * @param record - The record.
 * @param exit - How it ended.
 * @param log - The holder's logger.
 * @returns False when it was not written.
 */
async function recordExit(record: RunLog, exit: Exit, log: Logger): Promise<boolean> {
  for (const wait of [0, ...RETRY_MS]) {
    await sleep(wait);
    if (await note(record, { exit }, log)) return true;
  }
  return false;
}

/**
 * Waits for the rest of the output of a game that has ended, for a bounded time, then lets go of it.
 * @param child - The process.
 * @param read - Settles when both streams have closed.
 */
async function drain(child: ChildProcess, read: Promise<unknown>): Promise<void> {
  const timer = new AbortController();
  await Promise.race([read, sleep(DRAIN_MS, undefined, { signal: timer.signal }).catch(() => undefined)]);
  timer.abort();
  child.stdout?.destroy();
  child.stderr?.destroy();
  await read;
}

/**
 * Runs the game without a shell, with exactly the environment of the specification, reads its output and
 * records its identity and how it ended. Its input stays open.
 * @param launch - The checked start.
 * @param record - The record of this start, already written.
 * @param onLine - Takes each line of the game's output; it must not throw.
 * @param log - The holder's logger.
 * @param watch - What else gets the game.
 * @param watch.onSpawn - Takes the process as soon as it is spawned, so a stop can reach it.
 * @param watch.scanner - Makes what takes all of one stream's output.
 * @returns How the game ended and whether that was recorded, or undefined when it could not be started.
 */
export async function runGame(
  launch: OpenedLaunch,
  record: RunLog,
  onLine: (text: string) => void,
  log: Logger,
  watch: { readonly onSpawn?: (child: ChildProcess) => void; readonly scanner?: () => Scan } = {},
): Promise<{ exit: Exit; recorded: boolean } | undefined> {
  // Node adds this to every child's environment when its own process has it (ADR 0002 D5).
  delete process.env['NODE_V8_COVERAGE'];
  const child = startGame(launch, log);
  if (child === undefined) return undefined;
  watch.onSpawn?.(child);
  const ended = ending(child);
  // Read from the start, so a game that writes much is never left waiting on a full pipe.
  const read = Promise.all([readLines(child.stdout, onLine, watch.scanner?.()), readLines(child.stderr, onLine, watch.scanner?.())]);
  // Its time starts when the game ends, however long a write to the record takes.
  const drained = ended.then(() => drain(child, read));
  // A game that exits closes its input; that is not the holder's failure.
  inputOf(child)?.on('error', () => undefined);
  // Its first try runs now, without yielding: once the child is reaped there is nothing to read.
  await recordGame(child, ended, record, log);
  const exit = await ended;
  const recorded = exit !== undefined && (await recordExit(record, exit, log));
  await drained;
  return exit === undefined ? undefined : { exit, recorded };
}
