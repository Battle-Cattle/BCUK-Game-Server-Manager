import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { ServerStateReport, StopStrategy } from '@gsm/contract';
import type { HolderRecord, StateRecord } from '@gsm/contract/launch';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { identifyOwnProcess } from '../src/identity/proc.ts';
import { isIdle } from '../src/lifecycle/idle.ts';
import { reportOf } from '../src/lifecycle/report.ts';
import { missedDeadline } from '../src/lifecycle/stop-audit.ts';
import { stopHandlers } from '../src/lifecycle/stop.ts';
import type { StopDeps } from '../src/lifecycle/stop-watch.ts';
import { createToolRegistry } from '../src/jobs/registry.ts';
import { createChangeLedger } from '../src/registration/changes.ts';
import { createOwedStore } from '../src/store/owed.ts';
import { registrationHandlers } from '../src/registration/handlers.ts';
import type { DefinitionStore } from '../src/store/definitions.ts';
import { createSecretStore } from '../src/store/secrets.ts';
import {
  actor,
  audit,
  audited,
  depsOf,
  dir,
  fake,
  install,
  logger,
  OTHER,
  policy,
  refused,
  register,
  registrationOf,
  REGISTRATION,
  script,
  scripted,
  setUp,
  start,
  state,
  store,
  tearDown,
  UNIT,
  unit,
} from './lifecycle-fixture.ts';

beforeEach(setUp);
afterEach(tearDown);

/** Ends when told to on its input, or by a signal. */
const OBEDIENT = "console.log('ready'); process.stdin.on('data', (text) => { if (String(text).includes('stop')) process.exit(0); });";
/** Takes a stop command and `SIGTERM`, and goes on. */
const DEAF = "console.log('ready'); process.on('SIGTERM', () => {}); process.stdin.resume(); setInterval(() => {}, 1000);";
/** Closes its end of the input, so a command cannot be written to it. */
const CLOSED = "require('node:fs').closeSync(0); console.log('ready'); setInterval(() => {}, 1000);";

const command = (timeoutMs = 30_000): StopStrategy => ({ kind: 'stdin-command', command: 'stop', timeoutMs });

const stopDeps = (change: Partial<StopDeps> = {}): StopDeps => ({ ...depsOf(change), consoleDir: dir, pollStopMs: 50, watchMs: 100, ...change });

const ask = (operation: 'gracefulStop' | 'restart', deps: StopDeps = stopDeps(), extra: object = {}): Promise<ServerStateReport> =>
  stopHandlers(deps)[operation]?.({ serverId: 'alpha', actor, ...extra }) as Promise<ServerStateReport>;

const stored = async (): Promise<StateRecord> => {
  const found = await store.read('alpha');
  if (found === undefined) throw new Error('not registered');
  return found;
};

const settled = (lifecycle: string): Promise<void> => vi.waitFor(async () => { expect((await stored()).lifecycle).toBe(lifecycle); }, { timeout: 8000 });

/**
 * Registers `alpha` with a game and starts it.
 * @param game - The game's code.
 * @param stop - Its stop strategy.
 */
async function running(game: string, stop: StopStrategy = command()): Promise<void> {
  await register({ arguments: ['-e', game], stop });
  await start();
  await settled('running');
}

const alive = async (): Promise<boolean> => (await fake.show(UNIT))?.activeState === 'active';

describe('gracefulStop', () => {
  it.each<[string, StopStrategy]>([
    ['a console command', command()],
    ['a signal', { kind: 'signal', signal: 'SIGTERM', timeoutMs: 30_000 }],
  ])('stops a game with %s, and reports it stopped once the game has ended', async (_what, stop) => {
    await running(OBEDIENT, stop);
    expect(['stopping', 'stopped']).toContain((await ask('gracefulStop')).state);
    await settled('stopped');
    const record = await stored();
    expect(record).toMatchObject({ desired: 'stopped' });
    expect(isIdle(record)).toBe(true);
    expect(await state()).toMatchObject({ state: 'stopped', stopTimedOut: false });
    expect(audited('server.stop')).toMatchObject([{ outcome: 'success', actor: { id: 'u1' }, details: { graceful: true, handoff: 'done', role: 'admin' } }]);
  });

  it('reports a hung stop as timed out and leaves the game running, until it ends', async () => {
    await running(DEAF, command(400));
    expect(await ask('gracefulStop')).toMatchObject({ state: 'stopping', desired: 'stopped' });
    await vi.waitFor(async () => { expect((await stored()).op?.phase).toBe('timed-out'); }, { timeout: 5000 });
    expect(await state()).toMatchObject({ state: 'stopping', stopTimedOut: true, detail: 'the stop timed out' });
    expect(await alive()).toBe(true);
    expect(audited('server.stop')).toMatchObject([{ outcome: 'success' }, { outcome: 'failure', details: { timedOut: true } }]);
    await expect(start()).rejects.toMatchObject(refused('conflict'));
    const first = (await stored()).op?.attemptId;
    await ask('gracefulStop');
    expect((await stored()).op?.attemptId).not.toBe(first);
    await fake.kill(UNIT);
    await settled('stopped');
    expect(isIdle(await stored())).toBe(true);
  });

  it('refuses a second stop within the first one\'s deadline', async () => {
    await running(DEAF);
    await ask('gracefulStop');
    await expect(ask('gracefulStop')).rejects.toMatchObject(refused('conflict'));
  });

  it('refuses a server with no graceful stop, and changes nothing', async () => {
    await running(OBEDIENT, { kind: 'none' });
    await expect(ask('gracefulStop')).rejects.toMatchObject(refused('refused'));
    await expect(ask('restart')).rejects.toMatchObject(refused('refused'));
    expect(await stored()).toMatchObject({ lifecycle: 'running', desired: 'running' });
    expect(await alive()).toBe(true);
  });

  it('settles a server with nothing left as stopped', async () => {
    await register({ stop: command() });
    await store.setProcessState('alpha', REGISTRATION, { lifecycle: 'failed', desired: 'running' });
    expect(await ask('gracefulStop')).toMatchObject({ state: 'stopped', desired: 'stopped' });
  });

  it('sends nothing and marks the server stale when the run is not the recorded one', async () => {
    await running(OBEDIENT);
    const { run, registrationId } = await stored();
    if (run === undefined) throw new Error('no run');
    await store.setProcessState('alpha', registrationId, { lifecycle: 'running', desired: 'running', run: { ...run, game: { ...run.game, startTicks: '1' } } });
    await expect(ask('gracefulStop')).rejects.toMatchObject(refused('conflict'));
    expect(await stored()).toMatchObject({ lifecycle: 'stale', desired: 'running', detail: 'the run could not be verified' });
    expect(await stored()).not.toHaveProperty('op');
    expect(await alive()).toBe(true);
    // Stale stays untouched until it is looked into.
    await expect(ask('gracefulStop')).rejects.toMatchObject(refused('conflict'));
  });

  it('sends nothing when the holder does not attest', async () => {
    await running(OBEDIENT);
    const { sources } = depsOf();
    await expect(ask('gracefulStop', stopDeps({ sources: { ...sources, attest: () => Promise.resolve(undefined) } }))).rejects.toMatchObject(refused('conflict'));
    expect(await stored()).toMatchObject({ lifecycle: 'stale' });
    expect(await alive()).toBe(true);
  });

  it('is busy, and changes nothing, while the unit cannot be read', async () => {
    await register({ stop: command() });
    await expect(ask('gracefulStop', stopDeps({ systemctl: scripted(script({ shown: undefined })) }))).rejects.toMatchObject(refused('busy'));
    expect(await stored()).toMatchObject({ lifecycle: 'stopped' });
  });

  it('refuses a server that is still starting', async () => {
    await register({ stop: command() });
    await start(depsOf({ watchMs: 0 }));
    await expect(ask('gracefulStop')).rejects.toMatchObject(refused('conflict'));
    expect((await stored()).op?.kind).toBe('start');
  });

  it('leaves the record as it was when the holder cannot write the command to the game', async () => {
    await running(CLOSED);
    await expect(ask('gracefulStop')).rejects.toMatchObject(refused('conflict'));
    expect(await stored()).toMatchObject({ lifecycle: 'running', desired: 'running' });
    expect(await stored()).not.toHaveProperty('op');
    expect(audited('server.stop')).toMatchObject([{ outcome: 'failure', details: { handoff: 'failed' } }]);
  });

  it('keeps the stop, as it may have been delivered, when the holder does not answer', async () => {
    await running(OBEDIENT);
    const consoleDir = join(dir, 'silent');
    mkdirSync(consoleDir);
    const silent = createServer((request) => { request.socket.destroy(); });
    await new Promise<void>((resolve) => silent.listen(join(consoleDir, 'alpha.sock'), resolve));
    try {
      expect(await ask('gracefulStop', stopDeps({ consoleDir }))).toMatchObject({ state: 'stopping' });
    } finally {
      silent.close();
    }
    expect((await stored()).op).toMatchObject({ kind: 'stop' });
    expect(audited('server.stop')).toMatchObject([{ details: { handoff: 'unknown' } }]);
  });

  it('refuses when nothing listens for the holder', async () => {
    await running(OBEDIENT);
    await expect(ask('gracefulStop', stopDeps({ consoleDir: join(dir, 'nobody') }))).rejects.toMatchObject(refused('conflict'));
    expect(await stored()).toMatchObject({ lifecycle: 'running' });
  });

  it('times out a restored stop that the game never got, and signals nothing', async () => {
    await running(OBEDIENT);
    const { run, registrationId } = await stored();
    if (run === undefined) throw new Error('no run');
    const past = new Date(Date.now() - 1000).toISOString();
    const op = { kind: 'stop' as const, attemptId: OTHER, runId: run.runId, startId: run.startId, actor, requestedAt: past, deadline: past, phase: 'requested', prevDesired: 'running' as const, applyUpdate: false };
    await store.setProcessState('alpha', registrationId, { lifecycle: 'stopping', desired: 'stopped', run, op });
    expect(await state()).toMatchObject({ state: 'stopping', stopTimedOut: true });
    expect(await alive()).toBe(true);
  });

  it('still reports a timed-out stop as stopping when systemd gives up on a unit that is populated', async () => {
    await running(DEAF, command(100));
    await ask('gracefulStop');
    await vi.waitFor(async () => { expect((await stored()).op?.phase).toBe('timed-out'); }, { timeout: 5000 });
    const shown = await fake.show(UNIT);
    const failed = unit({ activeState: 'failed', result: 'timeout', invocationId: shown?.invocationId ?? '', controlGroup: shown?.controlGroup ?? '' });
    expect(await state(depsOf({ systemctl: scripted(script({ shown: failed })) }))).toMatchObject({ state: 'stopping', stopTimedOut: true });
  });

  it('refuses a registration change that races the stop', async () => {
    await running(DEAF);
    const deps = stopDeps();
    const registration = registrationHandlers({ store, secrets: createSecretStore(join(dir, 'state')), policy, installRoot: join(dir, 'roots'), tools: createToolRegistry(policy.tools), audit, changes: createChangeLedger({ audit, owed: createOwedStore(join(dir, 'state')), store, secrets: createSecretStore(join(dir, 'state')), log: logger }), log: logger, serverLock: deps.serverLock });
    const changed = { ...registrationOf({ stop: command(1000) }) };
    const [stopping, registering] = await Promise.allSettled([
      ask('gracefulStop', deps),
      registration.registerDefinition?.({ serverId: 'alpha', actor, registrationId: REGISTRATION, registration: changed }),
    ]);
    expect(stopping.status).toBe('fulfilled');
    expect(registering).toMatchObject({ status: 'rejected', reason: refused('conflict') });
  });
});

describe('safety', () => {
  it('holds the server\'s lock until the holder has answered', async () => {
    await running(OBEDIENT);
    const consoleDir = join(dir, 'slow');
    mkdirSync(consoleDir);
    const asked = Promise.withResolvers<undefined>();
    let answer = (): void => undefined;
    const slow = createServer((_request, response) => {
      answer = () => response.writeHead(200).end(JSON.stringify({ accepted: true }));
      asked.resolve(undefined);
    });
    await new Promise<void>((resolve) => slow.listen(join(consoleDir, 'alpha.sock'), resolve));
    try {
      const deps = stopDeps({ consoleDir });
      const stopping = ask('gracefulStop', deps);
      await asked.promise;
      let entered = false;
      const next = deps.serverLock('alpha', () => Promise.resolve((entered = true)));
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(entered).toBe(false);
      answer();
      await Promise.all([stopping, next]);
      expect(entered).toBe(true);
    } finally {
      slow.close();
    }
  });

  it('refuses a stale server, and a stop within its deadline, even with nothing left', async () => {
    await register({ stop: command() });
    await store.setProcessState('alpha', REGISTRATION, { lifecycle: 'stale', desired: 'running' });
    await expect(ask('gracefulStop')).rejects.toMatchObject(refused('conflict'));
    await expect(ask('restart')).rejects.toMatchObject(refused('conflict'));
    const later = new Date(Date.now() + 60_000).toISOString();
    const op = { kind: 'restart' as const, attemptId: OTHER, actor, requestedAt: later, deadline: later, phase: 'requested', prevDesired: 'running' as const, applyUpdate: false };
    await store.setProcessState('alpha', REGISTRATION, { lifecycle: 'stopping', desired: 'running', op });
    await expect(ask('gracefulStop')).rejects.toMatchObject(refused('conflict'));
    expect((await stored()).op?.kind).toBe('restart');
    expect(fake.launches(UNIT)).toBe(0);
  });

  it('leaves a server that a retry marked stale alone once its game has ended', async () => {
    await running(DEAF, command(200));
    await ask('restart');
    await vi.waitFor(async () => { expect((await stored()).op?.phase).toBe('timed-out'); }, { timeout: 5000 });
    const { sources } = depsOf();
    await expect(ask('gracefulStop', stopDeps({ sources: { ...sources, attest: () => Promise.resolve(undefined) } }))).rejects.toMatchObject(refused('conflict'));
    await fake.kill(UNIT);
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(await stored()).toMatchObject({ lifecycle: 'stale', op: { kind: 'restart' } });
    expect(fake.launches(UNIT)).toBe(1);
  });

  it('keeps the stale mark of a start half that finds processes left', async () => {
    await running(OBEDIENT);
    const own = identifyOwnProcess(process.pid);
    if (own === undefined) throw new Error('nothing to record');
    const { pid, startTicks, executable } = own;
    // The unit is seen ended and empty by the stop, and then populated by the start's own check.
    let looks = 0;
    const flaky: DefinitionStore = {
      ...store,
      read: async (serverId) => {
        const found = await store.read(serverId);
        if (found?.op?.kind !== 'restart' || found.run === undefined || (await alive()) || ++looks < 2) return found;
        return { ...found, run: { ...found.run, game: { pid, startTicks, executable } } };
      },
    };
    await ask('restart', stopDeps({ store: flaky }));
    await settled('stale');
    expect(await stored()).toMatchObject({ op: { kind: 'restart' } });
    expect(fake.launches(UNIT)).toBe(1);
  });

  it('takes a stop off the record when its write fails although it is in place', async () => {
    await running(OBEDIENT);
    const failing: DefinitionStore = {
      ...store,
      setProcessState: async (...call) => {
        const saved = await store.setProcessState(...call);
        if (call[2].lifecycle === 'stopping') throw new Error('EIO');
        return saved;
      },
    };
    await expect(ask('gracefulStop', stopDeps({ store: failing }))).rejects.toThrow('EIO');
    expect(await stored()).toMatchObject({ lifecycle: 'running' });
    expect(await stored()).not.toHaveProperty('op');
    expect(await alive()).toBe(true);
    expect(audited('server.stop')).toMatchObject([{ outcome: 'failure' }]);
  });

  it('keeps the stale mark when it cannot be read back after the start half is refused', async () => {
    await running(OBEDIENT);
    const own = identifyOwnProcess(process.pid);
    if (own === undefined) throw new Error('nothing to record');
    const { pid, startTicks, executable } = own;
    let looks = 0;
    let broken = false;
    const flaky: DefinitionStore = {
      ...store,
      setProcessState: async (...call) => {
        const saved = await store.setProcessState(...call);
        if (call[2].lifecycle === 'stale') broken = true;
        return saved;
      },
      read: async (serverId) => {
        if (broken) {
          broken = false;
          throw new Error('EIO');
        }
        const found = await store.read(serverId);
        if (found?.op?.kind !== 'restart' || found.run === undefined || (await alive()) || ++looks < 2) return found;
        return { ...found, run: { ...found.run, game: { pid, startTicks, executable } } };
      },
    };
    await ask('restart', stopDeps({ store: flaky }));
    await settled('stale');
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await stored()).toMatchObject({ lifecycle: 'stale', op: { kind: 'restart' } });
  });

  it('records a stop of a server with nothing left whose state cannot be saved', async () => {
    await register({ stop: command() });
    await expect(ask('gracefulStop', stopDeps({ store: failingAfter('stopped') }))).rejects.toThrow('EIO');
    expect(audited('server.stop')).toMatchObject([{ outcome: 'failure' }]);
  });

  it('records the timeout of a stop that an ordinary start takes the place of', async () => {
    await running(SLOW, command(200));
    await ask('gracefulStop', stopDeps({ pollStopMs: 60_000 }));
    await vi.waitFor(async () => { expect(await alive()).toBe(false); });
    await start();
    expect(timeouts('stop')).toHaveLength(1);
  });

  it('records a restart whose new launch systemd refuses', async () => {
    await register({ stop: command() });
    const { systemctl } = depsOf();
    await ask('restart', stopDeps({ systemctl: { ...systemctl, start: () => Promise.resolve('failed') } }));
    expect(audited('server.restart')).toMatchObject([{ outcome: 'success' }, { outcome: 'failure' }]);
  });

  it('audits a timeout whose write fails although it is in place', async () => {
    await running(DEAF, command(200));
    const failing: DefinitionStore = {
      ...store,
      setProcessState: async (...call) => {
        const saved = await store.setProcessState(...call);
        if (call[2].op?.phase === 'timed-out') throw new Error('EIO');
        return saved;
      },
    };
    await ask('gracefulStop', stopDeps({ store: failing }));
    await vi.waitFor(() => { expect(audited('server.stop')).toMatchObject([{ outcome: 'success' }, { details: { timedOut: true } }]); }, { timeout: 5000 });
  });
});

/** Exits once told to stop and a `release` file is in its working directory. */
const HELD = "console.log('ready'); process.stdin.on('data', () => setInterval(() => { if (require('node:fs').existsSync('release')) process.exit(0); }, 20));";
/** Exits half a second after it is told to stop. */
const SLOW = "console.log('ready'); process.stdin.on('data', () => setTimeout(() => process.exit(0), 500));";

/**
 * A server lock around the watcher's first look.
 * @param before - Run ahead of that look, with the lock held.
 * @returns The lock, and a promise of the look being over.
 */
function watchedLock(before: () => Promise<unknown> = () => Promise.resolve()): { serverLock: StopDeps['serverLock']; looked: Promise<void> } {
  const lock = depsOf().serverLock;
  let held = 0;
  let over = (): void => undefined;
  const looked = new Promise<void>((resolve) => {
    over = resolve;
  });
  // The first use is the request's own.
  const serverLock: StopDeps['serverLock'] = (serverId, task) => {
    const use = ++held;
    return lock(serverId, async () => {
      if (use === 2) await before();
      const result = await task();
      if (use === 2) over();
      return result;
    });
  };
  return { serverLock, looked };
}

const timeouts = (kind: 'stop' | 'restart'): unknown[] => audited(`server.${kind}`).filter((event) => JSON.stringify(event).includes('"timedOut":true'));

const failingAfter = (lifecycle: string): DefinitionStore => ({
  ...store,
  setProcessState: async (...call) => {
    const saved = await store.setProcessState(...call);
    if (call[2].lifecycle === lifecycle) throw new Error('EIO');
    return saved;
  },
});

/**
 * Lets a `HELD` game exit.
 * @param directory - The directory the game works in.
 */
const release = (directory: string): void => {
  writeFileSync(join(directory, 'release'), '');
};

const movedInstall = (): string => join(dir, 'roots', 'moved');

/** Moves the install directory away, so that no start is allowed. */
function breakInstall(): void {
  renameSync(install(), movedInstall());
  mkdirSync(install());
}

describe('audit', () => {
  it.each(['gracefulStop', 'restart'] as const)('records the timeout of a %s whose game exited late, before it was looked at', async (operation) => {
    await running(SLOW, command(200));
    await ask(operation, stopDeps({ pollStopMs: 1500 }));
    await settled(operation === 'restart' ? 'running' : 'stopped');
    expect(timeouts(operation === 'restart' ? 'restart' : 'stop')).toHaveLength(1);
  });

  it('records the timeout of a stop that another takes the place of', async () => {
    await running(OBEDIENT);
    const { run, registrationId } = await stored();
    if (run === undefined) throw new Error('no run');
    const past = new Date(Date.now() - 1000).toISOString();
    const op = { kind: 'stop' as const, attemptId: randomUUID(), runId: run.runId, startId: run.startId, actor, requestedAt: past, deadline: past, phase: 'requested', prevDesired: 'running' as const, applyUpdate: false };
    await store.setProcessState('alpha', registrationId, { lifecycle: 'stopping', desired: 'stopped', run, op });
    await ask('gracefulStop');
    await settled('stopped');
    expect(timeouts('stop')).toHaveLength(1);
  });

  it('records no timeout while the unit cannot be read', async () => {
    await running(DEAF, command(60_000));
    let blind = false;
    const { systemctl } = depsOf();
    await ask('gracefulStop', stopDeps({ systemctl: { ...systemctl, show: (name) => (blind ? Promise.resolve(undefined) : systemctl.show(name)) } }));
    blind = true;
    const later = Date.now() + 120_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(later);
    try {
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(timeouts('stop')).toHaveLength(0);
      blind = false;
      await vi.waitFor(() => { expect(timeouts('stop')).toHaveLength(1); }, { timeout: 5000 });
    } finally {
      clock.mockRestore();
    }
  });

  it('records a refused handoff though the record cannot be put back, and does not answer it as final', async () => {
    await running(CLOSED);
    const report = await ask('gracefulStop', stopDeps({ store: failingAfter('running') }));
    expect(report).toMatchObject({ state: 'unknown', detail: expect.stringContaining('may still be carried out') as string });
    expect(audited('server.stop')).toMatchObject([{ outcome: 'failure', details: { handoff: 'unknown' } }]);
  });

  it('records a restart of a stopped server that must not be started', async () => {
    await register({ stop: command() });
    breakInstall();
    await expect(ask('restart')).rejects.toMatchObject(refused('refused'));
    expect(audited('server.restart')).toMatchObject([{ outcome: 'failure' }]);
  });

  it('records a refused start half though storing it fails', async () => {
    await running(HELD);
    const { serverLock, looked } = watchedLock();
    await ask('restart', stopDeps({ serverLock, store: failingAfter('failed') }));
    await looked;
    breakInstall();
    release(movedInstall());
    await settled('failed');
    await vi.waitFor(() => { expect(audited('server.restart')).toMatchObject([{ outcome: 'success' }, { outcome: 'failure' }]); });
  });

  it('records a restart that a later stop takes the place of as failed', async () => {
    await running(DEAF, command(200));
    await ask('restart', stopDeps({ pollStopMs: 50 }));
    await vi.waitFor(async () => { expect((await stored()).op?.phase).toBe('timed-out'); }, { timeout: 5000 });
    await ask('gracefulStop');
    await vi.waitFor(() => {
      expect(audited('server.restart')).toMatchObject([{ outcome: 'success' }, { details: { timedOut: true } }, { outcome: 'failure' }]);
    });
  });

  it('records a restart taken off the record before its watcher first looks', async () => {
    await running(DEAF);
    const { serverLock } = watchedLock(() => store.setProcessState('alpha', REGISTRATION, { lifecycle: 'stopped', desired: 'stopped' }));
    await ask('restart', stopDeps({ serverLock }));
    await vi.waitFor(() => { expect(audited('server.restart')).toMatchObject([{ outcome: 'success' }, { outcome: 'failure' }]); });
  });

  it('stores a refused start half at a later look, and records it once', async () => {
    await running(HELD);
    const { serverLock, looked } = watchedLock();
    let failed = false;
    const once: DefinitionStore = {
      ...store,
      setProcessState: async (...call) => {
        if (call[2].lifecycle === 'failed' && !failed) {
          failed = true;
          throw new Error('EIO');
        }
        return store.setProcessState(...call);
      },
    };
    await ask('restart', stopDeps({ serverLock, store: once }));
    await looked;
    breakInstall();
    release(movedInstall());
    await settled('failed');
    expect(audited('server.restart')).toMatchObject([{ outcome: 'success' }, { outcome: 'failure' }]);
  });

  it('leaves a restart to its watcher when a start is refused over processes left behind', async () => {
    await running(HELD);
    const own = identifyOwnProcess(process.pid);
    if (own === undefined) throw new Error('nothing to record');
    const { pid, startTicks, executable } = own;
    const { serverLock, looked } = watchedLock();
    await ask('restart', stopDeps({ serverLock, pollStopMs: 60_000 }));
    await looked;
    release(install());
    await vi.waitFor(async () => { expect(await alive()).toBe(false); });
    const populated: DefinitionStore = {
      ...store,
      read: async (serverId) => {
        const found = await store.read(serverId);
        return found?.run === undefined ? found : { ...found, run: { ...found.run, game: { pid, startTicks, executable } } };
      },
    };
    await expect(start({ ...depsOf(), store: populated })).rejects.toMatchObject(refused('conflict'));
    expect(await stored()).toMatchObject({ lifecycle: 'stopping', op: { kind: 'restart' } });
  });

  it('records a start half that cannot be written and is given up', async () => {
    await running(OBEDIENT);
    await ask('restart', stopDeps({ store: { ...store, writeStartRequest: () => Promise.reject(new Error('EIO')) } }));
    await settled('failed');
    await vi.waitFor(() => { expect(audited('server.restart')).toMatchObject([{ outcome: 'success' }, { outcome: 'failure' }]); });
  });

  it('refuses a start while a restart within its deadline has yet to start the server', async () => {
    await running(OBEDIENT);
    await ask('restart', stopDeps({ pollStopMs: 60_000 }));
    await vi.waitFor(async () => { expect(await alive()).toBe(false); });
    await expect(start()).rejects.toMatchObject(refused('conflict'));
    expect((await stored()).op?.kind).toBe('restart');
  });

  it.each(['absent', 'unusable'] as const)('reports a timed-out stop with processes left as stopping when the holder record is %s', async (holder) => {
    await register({ stop: command() });
    const past = new Date(Date.now() - 1000).toISOString();
    const op = { kind: 'stop' as const, attemptId: OTHER, actor, requestedAt: past, deadline: past, phase: 'timed-out', prevDesired: 'running' as const, applyUpdate: false };
    await store.setProcessState('alpha', REGISTRATION, { lifecycle: 'stopping', desired: 'stopped', op });
    const gone = unit({ activeState: 'failed' });
    expect(reportOf(await stored(), { unit: gone, holder, processes: true })).toMatchObject({ state: 'stopping', stopTimedOut: true });
  });
});

describe('restart', () => {
  it('stops the game and starts it again, as a new run', async () => {
    await running(OBEDIENT);
    const before = (await stored()).run?.startId;
    await ask('restart');
    await vi.waitFor(async () => { expect(await stored()).toMatchObject({ lifecycle: 'running', desired: 'running' }); expect((await stored()).run?.startId).not.toBe(before); }, { timeout: 8000 });
    expect(await stored()).not.toHaveProperty('op');
    expect(fake.launches(UNIT)).toBe(2);
    expect(audited('server.restart')).toMatchObject([{ outcome: 'success', details: { applyUpdate: false, handoff: 'done' } }]);
    expect(audited()).toHaveLength(2);
  });

  it('starts a server that is not running', async () => {
    await register({ arguments: ['-e', OBEDIENT], stop: command() });
    await ask('restart');
    await settled('running');
    expect(fake.launches(UNIT)).toBe(1);
  });

  it('does not start beside a game whose stop hangs', async () => {
    await running(DEAF, command(200));
    await ask('restart');
    await vi.waitFor(async () => { expect((await stored()).op?.phase).toBe('timed-out'); }, { timeout: 5000 });
    expect(await state()).toMatchObject({ state: 'stopping', desired: 'running', stopTimedOut: true });
    expect(fake.launches(UNIT)).toBe(1);
  });

  it('is failed when the start half is refused', async () => {
    await running("console.log('ready'); process.stdin.on('data', () => setTimeout(() => process.exit(0), 500));");
    await ask('restart');
    renameSync(install(), join(dir, 'roots', 'moved'));
    mkdirSync(install());
    await settled('failed');
    expect(await stored()).toMatchObject({ desired: 'running', detail: 'the server was stopped but could not be started again' });
    expect(isIdle(await stored())).toBe(true);
    expect(audited('server.restart')).toMatchObject([{ outcome: 'success' }, { outcome: 'failure' }]);
  });

  it('refuses applyUpdate and audits that it was asked for', async () => {
    await register({ stop: command() });
    await expect(ask('restart', stopDeps(), { applyUpdate: true })).rejects.toMatchObject(refused('refused'));
    expect(audited('server.restart')).toMatchObject([{ outcome: 'denied', details: { applyUpdate: true } }]);
    expect(fake.launches(UNIT)).toBe(0);
  });
});

describe('a stop whose game exited in time while its holder is still ending', () => {
  const live = unit({ activeState: 'active', subState: 'running' });
  const at = (ms: number): string => new Date(Date.now() + ms).toISOString();

  it.each<[string, number, number, boolean]>([
    ['within the holder\'s time', -1000, -2000, false],
    ['with the unit still there long after', -60_000, -61_000, true],
    ['after a game that exited late', -1000, -500, true],
  ])('is judged %s', (_, deadline, exited, missed) => {
    const record = { op: { kind: 'stop', deadline: at(deadline) } } as unknown as StateRecord;
    const holder = { exit: { at: at(exited), code: 0 } } as unknown as HolderRecord;
    expect(missedDeadline(record, { unit: live, holder, processes: true })).toBe(missed);
  });
});
