import { connect } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { SERVER_ID_PATTERN } from '@gsm/contract';
import { isHolderResponse } from '@gsm/contract/launch';
import { ConfigError, createLogger, EXIT_CONFIG, loadConfig, type Logger } from '@gsm/contract/runtime';
import { sharedSpec } from '../config.ts';
import { mayBeRunning, readProcess } from '../identity/proc.ts';
import { askHolder, nobodyListens, type HolderAnswer } from './client.ts';
import { consoleSpec, holderSocketPath } from './socket-path.ts';

const EXIT_USAGE = 64;
const EXIT_UNAVAILABLE = 69;
const ANSWER_MS = 15_000;
const POLL_MS = 200;

/** The helper's settings. */
const helperSpec = { ...consoleSpec, logLevel: sharedSpec.logLevel } as const;

/**
 * Whether anything still listens on a socket. Any doubt counts as yes, so the helper does not return early.
 * @param path - The socket.
 * @returns False once nothing does.
 */
function listening(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(path);
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', (error) => { resolve(!nobodyListens(error)); });
  });
}

/** A game process to wait for. */
interface Child {
  readonly pid: number;
  /** Absent when neither the holder nor the helper could read it. */
  readonly startTicks: string | undefined;
}

/** What the holder has said of its game: `unknown` when something listens but did not say. */
type Sight = { readonly kind: 'absent' } | { readonly kind: 'unknown' } | { readonly kind: 'seen'; readonly child?: Child };

/**
 * The game process a holder named.
 * @param pid - Its PID.
 * @param startTicks - Its start time, if the holder said.
 * @returns It, with the start time read here when the holder did not say.
 */
async function named(pid: number, startTicks?: string): Promise<Sight> {
  return { kind: 'seen', child: { pid, startTicks: startTicks ?? (await readProcess(pid))?.startTicks } };
}

/**
 * Asks the holder which game process it runs.
 * @param path - The holder's socket.
 * @returns What it said.
 */
async function look(path: string): Promise<Sight> {
  const answer = await askHolder(path, 'attest', {}, ANSWER_MS);
  if (answer.kind === 'gone') return { kind: 'absent' };
  if (answer.kind !== 'ok' || !isHolderResponse('attest', answer.body)) return { kind: 'unknown' };
  const { childPid, game } = answer.body;
  return childPid === undefined ? { kind: 'seen' } : named(childPid, game?.startTicks);
}

/**
 * What is known once the stop was asked for. Only the answer to the stop says that there is no game: one
 * may have been spawned since the first look.
 * @param answer - The holder's answer to `shutdown`.
 * @param before - What the first look found.
 * @returns The game to wait for, none, or unknown.
 */
async function afterStop(answer: HolderAnswer, before: Sight): Promise<Sight> {
  const known = before.kind === 'seen' ? before.child : undefined;
  if (answer.kind !== 'ok' || !isHolderResponse('shutdown', answer.body)) {
    return known === undefined ? { kind: 'unknown' } : before;
  }
  const { childPid } = answer.body;
  if (childPid === undefined) return { kind: 'seen' };
  return named(childPid, known?.pid === childPid ? known.startTicks : undefined);
}

/**
 * Whether there may still be a game to wait for once the holder has gone.
 * @param sight - What the holder said.
 * @returns True while there may be. A game the holder never described cannot be seen to end.
 */
async function gameMayRun(sight: Sight): Promise<boolean> {
  if (sight.kind === 'unknown') return true;
  if (sight.kind === 'absent' || sight.child === undefined) return false;
  return mayBeRunning(sight.child.pid, sight.child.startTicks);
}

/**
 * Waits until the holder has gone, and the game with it: a holder that dies can leave its game running.
 * @param path - The holder's socket.
 * @param sight - What the holder said of its game.
 * @param abort - Ends the wait.
 */
async function waitForEnd(path: string, sight: Sight, abort: AbortSignal | undefined): Promise<void> {
  while ((await listening(path)) || (await gameMayRun(sight))) await sleep(POLL_MS, undefined, { signal: abort });
}

/**
 * Asks the holder to stop its game and waits for both to go. The wait has no limit of its own: the
 * unit's `TimeoutStopSec` bounds it, and returning early would let systemd signal a game that is saving.
 * @param path - The holder's socket.
 * @param log - The helper's logger.
 * @param abort - Ends the wait.
 * @returns The exit code.
 */
async function stopAndWait(path: string, log: Logger, abort: AbortSignal | undefined): Promise<number> {
  // Looked at before the stop, so the game is known even if the holder dies on the way.
  const before = await look(path);
  let answer = await askHolder(path, 'shutdown', {}, ANSWER_MS);
  // A repeat does nothing more, so ask until the holder has answered.
  while (answer.kind === 'no-answer') {
    await sleep(POLL_MS, undefined, { signal: abort });
    answer = await askHolder(path, 'shutdown', {}, ANSWER_MS);
  }
  if (answer.kind === 'gone' && before.kind === 'absent') {
    log.info('no holder is listening, so there is nothing to stop');
    return 0;
  }
  if (answer.kind === 'refused') {
    // The strategy is `none`: systemd's own signal is all there is (ADR 0002 section 8).
    if (answer.code === 'refused') return 0;
    log.error({ code: answer.code }, 'the holder refused the stop');
    return EXIT_UNAVAILABLE;
  }
  const sight = await afterStop(answer, before);
  if (sight.kind === 'unknown') log.warn('the holder did not say which game it runs, so the wait lasts until systemd ends it');
  await waitForEnd(path, sight, abort);
  return 0;
}

/**
 * `gsm-holder-stop <id>`, the unit's `ExecStop` (ADR 0002 section 4).
 * @param args - The command-line arguments: the server ID.
 * @param env - The process environment.
 * @param abort - Ends the wait; only tests use it.
 * @returns The exit code.
 */
export async function runStopHelper(args: readonly string[], env: NodeJS.ProcessEnv, abort?: AbortSignal): Promise<number> {
  let log = createLogger('gsm-holder-stop', 'info');
  const [serverId, ...rest] = args;
  if (serverId === undefined || rest.length > 0 || !new RegExp(SERVER_ID_PATTERN, 'u').test(serverId)) {
    log.fatal('usage: gsm-holder-stop <server-id>');
    return EXIT_USAGE;
  }
  try {
    const config = loadConfig(helperSpec, env);
    log = createLogger('gsm-holder-stop', config.logLevel);
    return await stopAndWait(holderSocketPath(config.consoleDir, serverId), log, abort);
  } catch (error) {
    if (error instanceof ConfigError) {
      log.fatal({ problems: error.problems }, 'invalid configuration');
      return EXIT_CONFIG;
    }
    log.fatal({ err: error }, 'the stop cannot be asked for');
    return EXIT_UNAVAILABLE;
  }
}

if (import.meta.main) {
  process.exitCode = await runStopHelper(process.argv.slice(2), process.env);
}
