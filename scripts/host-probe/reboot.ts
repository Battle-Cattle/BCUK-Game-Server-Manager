// The parts of G3 and G8 that need a real shutdown: servers are left running across a reboot.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { gracefulStory, noneStory } from './lifecycle.ts';
import { ROOT_DIR } from './names.ts';
import { need, type Check, type Note } from './report.ts';
import { events, override, run, start } from './system.ts';

const BOOT_FILE = `${ROOT_DIR}/boot-id`;
import { story } from './common.ts';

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
  writeFileSync(BOOT_FILE, bootId());
  await override('r3', 'TimeoutStopSec=15');
  await start('r3', { stubborn: true });
  await start('r8', { strategy: 'command' });
  await start('r8n', { strategy: 'none' });
}

/**
 * The previous boot ended in an orderly shutdown that reached its end.
 * @param note - The evidence.
 */
async function g3Shutdown(note: Note): Promise<void> {
  const journal = await run('journalctl', ['-b', '-1', '-o', 'short-unix', '--no-pager', '-n', '400']);
  need(journal.code === 0 && /reboot|shutting down|power-?off/i.test(journal.out), 'the previous boot shows no orderly shutdown');
  const asked = events('r3').find((entry) => entry.event === 'execstop');
  need(asked !== undefined, `the stubborn server was never stopped: ${story('r3').join(', ')}`);
  const last = Number(journal.out.split('\n').at(-1)?.split(' ')[0]);
  note(`a server that obeys nothing: shutdown completed, ${String(Math.round(last - asked.t / 1000))} s from its ExecStop to the last journal line (judge whether that is a hang)`);
}

/**
 * G8 at host shutdown.
 * @param note - The evidence.
 * @returns When judged.
 */
function g8Shutdown(note: Note): Promise<void> {
  note(`stop command: ${story('r8').join(', ')}`);
  note(`strategy none: ${story('r8n').join(', ')}`);
  gracefulStory('r8');
  noneStory('r8n');
  return Promise.resolve();
}

/** What `after-reboot` judges. */
export const REBOOT_CHECKS: Check[] = [
  { id: 'G3', title: 'a machine shutdown completes with a server that ignores everything', fallback: 'try TimeoutStopSec=infinity, else design revision with the owner', run: g3Shutdown },
  { id: 'G8', title: 'at host shutdown ExecStop finishes before systemd signals', fallback: 'KillMode=mixed, else design revision with the owner', run: g8Shutdown },
];
