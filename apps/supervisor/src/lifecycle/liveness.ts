import { readFile } from 'node:fs/promises';
import { mayBeRunning, readBootId } from '../identity/proc.ts';

/** Where the kernel's files are; only tests change them. */
export interface KernelRoots {
  readonly cgroup?: string;
  readonly proc?: string;
}

/** A game process as a record holds it. */
export interface RecordedGame {
  readonly bootId: string;
  readonly pid: number;
  readonly startTicks: string;
}

/**
 * Whether a unit's cgroup has a process in it or below it, from `cgroup.events`, which covers its
 * sub-cgroups. Only a missing file is an empty cgroup: any other failure proves nothing.
 * @param controlGroup - The unit's `ControlGroup`; empty when it has none.
 * @param root - Where the cgroup file system is.
 * @returns False only when nothing can be in it.
 */
export async function cgroupPopulated(controlGroup: string, root = '/sys/fs/cgroup'): Promise<boolean> {
  if (controlGroup === '') return false;
  if (controlGroup.split('/').includes('..')) return true;
  try {
    return !/^populated 0$/m.test(await readFile(`${root}${controlGroup}/cgroup.events`, 'utf8'));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

/**
 * Whether a recorded game may still be running. A PID of an earlier boot is nobody's; anything that
 * cannot be read counts as alive.
 * @param game - What the record holds.
 * @param procRoot - Where `/proc` is.
 * @returns False once it is known to be gone.
 */
export async function recordedGameAlive(game: RecordedGame, procRoot = '/proc'): Promise<boolean> {
  const bootId = await readBootId(procRoot).catch(() => undefined);
  if (bootId !== undefined && bootId !== game.bootId) return false;
  return mayBeRunning(game.pid, game.startTicks, procRoot);
}
