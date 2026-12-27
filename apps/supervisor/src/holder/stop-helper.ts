import { connect } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { SERVER_ID_PATTERN } from '@gsm/contract';
import { isHolderResponse, type HolderResponse } from '@gsm/contract/launch';
import { ConfigError, createLogger, EXIT_CONFIG, loadConfig, type Logger } from '@gsm/contract/runtime';
import { sharedSpec } from '../config.ts';
import { readProcess } from '../identity/proc.ts';
import { askHolder, nobodyListens } from './client.ts';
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

/**
 * The game the holder says it runs.
 * @param path - The holder's socket.
 * @returns It, or undefined when the holder does not say.
 */
async function attestedGame(path: string): Promise<HolderResponse<'attest'>['game']> {
  const answer = await askHolder(path, 'attest', {}, ANSWER_MS);
  return answer.kind === 'ok' && isHolderResponse('attest', answer.body) ? answer.body.game : undefined;
}

/**
 * Waits until the holder has gone, and the game with it: a holder that dies can leave its game running.
 * @param path - The holder's socket.
 * @param game - The game, when the holder named it.
 */
async function waitForEnd(path: string, game: HolderResponse<'attest'>['game']): Promise<void> {
  while (await listening(path)) await sleep(POLL_MS);
  while (game !== undefined && (await readProcess(game.pid))?.startTicks === game.startTicks) await sleep(POLL_MS);
}

/**
 * Asks the holder to stop its game and waits for both to go. The wait has no limit of its own: the
 * unit's `TimeoutStopSec` bounds it, and returning early would let systemd signal a game that is saving.
 * @param path - The holder's socket.
 * @param log - The helper's logger.
 * @returns The exit code.
 */
async function stopAndWait(path: string, log: Logger): Promise<number> {
  // Named before the stop, so it is known even if the holder dies on the way.
  const game = await attestedGame(path);
  let answer = await askHolder(path, 'shutdown', {}, ANSWER_MS);
  // A repeat does nothing more, so ask until the holder has answered.
  while (answer.kind === 'no-answer') {
    await sleep(POLL_MS);
    answer = await askHolder(path, 'shutdown', {}, ANSWER_MS);
  }
  // A holder that dies before it answers can leave the game it named running.
  if (answer.kind === 'gone' && game === undefined) {
    log.info('no holder is listening, so there is nothing to stop');
    return 0;
  }
  if (answer.kind === 'refused') {
    // The strategy is `none`: systemd's own signal is all there is (ADR 0002 section 8).
    if (answer.code === 'refused') return 0;
    log.error({ code: answer.code }, 'the holder refused the stop');
    return EXIT_UNAVAILABLE;
  }
  // Asked again for a game that was spawned after the first request.
  await waitForEnd(path, game ?? (await attestedGame(path)));
  return 0;
}

/**
 * `gsm-holder-stop <id>`, the unit's `ExecStop` (ADR 0002 section 4).
 * @param args - The command-line arguments: the server ID.
 * @param env - The process environment.
 * @returns The exit code.
 */
export async function runStopHelper(args: readonly string[], env: NodeJS.ProcessEnv): Promise<number> {
  let log = createLogger('gsm-holder-stop', 'info');
  const [serverId, ...rest] = args;
  if (serverId === undefined || rest.length > 0 || !new RegExp(SERVER_ID_PATTERN, 'u').test(serverId)) {
    log.fatal('usage: gsm-holder-stop <server-id>');
    return EXIT_USAGE;
  }
  try {
    const config = loadConfig(helperSpec, env);
    log = createLogger('gsm-holder-stop', config.logLevel);
    return await stopAndWait(holderSocketPath(config.consoleDir, serverId), log);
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
