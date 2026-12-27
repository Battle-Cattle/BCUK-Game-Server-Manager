// The parts of G3 and G8 that need a real shutdown: servers are left running across a reboot.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { gracefulStory, noneStory } from './lifecycle.ts';
import { ROOT_DIR } from './names.ts';
import { need, NotRun, type Check, type Note } from './report.ts';
import { events, override, run, start } from './system.ts';
import { story } from './common.ts';

/** Written only once every server is ready, with the boot whose shutdown will meet them. */
const BOOT_FILE = `${ROOT_DIR}/boot-id`;

/**
 * The identity of the current boot.
 * @returns The boot ID.
 */
function bootId(): string {
  return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
}

/**
 * Why the shutdown cannot be judged yet, if it cannot.
 * @returns The reason, or undefined after a reboot.
 */
export function notRebooted(): string | undefined {
  if (!existsSync(BOOT_FILE)) return 'run `prepare-reboot` first';
  return bootId() === readFileSync(BOOT_FILE, 'utf8') ? 'the machine has not rebooted since `prepare-reboot`' : undefined;
}

/** Starts the servers the shutdown will meet. */
export async function prepareReboot(): Promise<void> {
  await override('r3', 'TimeoutStopSec=15');
  await start('r3', { stubborn: true });
  await start('r8', { strategy: 'command' });
  await start('r8n', { strategy: 'none' });
  writeFileSync(BOOT_FILE, bootId());
}

/**
 * Whether a journal shows systemd reaching the end of an orderly shutdown. A request to reboot is
 * not enough; and nothing after the journal stops is recorded, so this alone proves no completion.
 * @param journal - The last lines of a boot's journal.
 * @returns True when it does.
 */
export function reachedShutdown(journal: string): boolean {
  return /Reached target (reboot|poweroff|halt)\.target|systemd-shutdown\[1\]|Journal stopped/.test(journal);
}

/**
 * G3 at host shutdown, for the boot the servers were prepared in.
 * @param byItself - The owner's word that the reboot needed no forced reset.
 * @param note - The evidence.
 */
async function g3Shutdown(byItself: boolean, note: Note): Promise<void> {
  const boot = readFileSync(BOOT_FILE, 'utf8').replaceAll('-', '');
  const journal = await run('journalctl', ['-b', boot, '-o', 'short-unix', '--no-pager', '-n', '400']);
  need(journal.code === 0 && reachedShutdown(journal.out), 'the journal of that boot does not reach the end of a shutdown');
  const asked = events('r3').find((entry) => entry.event === 'execstop');
  need(asked !== undefined, `the stubborn server was never stopped: ${story('r3').join(', ')}`);
  const last = Number(journal.out.split('\n').at(-1)?.split(' ')[0]);
  note(`a server that obeys nothing: ${String(Math.round(last - asked.t / 1000))} s from its ExecStop to the last journal line`);
  if (!byItself) throw new NotRun('only you know whether the machine then rebooted without a forced reset: say so with --rebooted-by-itself');
  note('the owner reports that the machine rebooted by itself (judge whether the time is a hang)');
}

/**
 * G8 at host shutdown.
 * @param note - The evidence.
 * @returns When judged.
 */
function g8Shutdown(note: Note): Promise<void> {
  note(`stop command: ${story('r8').join(', ')}`);
  note(`strategy none: ${story('r8n').join(', ')}`);
  gracefulStory(story('r8'));
  noneStory('r8n');
  return Promise.resolve();
}

/**
 * What `after-reboot` judges.
 * @param byItself - The owner's word that the reboot needed no forced reset.
 * @returns The checks.
 */
export function rebootChecks(byItself: boolean): Check[] {
  return [
    { id: 'G3', title: 'a machine shutdown completes with a server that ignores everything', fallback: 'try TimeoutStopSec=infinity, else design revision with the owner', run: (note) => g3Shutdown(byItself, note) },
    { id: 'G8', title: 'at host shutdown ExecStop finishes before systemd signals', fallback: 'KillMode=mixed, else design revision with the owner', run: g8Shutdown },
  ];
}
