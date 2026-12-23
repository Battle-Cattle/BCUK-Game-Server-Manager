import { readFile } from 'node:fs/promises';

/** What the supervisor can read of another user's process (ADR 0002 section 5, rule 5). */
export interface ProcessFacts {
  readonly startTicks: string;
  /** The real user ID. */
  readonly uid: number;
  /** The unified (cgroup v2) path. */
  readonly cgroup: string;
}

/**
 * The fields of `/proc/<pid>/stat` after the command name, which may itself hold spaces and brackets.
 * @param stat - The file's text.
 * @returns The state letter first, so field N of proc(5) is at index N - 3.
 */
function statFields(stat: string): string[] {
  return stat.slice(stat.lastIndexOf(')') + 2).split(' ');
}

/**
 * The start time of a process that can still run.
 * @param dir - Its `/proc` directory.
 * @returns The ticks, or undefined for one that has exited and only waits to be reaped.
 */
async function liveStartTicks(dir: string): Promise<string | undefined> {
  const fields = statFields(await readFile(`${dir}/stat`, 'utf8'));
  return fields[0] === 'Z' || fields[0] === 'X' ? undefined : fields[19];
}

/**
 * Reads one process. The start time is read before and after the rest, so the answer never mixes two
 * processes that had the same PID.
 * @param pid - The process.
 * @param procRoot - Where `/proc` is; only tests change it.
 * @returns The facts, or undefined when there is no such running process or it cannot be read.
 */
export async function readProcess(pid: number, procRoot = '/proc'): Promise<ProcessFacts | undefined> {
  const dir = `${procRoot}/${String(pid)}`;
  try {
    const startTicks = await liveStartTicks(dir);
    const uid = /^Uid:\s+(\d+)/m.exec(await readFile(`${dir}/status`, 'utf8'))?.[1];
    const cgroup = /^0::(.*)$/m.exec(await readFile(`${dir}/cgroup`, 'utf8'))?.[1];
    if (startTicks === undefined || uid === undefined || cgroup === undefined) return undefined;
    return (await liveStartTicks(dir)) === startTicks ? { startTicks, uid: Number(uid), cgroup } : undefined;
  } catch {
    // Gone, or hidden: either way nothing may be signalled.
    return undefined;
  }
}

/**
 * The identity of the current boot.
 * @param procRoot - Where `/proc` is; only tests change it.
 * @returns The boot ID.
 */
export async function readBootId(procRoot = '/proc'): Promise<string> {
  return (await readFile(`${procRoot}/sys/kernel/random/boot_id`, 'utf8')).trim();
}
