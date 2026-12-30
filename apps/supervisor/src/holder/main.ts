import type { ChildProcess } from 'node:child_process';
import { SERVER_ID_PATTERN } from '@gsm/contract';
import { loadPolicy, type Policy } from '@gsm/contract/launch';
import { ConfigError, createLogger, EXIT_CONFIG, loadConfig, type ConfigValues, type Logger } from '@gsm/contract/runtime';
import { sharedSpec } from '../config.ts';
import { SocketError } from '../ipc/socket.ts';
import { prepareGameCgroup, type CgroupRoots } from './cgroup.ts';
import { prepareConsoleLog } from './console-log.ts';
import { serveControl } from './control-server.ts';
import { createRunControl, type RunControl } from './control.ts';
import { holdDirectories } from './directories.ts';
import { createConsoleFeed, type ConsoleFeed } from './feed.ts';
import { logDirectory } from './history.ts';
import { checkLaunch, type CheckedLaunch } from './launch.ts';
import { createReadiness, type Readiness } from './readiness.ts';
import { redactLine } from './redact.ts';
import { openRunLog } from './record.ts';
import { LaunchRefused } from './refused.ts';
import { runGame, type OpenedLaunch } from './run.ts';
import { consoleSpec, holderSocketPath } from './socket-path.ts';

/** Exit codes, from `sysexits.h`, so the unit's status says what happened. */
const EXIT_USAGE = 64;
const EXIT_REFUSED = 65;
const EXIT_NOT_STARTED = 69;
const EXIT_IO = 74;

/** The holder's settings. It reads no credential. */
const holderSpec = {
  ...sharedSpec,
  ...consoleSpec,
} as const;

/**
 * Records a checked start and runs its game, keeping its output.
 * @param launch - The checked start, with the working directory held open.
 * @param config - The holder's configuration.
 * @param unit - What the unit and the policy give the run.
 * @param unit.runId - The unit's `InvocationID`, when systemd gave one.
 * @param unit.policy - The policy, for the log's caps.
 * @param unit.cgroups - Where the cgroup files are, unless the usual place.
 * @param watchers - What gets the game.
 * @param watchers.control - So it can be stopped.
 * @param watchers.readiness - So its readiness is recorded.
 * @param watchers.feed - So its output reaches the console's clients.
 * @param log - The holder's logger.
 * @returns How it ended, undefined when it could not be started, or `stopped` when systemd asked for a
 *   stop before there was a game, which then is not started.
 */
async function runRecorded(
  launch: OpenedLaunch & Pick<CheckedLaunch, 'start' | 'consoleFilter' | 'definition'>,
  config: ConfigValues<typeof holderSpec>,
  unit: { readonly runId: string | undefined; readonly policy: Policy; readonly cgroups: CgroupRoots | undefined },
  watchers: { readonly control: RunControl; readonly readiness: Readiness; readonly feed: ConsoleFeed },
  log: Logger,
): Promise<Awaited<ReturnType<typeof runGame>> | 'stopped'> {
  const { serverId } = launch.start;
  const { control, readiness, feed } = watchers;
  // Before the record, so a start whose output could not be kept leaves none.
  const openConsoleLog = await prepareConsoleLog(config.gameStateDir, serverId);
  // Before the record too: a start whose limits cannot be applied is refused.
  const cgroup = prepareGameCgroup(serverId, launch.definition.limits, log, unit.cgroups);
  // Before the game: without the record nothing is run.
  const record = await openRunLog(config.gameStateDir, launch.start, unit.runId);
  // After the record, as this drops what is over the caps, which a start refused before it must not do.
  const consoleLog = openConsoleLog(unit.policy.caps, log);
  feed.open(logDirectory(config.gameStateDir, serverId));
  try {
    // Nothing is awaited between this and the spawn.
    if (control.stopRequested()) return 'stopped';
    const { redactOutput } = launch.consoleFilter;
    // The only way from the game's output to the log, so nothing is stored unredacted.
    const keep = (text: string): void => {
      const line = consoleLog.append(redactLine(text, redactOutput));
      if (line !== undefined) feed.publish(line);
    };
    const onSpawn = (child: ChildProcess): void => {
      // First, so the game starts as little as possible outside its limits.
      if (child.pid !== undefined) cgroup?.join(child.pid);
      control.attach(child, record);
      readiness.attach(child, record);
    };
    return await runGame(launch, record, keep, log, { onSpawn, scanner: readiness.scanner });
  } finally {
    await readiness.close();
    consoleLog.close();
    feed.close();
  }
}

/**
 * Checks and runs one start, serving the holder's socket while it does.
 * @param serverId - A valid server ID.
 * @param config - The holder's configuration.
 * @param env - The process environment, for the unit's `InvocationID`.
 * @param host - What the holder takes from the host.
 * @param host.policyOwner - The user that must own the policy file.
 * @param host.cgroups - Where the cgroup files are, unless the usual place.
 * @param log - The holder's logger.
 * @returns The process exit code.
 */
async function hold(serverId: string, config: ConfigValues<typeof holderSpec>, env: NodeJS.ProcessEnv, host: { policyOwner: number; cgroups: CgroupRoots | undefined }, log: Logger): Promise<number> {
  const policy = loadPolicy(config.policyPath, host.policyOwner);
  const launch = await checkLaunch(config.stateDir, serverId, policy);
  // Before the record, so a refused directory leaves none; held until the game has ended.
  const directories = await holdDirectories(launch.start.directories);
  const readiness = createReadiness(launch.definition, log);
  const feed = createConsoleFeed();
  const { refuseInput } = launch.consoleFilter;
  const control = createRunControl({ startId: launch.start.startId, strategy: launch.stop, log, readyAt: readiness.readyAt, feed, refuseInput });
  // The same stop as `ExecStop`'s. Handled even for `none`: the holder stays with a game it does not stop.
  const onTerminate = (): void => {
    control.shutdown().catch(() => undefined);
  };
  process.on('SIGTERM', onTerminate);
  let result: Awaited<ReturnType<typeof runRecorded>>;
  try {
    // Before the record, so a second holder for the server leaves none.
    const server = await serveControl(holderSocketPath(config.consoleDir, serverId), control, log);
    try {
      result = await runRecorded({ ...launch, cwd: directories.cwd }, config, { runId: env['INVOCATION_ID'] || undefined, policy, cgroups: host.cgroups }, { control, readiness, feed }, log);
    } finally {
      // Last but for the handles: `gsm-holder-stop` takes the socket going as the holder being done.
      await server.close();
    }
  } finally {
    process.off('SIGTERM', onTerminate);
    await directories.close();
  }
  if (result === 'stopped') {
    log.info({ serverId }, 'a stop came first, so the game is not started');
    return 0;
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
  if (error instanceof SocketError) {
    log.fatal({ reason: error.message }, 'the holder socket cannot be served');
    return EXIT_NOT_STARTED;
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
 * @param cgroups - Where the cgroup files are; only tests change it.
 * @returns The process exit code.
 */
export async function run(args: readonly string[], env: NodeJS.ProcessEnv, policyOwner = 0, cgroups?: CgroupRoots): Promise<number> {
  let log = createLogger('gsm-holder', 'info');
  const [serverId, ...rest] = args;
  if (serverId === undefined || rest.length > 0 || !new RegExp(SERVER_ID_PATTERN, 'u').test(serverId)) {
    log.fatal('usage: gsm-holder <server-id>');
    return EXIT_USAGE;
  }
  try {
    const config = loadConfig(holderSpec, env);
    log = createLogger('gsm-holder', config.logLevel);
    return await hold(serverId, config, env, { policyOwner, cgroups }, log);
  } catch (error) {
    return failure(error, log);
  }
}

if (import.meta.main) {
  process.exitCode = await run(process.argv.slice(2), process.env);
  // Nothing is left to stop, and a `SIGTERM` now must not replace the exit code.
  process.on('SIGTERM', () => undefined);
}
