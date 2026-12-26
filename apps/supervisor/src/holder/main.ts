import { SERVER_ID_PATTERN } from '@gsm/contract';
import { loadPolicy } from '@gsm/contract/launch';
import { AbsolutePath, ConfigError, createLogger, EXIT_CONFIG, loadConfig, type ConfigValues, type Logger } from '@gsm/contract/runtime';
import { sharedSpec } from '../config.ts';
import { openConsoleLog } from './console-log.ts';
import { holdDirectories } from './directories.ts';
import { checkLaunch } from './launch.ts';
import { redactLine } from './redact.ts';
import { hasRunRecord, openRunLog } from './record.ts';
import { LaunchRefused } from './refused.ts';
import { runGame } from './run.ts';

/** Exit codes, from `sysexits.h`, so the unit's status says what happened. */
const EXIT_USAGE = 64;
const EXIT_REFUSED = 65;
const EXIT_NOT_STARTED = 69;
const EXIT_IO = 74;

/** The holder's settings. It reads no credential. */
const holderSpec = {
  ...sharedSpec,
  /** Where the holder keeps its run records; the unit can write here (ADR 0002 section 4). */
  gameStateDir: { env: 'GSM_GAME_STATE_DIR', schema: AbsolutePath, default: '/var/lib/gsm-game' },
} as const;

/**
 * Checks and runs one start.
 * @param serverId - A valid server ID.
 * @param config - The holder's configuration.
 * @param env - The process environment, for the unit's `InvocationID`.
 * @param policyOwner - The user that must own the policy file.
 * @param log - The holder's logger.
 * @returns The process exit code.
 */
async function hold(serverId: string, config: ConfigValues<typeof holderSpec>, env: NodeJS.ProcessEnv, policyOwner: number, log: Logger): Promise<number> {
  const policy = loadPolicy(config.policyPath, policyOwner);
  const launch = await checkLaunch(config.stateDir, serverId, policy);
  // Opening the log drops what is over the caps, which a start that runs nothing must not do.
  if (hasRunRecord(config.gameStateDir, launch.start)) throw new Error('this start already has a run record');
  // Before the record, so a refused directory leaves none; held until the game has ended.
  const directories = await holdDirectories(launch.start.directories);
  let result: Awaited<ReturnType<typeof runGame>>;
  try {
    // Before the record, so a start whose output could not be kept leaves none.
    const consoleLog = await openConsoleLog(config.gameStateDir, serverId, policy.caps, log);
    try {
      // Before the game: without the record nothing is run.
      const record = await openRunLog(config.gameStateDir, launch.start, env['INVOCATION_ID'] || undefined);
      const { redactOutput } = launch.consoleFilter;
      // The only way from the game's output to the log, so nothing is stored unredacted.
      result = await runGame({ ...launch, cwd: directories.cwd }, record, (text) => { consoleLog.append(redactLine(text, redactOutput)); }, log);
    } finally {
      consoleLog.close();
    }
  } finally {
    await directories.close();
  }
  if (result === undefined) {
    log.fatal({ serverId }, 'the game could not be started');
    return EXIT_NOT_STARTED;
  }
  log.info({ serverId, exit: result.exit }, 'the game has ended');
  return result.recorded ? 0 : EXIT_IO;
}

/**
 * Logs why nothing was run.
 * @param error - What was thrown.
 * @param log - The holder's logger.
 * @returns The process exit code.
 */
function failure(error: unknown, log: Logger): number {
  if (error instanceof ConfigError) {
    log.fatal({ problems: error.problems }, 'invalid configuration');
    return EXIT_CONFIG;
  }
  if (error instanceof LaunchRefused) {
    log.fatal({ reason: error.message }, 'the start is refused');
    return EXIT_REFUSED;
  }
  log.fatal({ err: error }, 'the holder cannot run the start');
  return EXIT_IO;
}

/**
 * The holder, `gsm-holder <id>`: the main process of a server's unit (ADR 0002 section 4). It runs the
 * one start the supervisor handed over and ends when the game does; it never restarts it.
 * @param args - The command-line arguments: the server ID.
 * @param env - The process environment.
 * @param policyOwner - The user that must own the policy file; only tests change it from root.
 * @returns The process exit code.
 */
export async function run(args: readonly string[], env: NodeJS.ProcessEnv, policyOwner = 0): Promise<number> {
  let log = createLogger('gsm-holder', 'info');
  const [serverId, ...rest] = args;
  if (serverId === undefined || rest.length > 0 || !new RegExp(SERVER_ID_PATTERN, 'u').test(serverId)) {
    log.fatal('usage: gsm-holder <server-id>');
    return EXIT_USAGE;
  }
  try {
    const config = loadConfig(holderSpec, env);
    log = createLogger('gsm-holder', config.logLevel);
    return await hold(serverId, config, env, policyOwner, log);
  } catch (error) {
    return failure(error, log);
  }
}

if (import.meta.main) {
  process.exitCode = await run(process.argv.slice(2), process.env);
}
