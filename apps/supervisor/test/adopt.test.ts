import { chmodSync, copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Registration } from '@gsm/contract';
import { loadPolicy, type HolderRecord, type OperationRecord, type StateRecord } from '@gsm/contract/launch';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { identifyOwnProcess } from '../src/identity/proc.ts';
import { TIMED_OUT } from '../src/lifecycle/ready.ts';
import { reconcileAll, type ReconcileDeps } from '../src/lifecycle/reconcile.ts';
import type { UnitShow } from '../src/systemd/client.ts';
import { monotonic, EXIT, holderRecord, actor, audited, depsOf, fake, record, register, REGISTRATION, script, scripted, setUp, start, state, store, tearDown, unit, UNIT, dir, runs, policy, uid } from './lifecycle-fixture.ts';

let gate: string;
let away: AbortController;
/** What the supervisor that {@link begin} started works with. */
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

/** A game that says it is ready once told to, and then runs on. */
const GATED = "const t = setInterval(() => { if (require('node:fs').existsSync(process.argv[1])) { console.log('ready'); clearInterval(t); setInterval(() => {}, 1000); } }, 20)";

const readiness = (timeoutMs: number): Registration['definition']['readiness'] => ({ kind: 'log-line', pattern: 'ready', anchored: false, timeoutMs });

const release = (): void => { writeFileSync(join(gate, 'ready'), ''); };

async function current(): Promise<StateRecord> {
  const stored = await store.read('alpha');
  if (stored === undefined) throw new Error('not registered');
  return stored;
}

async function reaches(lifecycle: StateRecord['lifecycle']): Promise<void> {
  await vi.waitFor(async () => { expect(await record()).toMatchObject({ lifecycle }); }, { timeout: 10_000 });
}

/**
 * Starts the gated game under a supervisor that can be taken away.
 * @param timeoutMs - How long it may take to be ready.
 * @param expectedRestartExitCodes - The exit codes that ask for a restart.
 */
async function begin(timeoutMs = 60_000, expectedRestartExitCodes: number[] = []): Promise<void> {
  const stop = { kind: 'stdin-command' as const, command: 'stop', timeoutMs: 30_000 };
  await register({ arguments: ['-e', GATED, join(gate, 'ready')], readiness: readiness(timeoutMs), expectedRestartExitCodes, stop });
  supervisor = depsOf({ signal: away.signal, watchMs: 100 });
  await start(supervisor);
  await vi.waitFor(async () => { expect(await record()).toHaveProperty('run'); }, { timeout: 10_000 });
}

/**
 * The supervisor stops: its watches end, and a look already queued finishes.
 */
async function stopSupervisor(): Promise<void> {
  away.abort();
  await supervisor.serverLock('alpha', () => Promise.resolve());
  await new Promise((resolve) => setTimeout(resolve, 100));
}

/**
 * A server that is running, whose supervisor has stopped.
 * @returns Its record.
 */
async function running(): Promise<StateRecord> {
  release();
  await begin();
  await reaches('running');
  await stopSupervisor();
  return current();
}

/**
 * Writes what a supervisor left behind, over the record as it is.
 * @param change - What differs.
 */
async function left(change: Partial<Parameters<typeof store.setProcessState>[2]>): Promise<void> {
  const { lifecycle, desired, run, op } = await current();
  await store.setProcessState('alpha', REGISTRATION, {
    lifecycle,
    desired,
    ...(run === undefined ? {} : { run }),
    ...(op === undefined ? {} : { op }),
    ...change,
  });
}

const restartSupervisor = (change: Partial<ReconcileDeps> = {}): Promise<void> => reconcileAll(depsOf(change), ['alpha']);

const shows = (change: Partial<UnitShow>): Partial<ReconcileDeps> => ({ systemctl: scripted(script({ shown: unit(change) })) });

const operation = (change: Partial<OperationRecord>): OperationRecord => ({
  kind: 'stop',
  attemptId: '55555555-5555-4555-8555-555555555555',
  actor,
  requestedAt: new Date().toISOString(),
  deadline: '2999-01-01T00:00:00.000Z',
  phase: 'requested',
  prevDesired: 'running',
  applyUpdate: false,
  ...change,
});

/**
 * Changes what the holder has on record for the start.
 * @param change - What differs.
 */
function holderSays(change: (held: HolderRecord) => Partial<HolderRecord>): void {
  const path = join(dir, 'game/runs/alpha', runs()[0] ?? '');
  const held = JSON.parse(readFileSync(path, 'utf8')) as HolderRecord;
  writeFileSync(path, JSON.stringify({ ...held, ...change(held) }));
}

// Each case runs real processes, which a loaded machine is slow to start.
describe('adoption of runs that are live when the supervisor starts', { timeout: 20_000 }, () => {
  it('adopts a running server without starting or changing it', async () => {
    const before = await running();
    const kill = vi.spyOn(fake, 'kill');
    await restartSupervisor();
    expect(await current()).toEqual(before);
    expect(await state()).toMatchObject({ state: 'running', runId: before.run?.runId });
    expect(fake.launches(UNIT)).toBe(1);
    expect(kill).not.toHaveBeenCalled();
    expect(audited()).toHaveLength(1);
  });

  it('watches a start on until the game is ready', async () => {
    await begin();
    await stopSupervisor();
    await restartSupervisor();
    expect(await record()).toMatchObject({ lifecycle: 'starting' });
    release();
    await reaches('running');
    expect(await record()).not.toHaveProperty('op');
    expect(fake.launches(UNIT)).toBe(1);
    expect(audited()).toHaveLength(1);
  });

  it('settles a resumed start whose unit ran and ended before its holder wrote anything', async () => {
    await begin();
    await stopSupervisor();
    const { op } = await current();
    await store.setProcessState('alpha', REGISTRATION, { lifecycle: 'starting', desired: 'running', op: op });
    rmSync(join(dir, 'game/runs/alpha', runs()[0] ?? ''));
    const shown = script({ shown: unit({ activeState: 'activating', subState: 'start' }) });
    await restartSupervisor({ systemctl: scripted(shown) });
    shown.shown = unit({ lastStartedMonotonicUs: monotonic(1000) });
    await reaches('failed');
    expect(await record()).toMatchObject({ detail: 'the unit ended before the start was recorded' });
    expect(await record()).not.toHaveProperty('op');
  });

  it('keeps a resumed start whose game exited to be started again', async () => {
    await begin(60_000, [8]);
    await stopSupervisor();
    const startId = (await current()).op?.startId ?? '';
    const shown = script({ shown: unit({ activeState: 'activating', subState: 'start' }) });
    const deps = depsOf({ systemctl: scripted(shown) });
    // What each turn under the server's lock gave: a look that ends the watch gives true.
    const turns: unknown[] = [];
    const serverLock = async <T>(serverId: string, turn: () => Promise<T>): Promise<T> => {
      const result = await deps.serverLock(serverId, turn);
      turns.push(result);
      return result;
    };
    await reconcileAll({ ...deps, serverLock }, ['alpha']);
    await holderRecord(startId, { exit: { ...EXIT, code: 8 } });
    // The game ends, leaving nothing, and its holder has recorded why.
    await fake.kill(UNIT);
    turns.length = 0;
    shown.shown = unit();
    await vi.waitFor(() => { expect(turns).toContain(true); }, { timeout: 10_000 });
    expect(await record()).toMatchObject({ lifecycle: 'starting', op: { kind: 'start', startId }, run: { startId } });
  });

  it('ends a start whose deadline passed while it was away as failed', async () => {
    await begin();
    await stopSupervisor();
    const { op } = await current();
    await left({ op: { ...(op as OperationRecord), deadline: '2000-01-01T00:00:00.000Z' } });
    await restartSupervisor();
    await reaches('failed');
    expect(await record()).toMatchObject({ detail: TIMED_OUT });
    expect((await fake.show(UNIT))?.activeState).toBe('active');
  });

  it.each<[string, boolean]>([
    ['with its run recorded', true],
    ['before its run was recorded', false],
  ])('makes a start timed out %s running when the game was ready in time', async (_, withRun) => {
    await begin();
    const started = await current();
    release();
    await reaches('running');
    await stopSupervisor();
    const run = (await current()).run;
    // As the timeout left it: the operation stays only where no run was recorded.
    await store.setProcessState('alpha', REGISTRATION, {
      lifecycle: 'failed',
      desired: 'running',
      detail: TIMED_OUT,
      ...(withRun ? { run: run } : { op: started.op }),
    });
    await restartSupervisor();
    expect(await record()).toMatchObject({ lifecycle: 'running', run: { runId: run?.runId } });
    expect(await record()).not.toHaveProperty('op');
  });

  it('leaves a start failed whose game was ready only after the deadline', async () => {
    const { run } = await running();
    await left({ lifecycle: 'failed', detail: TIMED_OUT, run: { ...(run as NonNullable<typeof run>), readyBy: '2000-01-01T00:00:00.000Z' } });
    await restartSupervisor();
    expect(await record()).toMatchObject({ lifecycle: 'failed', detail: TIMED_OUT });
  });

  it.each<[string, StateRecord['lifecycle']]>([['stale', 'stale'], ['unknown', 'unknown']])('adopts a verified run recorded as %s', async (_, lifecycle) => {
    await running();
    await left({ lifecycle });
    await restartSupervisor();
    expect(await record()).toMatchObject({ lifecycle: 'running' });
  });

  it('watches on a start that was marked stale, once its run verifies', async () => {
    await begin();
    await stopSupervisor();
    await left({ lifecycle: 'stale' });
    await restartSupervisor();
    expect(await record()).toMatchObject({ lifecycle: 'starting' });
    release();
    await reaches('running');
  });

  it('takes the run of a stale start that had none from the holder', async () => {
    await begin();
    await stopSupervisor();
    const { run, op } = await current();
    await store.setProcessState('alpha', REGISTRATION, { lifecycle: 'stale', desired: 'running', op: op });
    await restartSupervisor();
    expect(await record()).toMatchObject({ lifecycle: 'starting', run: { runId: run?.runId } });
    release();
    await reaches('running');
  });

  it('marks a start with no run stale when the holder ran another command', async () => {
    await begin();
    await stopSupervisor();
    const { op } = await current();
    await store.setProcessState('alpha', REGISTRATION, { lifecycle: 'failed', desired: 'running', detail: TIMED_OUT, op: op });
    holderSays(({ game }) => ({ game: { ...(game as NonNullable<HolderRecord['game']>), argv: ['/bin/other'] } }));
    await restartSupervisor();
    expect(await record()).toMatchObject({ lifecycle: 'stale', detail: 'the running command is not the registered one' });
  });

  it('marks a run the holder could not identify as stale', async () => {
    await running();
    holderSays(() => ({ unrecordable: true }));
    await restartSupervisor();
    expect(await record()).toMatchObject({ lifecycle: 'stale', detail: 'the running game cannot be identified' });
  });

  it('updates and notes a run the unit was restarted on', async () => {
    const { run } = await running();
    await left({ run: { ...(run as NonNullable<typeof run>), runId: 'a'.repeat(32) } });
    await restartSupervisor();
    expect(await record()).toMatchObject({ lifecycle: 'running', detail: 'the server was restarted while the supervisor was away', run: { runId: run?.runId } });
  });

  it('marks a run that does not match as stale and signals nothing', async () => {
    const { run } = await running();
    const changed = run as NonNullable<typeof run>;
    await left({ run: { ...changed, game: { ...changed.game, startTicks: '1' } } });
    const kill = vi.spyOn(fake, 'kill');
    await restartSupervisor();
    expect(await record()).toMatchObject({ lifecycle: 'stale', detail: 'the run could not be verified' });
    expect((await fake.show(UNIT))?.activeState).toBe('active');
    expect(kill).not.toHaveBeenCalled();
    expect(fake.launches(UNIT)).toBe(1);
  });

  it.each<[OperationRecord['kind']]>([['stop'], ['restart'], ['forceKill']])('keeps the run and attempt of a %s in flight', async (kind) => {
    const { run } = await running();
    const op = operation({ kind, runId: run?.runId, startId: run?.startId });
    await left({ lifecycle: 'stopping', op });
    await restartSupervisor();
    expect(await record()).toMatchObject({ lifecycle: 'stopping', run, op: { kind, attemptId: op.attemptId } });
    expect(fake.launches(UNIT)).toBe(1);
  });

  it('marks a live unit with no record of a start as stale', async () => {
    await running();
    await store.setProcessState('alpha', REGISTRATION, { lifecycle: 'unknown', desired: 'running' });
    await restartSupervisor();
    expect(await record()).toMatchObject({ lifecycle: 'stale', detail: 'the unit is running with no record of a start' });
  });

  it('marks a run of an earlier boot as stale', async () => {
    const { run } = await running();
    await left({ run: { ...(run as NonNullable<typeof run>), bootId: 'earlier-boot' } });
    await restartSupervisor();
    expect(await record()).toMatchObject({ lifecycle: 'stale', detail: 'the unit is running with no record of a start in this boot' });
  });

  it('marks a run whose command the policy no longer allows as stale', async () => {
    await running();
    const { policy } = depsOf();
    await restartSupervisor({ policy: { ...policy, runtimes: {} } });
    expect(await record()).toMatchObject({ lifecycle: 'stale', detail: 'the registered command is no longer allowed' });
  });

  it('leaves a unit that is coming or going as it is', async () => {
    const before = await running();
    await restartSupervisor(shows({ activeState: 'deactivating' }));
    expect(await current()).toEqual(before);
  });

  it('records an ended unit with its game left as stale', async () => {
    const { run } = await running();
    const own = identifyOwnProcess(process.pid);
    if (own === undefined || run === undefined) throw new Error('nothing to record');
    const { pid, startTicks, executable } = own;
    await left({ run: { ...run, game: { pid, startTicks, executable } } });
    await restartSupervisor(shows({}));
    expect(await record()).toMatchObject({ lifecycle: 'stale', detail: 'processes of the last run are still there' });
  });

  it.each<[string, boolean, StateRecord['lifecycle']]>([
    ['verifies', false, 'stopping'],
    ['does not verify', true, 'stale'],
  ])('checks an overdue stop on a unit systemd gave up on, whose run %s', async (_, changed, lifecycle) => {
    const { run } = await running();
    const shown = await fake.show(UNIT);
    if (run === undefined || shown === undefined) throw new Error('nothing to show');
    const game = changed ? { ...run.game, startTicks: '1' } : run.game;
    const op = operation({ runId: run.runId, startId: run.startId, deadline: '2000-01-01T00:00:00.000Z' });
    await left({ lifecycle: 'stopping', op, run: { ...run, game } });
    await restartSupervisor({ systemctl: scripted(script({ shown: { ...shown, activeState: 'failed' } })) });
    // The recorded game is alive in the one case, so the unit still has something in it in both.
    expect(await record()).toMatchObject({ lifecycle, op: { phase: 'requested' } });
  });

  it('marks an overdue stop stale when the game has exited and the unit that failed still has processes', async () => {
    const { run } = await running();
    const shown = await fake.show(UNIT);
    if (run === undefined || shown === undefined) throw new Error('nothing to show');
    const op = operation({ runId: run.runId, startId: run.startId, deadline: '2000-01-01T00:00:00.000Z' });
    await left({ lifecycle: 'stopping', op });
    holderSays(() => ({ exit: { at: new Date().toISOString(), code: 0 } }));
    await restartSupervisor({ systemctl: scripted(script({ shown: { ...shown, activeState: 'failed' } })) });
    expect(await record()).toMatchObject({ lifecycle: 'stale', detail: 'processes of the last run are still there', op: { phase: 'requested' } });
  });

  it.each<[OperationRecord['kind']]>([['stop'], ['restart'], ['forceKill']])('takes up a %s again that was marked stale, once its run verifies', async (kind) => {
    const { run } = await running();
    const op = operation({ kind, runId: run?.runId, startId: run?.startId });
    await left({ lifecycle: 'stale', op });
    const kill = vi.spyOn(fake, 'kill');
    await restartSupervisor();
    expect(await record()).toMatchObject({ lifecycle: 'stopping', op: { kind, attemptId: op.attemptId } });
    expect(kill).not.toHaveBeenCalled();
  });

  it('keeps a start that missed its deadline failed through a stale mark', async () => {
    const { run } = await running();
    await left({ lifecycle: 'stale', run: { ...(run as NonNullable<typeof run>), readyBy: '2000-01-01T00:00:00.000Z' } });
    await restartSupervisor();
    expect(await record()).toMatchObject({ lifecycle: 'failed', detail: TIMED_OUT });
  });

  it('keeps the operation of a stale start whose run it binds but cannot verify', async () => {
    await begin();
    await stopSupervisor();
    const { op } = await current();
    await store.setProcessState('alpha', REGISTRATION, { lifecycle: 'stale', desired: 'running', op: op });
    holderSays(({ game }) => ({ game: { ...(game as NonNullable<HolderRecord['game']>), startTicks: '1' } }));
    await restartSupervisor();
    expect(await record()).toMatchObject({ lifecycle: 'stale', op: { attemptId: op?.attemptId }, run: {} });
  });

  it('leaves a stale run as it is while the holder record cannot be read', async () => {
    await running();
    await left({ lifecycle: 'stale' });
    writeFileSync(join(dir, 'game/runs/alpha', runs()[0] ?? ''), 'not a record');
    await restartSupervisor();
    expect(await record()).toMatchObject({ lifecycle: 'stale' });
  });

  it('keeps a run stale whose registered executable has been replaced', async () => {
    const runtime = join(gate, 'node');
    copyFileSync(process.execPath, runtime);
    chmodSync(runtime, 0o755);
    const runtimes = { ...policy.runtimes, node: runtime };
    writeFileSync(join(dir, 'policy.json'), JSON.stringify({ runtimes }), { mode: 0o600 });
    Object.assign(policy, loadPolicy(join(dir, 'policy.json'), uid));
    await running();
    await left({ lifecycle: 'stale' });
    rmSync(runtime);
    copyFileSync(process.execPath, runtime);
    await restartSupervisor();
    expect(await record()).toMatchObject({ lifecycle: 'stale', detail: 'the ready game is not the registered one' });
  });

  it('does not bring a timed-out start back when its run cannot be verified', async () => {
    await begin();
    await stopSupervisor();
    const { op } = await current();
    await store.setProcessState('alpha', REGISTRATION, { lifecycle: 'failed', desired: 'running', detail: TIMED_OUT, op: op });
    holderSays(({ game }) => ({ game: { ...(game as NonNullable<HolderRecord['game']>), startTicks: '1' } }));
    await restartSupervisor();
    expect(await record()).toMatchObject({ lifecycle: 'stale', run: {} });
    expect(await record()).not.toHaveProperty('op');
  });

  it('keeps the note of a restart for a run not yet seen ready', async () => {
    const { run } = await running();
    await left({ lifecycle: 'stale', detail: 'the run could not be verified', run: { ...(run as NonNullable<typeof run>), runId: 'a'.repeat(32) } });
    holderSays(() => ({ readyAt: undefined }));
    await restartSupervisor();
    expect(await record()).toMatchObject({ lifecycle: 'failed', detail: 'the server was restarted while the supervisor was away' });
  });

  it('keeps the note of a restart when it lifts a stale mark', async () => {
    const { run } = await running();
    await left({ lifecycle: 'stale', detail: 'the run could not be verified', run: { ...(run as NonNullable<typeof run>), runId: 'a'.repeat(32) } });
    await restartSupervisor();
    expect(await record()).toMatchObject({ lifecycle: 'running', detail: 'the server was restarted while the supervisor was away' });
  });
});
