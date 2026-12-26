// One invocation at a time: two would set up, judge and tear down the same names.
import { readFileSync, rmSync, writeFileSync } from 'node:fs';

/**
 * Whether a process exists.
 * @param pid - The process.
 * @returns False when there is none with that ID.
 */
function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Takes the lock file for this process, taking over one whose owner has gone.
 * @param path - The lock file, in a directory only root can write.
 * @returns False when another process holds it.
 */
export function takeLock(path: string): boolean {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      writeFileSync(path, String(process.pid), { flag: 'wx' });
      process.once('exit', () => {
        rmSync(path, { force: true });
      });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const owner = Number(readFileSync(path, 'utf8'));
      // An empty file is one being written by its owner right now.
      if (owner === 0 || running(owner)) return false;
      rmSync(path, { force: true });
    }
  }
  return false;
}
