import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { OperationRecord, RunRecord } from '@gsm/contract/launch';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readBootId } from '../src/identity/proc.ts';
import { isIdle } from '../src/lifecycle/idle.ts';
import { reconcileAll, type ReconcileDeps } from '../src/lifecycle/reconcile.ts';
import { createKeyedLock } from '../src/registration/lock.ts';
import type { UnitShow } from '../src/systemd/client.ts';
import { createAuditSink } from '../src/ipc/audit.ts';
import { stopHandlers } from '../src/lifecycle/stop.ts';
import { monotonic, actor, audited, depsOf, EXIT, holderRecord, log, logger, record, register, RUN, script, scripted, setUp, store, tearDown, unit, active, start, fake, UNIT, REGISTRATION, goneGame } from './lifecycle-fixture.ts';

beforeEach(setUp);
afterEach(tearDown);

const START = '44444444-4444-4444-8444-444444444444';
const ATTEMPT = '55555555-5555-4555-8555-555555555555';
const STOP = '66666666-6666-4666-8666-666666666666';
const REQUESTED = '2026-12-30T12:00:00.500Z';
/** `CLOCK_MONOTONIC` when {@link REQUESTED} was asked for. */
const ASKED = '5000000';

const stopped = (deps: ReturnType<typeof depsOf>): Promise<unknown> =>
  stopHandlers({ ...deps, consoleDir: tmpdir() }).gracefulStop?.({ serverId: 'alpha', actor }) as Promise<unknown>;

const operation = (change: Partial<OperationRecord> = {}): OperationRecord => ({
  kind: 'start',
  attemptId: ATTEMPT,
  startId: START,
  actor,
  requestedAt: REQUESTED,
  requestedMonotonicUs: ASKED,
  deadline: '2026-12-30T12:01:00.000Z',
  phase: 'requested',
  prevDesired: 'stopped',
  applyUpdate: false,
  ...change,
});

/**
 * The run a start made.
 * @param change - What differs.
 * @returns The run.
 */
async function runOf(change: Partial<RunRecord> = {}): Promise<RunRecord> {
  const stored = await store.read('alpha');
  if (stored === undefined) throw new Error('not registered');
  const { pid, startTicks, executable } = goneGame();
  return {
    unit: UNIT,
    runId: RUN,
    startId: START,
    bootId: await readBootId(),
    holder: { pid, startTicks, executable },
    game: { pid, startTicks, executable },
    workingDirectory: stored.directories.working,
    definitionHash: stored.definitionHash,
    startedAt: REQUESTED,
    supervisorUid: 0,
    ...change,
  };
}

/**
 * Stores what a supervisor left behind.
 * @param state - The process state.
 */
async function left(state: Parameters<typeof store.setProcessState>[2]): Promise<void> {
  await store.setProcessState('alpha', REGISTRATION, state);
}

const ended = (change: Partial<UnitShow> = {}): ReconcileDeps => depsOf({ systemctl: scripted(script({ shown: unit(change) })) });
const launchedSince = (): ReconcileDeps => ended({ lastStartedMonotonicUs: '6000000' });
const settle = (deps: ReconcileDeps = ended()): Promise<void> => reconcileAll(deps, ['alpha']);

describe('reconciliation of servers that ended while the supervisor was away', () => {
  it('records an exit nothing asked for as unexpected, also with exit code 0, and frees the server', async () => {
    await holderRecord(START, { runId: RUN, exit: { at: EXIT.at, code: 0 } });
    await left({ lifecycle: 'running', desired: 'running', run: await runOf() });
    await settle();
    const after = await store.read('alpha');
    expect(after).toMatchObject({ lifecycle: 'failed', desired: 'running', detail: 'the game exited unexpectedly with code 0' });
    expect(after && isIdle(after)).toBe(true);
  });

  it.each<[string, Parameters<typeof holderRecord>[1] | undefined, string, string]>([
    ['a signal', { exit: { at: EXIT.at, signal: 'SIGSEGV' } }, 'failed', 'the game exited unexpectedly on SIGSEGV'],
    ['no exit', {}, 'failed', 'the server ended and there is no record of how'],
    ['no record', undefined, 'failed', 'the server ended and there is no record of how'],
    ['a stop by the host', { exit: EXIT, stopAccepted: { at: EXIT.at, attemptId: STOP } }, 'stopped', 'the server was stopped by the host'],
  ])('judges a run that ended with %s', async (_, holder, lifecycle, detail) => {
    if (holder !== undefined) await holderRecord(START, { runId: RUN, ...holder });
    await left({ lifecycle: 'running', desired: 'running', run: await runOf() });
    await settle();
    expect(await record()).toMatchObject({ lifecycle, detail });
    expect(await record()).not.toHaveProperty('run');
  });

  it.each<[OperationRecord['kind']]>([['stop'], ['forceKill']])('ends a %s as stopped, with or without an exit', async (kind) => {
    await holderRecord(START, { runId: RUN });
    await left({ lifecycle: 'stopping', desired: 'stopped', run: await runOf(), op: operation({ kind, attemptId: STOP, runId: RUN, deadline: '2999-01-01T00:00:00.000Z' }) });
    await settle();
    expect(await record()).toMatchObject({ lifecycle: 'stopped', desired: 'stopped' });
    expect(await record()).not.toHaveProperty('op');
  });

  it('writes the line of a stop that missed its deadline before dropping it', async () => {
    await holderRecord(START, { runId: RUN, exit: { at: '2026-12-30T13:00:00.000Z', code: 0 } });
    await left({ lifecycle: 'stopping', desired: 'stopped', run: await runOf(), op: operation({ kind: 'stop', attemptId: STOP, runId: RUN }) });
    await settle();
    expect(audited('server.stop')).toMatchObject([{ id: STOP, details: { timedOut: true } }]);
  });

  it.each<[string, Partial<Parameters<typeof holderRecord>[1]> | undefined, OperationRecord['kind']]>([
    ['a restart, whose start is owed', { exit: EXIT }, 'restart'],
    ['an expected-restart exit', { exit: { at: EXIT.at, code: 8 } }, 'start'],
  ])('keeps the operation of %s', async (_, holder, kind) => {
    await register({ expectedRestartExitCodes: [8] });
    await holderRecord(START, { runId: RUN, ...holder });
    const op = operation({ kind });
    await left({ lifecycle: 'starting', desired: 'running', run: await runOf(), op });
    await settle();
    expect(await record()).toMatchObject({ lifecycle: 'starting', desired: 'running', op });
  });

  it.each<[string, string | undefined, string]>([
    ['started since it was asked for', '5000001', 'failed'],
    ['of no readable start time', undefined, 'starting'],
  ])('takes a start with no record and a unit %s', async (_, lastStartedMonotonicUs, lifecycle) => {
    await left({ lifecycle: 'starting', desired: 'running', op: operation() });
    const shown = script({ shown: unit(lastStartedMonotonicUs === undefined ? {} : { lastStartedMonotonicUs }) });
    await settle({ ...depsOf({ systemctl: scripted(shown) }), bootedAt: 0 });
    expect(await record()).toMatchObject({ lifecycle });
    expect(shown.starts).toBe(0);
    expect(audited()).toHaveLength(lifecycle === 'failed' ? 1 : 0);
  });

  it.each<[string, string]>([
    ['has not started since, whatever the wall clock says', '4999999'],
    ['has never started, or has been forgotten', '0'],
  ])('starts a pending start whose unit %s', async (_, lastStartedMonotonicUs) => {
    await left({ lifecycle: 'starting', desired: 'running', op: operation() });
    const shown = script({ shown: unit({ lastStartedMonotonicUs }) });
    await settle({ ...depsOf({ systemctl: scripted(shown), watchMs: 0 }), bootedAt: 0 });
    await vi.waitFor(() => { expect(shown.starts).toBe(1); });
    await vi.waitFor(() => { expect(audited()).toHaveLength(1); });
    expect(audited()).toMatchObject([{ id: ATTEMPT }]);
    expect(await record()).toMatchObject({ op: { attemptId: ATTEMPT, startId: START } });
  });

  it.each(['0', '4999999'])('neither records nor retires a start on a holder record alone (unit last started %s)', async (lastStartedMonotonicUs) => {
    await holderRecord(START, { runId: RUN, exit: EXIT });
    await left({ lifecycle: 'starting', desired: 'running', op: operation() });
    const shown = script({ shown: unit({ lastStartedMonotonicUs }) });
    await settle({ ...depsOf({ systemctl: scripted(shown) }), bootedAt: 0 });
    expect(audited()).toHaveLength(0);
    expect(shown.starts).toBe(0);
    expect(await record()).toMatchObject({ lifecycle: 'starting', op: { attemptId: ATTEMPT } });
  });

  it('writes the line of a start exactly once', async () => {
    await holderRecord(START, { runId: RUN, exit: EXIT });
    const op = operation();
    await left({ lifecycle: 'starting', desired: 'running', op });
    await settle(launchedSince());
    await left({ lifecycle: 'starting', desired: 'running', op });
    await settle(launchedSince());
    expect(audited()).toMatchObject([{ id: ATTEMPT, occurredAt: REQUESTED, requestId: actor.requestId, outcome: 'success', details: { handoff: 'unknown' } }]);
  });

  it('writes no second line for a start the supervisor had recorded', async () => {
    const shown = script();
    shown.onStart = () => { shown.shown = active; };
    await start(depsOf({ systemctl: scripted(shown), watchMs: 0 }));
    shown.shown = unit({ lastStartedMonotonicUs: monotonic(1000) });
    await settle(depsOf({ systemctl: scripted(shown) }));
    expect(audited()).toHaveLength(1);
  });

  it('keeps the record when the line of its start cannot be written', async () => {
    await holderRecord(START, { runId: RUN, exit: EXIT });
    await left({ lifecycle: 'starting', desired: 'running', op: operation() });
    const deps = launchedSince();
    await settle({ ...deps, audit: { ...deps.audit, started: () => false } });
    expect(await record()).toMatchObject({ lifecycle: 'starting', op: { attemptId: ATTEMPT } });
    expect(log.error).toHaveBeenCalled();
  });

  it('writes no line on the strength of a holder record it cannot use', async () => {
    await holderRecord(START, { startId: STOP });
    await left({ lifecycle: 'starting', desired: 'running', op: operation() });
    await settle({ ...ended(), bootedAt: 0 });
    expect(audited()).toHaveLength(0);
    expect(await record()).toMatchObject({ op: { attemptId: ATTEMPT } });
  });

  it('keeps a stop whose holder record cannot be used', async () => {
    await holderRecord(START, { startId: STOP });
    await left({ lifecycle: 'stopping', desired: 'stopped', run: await runOf(), op: operation({ kind: 'stop', attemptId: STOP }) });
    await settle({ ...ended(), bootedAt: 0 });
    expect(await record()).toMatchObject({ lifecycle: 'stopping', op: { attemptId: STOP } });
  });

  it('records a stop past its deadline whose end nothing shows, and claims no missed deadline', async () => {
    await holderRecord(START, { runId: RUN });
    await left({ lifecycle: 'stopping', desired: 'stopped', run: await runOf(), op: operation({ kind: 'stop', attemptId: STOP }) });
    const deps = ended();
    // The real sink, over a directory that is a file.
    const blocked = join(mkdtempSync(join(tmpdir(), 'gsm-blocked-')), 'audit');
    writeFileSync(blocked, '');
    await settle({ ...deps, audit: createAuditSink(blocked, logger), bootedAt: 0 });
    expect(await record()).toMatchObject({ op: { attemptId: STOP } });
    rmSync(dirname(blocked), { recursive: true });
    await settle({ ...deps, bootedAt: 0 });
    expect(await record()).toMatchObject({ lifecycle: 'stopped' });
    expect(audited('server.stop')).toMatchObject([{ outcome: 'failure' }]);
    expect(audited('server.stop')).not.toMatchObject([{ details: { timedOut: true } }]);
  });

  it('does not let a later stop request drop a stop whose end nothing shows before it is recorded', async () => {
    await register({ stop: { kind: 'stdin-command', command: 'stop', timeoutMs: 30_000 } });
    await holderRecord(START, { runId: RUN });
    await left({ lifecycle: 'stopping', desired: 'stopped', run: await runOf(), op: operation({ kind: 'stop', attemptId: ATTEMPT }) });
    const deps = depsOf({ systemctl: scripted(script({ shown: unit({}) })) });
    const blocked = join(mkdtempSync(join(tmpdir(), 'gsm-blocked-')), 'audit');
    writeFileSync(blocked, '');
    await expect(stopped({ ...deps, audit: createAuditSink(blocked, logger) })).rejects.toThrow();
    expect(await record()).toMatchObject({ op: { attemptId: ATTEMPT } });
    await stopped(deps);
    expect(audited('server.stop')).toContainEqual(expect.objectContaining({ outcome: 'failure', requestId: actor.requestId }));
    expect(audited('server.stop')).toHaveLength(2);
    rmSync(dirname(blocked), { recursive: true });
  });

  it('answers busy when the audit file of an earlier start cannot be read', async () => {
    await holderRecord(START, { runId: RUN, exit: EXIT });
    await left({ lifecycle: 'starting', desired: 'running', op: operation() });
    const deps = launchedSince();
    const unreadable = () => { throw new Error('EIO'); };
    await expect(start(depsOf({ audit: { ...deps.audit, started: unreadable } }))).rejects.toMatchObject({ code: 'busy' });
    expect(await record()).toMatchObject({ op: { attemptId: ATTEMPT } });
  });

  it('does not let a later start take the line of one it could not write', async () => {
    await holderRecord(START, { runId: RUN, exit: EXIT });
    await left({ lifecycle: 'starting', desired: 'running', op: operation() });
    const deps = launchedSince();
    const broken = { ...deps, audit: { ...deps.audit, started: () => false } };
    await settle(broken);
    // Another line getting through does not clear what this one owes.
    deps.audit.refused({ code: 'conflict', status: 409 });
    expect(deps.audit.failing()).toBe(true);
    await expect(start(depsOf({ audit: broken.audit }))).rejects.toMatchObject({ code: 'busy' });
    expect(await record()).toMatchObject({ op: { attemptId: ATTEMPT } });
    await start(depsOf({ systemctl: scripted(script()), watchMs: 0 }));
    expect(audited()).toMatchObject([{ id: ATTEMPT }, { outcome: 'success' }]);
  });

  it.each<[string, 'running' | 'stopped', OperationRecord['kind'] | undefined, string]>([
    ['wanted running', 'running', undefined, 'stopped'],
    ['restarting', 'running', 'restart', 'stopped'],
    ['stopping', 'stopped', 'stop', 'stopped'],
  ])('drops the run and operation of an earlier boot of a server %s', async (_, desired, kind, lifecycle) => {
    const op = kind === undefined ? {} : { op: operation({ kind }) };
    await left({ lifecycle: 'running', desired, run: await runOf({ bootId: 'earlier-boot' }), ...op });
    await settle();
    expect(await record()).toMatchObject({ lifecycle, desired });
    expect(await record()).not.toHaveProperty('run');
    expect(await record()).not.toHaveProperty('op');
  });

  it('drops a start of an earlier boot that left no holder record', async () => {
    await left({ lifecycle: 'starting', desired: 'running', op: operation() });
    await settle({ ...depsOf({ systemctl: scripted(script()) }), bootedAt: Date.parse(REQUESTED) + 1 });
    expect(await record()).toMatchObject({ lifecycle: 'stopped', desired: 'running', detail: 'the host was restarted' });
  });

  it('leaves a server stopped whose update was cut off', async () => {
    await holderRecord(START, { bootId: 'earlier-boot', preStart: 'pending' });
    const op = operation({ applyUpdate: true });
    await left({ lifecycle: 'starting', desired: 'running', op });
    await settle();
    expect(await record()).toMatchObject({ lifecycle: 'stopped', desired: 'running', detail: 'the update was interrupted', op });
  });

  it('leaves the record of a unit that cannot be read as it is', async () => {
    await left({ lifecycle: 'running', desired: 'running', run: await runOf() });
    await settle(depsOf({ systemctl: scripted(script({ shown: undefined })) }));
    expect(await record()).toMatchObject({ lifecycle: 'running', run: { runId: RUN } });
  });

  it('marks a live unit whose recorded game is gone as stale, keeping the run', async () => {
    await left({ lifecycle: 'running', desired: 'running', run: await runOf() });
    await settle(depsOf({ systemctl: scripted(script({ shown: active })) }));
    expect(await record()).toMatchObject({ lifecycle: 'stale', detail: 'the run could not be verified', run: { runId: RUN } });
  });

  it('frees a stale server once nothing of it is left', async () => {
    await left({ lifecycle: 'stale', desired: 'stopped', detail: 'processes of the last run are still there' });
    await settle();
    expect(await record()).toMatchObject({ lifecycle: 'stopped' });
  });

  it('passes over a server that is over, and one that is not registered', async () => {
    const before = await record();
    const systemctl = scripted(script());
    const show = vi.spyOn(systemctl, 'show');
    await reconcileAll(depsOf({ systemctl }), ['alpha', 'beta']);
    expect(show).not.toHaveBeenCalled();
    expect(await record()).toEqual(before);
  });

  it('settles a game that died while no supervisor watched it, before a later request for it', async () => {
    // The game ends when told to, which is only once nothing watches it.
    const release = join(mkdtempSync(join(tmpdir(), 'gsm-release-')), 'exit');
    await register({ arguments: ['-e', "setInterval(() => { if (require('node:fs').existsSync(process.argv[1])) process.exit(3); }, 20)", release] });
    const away = new AbortController();
    const watched = createKeyedLock();
    const answered = await start(depsOf({ signal: away.signal, watchMs: 100, serverLock: watched }));
    expect(answered).toMatchObject({ state: 'starting' });
    away.abort();
    // A look already queued for the server finishes before the game is told to end.
    await watched('alpha', () => Promise.resolve());
    writeFileSync(release, '');
    await vi.waitFor(async () => { expect((await fake.show(UNIT))?.activeState).not.toBe('active'); }, { timeout: 5000 });
    const serverLock = createKeyedLock();
    const settling = reconcileAll(depsOf({ serverLock }), ['alpha']);
    const seen = await serverLock('alpha', record);
    await settling;
    expect(seen).toMatchObject({ lifecycle: 'failed', detail: 'the game exited unexpectedly with code 3' });
    expect(audited()).toHaveLength(1);
    rmSync(dirname(release), { recursive: true });
  });
});
