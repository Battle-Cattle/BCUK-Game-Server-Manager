// One invocation at a time: two would set up, judge and tear down the same names.
import { spawnSync } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';

/**
 * Takes a kernel lock on a file, held until this process ends, however it ends.
 * @param path - The lock file, in a directory only root can write. It is left in place.
 * @returns The descriptor that holds the lock, or undefined when another holds it.
 */
export function takeLock(path: string): number | undefined {
  const held = openSync(path, 'a', 0o600);
  // Node has no flock. The lock belongs to the open file, so it outlives the `flock` that takes it.
  const { status, error } = spawnSync('flock', ['--nonblock', '3'], { stdio: ['ignore', 'ignore', 'inherit', held] });
  if (status === 0) return held;
  closeSync(held);
  // 1 is flock's answer for a lock already held.
  if (status !== 1) throw error ?? new Error(`flock failed with status ${String(status)}`);
  return undefined;
}
