import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Registration } from '@gsm/contract';
import type { HolderRecord } from '@gsm/contract/launch';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { identifyOwnProcess, readBootId } from '../src/identity/proc.ts';
import { isIdle } from '../src/lifecycle/idle.ts';
import { launch, prepare, startHandlers } from '../src/lifecycle/start.ts';
import { createKeyedLock } from '../src/registration/lock.ts';
import type { DefinitionStore } from '../src/store/definitions.ts';
import type { SystemctlClient, UnitShow } from '../src/systemd/client.ts';
import { monotonic, audit, uid, UNIT, REGISTRATION, OTHER, RUN, actor, RUNNING_GAME, log, dir, store, fake, install, depsOf, start, state, record, startFile, runs, audited, unit, active, scripted, script, holderRecord, goneGame, EXIT, refused, register, setUp, tearDown } from './lifecycle-fixture.ts';

beforeEach(setUp);
afterEach(tearDown);

describe('start', () => {
  it('writes the intent, starts the unit and binds the run from the holder, leaving it starting', async () => {
    expect(await start()).toMatchObject({ state: 'starting', desired: 'running' });
    const stored = await store.read('alpha');
    expect(stored).toMatchObject({ lifecycle: 'starting', desired: 'running', op: { kind: 'start', phase: 'started', applyUpdate: false, prevDesired: 'stopped', actor } });
    expect(stored?.run).toMatchObject({ unit: UNIT, startId: stored?.op?.startId, runId: stored?.op?.runId, supervisorUid: uid, workingDirectory: stored?.directories.working });
    expect(startFile()).toMatchObject({ startId: stored?.op?.startId, definitionHash: stored?.definitionHash, directories: stored?.directories, applyUpdate: false });
    expect(statSync(join(dir, 'state/start/alpha.json')).mode & 0o777).toBe(0o640);
    expect(fake.launches(UNIT)).toBe(1);
    expect(audited()).toMatchObject([{ outcome: 'success', serverId: 'alpha', details: { applyUpdate: false, handoff: 'done', reason: 'user', role: 'admin' } }]);
    expect(await state()).toMatchObject({ state: 'starting' });
  });

  it('launches one process for concurrent starts, also across a supervisor restart', async () => {
    const deps = depsOf();
    const both = await Promise.allSettled([start(deps), start(deps)]);
    expect(both.map((result) => result.status).sort((a, b) => a.localeCompare(b))).toEqual(['fulfilled', 'rejected']);
    await expect(start(depsOf())).rejects.toMatchObject(refused('conflict'));
    expect(fake.launches(UNIT)).toBe(1);
    expect(runs()).toHaveLength(1);
  });

  it('reports a game that exits at once as failed, and starts again under a new startId', async () => {
    await register({ arguments: ['-e', 'process.exit(3)'] });
    // One lock for both starts, as in the supervisor: the first start's watcher may still be writing.
    const deps = depsOf();
    await start(deps);
    await vi.waitFor(async () => { expect(await state()).toMatchObject({ state: 'failed' }); }, { timeout: 5000 });
    await vi.waitFor(async () => { expect((await fake.show(UNIT))?.activeState).toBe('inactive'); }, { timeout: 5000 });
    const [earlier] = runs();
    await start(deps);
    await vi.waitFor(() => { expect(runs()).toHaveLength(2); }, { timeout: 5000 });
    expect(runs()).toContain(earlier);
    expect(fake.launches(UNIT)).toBe(2);
  });

  it('ends the operation for a game whose exit is recorded and whose unit has ended', async () => {
    const shown = script();
    shown.onStart = (startId) => holderRecord(startId, { runId: RUN, exit: EXIT });
    expect(await start(depsOf({ systemctl: scripted(shown) }))).toMatchObject({ state: 'failed', detail: 'the game has exited' });
    expect(await record()).toMatchObject({ lifecycle: 'failed', desired: 'running' });
    expect(await record()).not.toHaveProperty('op');
  });

  it('ends the operation for a unit that ran and left no record, as a refused directory does', async () => {
    const shown = script({ shown: unit({ activeState: 'failed', result: 'exit-code' }) });
    expect(await start(depsOf({ systemctl: scripted(shown) }))).toMatchObject({ state: 'failed', detail: 'the unit ended before the start was recorded' });
    expect(await record()).not.toHaveProperty('op');
    await start(depsOf({ systemctl: scripted(shown) }));
    expect(shown.starts).toBe(2);
  });

  it('keeps the operation when the holder ended without recording the exit', async () => {
    const shown = script();
    shown.onStart = (startId) => holderRecord(startId, { runId: RUN });
    await start(depsOf({ systemctl: scripted(shown), watchMs: 0 }));
    await expect(start(depsOf({ systemctl: scripted(shown) }))).rejects.toMatchObject(refused('conflict'));
    expect(shown.starts).toBe(1);
  });

  it('invokes no second unit after an unknown answer, until the exit of that start is recorded', async () => {
    const shown = script({ outcome: 'unknown' });
    const deps = depsOf({ systemctl: scripted(shown), watchMs: 150 });
    expect(await start(deps)).toMatchObject({ state: 'unknown' });
    expect(await record()).toMatchObject({ lifecycle: 'starting', op: { phase: 'requested' } });
    expect(audited()).toMatchObject([{ outcome: 'success', details: { handoff: 'unknown' } }]);
    await expect(start(deps)).rejects.toMatchObject(refused('conflict'));
    expect(shown.starts).toBe(1);
    await holderRecord((await store.read('alpha'))?.op?.startId ?? '', { exit: EXIT });
    await start(deps);
    expect(shown.starts).toBe(2);
  });

  it('keeps an ended start on record until its audit line is in the file', async () => {
    const shown = script({ outcome: 'unknown' });
    shown.onStart = () => {
      shown.shown = unit({ activeState: 'failed', lastStartedMonotonicUs: monotonic(1000) });
    };
    let written = false;
    const deps = depsOf({ systemctl: scripted(shown), watchMs: 150, audit: { ...audit, started: (line) => written && audit.started(line) } });
    await start(deps);
    // Also past its deadline: the watch goes on until the line can be written.
    const held = await store.read('alpha');
    if (held?.op === undefined) throw new Error('no start on record');
    const op = { ...held.op, deadline: new Date(Date.now() - 60_000).toISOString() };
    await store.setProcessState('alpha', held.registrationId, { lifecycle: 'starting', desired: held.desired, op });
    await sleep(200);
    expect(await record()).toMatchObject({ lifecycle: 'starting', op: { kind: 'start' } });
    written = true;
    await vi.waitFor(async () => { expect(await record()).toMatchObject({ lifecycle: 'failed' }); });
    expect(await record()).not.toHaveProperty('op');
    expect(audited()).toHaveLength(1);
  });

  it('keeps the operation while the unit or its state cannot be read', async () => {
    const shown = script({ outcome: 'failed' });
    shown.onStart = () => { shown.shown = undefined; };
    expect(await start(depsOf({ systemctl: scripted(shown), watchMs: 0 }))).toMatchObject({ state: 'unknown' });
    expect(await record()).toHaveProperty('op');
  });

  it('records a start systemd did not carry out, and keeps what was wanted before', async () => {
    const shown = script({ outcome: 'failed' });
    expect(await start(depsOf({ systemctl: scripted(shown) }))).toMatchObject({ state: 'failed', desired: 'stopped' });
    expect(await record()).not.toHaveProperty('op');
    expect(audited()).toMatchObject([{ outcome: 'failure' }]);
  });

  it('reports a start systemd refuses over left-over processes as that refusal', async () => {
    const shown = script({ outcome: 'failed' });
    shown.onStart = () => { shown.shown = unit({ activeState: 'failed', result: 'resources' }); };
    await expect(start(depsOf({ systemctl: scripted(shown) }))).rejects.toMatchObject(refused('conflict'));
    expect(await record()).toMatchObject({ lifecycle: 'stale', detail: 'processes of the last run are still there' });
    expect(await record()).not.toHaveProperty('op');
    expect(await state(depsOf({ systemctl: scripted(shown) }))).toMatchObject({ state: 'stale' });
  });

  it('refuses a start while a recorded game is alive, and marks the server stale', async () => {
    const own = identifyOwnProcess(process.pid);
    const stored = await store.read('alpha');
    if (own === undefined || stored === undefined) throw new Error('nothing to record');
    const { pid, startTicks, executable } = own;
    const game = { pid, startTicks, executable };
    const run = { unit: UNIT, runId: RUN, startId: OTHER, bootId: await readBootId(), holder: game, game, workingDirectory: stored.directories.working, definitionHash: stored.definitionHash, startedAt: EXIT.at, supervisorUid: uid };
    await store.setProcessState('alpha', REGISTRATION, { lifecycle: 'running', desired: 'running', run });
    const shown = script();
    await expect(start(depsOf({ systemctl: scripted(shown) }))).rejects.toMatchObject(refused('conflict'));
    expect(shown.starts).toBe(0);
    expect(await record()).toMatchObject({ lifecycle: 'stale', run: { runId: RUN } });
  });

  it.each<[string, UnitShow | undefined]>([
    ['the unit cannot be read', undefined],
    ['the unit is active, whatever the holder recorded', active],
    ['the unit is deactivating', unit({ activeState: 'deactivating' })],
  ])('refuses a start when %s', async (_what, shownUnit) => {
    const shown = script({ shown: shownUnit });
    await expect(start(depsOf({ systemctl: scripted(shown) }))).rejects.toMatchObject(refused('conflict'));
    expect(shown.starts).toBe(0);
    expect(await record()).toMatchObject({ lifecycle: 'stopped' });
  });

  it('changes nothing for a record that has moved on to another start', async () => {
    const shown = script();
    shown.onStart = async () => {
      const op = (await store.read('alpha'))?.op;
      if (op === undefined) throw new Error('no operation');
      await store.setProcessState('alpha', REGISTRATION, { lifecycle: 'starting', desired: 'running', op: { ...op, startId: OTHER } });
    };
    await start(depsOf({ systemctl: scripted(shown) }));
    expect(await record()).toMatchObject({ lifecycle: 'starting', op: { startId: OTHER, phase: 'requested' } });
  });

  it('records a game running another command line, as a launcher that execs does, as stale and not managed', async () => {
    const shown = script();
    shown.onStart = async (startId) => {
      shown.shown = active;
      await holderRecord(startId, { game: goneGame(['/opt/game/server']) });
    };
    expect(await start(depsOf({ systemctl: scripted(shown) }))).toMatchObject({ state: 'stale', detail: 'the running command is not the registered one' });
    expect(await record()).toMatchObject({ run: { runId: RUN }, op: { phase: 'started' } });
    await expect(start(depsOf({ systemctl: scripted(shown) }))).rejects.toMatchObject(refused('conflict'));
  });

  it.each<[string, Partial<HolderRecord>]>([
    ['has no game yet', {}],
    ['is of another run', { runId: 'c'.repeat(32), game: goneGame() }],
    ['already has the exit while the unit is still active', { exit: EXIT, game: goneGame() }],
  ])('binds no run while the record %s', async (_what, change) => {
    const shown = script();
    shown.onStart = async (startId) => {
      shown.shown = active;
      await holderRecord(startId, change);
    };
    await start(depsOf({ systemctl: scripted(shown), watchMs: 0 }));
    expect(await record()).not.toHaveProperty('run');
    await expect(start(depsOf({ systemctl: scripted(shown) }))).rejects.toMatchObject(refused('conflict'));
    expect(shown.starts).toBe(1);
  });

  it('refuses applyUpdate and audits that it was asked for', async () => {
    await expect(start(depsOf(), { applyUpdate: true })).rejects.toMatchObject(refused('refused'));
    expect(audited()).toMatchObject([{ outcome: 'denied', details: { applyUpdate: true } }]);
    expect(fake.launches(UNIT)).toBe(0);
    expect(await record()).toMatchObject({ lifecycle: 'stopped' });
  });

  it.each<[string, Partial<Registration['definition']>]>([
    ['the runtime is a script', { executable: 'script' }],
    ['the runtime is a script without a #! line', { executable: 'bare' }],
    ['the runtime cannot be read', { executable: 'gone' }],
  ])('invokes no unit when %s', async (_what, change) => {
    await register(change);
    await expect(start()).rejects.toMatchObject(refused('refused'));
    expect(fake.launches(UNIT)).toBe(0);
    expect(await record()).not.toHaveProperty('op');
  });

  it('invokes no unit for a definition that does not load', async () => {
    writeFileSync(join(dir, 'state/launch/alpha.json'), '{}');
    await expect(start()).rejects.toMatchObject(refused('refused'));
    expect(fake.launches(UNIT)).toBe(0);
  });

  it('never hands a swapped directory to the holder', async () => {
    renameSync(install(), join(dir, 'roots', 'moved'));
    mkdirSync(install());
    await expect(start()).rejects.toMatchObject(refused('refused'));
    expect(fake.launches(UNIT)).toBe(0);
    expect(() => startFile()).toThrow('ENOENT');
  });

  it('ends the operation when the start request cannot be written', async () => {
    writeFileSync(join(dir, 'state/start'), '');
    await expect(start()).rejects.toThrow(/start/);
    expect(await record()).toMatchObject({ lifecycle: 'failed', detail: 'the start could not be written' });
    expect(await record()).not.toHaveProperty('op');
    expect(fake.launches(UNIT)).toBe(0);
  });

  it('ends the operation when its record is in place although the write failed', async () => {
    const failing: DefinitionStore = {
      ...store,
      setProcessState: async (...call) => {
        const saved = await store.setProcessState(...call);
        if (call[2].lifecycle === 'starting') throw new Error('EIO');
        return saved;
      },
    };
    await expect(start(depsOf({ store: failing }))).rejects.toThrow('EIO');
    expect(await record()).toMatchObject({ lifecycle: 'failed' });
    expect(await record()).not.toHaveProperty('op');
    expect(fake.launches(UNIT)).toBe(0);
  });

  it('keeps the first failure when the operation cannot be cleared either', async () => {
    let reads = 0;
    const failing: DefinitionStore = {
      ...store,
      setProcessState: () => Promise.reject(new Error('EIO')),
      // Preparing reads the record once; the read to clear the operation fails.
      read: (serverId) => (++reads > 1 ? Promise.reject(new Error('EROFS')) : store.read(serverId)),
    };
    await expect(start(depsOf({ store: failing }))).rejects.toThrow('EIO');
    expect(log.error).toHaveBeenCalledWith(expect.anything(), 'the operation of a start that was not made cannot be cleared');
  });

  it('answers unknown in time while systemd is still being waited for, and lets the start go on', async () => {
    const shown = script({ outcome: 'failed' });
    const answer = Promise.withResolvers<undefined>();
    shown.onStart = () => answer.promise;
    expect(await start(depsOf({ systemctl: scripted(shown), answerMs: 100 }))).toMatchObject({ state: 'unknown', detail: 'the start had not finished in time' });
    expect(await record()).toHaveProperty('op');
    answer.resolve(undefined);
    await vi.waitFor(async () => { expect(await record()).not.toHaveProperty('op'); });
    expect(shown.starts).toBe(1);
  });

  it('audits a refusal that comes after it was answered', async () => {
    const serverLock = createKeyedLock();
    const held = Promise.withResolvers<undefined>();
    const holding = serverLock('beta', () => held.promise);
    const starting = startHandlers(depsOf({ serverLock, answerMs: 50 })).start?.({ serverId: 'beta', actor });
    expect(await starting).toMatchObject({ state: 'unknown' });
    held.resolve(undefined);
    await holding;
    await vi.waitFor(() => {
      const lines = readdirSync(join(dir, 'audit')).map((file) => readFileSync(join(dir, 'audit', file), 'utf8')).join('');
      expect(lines).toContain('"refusal":"unknown-server"');
    });
  });

  it('refuses an unknown server', async () => {
    await expect(startHandlers(depsOf()).start?.({ serverId: 'beta', actor })).rejects.toMatchObject(refused('unknown-server'));
  });
});

describe('readiness', () => {
  /** Says it is ready, then stays until the test ends it. */
  const READY = `console.log('ready'); ${RUNNING_GAME}`;
  const readiness = (timeoutMs: number): Partial<Registration['definition']> => ({ readiness: { kind: 'log-line', pattern: 'ready', anchored: false, timeoutMs } });
  const settled = (lifecycle: string): Promise<void> => vi.waitFor(async () => { expect(await record()).toMatchObject({ lifecycle }); }, { timeout: 8000 });

  it('is running once the game is ready, with the operation over', async () => {
    await register({ arguments: ['-e', READY] });
    await start();
    await settled('running');
    expect(await record()).not.toHaveProperty('op');
    expect(await record()).toMatchObject({ desired: 'running', run: { startId: startFile()['startId'] } });
    expect(await state()).toMatchObject({ state: 'running' });
  });

  it('keeps the operation of an automatic start while its line is neither written nor kept', async () => {
    await register({ arguments: ['-e', READY] });
    let keeps = false;
    const started = vi.fn(() => keeps);
    const deps = depsOf({ watchMs: 0, audit: { ...audit, started } });
    const request = { serverId: 'alpha', actor: { userId: 'supervisor', role: 'supervisor', requestId: 'restart-1' }, automatic: true as const };
    await launch(deps, request, await prepare(deps, request, { replaces: undefined, expectedRestarts: 1 }));
    // Asked again at each look at the ready game.
    await vi.waitFor(() => { expect(started.mock.calls.length).toBeGreaterThan(2); }, { timeout: 8000 });
    expect(await record()).toMatchObject({ lifecycle: 'starting', op: { automatic: true } });
    keeps = true;
    await settled('running');
    expect(await record()).not.toHaveProperty('op');
  });

  it('is failed after the startup timeout, with the game left running and the server not idle', async () => {
    await register(readiness(2500));
    await start(depsOf({ watchMs: 0 }));
    await settled('failed');
    expect(await record()).toMatchObject({ desired: 'running', detail: 'the game was not ready within the startup timeout' });
    expect(await record()).toHaveProperty('run');
    expect(await record()).not.toHaveProperty('op');
    expect((await fake.show(UNIT))?.activeState).toBe('active');
    expect(await state()).toMatchObject({ state: 'failed' });
    await expect(start()).rejects.toMatchObject(refused('conflict'));
  });

  it('keeps the operation when the timeout comes before there is a run', async () => {
    await register(readiness(100));
    const shown = script();
    // The holder never got as far as recording the game.
    shown.onStart = async (startId) => {
      shown.shown = active;
      await holderRecord(startId);
    };
    await start(depsOf({ systemctl: scripted(shown), watchMs: 0 }));
    await settled('failed');
    expect(await record()).toHaveProperty('op');
    const stored = await store.read('alpha');
    expect(stored !== undefined && isIdle(stored)).toBe(false);
  });

  it('watches on past the deadline while an ended unit has a holder record that cannot be read', async () => {
    await register(readiness(200));
    const shown = script();
    let started = '';
    shown.onStart = async (startId) => {
      started = startId;
      await holderRecord(startId);
      writeFileSync(join(dir, 'game/runs/alpha', `${startId}.json`), 'not a record');
      shown.shown = unit();
    };
    await start(depsOf({ systemctl: scripted(shown), watchMs: 0 }));
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(await record()).toMatchObject({ lifecycle: 'starting' });
    await holderRecord(started, { exit: EXIT });
    await settled('failed');
    expect(await record()).toMatchObject({ detail: 'the game has exited' });
    expect(await record()).not.toHaveProperty('op');
  });

  it('does not call a ready game stale while its executable cannot be looked at', async () => {
    symlinkSync(process.execPath, join(dir, 'gone'));
    await register({ ...readiness(1500), executable: 'gone' });
    const shown = script();
    shown.onStart = async (startId) => {
      shown.shown = active;
      // The registered executable is checked before the unit is started, and gone when it is next looked at.
      rmSync(join(dir, 'gone'));
      await holderRecord(startId, { game: goneGame([join(dir, 'gone'), '-e', RUNNING_GAME]), readyAt: new Date().toISOString() });
    };
    await start(depsOf({ systemctl: scripted(shown), watchMs: 0 }));
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(await record()).toMatchObject({ lifecycle: 'starting' });
  });

  it('is never running when a launcher execs another program before it is ready', async () => {
    await register({ executable: 'sh', arguments: ['-c', 'sleep 1; exec "$0" -e "$1"', process.execPath, READY] });
    await start(depsOf({ watchMs: 500 }));
    await settled('stale');
    expect((await record())['detail']).toContain('registered');
  });

  it('is stale when the holder says the identity cannot be recorded', async () => {
    const shown = script();
    shown.onStart = async (startId) => {
      shown.shown = active;
      await holderRecord(startId, { unrecordable: true, game: goneGame() });
    };
    await start(depsOf({ systemctl: scripted(shown), watchMs: 0 }));
    await settled('stale');
    expect(await record()).toMatchObject({ detail: 'the running game cannot be identified' });
    expect(log.error).toHaveBeenCalledWith({ serverId: 'alpha' }, 'the identity of the game cannot be recorded, so the run is not managed');
  });

  it('is stale when the ready game is not the registered executable', async () => {
    await register(readiness(1500));
    const shown = script();
    shown.onStart = async (startId) => {
      shown.shown = active;
      await holderRecord(startId, { game: goneGame(), readyAt: new Date().toISOString() });
    };
    await start(depsOf({ systemctl: scripted(shown), watchMs: 0 }));
    await settled('stale');
  });

  it('waits past the deadline to attest a game that was ready in time', async () => {
    await register({ ...readiness(1500), arguments: ['-e', READY] });
    let reachable = false;
    const { sources } = depsOf();
    await start(depsOf({ sources: { ...sources, attest: (serverId) => (reachable ? sources.attest(serverId) : Promise.resolve(undefined)) }, watchMs: 0 }));
    await new Promise((resolve) => setTimeout(resolve, 2000));
    expect(await record()).toMatchObject({ lifecycle: 'starting' });
    reachable = true;
    await settled('running');
  });

  it('does not time out while the holder record cannot be read', async () => {
    await register(readiness(200));
    const shown = script();
    let started = '';
    shown.onStart = async (startId) => {
      started = startId;
      shown.shown = active;
      await holderRecord(startId);
      writeFileSync(join(dir, 'game/runs/alpha', `${startId}.json`), 'not a record');
    };
    await start(depsOf({ systemctl: scripted(shown), watchMs: 0 }));
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(await record()).toMatchObject({ lifecycle: 'starting' });
    await holderRecord(started);
    await settled('failed');
  });

  it('counts readiness from before the deadline whose record is written just after it', async () => {
    await register(readiness(300));
    const shown = script();
    let started = '';
    let readyAt = '';
    shown.onStart = async (startId) => {
      started = startId;
      readyAt = new Date().toISOString();
      shown.shown = active;
      await holderRecord(startId);
    };
    await start(depsOf({ systemctl: scripted(shown), watchMs: 0, readyGraceMs: 1500 }));
    await new Promise((resolve) => setTimeout(resolve, 600));
    const { dev, ino } = statSync(process.execPath, { bigint: true });
    await holderRecord(started, { game: { ...goneGame(), executable: { device: String(dev), inode: String(ino) } }, readyAt });
    await new Promise((resolve) => setTimeout(resolve, 1800));
    expect(await record()).toMatchObject({ lifecycle: 'starting' });
  });

  it('ends a start whose game exits after it was answered', async () => {
    await register({ arguments: ['-e', 'setTimeout(() => process.exit(1), 700)'] });
    await start(depsOf({ watchMs: 200 }));
    await settled('failed');
    await vi.waitFor(async () => { expect(await record()).not.toHaveProperty('op'); });
    expect(await record()).toMatchObject({ detail: 'the game has exited' });
  });

  it('keeps looking past the deadline while the unit cannot be read', async () => {
    await register(readiness(200));
    const shown = script();
    shown.onStart = () => { shown.shown = undefined; };
    await start(depsOf({ systemctl: scripted(shown), watchMs: 0 }));
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(await record()).toMatchObject({ lifecycle: 'starting' });
    shown.shown = active;
    await settled('failed');
  });

  it('does not time out a game whose exit is recorded while its unit is still ending', async () => {
    await register(readiness(200));
    const shown = script();
    shown.onStart = async (startId) => {
      shown.shown = active;
      await holderRecord(startId, { runId: RUN, game: goneGame(), exit: EXIT });
    };
    await start(depsOf({ systemctl: scripted(shown), watchMs: 0 }));
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(await record()).toMatchObject({ lifecycle: 'starting' });
    shown.shown = unit();
    await settled('failed');
    expect(await record()).toMatchObject({ detail: 'the game has exited' });
    expect(await record()).not.toHaveProperty('run');
  });

  it('watches on past the deadline while an ended unit still has a process, then settles the start', async () => {
    await register(readiness(200));
    const own = identifyOwnProcess(process.pid);
    if (own === undefined) throw new Error('nothing to record');
    const shown = script();
    let started = '';
    shown.onStart = async (startId) => {
      started = startId;
      await holderRecord(startId, { game: own, exit: EXIT });
    };
    await start(depsOf({ systemctl: scripted(shown), watchMs: 0 }));
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(await record()).toMatchObject({ lifecycle: 'starting' });
    await holderRecord(started, { game: goneGame(), exit: EXIT });
    await settled('failed');
    expect(await record()).not.toHaveProperty('op');
  });

  it('watches a start whose first look failed', async () => {
    await register({ arguments: ['-e', READY] });
    let fail = false;
    const flaky: DefinitionStore = {
      ...store,
      read: (serverId) => {
        if (!fail) return store.read(serverId);
        fail = false;
        return Promise.reject(new Error('EIO'));
      },
    };
    const systemctl: SystemctlClient = {
      ...fake,
      start: async (name) => {
        const outcome = await fake.start(name);
        fail = true;
        return outcome;
      },
    };
    await expect(start(depsOf({ store: flaky, systemctl }))).rejects.toThrow();
    await settled('running');
  });

  // The holder's record can carry the command line of any registration the store takes (#178).
  it('refuses a registration too large to store once escaped, so nothing is started for it', async () => {
    await expect(register({ arguments: Array.from({ length: 170 }, () => '\u0001'.repeat(1024)) })).rejects.toThrow('too large to store');
    expect(fake.launches(UNIT)).toBe(0);
  });
});
