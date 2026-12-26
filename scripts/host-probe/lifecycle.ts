// G5, G8 and the directory handles: what survives a supervisor restart, a stop and a launch.
import { statSync } from 'node:fs';
import { SUPERVISOR_UNIT, unitOf } from './names.ts';
import { need, type Note } from './report.ts';
import { alive, eventOf, events, must, run, show, start, waitFor } from './system.ts';
import { using, story, timedOutStop } from './common.ts';

/**
 * What a restart of the supervisor must not change.
 * @returns The unit's identity and the game's PID.
 */
async function serverIdentity(): Promise<string> {
  const unit = await show(unitOf('g5'), 'InvocationID', 'MainPID', 'ActiveState');
  return JSON.stringify([unit, events('g5').find((entry) => entry.event === 'holder-ready')?.['game']]);
}

/**
 * G5.
 * @param note - The evidence.
 */
export async function g5(note: Note): Promise<void> {
  const connections = (): number => new Set(events('g5').filter((entry) => entry.event === 'supervisor-connected').map((entry) => entry.pid)).size;
  try {
    await using(['g5'], async () => {
      await start('g5');
      await must('systemctl', 'start', SUPERVISOR_UNIT);
      await waitFor('the supervisor to connect', () => connections() === 1);
      const before = await serverIdentity();
      await must('systemctl', 'restart', SUPERVISOR_UNIT);
      await waitFor('the new supervisor to connect', () => connections() === 2);
      need((await serverIdentity()) === before, 'the server changed when the supervisor restarted');
      need(!events('g5').some((entry) => entry.event.endsWith('sigterm')), 'the server was signalled');
      note(`unchanged and reconnected: ${before}`);
    });
  } finally {
    await run('systemctl', ['stop', SUPERVISOR_UNIT]);
  }
}

/**
 * G8 with a stop command: the game saved and exited and the stop helper finished, all before
 * systemd signalled anything.
 * @param seen - The server's events, in order.
 */
export function gracefulStory(seen: readonly string[]): void {
  for (const event of ['game-saved', 'game-exit', 'execstop-done']) need(seen.includes(event), `no ${event}: ${seen.join(', ')}`);
  const early = seen.slice(0, seen.indexOf('execstop-done')).some((event) => event.endsWith('sigterm'));
  need(!early, `signalled before the stop helper finished: ${seen.join(', ')}`);
}

/**
 * G8 with no stop strategy: the helper did nothing and `SIGTERM` was what reached the game.
 * @param id - The server ID.
 */
export function noneStory(id: string): void {
  const seen = story(id);
  need(seen.includes('execstop-nothing') && seen.includes('game-sigterm') && !seen.includes('game-stop-command'), `unexpected: ${seen.join(', ')}`);
}

/**
 * G8, on `systemctl stop`.
 * @param note - The evidence.
 */
export async function g8(note: Note): Promise<void> {
  await using(['g8', 'g8n', 'g8s'], async () => {
    await start('g8', { strategy: 'command' });
    await must('systemctl', 'stop', unitOf('g8'));
    note(`stop command: ${story('g8').join(', ')}`);
    gracefulStory(story('g8'));
    await start('g8n', { strategy: 'none' });
    await must('systemctl', 'stop', unitOf('g8n'));
    note(`strategy none: ${story('g8n').join(', ')}`);
    noneStory('g8n');
    const { game } = await timedOutStop('g8s', { strategy: 'none', stubborn: true });
    need(alive(game), 'strategy none: a game that ignores SIGTERM was killed');
    note('strategy none: a game that ignores SIGTERM is left running, no SIGKILL');
  });
  note('the host-shutdown part is checked by `prepare-reboot` and `after-reboot`');
}

/**
 * The path, device and inode of a directory, as a start request carries them.
 * @param path - The directory.
 * @returns Them.
 */
function verified(path: string): { path: string; device: string; inode: string } {
  const stats = statSync(path, { bigint: true });
  return { path, device: String(stats.dev), inode: String(stats.ino) };
}

/**
 * The check added to #170 from PR #191.
 * @param base - Where the server directories are.
 * @param note - The evidence.
 */
export async function directories(base: string, note: Note): Promise<void> {
  const install = `${base}/servers/s1`;
  await using(['fd'], async () => {
    await start('fd', { directories: { install: verified(install), data: verified(`${install}/data`), working: verified(`${install}/work`) } });
    const { cwd } = await eventOf('fd', 'game-start');
    need(cwd === `${install}/work`, `the game is in ${String(cwd)}`);
    note(`the holder opened all three through /proc/self/fd and the game started in ${cwd}`);
  });
}
