import { readFileSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';

/** What the supervisor can read of another user's process (ADR 0002 section 5, rule 5). */
export interface ProcessFacts {
  readonly startTicks: string;
  /** The real user ID. */
  readonly uid: number;
  /** The unified (cgroup v2) path. */
  readonly cgroup: string;
}

/** A process of the caller's own user: its identity, the file it runs and its command line. */
export interface OwnProcess {
  readonly pid: number;
  readonly startTicks: string;
  readonly executable: { readonly device: string; readonly inode: string };
  readonly argv: string[];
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
 * @param stat - The text of its `/proc` stat file.
 * @returns The ticks, or undefined for one that has exited and only waits to be reaped.
 * @throws {Error} For a text too short to be a stat line, which says nothing about the process.
 */
function startTicksOf(stat: string): string | undefined {
  const fields = statFields(stat);
  if (fields[0] === 'Z' || fields[0] === 'X') return undefined;
  if (fields[19] === undefined) throw new Error('not a stat line');
  return fields[19];
}

/**
 * The start time of a process that can still run.
 * @param dir - Its `/proc` directory.
 * @returns The ticks, or undefined for one that has exited and only waits to be reaped.
 */
async function liveStartTicks(dir: string): Promise<string | undefined> {
  return startTicksOf(await readFile(`${dir}/stat`, 'utf8'));
}

/**
 * Reads, without yielding, what identifies a child and the file it runs. The holder calls it straight
 * after `spawn`, before the event loop can reap the child, so the PID cannot yet be another process's.
 * Reading another user's executable is not permitted, so it works only on the caller's own processes.
 * @param pid - The process.
 * @param procRoot - Where `/proc` is; only tests change it.
 * @returns The identity, or undefined when the process has exited or cannot be read.
 */
export function identifyOwnProcess(pid: number, procRoot = '/proc'): OwnProcess | undefined {
  const dir = `${procRoot}/${String(pid)}`;
  try {
    const startTicks = startTicksOf(readFileSync(`${dir}/stat`, 'utf8'));
    const { dev, ino } = statSync(`${dir}/exe`, { bigint: true });
    const argv = readFileSync(`${dir}/cmdline`, 'utf8').split('\0').slice(0, -1);
    // An `exec` between the two reads would pair one program's file with another's command line.
    const after = statSync(`${dir}/exe`, { bigint: true });
    if (after.dev !== dev || after.ino !== ino) return undefined;
    if (startTicks === undefined || argv.length === 0) return undefined;
    return { pid, startTicks, executable: { device: String(dev), inode: String(ino) }, argv };
  } catch {
    return undefined;
  }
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
 * Whether a process may still run. Only a process known to have ended, or whose PID is now another's, is
 * not: a read that fails for any other reason proves nothing. It decides how long to wait, never whom to signal.
 * @param pid - The process.
 * @param startTicks - Its start time, when known.
 * @param procRoot - Where `/proc` is; only tests change it.
 * @returns False once it is known to be gone.
 */
export async function mayBeRunning(pid: number, startTicks: string | undefined, procRoot = '/proc'): Promise<boolean> {
  try {
    const now = await liveStartTicks(`${procRoot}/${String(pid)}`);
    return now !== undefined && (startTicks === undefined || now === startTicks);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    return code !== 'ENOENT' && code !== 'ESRCH';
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
