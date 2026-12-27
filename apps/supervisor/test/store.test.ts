import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import type * as Fs from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Registration } from '@gsm/contract';
import { definitionHash, type Policy } from '@gsm/contract/launch';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDefinitionStore, StoreError, type DefinitionStore } from '../src/store/definitions.ts';

/** Fails the n-th file system step from now, to interrupt a write at each point; 0 never fails. */
const fault = vi.hoisted(() => {
  const state: { countdown: number; code: string; onStat?: (() => void) | undefined } = { countdown: 0, code: 'EIO' };
  return {
    state,
    step(): void {
      if (state.countdown > 0 && (state.countdown -= 1) === 0) throw Object.assign(new Error('injected'), { code: state.code });
    },
  };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof Fs>();
  const stepped =
    <A extends unknown[], R>(call: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      fault.step();
      return call(...args);
    };
  return {
    ...real,
    stat: (path: string) => {
      fault.state.onStat?.();
      return real.stat(path);
    },
    chmod: stepped(real.chmod),
    mkdir: stepped(real.mkdir),
    rename: stepped(real.rename),
    unlink: stepped(real.unlink),
    open: stepped(async (...args: Parameters<typeof real.open>) => {
      const handle = await real.open(...args);
      for (const name of ['writeFile', 'chmod', 'sync'] as const) {
        const call = handle[name].bind(handle) as (...values: unknown[]) => Promise<void>;
        Object.assign(handle, { [name]: stepped(call) });
      }
      return handle;
    }),
  };
});

const policy: Policy = {
  runtimes: { java: '/usr/bin/java' },
  environment: [],
  caps: { memoryMb: 100, tasks: 10, cpuWeight: 50, stopTimeoutMs: 1000, startupTimeoutMs: 900_000, logFileBytes: 10_485_760, logFiles: 5, probeRequestTimeoutMs: 200, probeMaxAgeMs: 300, probeCacheAllowanceMs: 40, holdMs: 600_000 },
};
const registration: Registration = {
  definition: {
    executable: 'java',
    arguments: ['-jar', 'server.jar'],
    workingDirectory: 'alpha',
    environment: {},
    limits: {},
    ports: [],
    readiness: { kind: 'log-line', pattern: 'ready', anchored: false, timeoutMs: 60_000 },
    stop: { kind: 'none' },
    expectedRestartExitCodes: [],
    preStart: { kind: 'none' },
    probe: { kind: 'none' },
  },
  consoleFilter: { refuseInput: [], redactOutput: [] },
  directories: { install: '/srv/gsm/servers/alpha', data: '/srv/gsm/servers/alpha' },
};
/** The store keeps what it is given; resolving the paths is the caller's part. */
const identity = { path: '/srv/gsm/servers/alpha', device: '1', inode: '2' };
const directories = { install: identity, data: identity, working: identity };
const other: Registration = { ...registration, definition: { ...registration.definition, arguments: ['-jar', 'other.jar'] } };

const registrationId = '11111111-1111-4111-8111-111111111111';
const nextId = '22222222-2222-4222-8222-222222222222';
let dir: string;
let store: DefinitionStore;
const stateFile = (id = 'alpha'): string => join(dir, 'servers', `${id}.json`);
const launchFile = (id = 'alpha'): string => join(dir, 'launch', `${id}.json`);
const json = (path: string): Record<string, unknown> => JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
const change = (path: string, fields: object): void => { writeFileSync(path, JSON.stringify({ ...json(path), ...fields })); };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'gsm-store-'));
  store = createDefinitionStore(dir, policy);
});
afterEach(() => {
  fault.state.countdown = 0;
  fault.state.code = 'EIO';
  fault.state.onStat = undefined;
  rmSync(dir, { recursive: true, force: true });
});

describe('definition store', () => {
  it('saves both files with their modes and loads the registration for a start', async () => {
    const mask = process.umask(0o077);
    try {
      expect(await store.save('alpha', { registrationId, registration, directories })).toBe(definitionHash(registration));
    } finally {
      process.umask(mask);
    }
    expect([statSync(join(dir, 'servers')).mode & 0o777, statSync(join(dir, 'launch')).mode & 0o777]).toEqual([0o700, 0o750]);
    const hash = definitionHash(registration);
    expect(json(stateFile())).toEqual({ schemaVersion: 1, serverId: 'alpha', stateSince: expect.any(String) as string, definitionHash: hash, registration, registrationId, lifecycle: 'stopped', desired: 'stopped', directories });
    expect(json(launchFile())).toEqual({ schemaVersion: 1, serverId: 'alpha', definitionHash: hash, registration });
    expect(statSync(stateFile()).mode & 0o777).toBe(0o600);
    // The holder's group reads the launch file, whatever the umask is.
    expect(statSync(launchFile()).mode & 0o777).toBe(0o640);
    expect(await store.loadForStart('alpha')).toEqual({ ok: true, registration, definitionHash: hash });
  });

  it('writes one version of a registration the caller changes while it is being saved', async () => {
    const changing = structuredClone(registration);
    // The directories are looked for after the records are made and before either is written.
    fault.state.onStat = () => { changing.definition.arguments.push('--late'); };
    await store.save('alpha', { registrationId, registration: changing, directories });
    fault.state.onStat = undefined;
    expect(await store.loadForStart('alpha')).toMatchObject({ ok: true, registration });
  });

  it('keeps the lifecycle state when a definition is saved again', async () => {
    await store.save('alpha', { registrationId, registration, directories });
    change(stateFile(), { lifecycle: 'failed' });
    await store.save('alpha', { registrationId, registration: other, directories });
    expect(await store.read('alpha')).toMatchObject({ lifecycle: 'failed', definitionHash: definitionHash(other) });
  });

  const running = {
    lifecycle: 'running',
    desired: 'running',
    run: {
      unit: 'gsm-server@alpha.service',
      runId: 'r1',
      startId: '33333333-3333-4333-8333-333333333333',
      bootId: 'b1',
      holder: { pid: 10, startTicks: '100', executable: { device: '1', inode: '2' } },
      game: { pid: 11, startTicks: '101', executable: { device: '1', inode: '3' } },
      workingDirectory: identity,
      definitionHash: 'a'.repeat(64),
      startedAt: '2026-12-23T00:00:00.000Z',
      supervisorUid: 1000,
    },
  } as const;

  it('keeps the process state of a registration, and drops the run when it is over', async () => {
    await store.save('alpha', { registrationId, registration, directories });
    expect(await store.setProcessState('alpha', registrationId, running)).toBe(true);
    await store.save('alpha', { registrationId, registration, directories });
    expect(await store.read('alpha')).toMatchObject(running);
    expect(await store.setProcessState('alpha', registrationId, { lifecycle: 'stopped', desired: 'stopped' })).toBe(true);
    expect(await store.read('alpha')).not.toHaveProperty('run');
  });

  it('keeps the operation and detail only while a writer gives them, and dates each change of state', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-27T10:00:00.000Z') });
    await store.save('alpha', { registrationId, registration, directories });
    const op = {
      kind: 'start',
      attemptId: registrationId,
      actor: { userId: 'u1', role: 'admin', requestId: 'req-1' },
      requestedAt: '2026-12-27T10:00:00.000Z',
      phase: 'requested',
      prevDesired: 'stopped',
      applyUpdate: false,
    } as const;
    vi.setSystemTime(new Date('2026-12-27T11:00:00.000Z'));
    await store.setProcessState('alpha', registrationId, { lifecycle: 'starting', desired: 'running', op, detail: 'waiting' });
    vi.setSystemTime(new Date('2026-12-27T12:00:00.000Z'));
    await store.setProcessState('alpha', registrationId, { lifecycle: 'starting', desired: 'running', op });
    expect(await store.read('alpha')).toMatchObject({ op, stateSince: '2026-12-27T11:00:00.000Z' });
    expect(await store.read('alpha')).not.toHaveProperty('detail');
    await store.setProcessState('alpha', registrationId, { lifecycle: 'running', desired: 'running' });
    expect(await store.read('alpha')).toMatchObject({ stateSince: '2026-12-27T12:00:00.000Z' });
    expect(await store.read('alpha')).not.toHaveProperty('op');
    vi.useRealTimers();
  });

  it('never applies the state of one registration to another under the same ID', async () => {
    await store.save('alpha', { registrationId, registration, directories });
    await store.setProcessState('alpha', registrationId, running);
    await store.save('alpha', { registrationId: nextId, registration, directories });
    const replaced = await store.read('alpha');
    expect(replaced).toMatchObject({ registrationId: nextId, lifecycle: 'stopped', desired: 'stopped' });
    expect(replaced).not.toHaveProperty('run');
    // A late report about the earlier one writes nothing.
    expect(await store.setProcessState('alpha', registrationId, running)).toBe(false);
    expect(await store.read('alpha')).toEqual(replaced);
    expect(await store.setProcessState('beta', registrationId, running)).toBe(false);
  });

  it('keeps the old record when a write of the process state is cut off', async () => {
    await store.save('alpha', { registrationId, registration, directories });
    await store.setProcessState('alpha', registrationId, running);
    // What a kill in the middle of a write leaves: part of the new text, not yet renamed into place.
    writeFileSync(`${stateFile()}.11111111.tmp`, readFileSync(stateFile(), 'utf8').slice(0, 40));
    expect(await store.read('alpha')).toMatchObject(running);
    await store.setProcessState('alpha', registrationId, running);
    expect(readdirSync(join(dir, 'servers'))).toEqual(['alpha.json']);
  });

  it('refuses a process state that could not be read back', async () => {
    await store.save('alpha', { registrationId, registration, directories });
    const bad = { ...running, run: { ...running.run, holder: { ...running.run.holder, pid: 1 } } };
    await expect(store.setProcessState('alpha', registrationId, bad)).rejects.toThrow(RangeError);
    expect(await store.read('alpha')).not.toHaveProperty('run');
  });

  it('removes both files, and says when a server was not registered', async () => {
    expect(await store.remove('alpha')).toBe(false);
    await store.save('alpha', { registrationId, registration, directories });
    expect(await store.remove('alpha')).toBe(true);
    expect(await store.read('alpha')).toBeUndefined();
    expect([readdirSync(join(dir, 'servers')), readdirSync(join(dir, 'launch'))]).toEqual([[], []]);
  });

  it('does not start an unregistered server, even with a launch file left behind', async () => {
    expect(await store.loadForStart('alpha')).toEqual({ ok: false, reason: 'not-registered' });
    await store.save('alpha', { registrationId, registration, directories });
    rmSync(stateFile());
    expect(await store.loadForStart('alpha')).toEqual({ ok: false, reason: 'not-registered' });
  });

  it.each<[string, () => void]>([
    ['a missing launch file', () => { rmSync(launchFile()); }],
    ['a changed state definition', () => { change(stateFile(), { registration: other }); }],
    ['a changed launch definition', () => { change(launchFile(), { registration: other }); }],
    ['a changed launch hash', () => { change(launchFile(), { definitionHash: definitionHash(other) }); }],
    ['a launch file from another definition', () => { change(launchFile(), { definitionHash: definitionHash(other), registration: other }); }],
  ])('refuses %s as a mismatch', async (_name, tamper) => {
    await store.save('alpha', { registrationId, registration, directories });
    tamper();
    expect(await store.loadForStart('alpha')).toEqual({ ok: false, reason: 'mismatch' });
  });

  it('refuses a definition the current policy no longer allows', async () => {
    await store.save('alpha', { registrationId, registration, directories });
    const stricter = createDefinitionStore(dir, { ...policy, runtimes: {} });
    expect(await stricter.loadForStart('alpha')).toEqual({ ok: false, reason: 'the executable is not a registered runtime' });
  });

  it.each<[string, 'corrupt' | 'newer-version', (path: string) => void]>([
    ['text that is not JSON', 'corrupt', (path) => { writeFileSync(path, '{"schemaVersion":1'); }],
    ['JSON that is not a record', 'corrupt', (path) => { writeFileSync(path, 'null'); }],
    ['a record with an unknown field', 'corrupt', (path) => { change(path, { extra: true }); }],
    ['another server\u2019s record', 'corrupt', (path) => { change(path, { serverId: 'beta' }); }],
    ['an oversized file', 'corrupt', (path) => { writeFileSync(path, ' '.repeat(1024 * 1024 + 1)); }],
    ['a newer version', 'newer-version', (path) => { change(path, { schemaVersion: 2, added: 'later' }); }],
  ])('refuses %s and leaves it unchanged', async (_name, problem, damage) => {
    await store.save('alpha', { registrationId, registration, directories });
    damage(stateFile());
    const before = readFileSync(stateFile(), 'utf8');
    const launchBefore = readFileSync(launchFile(), 'utf8');
    await expect(store.save('alpha', { registrationId, registration: other, directories })).rejects.toMatchObject({ problem });
    await expect(store.remove('alpha')).rejects.toBeInstanceOf(StoreError);
    await expect(store.read('alpha')).rejects.toBeInstanceOf(StoreError);
    expect(await store.loadForStart('alpha')).toEqual({ ok: false, reason: problem });
    expect([readFileSync(stateFile(), 'utf8'), readFileSync(launchFile(), 'utf8')]).toEqual([before, launchBefore]);
  });

  it('refuses a damaged launch file at load and replaces it on the next save', async () => {
    await store.save('alpha', { registrationId, registration, directories });
    writeFileSync(launchFile(), 'torn');
    expect(await store.loadForStart('alpha')).toEqual({ ok: false, reason: 'corrupt' });
    await store.save('alpha', { registrationId, registration, directories });
    expect(await store.loadForStart('alpha')).toMatchObject({ ok: true });
  });

  it('leaves a launch file from a newer version as it is', async () => {
    await store.save('alpha', { registrationId, registration, directories });
    change(launchFile(), { schemaVersion: 2 });
    const before = readFileSync(launchFile(), 'utf8');
    await expect(store.save('alpha', { registrationId, registration: other, directories })).rejects.toMatchObject({ problem: 'newer-version' });
    await expect(store.remove('alpha')).rejects.toMatchObject({ problem: 'newer-version' });
    expect(await store.loadForStart('alpha')).toEqual({ ok: false, reason: 'newer-version' });
    expect(readFileSync(launchFile(), 'utf8')).toBe(before);
  });

  it('clears the temporary files an interrupted write left, and no other server\u2019s', async () => {
    await store.save('alpha', { registrationId, registration, directories });
    const leftovers = [`${launchFile()}.dead.tmp`, `${stateFile()}.dead.tmp`, `${launchFile('alpha-2')}.dead.tmp`];
    for (const path of leftovers) writeFileSync(path, 'partial');
    await store.save('alpha', { registrationId, registration, directories });
    expect(readdirSync(join(dir, 'launch')).sort()).toEqual(['alpha-2.json.dead.tmp', 'alpha.json']);
    expect(readdirSync(join(dir, 'servers'))).toEqual(['alpha.json']);
    writeFileSync(`${launchFile()}.dead.tmp`, 'partial');
    await store.remove('alpha');
    expect(readdirSync(join(dir, 'launch'))).toEqual(['alpha-2.json.dead.tmp']);
  });

  it('reports a socket at a record path as corrupt', async () => {
    await store.save('alpha', { registrationId, registration, directories });
    const server = createServer();
    await new Promise<void>((resolve) => { server.listen(stateFile('delta'), resolve); });
    await expect(store.read('delta')).rejects.toMatchObject({ problem: 'corrupt' });
    await new Promise((resolve) => { server.close(resolve); });
  });

  it('refuses a registration too large to read back, changing nothing', async () => {
    await store.save('alpha', { registrationId, registration, directories });
    // Each control character is six bytes as JSON.
    const huge = { ...registration, definition: { ...registration.definition, arguments: Array.from({ length: 171 }, () => '\u0001'.repeat(1024)) } };
    await expect(store.save('alpha', { registrationId, registration: huge, directories })).rejects.toThrow('too large');
    expect(await store.loadForStart('alpha')).toMatchObject({ ok: true, registration });
  });

  it('sets the mode of a new directory even when its creation was interrupted before', async () => {
    const mask = process.umask(0o777);
    try {
      // Among these steps: mkdir succeeds and the chmod after it fails.
      // Far enough to reach the creation of both directories.
      for (let step = 1; step <= 14; step += 1) {
        fault.state.countdown = step;
        await store.save('alpha', { registrationId, registration, directories }).catch(() => undefined);
        fault.state.countdown = 0;
        await store.save('alpha', { registrationId, registration, directories });
        expect([statSync(join(dir, 'launch')).mode & 0o777, statSync(join(dir, 'servers')).mode & 0o777]).toEqual([0o750, 0o700]);
        rmSync(join(dir, 'launch'), { recursive: true });
        rmSync(join(dir, 'servers'), { recursive: true });
      }
    } finally {
      process.umask(mask);
    }
  });

  it('does not follow a symbolic link or read a directory as a record', async () => {
    await store.save('alpha', { registrationId, registration, directories });
    mkdirSync(stateFile('beta'));
    await expect(store.read('beta')).rejects.toMatchObject({ problem: 'corrupt' });
    symlinkSync(stateFile(), stateFile('gamma'));
    await expect(store.read('gamma')).rejects.toMatchObject({ problem: 'corrupt' });
  });

  it('passes on a failure to read', async () => {
    await store.save('alpha', { registrationId, registration, directories });
    fault.state.countdown = 1;
    await expect(store.read('alpha')).rejects.toThrow('injected');
  });

  it.each(['', '../alpha', 'Alpha', 'a/b', 'a'.repeat(41)])('takes no server ID %j', async (id) => {
    await expect(store.save(id, { registrationId, registration, directories })).rejects.toThrow(RangeError);
    await expect(store.read(id)).rejects.toThrow(RangeError);
    await expect(store.remove(id)).rejects.toThrow(RangeError);
    await expect(store.loadForStart(id)).rejects.toThrow(RangeError);
  });

  it('leaves each file the old one or the new one whole, wherever a save is interrupted', async () => {
    await store.save('alpha', { registrationId, registration, directories });
    const whole = (path: string): unknown => json(path)['registration'];
    let failures = 0;
    for (let step = 1; ; step += 1) {
      await store.save('alpha', { registrationId, registration, directories });
      fault.state.countdown = step;
      const saved = await store.save('alpha', { registrationId, registration: other, directories }).then(
        () => true,
        () => false,
      );
      fault.state.countdown = 0;
      if (saved) break;
      failures += 1;
      expect([registration, other]).toContainEqual(whole(stateFile()));
      expect([registration, other]).toContainEqual(whole(launchFile()));
      const loaded = await store.loadForStart('alpha');
      if (loaded.ok) expect([registration, other]).toContainEqual(loaded.registration);
      else expect(loaded.reason).toBe('mismatch');
      expect([...readdirSync(join(dir, 'servers')), ...readdirSync(join(dir, 'launch'))]).toEqual(['alpha.json', 'alpha.json']);
    }
    // Every step of both writes was reached.
    expect(failures).toBeGreaterThan(12);
  });

  it('unregisters first when a removal is interrupted', async () => {
    for (let step = 1; ; step += 1) {
      await store.save('alpha', { registrationId, registration, directories });
      fault.state.countdown = step;
      const removed = await store.remove('alpha').then(
        () => true,
        () => false,
      );
      fault.state.countdown = 0;
      if (removed) break;
      const loaded = await store.loadForStart('alpha');
      expect(loaded.ok || loaded.reason === 'not-registered').toBe(true);
    }
  });

  it('keeps the registration when its start request cannot be removed', async () => {
    await store.save('alpha', { registrationId, registration, directories });
    // A directory where the request would be cannot be removed as a file.
    mkdirSync(join(dir, 'start', 'alpha.json'), { recursive: true });
    await expect(store.remove('alpha')).rejects.toThrow();
    expect(await store.read('alpha')).toBeDefined();
  });

  it('keeps the mode the installation gave an existing directory', async () => {
    mkdirSync(join(dir, 'launch'));
    chmodSync(join(dir, 'launch'), 0o2750);
    await store.save('alpha', { registrationId, registration, directories });
    expect(statSync(join(dir, 'launch')).mode & 0o7777).toBe(0o2750);
  });
});
