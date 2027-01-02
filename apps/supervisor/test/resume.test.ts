import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer, connect } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { StopStrategy } from '@gsm/contract';
import type { HolderRecord, OperationRecord, StateRecord } from '@gsm/contract/launch';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { holderSocketPath } from '../src/holder/socket-path.ts';
import { forceKillHandlers } from '../src/lifecycle/force-kill.ts';
import { isIdle } from '../src/lifecycle/idle.ts';
import { TIMED_OUT } from '../src/lifecycle/ready.ts';
import { reconcileAll, type ReconcileDeps } from '../src/lifecycle/reconcile.ts';
import { stopHandlers } from '../src/lifecycle/stop.ts';
import { createKeyedLock } from '../src/registration/lock.ts';
import { actor, audited, depsOf, dir, fake, monotonic, record, holderRecord, register, REGISTRATION, runs, script, scripted, setUp, start, state, store, tearDown, unit, UNIT, active } from './lifecycle-fixture.ts';

let gate: string;
let away: AbortController;
let supervisor: ReturnType<typeof depsOf>;

beforeEach(async () => {
  await setUp();
  gate = mkdtempSync(join(tmpdir(), 'gsm-gate-'));
  away = new AbortController();
});

afterEach(async () => {
  away.abort();
  await tearDown();
  rmSync(gate, { recursive: true, force: true });
});

const ATTEMPT = '55555555-5555-4555-8555-555555555555';
const START = '44444444-4444-4444-8444-444444444444';
const LINE = '77777777-7777-4777-8777-777777777777';
const PAST = '2020-01-01T00:00:00.000Z';

/** Told to stop, it ends once the gate is open. */
const OBEDIENT = "console.log('ready'); process.stdin.on('data', (text) => { if (String(text).includes('stop')) setInterval(() => { if (require('node:fs').existsSync(process.argv[1])) process.exit(0); }, 20); }); setInterval(() => {}, 1000);";
/** Closes its end of the input, so a command cannot be written to it. */
const CLOSED = "require('node:fs').closeSync(0); console.log('ready'); setInterval(() => {}, 1000);";

const command: StopStrategy = { kind: 'stdin-command', command: 'stop', timeoutMs: 30_000 };
const open = (): void => { writeFileSync(join(gate, 'open'), ''); };

async function current(): Promise<StateRecord> {
  const stored = await store.read('alpha');
  if (stored === undefined) throw new Error('not registered');
  return stored;
}

async function reaches(lifecycle: StateRecord['lifecycle']): Promise<void> {
  await vi.waitFor(async () => { expect(await record()).toMatchObject({ lifecycle }); }, { timeout: 10_000 });
}

/**
 * A running server whose supervisor has stopped.
 * @param game - The game's code.
 * @param stop - Its stop strategy.
 * @returns Its record.
 */
async function running(game: string = OBEDIENT, stop: StopStrategy = command): Promise<StateRecord> {
  await register({ arguments: ['-e', game, join(gate, 'open')], stop });
  supervisor = depsOf({ signal: away.signal });
  await start(supervisor);
  await reaches('running');
  await supervisor.serverLock('alpha', () => Promise.resolve());
  away.abort();
  return current();
}

const operation = (change: Partial<OperationRecord> = {}): OperationRecord => ({
  kind: 'stop',
  attemptId: ATTEMPT,
  actor,
  requestedAt: new Date().toISOString(),
  deadline: '2999-01-01T00:00:00.000Z',
  phase: 'requested',
  prevDesired: 'running',
  applyUpdate: false,
  ...change,
});

/**
 * Leaves an operation on the running server, as a supervisor that stopped part of the way would.
 * @param change - What differs from a stop.
 */
async function left(change: Partial<OperationRecord> = {}): Promise<void> {
  const { run } = await current();
  if (run === undefined) throw new Error('no run');
  const op = operation({ runId: run.runId, startId: run.startId, ...change });
  await store.setProcessState('alpha', REGISTRATION, { lifecycle: 'stopping', desired: op.kind === 'restart' ? 'running' : 'stopped', run, op });
}

const heldPath = (): string => join(dir, 'game/runs/alpha', runs()[0] ?? '');
const held = (): HolderRecord => JSON.parse(readFileSync(heldPath(), 'utf8')) as HolderRecord;
const restartSupervisor = (change: Partial<ReconcileDeps> = {}): Promise<void> =>
  reconcileAll({ ...depsOf(change), pollStopMs: 50, retryMs: 50, ...change }, ['alpha']);

/**
 * A holder's socket that drops its first connections, then passes the rest on to the real one.
 * @param drops - How many it drops.
 * @returns The console directory it is under, and its server.
 */
async function deaf(drops: number): Promise<{ consoleDir: string; taken: () => number; close: () => void }> {
  const consoleDir = join(gate, 'deaf');
  const path = holderSocketPath(consoleDir, 'alpha');
  mkdirSync(dirname(path), { recursive: true });
  let taken = 0;
  const server = createServer((socket) => {
    if (++taken <= drops) {
      socket.once('data', () => socket.destroy());
      return;
    }
    const real = connect(holderSocketPath(dir, 'alpha'));
    socket.pipe(real).pipe(socket);
    real.on('error', () => socket.destroy());
    socket.on('error', () => real.destroy());
  });
  await new Promise<void>((resolve) => server.listen(path, resolve));
  return { consoleDir, taken: () => taken, close: () => { server.close(); } };
}

/**
 * A holder's socket that refuses everything sent to it.
 * @param code - The code it refuses with.
 * @param before - What happens before it answers.
 * @returns The console directory it is under, and its server.
 */
async function refusing(code: 'conflict' | 'internal', before: () => void = () => undefined): Promise<{ consoleDir: string; taken: () => number; close: () => void }> {
  const consoleDir = join(gate, 'refusing');
  const path = holderSocketPath(consoleDir, 'alpha');
  mkdirSync(dirname(path), { recursive: true });
  let taken = 0;
  const server = createHttpServer((_, response) => {
    taken += 1;
    before();
    response.writeHead(500).end(JSON.stringify({ error: { code, message: 'no' } }));
  });
  await new Promise<void>((resolve) => server.listen(path, resolve));
  return { consoleDir, taken: () => taken, close: () => { server.close(); } };
}

// Each case runs real processes, which a loaded machine is slow to start.
describe('operations resumed by a later supervisor', { timeout: 20_000 }, () => {
  it.each<['gracefulStop' | 'restart']>([['gracefulStop'], ['restart']])('carries on a %s that was under way', async (asked) => {
    await running();
    const first = new AbortController();
    const deps = { ...depsOf({ signal: first.signal }), watchMs: 50 };
    await stopHandlers(deps)[asked]?.({ serverId: 'alpha', actor });
    first.abort();
    await deps.serverLock('alpha', () => Promise.resolve());
    const accepted = held().stopAccepted;
    await restartSupervisor();
    expect(await record()).toMatchObject({ lifecycle: 'stopping' });
    expect(held().stopAccepted).toEqual(accepted);
    open();
    if (asked === 'gracefulStop') {
      await reaches('stopped');
      expect(fake.launches(UNIT)).toBe(1);
    } else {
      await reaches('running');
      expect(fake.launches(UNIT)).toBe(2);
    }
    expect(await record()).not.toHaveProperty('op');
  });

  it('delivers a stop the holder never had, with a new deadline', async () => {
    await running();
    await left({ deadline: PAST });
    await restartSupervisor();
    expect(held().stopAccepted).toMatchObject({ attemptId: ATTEMPT });
    expect(Date.parse((await current()).op?.deadline ?? '')).toBeGreaterThan(Date.now());
    open();
    await reaches('stopped');
    expect(audited('server.stop')).toMatchObject([{ outcome: 'success', details: { handoff: 'done' } }]);
    expect(audited('server.state_settled')).toMatchObject([{ details: { state: 'stopped', cause: 'stop' } }]);
  });

  it('does not take a stop read as accepted, and since taken back, as delivered', async () => {
    await running();
    await left({ deadline: PAST });
    writeFileSync(heldPath(), JSON.stringify({ ...held(), stopAccepted: { at: PAST, attemptId: ATTEMPT, actor } }));
    await restartSupervisor();
    expect(held().stopAccepted?.at).not.toBe(PAST);
    expect(Date.parse((await current()).op?.deadline ?? '')).toBeGreaterThan(Date.now());
    expect(audited('server.stop').filter((line) => (line['details'] as { timedOut?: boolean }).timedOut === true)).toHaveLength(0);
  });

  it('cancels an undelivered inactivity stop', async () => {
    await running();
    await left({ inactivity: true });
    await restartSupervisor();
    expect(await record()).toMatchObject({ lifecycle: 'running', desired: 'running' });
    expect(await record()).not.toHaveProperty('op');
    expect(held()).not.toHaveProperty('stopAccepted');
  });

  it('clears a stop the holder refuses, without treating it as delivered', async () => {
    await running(CLOSED);
    await left({ kind: 'restart' });
    await restartSupervisor();
    expect(await record()).toMatchObject({ lifecycle: 'running', desired: 'running' });
    expect(await record()).not.toHaveProperty('op');
    expect(audited('server.restart')).toMatchObject([{ outcome: 'failure' }]);
    expect(fake.launches(UNIT)).toBe(1);
  });

  it('takes a refused stop off the record once the store recovers', async () => {
    await running(CLOSED);
    let writes = 0;
    const broken = { ...store, setProcessState: (...args: Parameters<typeof store.setProcessState>) => (++writes === 2 ? Promise.reject(new Error('EIO')) : store.setProcessState(...args)) };
    const deps = { ...depsOf({ store: broken }), pollStopMs: 50 };
    await expect(stopHandlers(deps).gracefulStop?.({ serverId: 'alpha', actor })).resolves.toMatchObject({ state: 'unknown' });
    await reaches('running');
    expect(await record()).not.toHaveProperty('op');
  });

  it('sends a stop again that got no answer and is not on the holder\'s record', async () => {
    await running();
    await left();
    const socket = await deaf(2);
    // Verification asks the holder's real socket; only the stop goes through the deaf one.
    await restartSupervisor({ consoleDir: socket.consoleDir });
    await vi.waitFor(() => { expect(held().stopAccepted).toMatchObject({ attemptId: ATTEMPT }); }, { timeout: 10_000 });
    open();
    await reaches('stopped');
    expect(audited('server.stop')).toMatchObject([{ details: { handoff: 'unknown' } }, { details: { handoff: 'done' } }]);
    socket.close();
  });

  it('does not move the deadline of a stop that goes unanswered, and reports it missed', async () => {
    await running();
    await left({ deadline: PAST });
    const socket = await deaf(Number.POSITIVE_INFINITY);
    await restartSupervisor({ consoleDir: socket.consoleDir });
    await vi.waitFor(() => { expect(socket.taken()).toBeGreaterThan(2); }, { timeout: 10_000 });
    expect(await current()).toMatchObject({ op: { deadline: PAST, phase: 'timed-out' } });
    expect(audited('server.stop').filter((line) => (line['details'] as { timedOut?: boolean }).timedOut === true)).toHaveLength(1);
    socket.close();
  });

  it('sends a stop again when the resend of one read as accepted gets no answer', async () => {
    await running();
    await left();
    const first = new AbortController();
    await restartSupervisor({ signal: first.signal });
    first.abort();
    await supervisor.serverLock('alpha', () => Promise.resolve());
    expect(held().stopAccepted).toMatchObject({ attemptId: ATTEMPT });
    const socket = await deaf(Number.POSITIVE_INFINITY);
    await restartSupervisor({ consoleDir: socket.consoleDir });
    await vi.waitFor(() => { expect(socket.taken()).toBeGreaterThan(2); }, { timeout: 10_000 });
    socket.close();
  });

  it('delivers a resumed stop again, with a new deadline, that the holder takes back', async () => {
    await running();
    await left();
    const socket = await deaf(0);
    await restartSupervisor({ consoleDir: socket.consoleDir });
    await vi.waitFor(() => { expect(held().stopAccepted).toMatchObject({ attemptId: ATTEMPT }); }, { timeout: 10_000 });
    const sent = socket.taken();
    const deadline = (await current()).op?.deadline;
    const without: HolderRecord = { ...held() };
    delete without.stopAccepted;
    writeFileSync(heldPath(), JSON.stringify(without));
    await vi.waitFor(() => { expect(socket.taken()).toBeGreaterThan(sent); }, { timeout: 10_000 });
    await vi.waitFor(async () => { expect((await current()).op?.deadline).not.toBe(deadline); }, { timeout: 10_000 });
    const renewed = await current();
    expect(renewed).toMatchObject({ lifecycle: 'stopping', op: { attemptId: ATTEMPT } });
    expect(Date.parse(renewed.op?.deadline ?? '')).toBeGreaterThan(Date.now());
    socket.close();
  });

  it('cancels a resumed inactivity stop the holder takes back, without sending it again', async () => {
    await running();
    await left({ inactivity: true });
    writeFileSync(heldPath(), JSON.stringify({ ...held(), stopAccepted: { at: PAST, attemptId: ATTEMPT, actor } }));
    await restartSupervisor();
    await vi.waitFor(() => { expect(held().stopAccepted?.at).not.toBe(PAST); }, { timeout: 10_000 });
    const without: HolderRecord = { ...held() };
    delete without.stopAccepted;
    writeFileSync(heldPath(), JSON.stringify(without));
    await reaches('running');
    expect(await record()).not.toHaveProperty('op');
    expect(held()).not.toHaveProperty('stopAccepted');
  });

  it('keeps a refused stop while the holder record cannot be read again', async () => {
    await running();
    await left();
    const text = readFileSync(heldPath(), 'utf8');
    const holder = await refusing('conflict', () => { writeFileSync(heldPath(), '{'); });
    await restartSupervisor({ consoleDir: holder.consoleDir });
    await vi.waitFor(() => { expect(holder.taken()).toBe(1); });
    expect(await record()).toMatchObject({ lifecycle: 'stopping', op: { attemptId: ATTEMPT } });
    holder.close();
    writeFileSync(heldPath(), text);
  });

  it('records the missed deadline of a stop the holder cannot take just now, once', async () => {
    await running();
    // Its own attempt: a timeout line already written in this process is not written again.
    await left({ deadline: PAST, attemptId: '88888888-8888-4888-8888-888888888888' });
    const holder = await refusing('internal');
    await restartSupervisor({ consoleDir: holder.consoleDir });
    await vi.waitFor(() => { expect(holder.taken()).toBeGreaterThan(2); }, { timeout: 10_000 });
    expect(await current()).toMatchObject({ op: { phase: 'timed-out', deadline: PAST } });
    expect(audited('server.stop').filter((line) => (line['details'] as { timedOut?: boolean }).timedOut === true)).toHaveLength(1);
    holder.close();
  });

  it('carries on a restart left on record with no watch', async () => {
    await running();
    await reconcileAll({ ...depsOf(), pollStopMs: 50, retryMs: 50 }, []);
    await left({ kind: 'restart' });
    open();
    await vi.waitFor(() => { expect(fake.launches(UNIT)).toBe(2); }, { timeout: 10_000 });
    await reaches('running');
  });

  it('keeps a game ready only after its deadline as a failed start when its stop is refused', async () => {
    await running(CLOSED);
    const { run } = await current();
    if (run === undefined) throw new Error('no run');
    await store.setProcessState('alpha', REGISTRATION, { lifecycle: 'stopping', desired: 'stopped', run: { ...run, readyBy: PAST }, op: operation({ runId: run.runId, startId: run.startId }) });
    await restartSupervisor();
    await vi.waitFor(async () => { expect(await record()).not.toHaveProperty('op'); }, { timeout: 10_000 });
    expect(await record()).toMatchObject({ lifecycle: 'failed', detail: TIMED_OUT });
  });

  it('writes one restart failure for a start half whose holder never spawned the game', async () => {
    await register();
    await holderRecord(START);
    const op = operation({ kind: 'start', startId: START, restartLineId: LINE, requestedMonotonicUs: '5' });
    await store.setProcessState('alpha', REGISTRATION, { lifecycle: 'starting', desired: 'running', op });
    const deps = { systemctl: scripted(script({ shown: unit({ activeState: 'failed', lastStartedMonotonicUs: '6' }) })) };
    await restartSupervisor(deps);
    await restartSupervisor(deps);
    expect(audited('server.restart')).toMatchObject([{ id: LINE, outcome: 'failure' }]);
    expect(await record()).not.toHaveProperty('op');
  });

  it('settles a start whose watch ended without doing so', async () => {
    await register();
    const op = operation({ kind: 'start', startId: START, deadline: new Date(Date.now() + 300).toISOString(), requestedMonotonicUs: '5' });
    await store.setProcessState('alpha', REGISTRATION, { lifecycle: 'starting', desired: 'running', op });
    let shown = unit({ activeState: 'activating' });
    await restartSupervisor({ systemctl: { ...fake, show: () => Promise.resolve(shown) }, readyGraceMs: 0 });
    shown = unit({ activeState: 'failed' });
    // Past the deadline the watch gives up: the unit's last start cannot be told yet.
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(await record()).toMatchObject({ lifecycle: 'starting' });
    shown = unit({ activeState: 'failed', lastStartedMonotonicUs: '6' });
    await reaches('failed');
  });

  it('writes the line of a missed deadline once, though it was written before the phase was', async () => {
    await running(OBEDIENT, { ...command, timeoutMs: 1000 });
    const first = new AbortController();
    const deps = { ...depsOf({ signal: first.signal }), watchMs: 0 };
    await stopHandlers(deps).gracefulStop?.({ serverId: 'alpha', actor });
    first.abort();
    await deps.serverLock('alpha', () => Promise.resolve());
    const { op } = await current();
    await new Promise((resolve) => setTimeout(resolve, 1100));
    deps.audit.stopped({ type: 'server.stop', serverId: 'alpha', userId: actor.userId, role: actor.role, requestId: actor.requestId, outcome: 'failure', timedOut: true, id: op?.attemptId ?? '' });
    await restartSupervisor();
    await vi.waitFor(async () => { expect((await current()).op?.phase).toBe('timed-out'); }, { timeout: 5000 });
    expect(audited('server.stop').filter((line) => line['id'] === op?.attemptId)).toHaveLength(1);
  });

  it('keeps a forced termination with processes left, says its outcome is unknown, and signals nothing', async () => {
    await running();
    await left({ kind: 'forceKill', deadline: undefined, reason: 'user_requested' });
    const kill = vi.spyOn(fake, 'kill');
    await restartSupervisor();
    expect(await state()).toMatchObject({ state: 'stopping', detail: 'the outcome of the forced termination is unknown' });
    expect(await record()).toMatchObject({ op: { kind: 'forceKill', attemptId: ATTEMPT } });
    expect(kill).not.toHaveBeenCalled();
    process.kill((await current()).run?.game.pid ?? 0, 'SIGKILL');
    await reaches('stopped');
    expect(isIdle(await current())).toBe(true);
    expect(kill).not.toHaveBeenCalled();
  });

  it('corrects a startup timeout of a ready game before it can be terminated', async () => {
    const { run } = await running();
    if (run === undefined) throw new Error('no run');
    const readyBy = new Date(Date.now() + 60_000).toISOString();
    await store.setProcessState('alpha', REGISTRATION, { lifecycle: 'failed', desired: 'running', detail: TIMED_OUT, run: { ...run, readyBy } });
    const request = forceKillHandlers({ ...depsOf(), consoleDir: dir }).requestForceKill?.({ serverId: 'alpha', actor });
    await expect(request).rejects.toMatchObject({ code: 'conflict' });
    expect(await record()).toMatchObject({ lifecycle: 'running' });
  });

  it('adopts a run once its holder answers, without a restart', async () => {
    await running();
    const socket = holderSocketPath(dir, 'alpha');
    renameSync(socket, `${socket}.away`);
    await restartSupervisor();
    expect(await record()).toMatchObject({ lifecycle: 'stale' });
    renameSync(`${socket}.away`, socket);
    await reaches('running');
  });

  it('looks again at a unit it could not read, and watches its start on', async () => {
    await register({ stop: command });
    supervisor = depsOf({ signal: away.signal, watchMs: 100 });
    await start(supervisor);
    await vi.waitFor(async () => { expect(await record()).toHaveProperty('run'); }, { timeout: 10_000 });
    away.abort();
    await supervisor.serverLock('alpha', () => Promise.resolve());
    let readable = false;
    await restartSupervisor({ systemctl: { ...fake, show: (name) => (readable ? fake.show(name) : Promise.resolve(undefined)) } });
    readable = true;
    await vi.waitFor(() => { expect(existsSync(heldPath())).toBe(true); });
    writeFileSync(heldPath(), JSON.stringify({ ...held(), readyAt: new Date().toISOString() }));
    await reaches('running');
    expect(fake.launches(UNIT)).toBe(1);
  });

  it('starts a pending start once, as a request would have', async () => {
    const op = operation({ kind: 'start', startId: START, prevDesired: 'stopped', requestedMonotonicUs: monotonic() });
    await store.setProcessState('alpha', REGISTRATION, { lifecycle: 'starting', desired: 'running', op });
    await restartSupervisor();
    await vi.waitFor(async () => { expect(await record()).toHaveProperty('run'); }, { timeout: 10_000 });
    expect(fake.launches(UNIT)).toBe(1);
    expect(audited()).toMatchObject([{ id: ATTEMPT, outcome: 'success', details: { handoff: 'done' } }]);
  });

  it('still audits a recovered automatic start as the supervisor\'s own', async () => {
    const op = operation({ kind: 'start', startId: START, prevDesired: 'running', requestedMonotonicUs: monotonic(), automatic: true });
    await store.setProcessState('alpha', REGISTRATION, { lifecycle: 'starting', desired: 'running', op });
    await restartSupervisor();
    await vi.waitFor(() => { expect(audited()).toMatchObject([{ actor: { type: 'system', id: 'supervisor' }, details: { reason: 'update' } }]); }, { timeout: 10_000 });
  });

  it('records a pending start that may no longer be made, and the restart it was part of', async () => {
    await register({ executable: 'gone' });
    const op = operation({ kind: 'start', startId: START, restartLineId: LINE });
    await store.setProcessState('alpha', REGISTRATION, { lifecycle: 'starting', desired: 'running', op });
    const deps = { systemctl: scripted(script({ shown: unit({ lastStartedMonotonicUs: '0' }) })) };
    await restartSupervisor(deps);
    await restartSupervisor(deps);
    expect(await record()).toMatchObject({ lifecycle: 'failed', detail: 'the server may no longer be started' });
    expect(await record()).not.toHaveProperty('op');
    expect(audited()).toMatchObject([{ id: ATTEMPT, outcome: 'failure' }]);
    expect(audited('server.restart')).toMatchObject([{ id: LINE, outcome: 'failure' }]);
  });

  it('writes one restart failure for an unknown start half found never to have run its game', async () => {
    const op = operation({ kind: 'start', startId: START, restartLineId: LINE, requestedMonotonicUs: '5' });
    await store.setProcessState('alpha', REGISTRATION, { lifecycle: 'starting', desired: 'running', op });
    const deps = { systemctl: scripted(script({ shown: unit({ activeState: 'failed', lastStartedMonotonicUs: '6' }) })) };
    await restartSupervisor(deps);
    await restartSupervisor(deps);
    expect(audited('server.restart')).toMatchObject([{ id: LINE, outcome: 'failure' }]);
    expect(await record()).not.toHaveProperty('op');
  });

  it('keeps a run of an unknown boot in place', async () => {
    const before = await running();
    await restartSupervisor({ roots: { proc: gate }, systemctl: scripted(script({ shown: unit() })), serverLock: createKeyedLock() });
    expect(await current()).toMatchObject({ lifecycle: before.lifecycle, run: before.run });
  });

  it('looks again at a record that could not be read at startup', async () => {
    await running();
    await left({ deadline: PAST });
    let reads = 0;
    const flaky = { ...store, read: (serverId: string) => (++reads <= 2 ? Promise.reject(new Error('EIO')) : store.read(serverId)) };
    await restartSupervisor({ store: flaky });
    await vi.waitFor(() => { expect(held().stopAccepted).toMatchObject({ attemptId: ATTEMPT }); }, { timeout: 5000 });
  });

  it('looks again at a unit that was coming or going', async () => {
    const before = await running();
    let going = true;
    await restartSupervisor({ systemctl: { ...fake, show: async (name) => {
      const shown = await fake.show(name);
      return going && shown !== undefined ? { ...shown, activeState: 'deactivating' } : shown;
    } } });
    await store.setProcessState('alpha', REGISTRATION, { lifecycle: 'running', desired: 'running', run: before.run });
    process.kill(before.run?.game.pid ?? 0, 'SIGKILL');
    going = false;
    await reaches('failed');
  });

  it('gives up looking at a server a request has taken over', async () => {
    await running();
    await left({ kind: 'forceKill', deadline: undefined });
    const show = vi.fn(() => Promise.resolve(undefined));
    await restartSupervisor({ systemctl: { ...scripted(script({ shown: active })), show } });
    await store.setProcessState('alpha', REGISTRATION, { lifecycle: 'stopped', desired: 'stopped' });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(show).toHaveBeenCalledTimes(1);
  });
});
