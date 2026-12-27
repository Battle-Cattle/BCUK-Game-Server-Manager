import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RunRecord, StateRecord } from '@gsm/contract/launch';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mayBeRunning, readBootId, readProcess } from '../src/identity/proc.ts';
import { unitName, verifyRun, type Attestation, type Expected, type IdentitySources, type UnitStatus } from '../src/identity/verify.ts';

/**
 * The file a process runs, as the holder would attest it.
 * @param pid - A process of this user.
 * @returns Its device and inode.
 */
function executableOf(pid: number): { device: string; inode: string } {
  const stats = statSync(`/proc/${String(pid)}/exe`, { bigint: true });
  return { device: stats.dev.toString(), inode: stats.ino.toString() };
}

const identity = { path: '/srv/gsm/servers/alpha', device: '1', inode: '2' };
const hash = 'a'.repeat(64);
const argv = ['sleep', '60'];

let child: ChildProcess;
let run: RunRecord;
let state: StateRecord;
let unit: UnitStatus | undefined;
let attestation: Attestation | undefined;
let sources: IdentitySources;
let expected: Expected;

beforeEach(async () => {
  child = spawn('sleep', ['60'], { stdio: 'ignore' });
  await once(child, 'spawn');
  const pid = child.pid as number;
  const facts = await readProcess(pid);
  if (facts === undefined) throw new Error('the child could not be read');
  const recorded = { pid, startTicks: facts.startTicks, executable: executableOf(pid) };
  run = {
    unit: unitName('alpha'),
    runId: 'invocation-1',
    startId: '33333333-3333-4333-8333-333333333333',
    bootId: await readBootId(),
    // The child stands for both processes of the unit.
    holder: recorded,
    game: recorded,
    workingDirectory: identity,
    definitionHash: hash,
    startedAt: '2026-12-23T00:00:00.000Z',
    supervisorUid: 1000,
  };
  state = {
    schemaVersion: 1,
    serverId: 'alpha',
    registrationId: '11111111-1111-4111-8111-111111111111',
    definitionHash: hash,
    registration: {} as StateRecord['registration'],
    lifecycle: 'running',
    stateSince: '2026-12-23T00:00:00.000Z',
    desired: 'running',
    directories: { install: identity, data: identity, working: identity },
    run,
  };
  unit = { activeState: 'active', runId: 'invocation-1', controlGroup: facts.cgroup };
  attestation = { holder: recorded, game: { ...recorded, argv } };
  sources = {
    unit: () => Promise.resolve(unit),
    process: (id) => readProcess(id),
    attest: () => Promise.resolve(attestation),
    bootId: () => readBootId(),
  };
  expected = { argv, gameUid: facts.uid, supervisorUid: 1000, stopTimedOut: false };
});
afterEach(() => {
  child.kill('SIGKILL');
});

/**
 * Verifies with some of the record changed.
 * @param change - What differs from the running process.
 * @returns The reason it was refused, or `ok`.
 */
async function verdict(change: Partial<RunRecord> = {}): Promise<string> {
  const result = await verifyRun({ ...state, run: { ...run, ...change } }, sources, expected);
  return result.ok ? 'ok' : result.reason;
}

describe('verifyRun', () => {
  it('accepts the process that was recorded', async () => {
    expect(await verifyRun(state, sources, expected)).toEqual({ ok: true, run });
  });

  it('refuses a recycled PID: another start time or another executable', async () => {
    const earlier = { ...run.game, startTicks: String(BigInt(run.game.startTicks) - 1n) };
    expect(await verdict({ game: earlier })).toBe('process');
    expect(await verdict({ holder: earlier })).toBe('process');
    expect(await verdict({ game: { ...run.game, executable: { device: run.game.executable.device, inode: '1' } } })).toBe('executable');
  });

  it('refuses a process that has exited', async () => {
    child.kill('SIGKILL');
    await once(child, 'exit');
    expect(await verdict()).toBe('process');
  });

  it.each<[string, Partial<RunRecord>, string]>([
    ['another unit', { unit: unitName('beta') }, 'record'],
    ['another definition', { definitionHash: 'b'.repeat(64) }, 'record'],
    ['another working directory', { workingDirectory: { ...identity, inode: '9' } }, 'record'],
    ['another supervisor user', { supervisorUid: 1001 }, 'record'],
    ['an earlier boot', { bootId: 'earlier' }, 'boot'],
    ['an earlier run of the unit', { runId: 'invocation-0' }, 'run-id'],
  ])('refuses a record of %s', async (_, change, reason) => {
    expect(await verdict(change)).toBe(reason);
  });

  it('refuses a server with no recorded run', async () => {
    const without = { ...state };
    delete without.run;
    expect(await verifyRun(without, sources, expected)).toEqual({ ok: false, reason: 'no-run' });
  });

  it('refuses a process owned by another user or outside the unit', async () => {
    expected = { ...expected, gameUid: expected.gameUid + 1 };
    expect(await verdict()).toBe('owner');
    expected = { ...expected, gameUid: expected.gameUid - 1 };
    unit = { ...(unit as UnitStatus), controlGroup: '/system.slice/gsm-server@beta.service' };
    expect(await verdict()).toBe('cgroup');
  });

  it('accepts a process in a sub-cgroup of the unit, not one in a unit whose name only starts the same', async () => {
    sources = { ...sources, process: () => Promise.resolve({ startTicks: run.game.startTicks, uid: expected.gameUid, cgroup: '/games/a/limits' }) };
    unit = { ...(unit as UnitStatus), controlGroup: '/games/a' };
    expect(await verdict()).toBe('ok');
    unit = { ...unit, controlGroup: '/games/a/lim' };
    expect(await verdict()).toBe('cgroup');
  });

  it('counts an ended unit only when a stop has timed out', async () => {
    unit = { ...(unit as UnitStatus), activeState: 'failed' };
    expect(await verdict()).toBe('unit');
    expected = { ...expected, stopTimedOut: true };
    expect(await verdict()).toBe('ok');
    unit = { ...unit, activeState: 'inactive' };
    expect(await verdict()).toBe('unit');
    unit = undefined;
    expect(await verdict()).toBe('unit');
  });

  it.each<[keyof IdentitySources, string]>([
    ['bootId', 'boot'],
    ['unit', 'unit'],
    ['process', 'process'],
    ['attest', 'holder-unreachable'],
  ])('counts a source that fails (%s) as a mismatch', async (name, reason) => {
    sources = { ...sources, [name]: () => Promise.reject(new Error('unreadable')) };
    expect(await verdict()).toBe(reason);
    sources = {
      ...sources,
      [name]: () => {
        throw new Error('unreadable');
      },
    };
    expect(await verdict()).toBe(reason);
  });

  it('refuses when the holder does not answer or reports another command', async () => {
    attestation = { ...(attestation as Attestation), game: { ...run.game, argv: ['sleep', '61'] } };
    expect(await verdict()).toBe('command');
    attestation = undefined;
    expect(await verdict()).toBe('holder-unreachable');
  });
});

describe('readProcess', () => {
  let proc: string;
  beforeEach(() => {
    proc = mkdtempSync(join(tmpdir(), 'gsm-proc-'));
    mkdirSync(join(proc, '7'));
  });
  afterEach(() => {
    rmSync(proc, { recursive: true, force: true });
  });
  const write = (stat: string): void => {
    writeFileSync(join(proc, '7', 'stat'), stat);
    writeFileSync(join(proc, '7', 'status'), 'Name:\tx\nUid:\t33\t33\t33\t33\n');
    writeFileSync(join(proc, '7', 'cgroup'), '0::/games/a\n');
  };
  const fields = (state_: string): string => `${state_} ${Array.from({ length: 18 }, () => '0').join(' ')} 4242 0`;

  it('reads a process whose command name holds brackets and spaces', async () => {
    write(`7 (a) b) ${fields('S')}`);
    expect(await readProcess(7, proc)).toEqual({ startTicks: '4242', uid: 33, cgroup: '/games/a' });
  });

  it('answers nothing for a zombie, an incomplete entry or a missing one', async () => {
    write(`7 (a) ${fields('Z')}`);
    expect(await readProcess(7, proc)).toBeUndefined();
    write(`7 (a) ${fields('S')}`);
    writeFileSync(join(proc, '7', 'cgroup'), '1:cpu:/x\n');
    expect(await readProcess(7, proc)).toBeUndefined();
    expect(await readProcess(8, proc)).toBeUndefined();
  });
});

describe('mayBeRunning', () => {
  let proc: string;
  beforeEach(() => {
    proc = mkdtempSync(join(tmpdir(), 'gsm-proc-'));
    mkdirSync(join(proc, '7'));
  });
  afterEach(() => {
    rmSync(proc, { recursive: true, force: true });
  });
  const write = (state_: string): void => {
    writeFileSync(join(proc, '7', 'stat'), `7 (a) ${state_} ${Array.from({ length: 18 }, () => '0').join(' ')} 4242 0`);
  };

  it('is true for the process, known by its start time or not', async () => {
    write('S');
    expect(await mayBeRunning(7, '4242', proc)).toBe(true);
    expect(await mayBeRunning(7, undefined, proc)).toBe(true);
  });

  it('is false once the process has ended or the PID is another one', async () => {
    write('S');
    expect(await mayBeRunning(7, '1', proc)).toBe(false);
    write('Z');
    expect(await mayBeRunning(7, '4242', proc)).toBe(false);
    expect(await mayBeRunning(8, '4242', proc)).toBe(false);
  });

  it('is true when the read fails for another reason, which proves nothing', async () => {
    mkdirSync(join(proc, '7', 'stat'));
    expect(await mayBeRunning(7, '4242', proc)).toBe(true);
  });
});
