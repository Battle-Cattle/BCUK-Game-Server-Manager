import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readdirSync, readFileSync } from 'node:fs';
import { isServerUnit, type SystemctlClient, type SystemctlOutcome, type UnitShow } from '../src/systemd/client.ts';

/**
 * A `systemctl` for tests, on machines without systemd. A unit is a real process in a process group of its
 * own, which stands for its cgroup: `kill` ends the group, and a start over processes left in it is refused
 * as systemd refuses it (ADR 0002 section 16, G3). The cgroup it reports is the one the process is really
 * in, which in a test is also the test's own, so it does not tell one unit's processes from another's.
 */
export interface FakeSystemctl extends SystemctlClient {
  /** How often a unit was started and launched its process. */
  launches(unit: string): number;
  /** Ends every unit's processes and waits for the main ones. */
  close(): Promise<void>;
}

/** What a unit runs, as its template's `ExecStart=` would say. */
export interface UnitProgram {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
}

interface Unit {
  readonly child: ChildProcess;
  readonly invocationId: string;
  readonly controlGroup: string;
  /** `CLOCK_MONOTONIC` in microseconds, as systemd gives it. */
  readonly startedAt: string;
}

const NEVER_STARTED: UnitShow = { activeState: 'inactive', subState: 'dead', result: 'success', invocationId: '', controlGroup: '', lastStartedMonotonicUs: '0' };

const running = (unit: Unit): boolean => unit.child.exitCode === null && unit.child.signalCode === null;

/**
 * Whether a process can still run and is in a group. One that has exited and waits to be reaped does not
 * count, as it does not keep a cgroup populated.
 * @param pid - A `/proc` entry.
 * @param group - The process group.
 * @returns True for a live member.
 */
function member(pid: string, group: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const [state, , pgrp] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return state !== 'Z' && state !== 'X' && Number(pgrp) === group;
  } catch {
    return false;
  }
}

/**
 * Whether anything is left running in a unit.
 * @param unit - The unit.
 * @returns True while its process group has a live member.
 */
function populated(unit: Unit): boolean {
  const { pid } = unit.child;
  return pid !== undefined && readdirSync('/proc').some((entry) => /^\d+$/.test(entry) && member(entry, pid));
}

/**
 * Kills everything left in a unit.
 * @param unit - The unit.
 * @returns False when there was nothing to kill.
 */
function killGroup(unit: Unit): boolean {
  if (unit.child.pid === undefined || !populated(unit)) return false;
  try {
    process.kill(-unit.child.pid, 'SIGKILL');
    return true;
  } catch {
    return false;
  }
}

/**
 * What `systemctl show` would say of a unit that has been started.
 * @param unit - The unit.
 * @param refused - A later start of it was refused for left-over processes.
 * @returns The properties.
 */
function shown(unit: Unit, refused: boolean): UnitShow {
  const { invocationId, controlGroup, child, startedAt: lastStartedMonotonicUs } = unit;
  if (running(unit)) return { activeState: 'active', subState: 'running', result: 'success', invocationId, controlGroup, lastStartedMonotonicUs };
  const left = populated(unit) ? controlGroup : '';
  const clean = child.exitCode === 0 && !refused;
  const exit = child.signalCode === null ? 'exit-code' : 'signal';
  const result = refused ? 'resources' : clean ? 'success' : exit;
  return { activeState: clean ? 'inactive' : 'failed', subState: clean ? 'dead' : 'failed', result, invocationId, controlGroup: left, lastStartedMonotonicUs };
}

/**
 * Creates the fake.
 * @param program - What the unit of a name runs.
 * @returns The fake.
 */
export function createFakeSystemctl(program: (unit: string) => UnitProgram): FakeSystemctl {
  const units = new Map<string, Unit>();
  const refused = new Set<string>();
  const counts = new Map<string, number>();
  const all: Unit[] = [];

  const launch = async (name: string): Promise<SystemctlOutcome> => {
    const { command, args, env } = program(name);
    const invocationId = randomBytes(16).toString('hex');
    const child = spawn(command, args, { env: { ...env, INVOCATION_ID: invocationId }, detached: true, stdio: 'ignore' });
    if (child.pid === undefined) {
      child.on('error', () => undefined);
      return 'failed';
    }
    // Read before anything is awaited, so even a process that exits at once is still there to be read.
    const controlGroup = /^0::(.*)$/m.exec(readFileSync(`/proc/${String(child.pid)}/cgroup`, 'utf8'))?.[1] ?? '';
    const unit = { child, invocationId, controlGroup, startedAt: String(process.hrtime.bigint() / 1000n) };
    units.set(name, unit);
    all.push(unit);
    counts.set(name, (counts.get(name) ?? 0) + 1);
    await once(child, 'spawn');
    return 'done';
  };

  return {
    show: (name) => {
      if (!isServerUnit(name)) return Promise.resolve(undefined);
      const unit = units.get(name);
      return Promise.resolve(unit === undefined ? NEVER_STARTED : shown(unit, refused.has(name)));
    },
    start: (name) => {
      if (!isServerUnit(name)) return Promise.resolve('failed');
      const unit = units.get(name);
      // Starting an active unit does nothing, as with systemd.
      if (unit !== undefined && running(unit)) return Promise.resolve('done');
      if (unit !== undefined && populated(unit)) {
        refused.add(name);
        return Promise.resolve('failed');
      }
      refused.delete(name);
      return launch(name);
    },
    kill: (name) => {
      // Only a server's unit is ever launched, so this refuses every other name too.
      const unit = units.get(name);
      return Promise.resolve(unit !== undefined && killGroup(unit) ? 'done' : 'failed');
    },
    launches: (name) => counts.get(name) ?? 0,
    close: async () => {
      for (const unit of all) {
        killGroup(unit);
        if (running(unit)) await once(unit.child, 'exit');
      }
    },
  };
}
