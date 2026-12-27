// The host checks of ADR 0002 section 12 (#170). Run on the real host as root:
//   sudo node scripts/host-probe/probe.ts            every check that needs no reboot, then clean up
//   sudo node scripts/host-probe/probe.ts prepare-reboot     then reboot the host, then:
//   sudo node scripts/host-probe/probe.ts after-reboot [--rebooted-by-itself]   the shutdown checks
//   sudo node scripts/host-probe/probe.ts cleanup            after an interrupted run
// See README.md beside this file.
import { release } from 'node:os';
import { parseArgs } from 'node:util';
import { hostChecks } from './checks.ts';
import { probeHost, removeAll } from './host.ts';
import { takeLock } from './lock.ts';
import { LOCK_FILE } from './names.ts';
import { notRebooted, prepareReboot, rebootChecks } from './reboot.ts';
import { cleanedUp, messageOf, runAll, type Host } from './report.ts';
import { halt, run } from './system.ts';

/**
 * Writes one line of the report.
 * @param text - The line.
 */
function print(text: string): void {
  process.stdout.write(`${text}\n`);
}

/**
 * Leaves the servers running for the reboot; removes everything if that fails.
 * @param host - The host.
 * @returns True when ready to reboot.
 */
async function prepare(host: Host): Promise<boolean> {
  try {
    await host.setUp();
    await prepareReboot();
  } catch (error) {
    print(`Not prepared: ${messageOf(error)}`);
    print(cleanedUp(await host.tearDown()));
    return false;
  }
  print('Three test servers are running. Reboot the host now (`sudo systemctl reboot`), then run `after-reboot`.');
  return true;
}

/**
 * Judges the shutdown, then removes everything. Before a reboot it changes nothing.
 * @param byItself - The owner's word that the reboot needed no forced reset.
 * @returns True when nothing failed.
 */
async function afterReboot(byItself: boolean): Promise<boolean> {
  const reason = notRebooted();
  if (reason !== undefined) {
    print(`NOT RUN: ${reason}`);
    return false;
  }
  // The fixtures are the ones `prepare-reboot` left, so this run takes them over.
  const host: Host = { setUp: () => Promise.resolve(), tearDown: removeAll };
  cleanUpOnSignal(host);
  return runAll(rebootChecks(byItself), host, print);
}

/**
 * Removes what an earlier run left.
 * @returns True when nothing is left.
 */
async function cleanUp(): Promise<boolean> {
  const left = await removeAll();
  print(cleanedUp(left));
  return left.length === 0;
}

/**
 * On an interrupt, halts whatever is running and then removes what this run made.
 * @param host - The host of this run.
 */
function cleanUpOnSignal(host: Host): void {
  let stopping = false;
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.on(signal, () => {
      if (stopping) return;
      stopping = true;
      print('Interrupted: cleaning up.');
      void halt()
        .then(() => host.tearDown())
        .then((left) => {
          print(cleanedUp(left));
        })
        .finally(() => process.exit(130));
    });
  }
}

/**
 * Lets a clean-up finish when interrupted: stopping here would free the lock while its commands run.
 */
function finishOnSignal(): void {
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.on(signal, () => {
      print('Still cleaning up: wait for it to finish.');
    });
  }
}

/**
 * Why this invocation may not touch the host, if it may not.
 * @returns The reason, or undefined once it holds the lock.
 */
function refusal(): string | undefined {
  if (process.getuid?.() !== 0) return 'run it as root';
  return takeLock(LOCK_FILE) === undefined ? `another run of the probe holds ${LOCK_FILE}` : undefined;
}

/**
 * Carries out one mode.
 * @param mode - The mode.
 * @param byItself - The owner's word that the reboot needed no forced reset.
 * @returns True when nothing failed.
 */
function dispatch(mode: string, byItself: boolean): Promise<boolean> {
  if (mode === 'after-reboot') return afterReboot(byItself);
  if (mode === 'cleanup') {
    finishOnSignal();
    return cleanUp();
  }
  const host = probeHost();
  cleanUpOnSignal(host);
  return mode === 'run' ? runAll(hostChecks(), host, print) : prepare(host);
}

/**
 * Runs the mode the arguments ask for.
 * @returns True when nothing failed.
 */
async function main(): Promise<boolean> {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { 'rebooted-by-itself': { type: 'boolean', default: false } } });
  const [mode = 'run'] = positionals;
  const systemd = (await run('systemctl', ['--version'])).out.split('\n')[0] ?? '';
  print(`gsm host probe, ${new Date().toISOString()}: ${systemd}, kernel ${release()}, Node ${process.version}`);
  const known = ['run', 'prepare-reboot', 'after-reboot', 'cleanup'].includes(mode);
  const refused = known ? refusal() : `unknown mode ${mode}: run, prepare-reboot, after-reboot or cleanup`;
  if (refused === undefined) return dispatch(mode, values['rebooted-by-itself']);
  print(refused);
  return false;
}

process.exitCode = (await main()) ? 0 : 1;
