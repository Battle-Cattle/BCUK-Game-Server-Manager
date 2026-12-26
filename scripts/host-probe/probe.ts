// The host checks of ADR 0002 section 12 (#170). Run on the real host as root:
//   sudo node scripts/host-probe/probe.ts            every check that needs no reboot, then clean up
//   sudo node scripts/host-probe/probe.ts prepare-reboot     then reboot the host, then:
//   sudo node scripts/host-probe/probe.ts after-reboot       the shutdown checks, then clean up
//   sudo node scripts/host-probe/probe.ts cleanup            after an interrupted run
// See README.md beside this file.
import { spawnSync } from 'node:child_process';
import { release } from 'node:os';
import { parseArgs } from 'node:util';
import { hostChecks } from './checks.ts';
import { DEFAULT_BASE, probeHost } from './host.ts';
import { notRebooted, prepareReboot, REBOOT_CHECKS } from './reboot.ts';
import { messageOf, runAll, type Host } from './report.ts';
import { run } from './system.ts';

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
    await host.tearDown();
    return false;
  }
  print('Three test servers are running. Reboot the host now (`sudo systemctl reboot`), then run `after-reboot`.');
  return true;
}

/**
 * Judges the shutdown, then removes everything. Before a reboot it changes nothing.
 * @param host - The host, set up before the reboot.
 * @returns True when nothing failed.
 */
async function afterReboot(host: Host): Promise<boolean> {
  const reason = notRebooted();
  if (reason === undefined) return runAll(REBOOT_CHECKS, { ...host, setUp: () => Promise.resolve() }, print);
  print(`NOT RUN: ${reason}`);
  return false;
}

/**
 * Removes what an earlier run left.
 * @param host - The host.
 * @returns True when nothing is left.
 */
async function cleanUp(host: Host): Promise<boolean> {
  const left = await host.tearDown();
  print(left.length === 0 ? 'Cleaned up.' : `NOT CLEANED UP:\n  ${left.join('\n  ')}`);
  return left.length === 0;
}

/**
 * On an interrupt, cleans up in a second process while this one is blocked, so the check that was
 * running cannot create anything more.
 * @param base - The `--base` of this run.
 */
function cleanUpOnSignal(base: string): void {
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.on(signal, () => {
      const args = [import.meta.filename, 'cleanup', '--base', base];
      spawnSync(process.execPath, args, { stdio: 'inherit' });
      process.exit(130);
    });
  }
}

/**
 * Runs the mode the arguments ask for.
 * @returns True when nothing failed.
 */
async function main(): Promise<boolean> {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { base: { type: 'string', default: DEFAULT_BASE } } });
  const host = probeHost(values.base);
  const [mode = 'run'] = positionals;
  if (mode !== 'cleanup') cleanUpOnSignal(values.base);
  const systemd = (await run('systemctl', ['--version'])).out.split('\n')[0] ?? '';
  print(`gsm host probe, ${new Date().toISOString()}: ${systemd}, kernel ${release()}, Node ${process.version}`);
  if (mode === 'run') return runAll(hostChecks(values.base), host, print);
  if (mode === 'prepare-reboot') return prepare(host);
  if (mode === 'after-reboot') return afterReboot(host);
  if (mode === 'cleanup') return cleanUp(host);
  print(`unknown mode ${mode}: run, prepare-reboot, after-reboot or cleanup`);
  return false;
}

process.exitCode = (await main()) ? 0 : 1;
