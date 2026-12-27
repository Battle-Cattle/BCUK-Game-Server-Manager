import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Registration } from '@gsm/contract';
import { loadPolicy, type HolderRecord, type OperationRecord, type RunRecord } from '@gsm/contract/launch';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readBootId, readProcess } from '../src/identity/proc.ts';
import { stateHandlers } from '../src/lifecycle/handlers.ts';
import { cgroupPopulated, recordedGameAlive } from '../src/lifecycle/liveness.ts';
import { createKeyedLock } from '../src/registration/lock.ts';
import { createDefinitionStore, type DefinitionStore } from '../src/store/definitions.ts';
import type { UnitShow } from '../src/systemd/client.ts';

const uid = process.getuid?.() ?? 0;
const REGISTRATION = '11111111-1111-4111-8111-111111111111';
const FIRST = '22222222-2222-4222-8222-222222222222';
const SECOND = '33333333-3333-4333-8333-333333333333';
const RUN = 'a'.repeat(32);
const EXITED = '2026-12-27T10:00:00.000Z';

const registration: Registration = {
  definition: {
    executable: 'node',
    arguments: [],
    workingDirectory: '.',
    environment: {},
    limits: {},
    ports: [],
    readiness: { kind: 'log-line', pattern: 'ready', anchored: false, timeoutMs: 1000 },
    stop: { kind: 'none' },
    preStart: { kind: 'none' },
    probe: { kind: 'none' },
    expectedRestartExitCodes: [],
  },
  consoleFilter: { refuseInput: [], redactOutput: [] },
  directories: { install: '/srv/gsm/servers/alpha', data: '/srv/gsm/servers/alpha' },
};
const directory = { path: '/srv/gsm/servers/alpha', device: '1', inode: '2' };

const unit = (change: Partial<UnitShow> = {}): UnitShow => ({ activeState: 'inactive', subState: 'dead', result: 'success', invocationId: '', controlGroup: '', ...change });
const active = (invocationId = RUN): UnitShow => unit({ activeState: 'active', subState: 'running', invocationId });

const op = (change: Partial<OperationRecord> = {}): OperationRecord => ({
  kind: 'start',
  attemptId: FIRST,
  startId: FIRST,
  actor: { userId: 'u1', role: 'admin', requestId: 'req-1' },
  requestedAt: EXITED,
  phase: 'requested',
  prevDesired: 'stopped',
  applyUpdate: false,
  ...change,
});

/** A game that no longer runs: its boot is not this one. */
const gone = { pid: 4242, startTicks: '1', executable: { device: '1', inode: '1' } };
const run = (change: Partial<RunRecord> = {}): RunRecord => ({
  unit: 'gsm-server@alpha.service',
  runId: RUN,
  startId: FIRST,
  bootId: 'another-boot',
  holder: gone,
  game: gone,
  workingDirectory: directory,
  definitionHash: 'a'.repeat(64),
  startedAt: EXITED,
  supervisorUid: uid,
  ...change,
});

let dir: string;
let store: DefinitionStore;
let shown: UnitShow | undefined;
let child: ChildProcess | undefined;
const log = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn(), fatal: vi.fn() };

beforeEach(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'gsm-state-')));
  writeFileSync(join(dir, 'policy.json'), JSON.stringify({ runtimes: { node: process.execPath } }), { mode: 0o600 });
  store = createDefinitionStore(dir, loadPolicy(join(dir, 'policy.json'), uid));
  await store.save('alpha', { registrationId: REGISTRATION, registration, directories: { install: directory, data: directory, working: directory } });
  shown = unit();
});
afterEach(() => {
  child?.kill('SIGKILL');
  child = undefined;
  rmSync(dir, { recursive: true, force: true });
});

/** @returns The handlers over the store, with `systemctl show` answering `shown`. */
const handlers = () =>
  stateHandlers({
    store,
    systemctl: { show: () => Promise.resolve(shown), start: () => Promise.resolve('failed'), kill: () => Promise.resolve('failed') },
    gameStateDir: dir,
    log: log as never,
    serverLock: createKeyedLock(),
    roots: { cgroup: join(dir, 'cgroup') },
  });
const get = (serverId = 'alpha'): unknown => handlers().getState?.({ serverId });

/**
 * Writes a holder's record.
 * @param startId - The start.
 * @param change - What it holds beyond the required fields.
 */
function holderRecord(startId: string, change: Partial<HolderRecord> = {}): void {
  mkdirSync(join(dir, 'runs', 'alpha'), { recursive: true });
  const record = { schemaVersion: 1, serverId: 'alpha', startId, definitionHash: 'a'.repeat(64), bootId: 'another-boot', runId: RUN, holder: gone, preStart: 'none', ...change };
  writeFileSync(join(dir, 'runs', 'alpha', `${startId}.json`), JSON.stringify(record));
}
const exit = { at: EXITED, code: 1 };
const stopAccepted = { at: EXITED, attemptId: SECOND };

const set = (lifecycle: 'starting' | 'running' | 'stopped' | 'failed', change: { run?: RunRecord; op?: OperationRecord; detail?: string } = {}) =>
  store.setProcessState('alpha', REGISTRATION, { lifecycle, desired: 'running', ...change });

describe('getState', () => {
  it('reports a registered server that was never started as stopped', async () => {
    expect(await get()).toMatchObject({ serverId: 'alpha', state: 'stopped', desired: 'stopped', stopTimedOut: false });
    expect(await get()).not.toHaveProperty('runId');
  });

  it('refuses a server that is not registered', async () => {
    await expect(get('beta')).rejects.toMatchObject({ code: 'unknown-server' });
  });

  it('keeps the stored detail and time while the stored state holds', async () => {
    await set('failed', { detail: 'the game could not be started' });
    const record = await store.read('alpha');
    expect(await get()).toMatchObject({ state: 'failed', detail: 'the game could not be started', since: record?.stateSince });
  });

  it.each(['starting', 'running', 'failed'] as const)('reports a live unit on the recorded run as %s', async (lifecycle) => {
    await set(lifecycle, { run: run() });
    shown = active();
    expect(await get()).toMatchObject({ state: lifecycle, runId: RUN });
  });

  it.each<[string, () => Promise<unknown>, UnitShow, string]>([
    ['a live unit with no record of a start', () => set('stopped'), active(), 'stale'],
    ['a live unit on another run', () => set('running', { run: run() }), active('b'.repeat(32)), 'stale'],
    ['a live unit for a server recorded as stopped', () => set('stopped', { run: run() }), active(), 'stale'],
    ['a start that is still recorded as stopped', () => set('stopped', { op: op() }), unit({ activeState: 'activating' }), 'starting'],
    ['a unit that is stopping', () => set('running', { run: run() }), unit({ activeState: 'deactivating', invocationId: RUN }), 'stopping'],
    ['a dead unit recorded as running', () => set('running', { run: run() }), unit(), 'failed'],
    ['a start with no record from the holder', () => set('starting', { op: op() }), unit(), 'unknown'],
    ['a stop with no record from the holder', () => set('running', { op: op({ kind: 'stop' }) }), unit(), 'failed'],
  ])('reports %s as %s', async (_name, arrange, unitShow, state) => {
    await arrange();
    shown = unitShow;
    expect(await get()).toMatchObject({ state });
  });

  it('reports a unit that cannot be read as unknown', async () => {
    await set('running', { run: run() });
    shown = undefined;
    expect(await get()).toMatchObject({ state: 'unknown', detail: 'the unit cannot be read' });
  });

  it.each<[string, Partial<HolderRecord>, boolean, string]>([
    ['an exit nobody asked for', { exit }, false, 'failed'],
    ['an exit after an accepted stop', { exit, stopAccepted }, false, 'stopped'],
    ['no exit', {}, false, 'failed'],
    ['an exit while the unit is still active', { exit }, true, 'failed'],
    ['an exit after a stop while the unit is still active', { exit, stopAccepted }, true, 'stopping'],
  ])('reads %s from the holder', async (_name, change, live, state) => {
    await set('running', { run: run() });
    holderRecord(FIRST, change);
    if (live) shown = active();
    expect(await get()).toMatchObject({ state });
  });

  it('gives the time of the exit for a state that follows from it', async () => {
    await set('running', { run: run() });
    holderRecord(FIRST, { exit, stopAccepted });
    expect(await get()).toMatchObject({ state: 'stopped', since: EXITED });
  });

  it('uses only the record whose startId matches', async () => {
    await set('starting', { op: op({ startId: SECOND }) });
    // The earlier start ended cleanly; it says nothing about the later one.
    holderRecord(FIRST, { exit, stopAccepted });
    expect(await get()).toMatchObject({ state: 'unknown', detail: 'the start has no record yet' });
    holderRecord(SECOND, { exit });
    expect(await get()).toMatchObject({ state: 'failed' });
  });

  it.each<[string, () => void]>([
    ['names another start', () => {
      holderRecord(SECOND);
      writeFileSync(join(dir, 'runs', 'alpha', `${FIRST}.json`), readFileSync(join(dir, 'runs', 'alpha', `${SECOND}.json`)));
    }],
    ['is not a record', () => { holderRecord(FIRST); writeFileSync(join(dir, 'runs', 'alpha', `${FIRST}.json`), '{'); }],
    ['is a link', () => {
      holderRecord(SECOND);
      symlinkSync(join(dir, 'runs', 'alpha', `${SECOND}.json`), join(dir, 'runs', 'alpha', `${FIRST}.json`));
    }],
    ['is a directory above it that is a file', () => { mkdirSync(join(dir, 'runs')); writeFileSync(join(dir, 'runs', 'alpha'), ''); }],
  ])('does not use a holder record that %s', async (_name, arrange) => {
    await set('starting', { op: op() });
    arrange();
    expect(await get()).toMatchObject({ state: 'unknown', detail: "the holder's record cannot be used" });
  });

  it.each<[string, 'running' | 'stopped', boolean, string]>([
    ['a running server with a live unit', 'running', true, 'unknown'],
    ['a running server with an ended unit', 'running', false, 'unknown'],
    ['a stopped server with an ended unit', 'stopped', false, 'stopped'],
  ])('reports %s and a corrupt holder record as expected', async (_name, lifecycle, live, state) => {
    await set(lifecycle, { run: run() });
    holderRecord(FIRST);
    writeFileSync(join(dir, 'runs', 'alpha', `${FIRST}.json`), '{');
    if (live) shown = active();
    expect(await get()).toMatchObject({ state });
  });

  it('keeps an unaccounted live unit stale when the holder record is corrupt', async () => {
    await set('running', { run: run() });
    holderRecord(FIRST);
    writeFileSync(join(dir, 'runs', 'alpha', `${FIRST}.json`), '{');
    shown = active('b'.repeat(32));
    expect(await get()).toMatchObject({ state: 'stale' });
  });

  it.each(['2026-12-27T99:00:00.000Z', '2026-02-30T00:00:00.000Z', '2026-12-31T23:59:60.000Z'])('does not read a record dated %s', async (stateSince) => {
    const file = join(dir, 'servers', 'alpha.json');
    writeFileSync(file, JSON.stringify({ ...(JSON.parse(readFileSync(file, 'utf8')) as object), stateSince }));
    expect(await get()).toMatchObject({ state: 'unknown', detail: "the server's record cannot be used" });
  });

  it('reports processes left in the cgroup of an ended unit as stale', async () => {
    await set('running', { run: run() });
    mkdirSync(join(dir, 'cgroup', 'unit'), { recursive: true });
    writeFileSync(join(dir, 'cgroup', 'unit', 'cgroup.events'), 'populated 1\nfrozen 0\n');
    shown = unit({ activeState: 'failed', controlGroup: '/unit' });
    expect(await get()).toMatchObject({ state: 'stale', detail: 'processes of the last run are still there' });
  });

  it.each(['run', 'holder'] as const)('reports a recorded game of the %s record that is still alive as stale', async (where) => {
    child = spawn('sleep', ['60'], { stdio: 'ignore' });
    await once(child, 'spawn');
    const pid = child.pid as number;
    const facts = await readProcess(pid);
    const game = { pid, startTicks: facts?.startTicks ?? '', executable: gone.executable };
    const bootId = await readBootId();
    if (where === 'run') await set('running', { run: run({ bootId, game }) });
    else {
      await set('starting', { op: op() });
      holderRecord(FIRST, { bootId, game: { ...game, argv: ['sleep'] }, exit });
    }
    expect(await get()).toMatchObject({ state: 'stale' });
  });

  it('writes nothing', async () => {
    await set('running', { run: run() });
    holderRecord(FIRST, { exit });
    const file = join(dir, 'servers', 'alpha.json');
    const before = [readFileSync(file, 'utf8'), statSync(file).mtimeMs, readdirSync(join(dir, 'servers'))];
    expect(await get()).toMatchObject({ state: 'failed' });
    expect([readFileSync(file, 'utf8'), statSync(file).mtimeMs, readdirSync(join(dir, 'servers'))]).toEqual(before);
  });
});

describe('listStates', () => {
  it('lists every server by ID, an unreadable one as unknown', async () => {
    for (let index = 0; index < 9; index += 1) writeFileSync(join(dir, 'servers', `broken-${String(index)}.json`), '{');
    const listed = (await handlers().listStates?.({})) as { servers: { serverId: string; state: string }[] };
    expect(listed.servers.map((server) => server.serverId)).toEqual(['alpha', ...Array.from({ length: 9 }, (_, index) => `broken-${String(index)}`)]);
    expect(listed.servers.map((server) => server.state)).toEqual(['stopped', ...Array.from({ length: 9 }, () => 'unknown')]);
  });

  it('answers within its own time when systemctl hangs, the servers not read as unknown', async () => {
    for (let index = 0; index < 9; index += 1) writeFileSync(join(dir, 'servers', `broken-${String(index)}.json`), '{');
    const hung = stateHandlers({
      store,
      systemctl: { show: () => new Promise<never>(() => {}), start: () => Promise.resolve('failed'), kill: () => Promise.resolve('failed') },
      gameStateDir: dir,
      log: log as never,
      serverLock: createKeyedLock(),
      listMs: 200,
    });
    const listed = (await hung.listStates?.({})) as { servers: { serverId: string; state: string; detail: string }[] };
    expect(listed.servers).toHaveLength(10);
    expect(listed.servers[0]).toMatchObject({ serverId: 'alpha', state: 'unknown', detail: "the server's state was not read in time" });
    expect(listed.servers.at(-1)).toMatchObject({ serverId: 'broken-8', detail: "the server's state was not read in time" });
  });

  it('reads nothing for a listing whose time ran out while it waited for the lock', async () => {
    const serverLock = createKeyedLock();
    const show = vi.fn(() => Promise.resolve(shown));
    const waiting = stateHandlers({ store, systemctl: { show, start: () => Promise.resolve('failed'), kill: () => Promise.resolve('failed') }, gameStateDir: dir, log: log as never, serverLock, listMs: 20 });
    let release = (): void => {};
    const held = serverLock('alpha', () => new Promise<void>((resolve) => { release = resolve; }));
    const listed = (await waiting.listStates?.({})) as { servers: { state: string }[] };
    expect(listed.servers).toMatchObject([{ state: 'unknown' }]);
    release();
    await held;
    await serverLock('alpha', () => Promise.resolve());
    expect(show).not.toHaveBeenCalled();
  });
});

describe('liveness', () => {
  it('counts a cgroup as empty only when nothing can be in it', async () => {
    const root = join(dir, 'cgroup');
    mkdirSync(join(root, 'empty'), { recursive: true });
    mkdirSync(join(root, 'odd', 'cgroup.events'), { recursive: true });
    writeFileSync(join(root, 'empty', 'cgroup.events'), 'populated 0\nfrozen 0\n');
    const found = await Promise.all(['', '/empty', '/missing', '/odd', '/empty/../empty'].map((group) => cgroupPopulated(group, root)));
    expect(found).toEqual([false, false, false, true, true]);
  });

  it('counts a game as alive when its stat line is not one', async () => {
    const proc = join(dir, 'proc');
    mkdirSync(join(proc, '4242'), { recursive: true });
    mkdirSync(join(proc, 'sys', 'kernel', 'random'), { recursive: true });
    writeFileSync(join(proc, 'sys', 'kernel', 'random', 'boot_id'), 'x\n');
    writeFileSync(join(proc, '4242', 'stat'), '4242 (game) S 1');
    expect(await recordedGameAlive({ bootId: 'x', pid: 4242, startTicks: '1' }, proc)).toBe(true);
  });

  it('counts a game as alive when the boot cannot be read', async () => {
    const game = { bootId: 'x', pid: process.pid, startTicks: '1' };
    mkdirSync(join(dir, 'proc', String(process.pid), 'stat'), { recursive: true });
    expect(await recordedGameAlive(game, join(dir, 'proc'))).toBe(true);
  });
});
