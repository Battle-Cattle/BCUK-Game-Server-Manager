// What more than one group of checks uses.
import { asSup, destroy, eventOf, events, must, override, show, sleep, start } from './system.ts';
import { unitOf, type ServerConfig } from './names.ts';

/**
 * Runs something against a server and removes the server afterwards.
 * @param ids - The servers it uses.
 * @param body - The check.
 */
export async function using(ids: string[], body: () => Promise<void>): Promise<void> {
  try {
    await body();
  } finally {
    for (const id of ids) await destroy(id);
  }
}

/**
 * `systemctl` as the supervisor's user, never prompting.
 * @param args - The arguments.
 * @returns How it went.
 */
export function control(...args: string[]): ReturnType<typeof asSup> {
  return asSup('systemctl', '--no-ask-password', ...args);
}

/** The signal a forced termination sends. */
export const KILL = ['kill', '--kill-whom=cgroup', '--signal=SIGKILL'];

/**
 * The names of a server's events, in order.
 * @param id - The server ID.
 * @returns Them.
 */
export function story(id: string): string[] {
  return events(id).map((entry) => entry.event);
}

/**
 * Stops a server that obeys nothing and lets the stop timeout run out.
 * @param id - The server ID.
 * @param config - Its behaviour.
 * @returns The game's PID and the unit's state once systemd has given up.
 */
export async function timedOutStop(id: string, config: ServerConfig): Promise<{ game: unknown; state: Record<string, string> }> {
  await override(id, 'TimeoutStopSec=5');
  const { game } = await start(id, config);
  await must('systemctl', 'stop', '--no-block', unitOf(id));
  await eventOf(id, 'game-sigterm');
  // Up to three timeouts run in a row: ExecStop, SIGTERM and the final SIGTERM.
  await sleep(20_000);
  const state = await show(unitOf(id), 'ActiveState', 'SubState', 'Result', 'ControlGroup', 'Job');
  return { game, state };
}
