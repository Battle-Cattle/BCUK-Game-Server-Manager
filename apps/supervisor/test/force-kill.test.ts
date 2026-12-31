import type { ServerStateReport, StopStrategy } from '@gsm/contract';
import type { StateRecord } from '@gsm/contract/launch';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { forceKillHandlers, type ForceKillDeps } from '../src/lifecycle/force-kill.ts';
import { isIdle } from '../src/lifecycle/idle.ts';
import { stopHandlers } from '../src/lifecycle/stop.ts';
import type { SystemctlClient, SystemctlOutcome } from '../src/systemd/client.ts';
import {
  actor,
  audited,
  depsOf,
  dir,
  fake,
  OTHER,
  refused,
  register,
  script,
  scripted,
  setUp,
  start,
  state,
  store,
  tearDown,
  UNIT,
} from './lifecycle-fixture.ts';

beforeEach(setUp);
afterEach(tearDown);

/** Takes a stop command and `SIGTERM`, and goes on. */
const DEAF = "console.log('ready'); process.on('SIGTERM', () => {}); process.stdin.resume(); setInterval(() => {}, 1000);";

const command = (timeoutMs = 30_000): StopStrategy => ({ kind: 'stdin-command', command: 'stop', timeoutMs });

const depsFor = (change: Partial<ForceKillDeps> = {}): ForceKillDeps => ({ ...depsOf(change), consoleDir: dir, pollStopMs: 50, watchMs: 100, ...change });

const handlers = (deps: ForceKillDeps = depsFor()) => {
  const made = forceKillHandlers(deps);
  return {
    request: (who = actor, serverId = 'alpha') => made.requestForceKill?.({ serverId, actor: who }) as Promise<{ confirmation: string; expiresInMs: number; runId: string }>,
    confirm: (confirmation: string, who = actor, serverId = 'alpha') =>
      made.confirmForceKill?.({ serverId, actor: who, confirmation, reason: 'stuck' }) as Promise<ServerStateReport>,
  };
};

const stored = async (): Promise<StateRecord> => {
  const found = await store.read('alpha');
  if (found === undefined) throw new Error('not registered');
  return found;
};

const settled = (lifecycle: string): Promise<void> => vi.waitFor(async () => { expect((await stored()).lifecycle).toBe(lifecycle); }, { timeout: 8000 });

/**
 * Registers `alpha` with a game that ignores its stop, and starts it.
 * @param stop - Its stop strategy.
 */
async function running(stop: StopStrategy = { kind: 'none' }): Promise<void> {
  await register({ arguments: ['-e', DEAF], stop });
  await start();
  await settled('running');
}

const alive = async (): Promise<boolean> => (await fake.show(UNIT))?.activeState === 'active';

/**
 * The fake systemd with another `kill`.
 * @param kill - What it does.
 * @returns The client.
 */
const killing = (kill: SystemctlClient['kill']): SystemctlClient => ({ show: (name) => fake.show(name), start: (name) => fake.start(name), kill });

/**
 * A `systemctl` whose `kill` sends nothing.
 * @param outcome - What it answers.
 * @returns The client and how often it was asked.
 */
function deafSystemd(outcome: SystemctlOutcome) {
  const kill = vi.fn(() => Promise.resolve(outcome));
  return { systemctl: killing(kill), kill };
}

const lines = () => audited('server.forced_termination');

describe('forced termination', () => {
  it('ends a game with no graceful stop, after its intent is stored', async () => {
    await running();
    let intent: StateRecord | undefined;
    const systemctl = killing(async (name) => {
      intent = await store.read('alpha');
      return fake.kill(name);
    });
    const { request, confirm } = handlers(depsFor({ systemctl }));
    const granted = await request();
    expect(granted).toMatchObject({ expiresInMs: 60_000, runId: (await stored()).run?.runId });
    expect(await alive()).toBe(true);
    await confirm(granted.confirmation);
    expect(intent).toMatchObject({ lifecycle: 'stopping', desired: 'stopped', op: { kind: 'forceKill', runId: granted.runId } });
    await settled('stopped');
    expect(isIdle(await stored())).toBe(true);
    expect(await state()).toMatchObject({ state: 'stopped', desired: 'stopped' });
    expect(lines()).toMatchObject([
      { outcome: 'success', actor: { id: 'u1' }, details: { stage: 'requested', reason: 'user_requested', role: 'admin' } },
      { outcome: 'success', details: { stage: 'confirmed', reason: 'user_requested', handoff: 'done' } },
    ]);
  });

  it('ends a run whose stop timed out, and records the timeout once', async () => {
    await running(command(100));
    // A stop watcher that does not look again, so that the kill is what records the timeout.
    const deps = depsFor({ pollStopMs: 60_000, watchMs: 20 });
    await stopHandlers(deps).gracefulStop?.({ serverId: 'alpha', actor });
    await vi.waitFor(async () => { expect(await state()).toMatchObject({ stopTimedOut: true }); });
    const { request, confirm } = handlers({ ...deps, pollStopMs: 50 });
    await confirm((await request()).confirmation);
    await settled('stopped');
    expect(audited('server.stop').filter((line) => (line['details'] as { timedOut?: boolean }).timedOut === true)).toHaveLength(1);
    expect(lines()).toMatchObject([{ details: { reason: 'stop_timeout' } }, { details: { reason: 'stop_timeout' } }]);
  });

  it('ends a run although the line of its missed deadline is nowhere on disk', async () => {
    await running(command(100));
    const deps = depsFor({ pollStopMs: 60_000, watchMs: 20 });
    const error = vi.spyOn(deps.log, 'error');
    await stopHandlers({ ...deps, audit: { ...deps.audit, stopped: () => false } }).gracefulStop?.({ serverId: 'alpha', actor });
    await vi.waitFor(async () => { expect(await state()).toMatchObject({ stopTimedOut: true }); });
    const { request, confirm } = handlers({ ...deps, pollStopMs: 50, audit: { ...deps.audit, stopped: () => false } });
    await confirm((await request()).confirmation);
    await settled('stopped');
    expect(error).toHaveBeenCalledWith(expect.anything(), 'terminating without the line of the missed deadline on disk');
  });

  it('does not start the server again when it replaces a restart', async () => {
    await running(command(100));
    const deps = depsFor();
    await stopHandlers(deps).restart?.({ serverId: 'alpha', actor });
    await vi.waitFor(async () => { expect((await stored()).op?.phase).toBe('timed-out'); }, { timeout: 5000 });
    const { request, confirm } = handlers(deps);
    await confirm((await request()).confirmation);
    await settled('stopped');
    // The timeout's line, then the watcher's.
    await vi.waitFor(() => { expect(audited('server.restart').filter((line) => line['outcome'] === 'failure')).toHaveLength(2); });
    expect(fake.launches(UNIT)).toBe(1);
    expect(await alive()).toBe(false);
  });

  it('is allowed for a server that failed with its game still running', async () => {
    await running(command());
    const { run, registrationId } = await stored();
    if (run === undefined) throw new Error('no run');
    await store.setProcessState('alpha', registrationId, { lifecycle: 'failed', desired: 'running', run });
    const { request, confirm } = handlers();
    await confirm((await request()).confirmation);
    await settled('stopped');
  });

  it('refuses a running server that can be stopped gracefully, and one stopping within its deadline', async () => {
    await running(command());
    const deps = depsFor();
    const { request } = handlers(deps);
    await expect(request()).rejects.toMatchObject(refused('conflict'));
    await stopHandlers(deps).gracefulStop?.({ serverId: 'alpha', actor });
    await expect(request()).rejects.toMatchObject(refused('conflict'));
    expect(lines()).toEqual([]);
    expect(await alive()).toBe(true);
  });

  it('refuses a server that is not running, unknown, or whose unit cannot be read', async () => {
    const { request } = handlers();
    await expect(request()).rejects.toMatchObject(refused('conflict'));
    await expect(request(actor, 'beta')).rejects.toMatchObject(refused('unknown-server'));
    await expect(handlers(depsFor({ systemctl: scripted(script({ shown: undefined })) })).request()).rejects.toMatchObject(refused('busy'));
  });

  it('refuses no token, another actor\'s, one for another server, and a used one', async () => {
    await running();
    const { systemctl, kill } = deafSystemd('done');
    const { request, confirm } = handlers(depsFor({ systemctl }));
    await expect(confirm('nothing')).rejects.toMatchObject(refused('refused'));
    const { confirmation } = await request();
    await expect(confirm(confirmation, { ...actor, userId: 'u2' })).rejects.toMatchObject(refused('refused'));
    await expect(confirm(confirmation, actor, 'beta')).rejects.toMatchObject(refused('refused'));
    expect(kill).not.toHaveBeenCalled();
    await confirm(confirmation);
    await expect(confirm(confirmation)).rejects.toMatchObject(refused('refused'));
    expect(kill).toHaveBeenCalledTimes(1);
  });

  it('refuses an expired token, and one that a later request replaced', async () => {
    await running();
    const short = handlers(depsFor({ confirmationMs: 1 }));
    const expired = (await short.request()).confirmation;
    await vi.waitFor(async () => { await expect(short.confirm(expired)).rejects.toMatchObject(refused('refused')); });
    const { request, confirm } = handlers();
    const first = (await request()).confirmation;
    await request();
    await expect(confirm(first)).rejects.toMatchObject(refused('refused'));
    expect(await alive()).toBe(true);
  });

  it('refuses a token of another run', async () => {
    await running();
    const { request, confirm } = handlers();
    const { confirmation } = await request();
    await fake.kill(UNIT);
    await vi.waitFor(async () => { expect(await alive()).toBe(false); });
    const { registrationId } = await stored();
    await store.setProcessState('alpha', registrationId, { lifecycle: 'stopped', desired: 'stopped' });
    await start();
    await settled('running');
    await expect(confirm(confirmation)).rejects.toMatchObject(refused('conflict'));
    expect(await alive()).toBe(true);
  });

  it('verifies the run immediately before the signal, and sends nothing when the holder does not attest', async () => {
    await running();
    const { systemctl, kill } = deafSystemd('done');
    const { sources } = depsOf();
    let attests = true;
    const { request, confirm } = handlers(depsFor({ systemctl, sources: { ...sources, attest: (id) => (attests ? sources.attest(id) : Promise.resolve(undefined)) } }));
    const { confirmation } = await request();
    attests = false;
    await expect(confirm(confirmation)).rejects.toMatchObject(refused('conflict'));
    expect(kill).not.toHaveBeenCalled();
    expect(await stored()).toMatchObject({ lifecycle: 'stale' });
    await expect(request()).rejects.toMatchObject(refused('conflict'));
  });

  it.each<[SystemctlOutcome, string, string]>([
    ['unknown', 'the outcome of the forced termination is unknown', 'success'],
    ['failed', 'the forced termination was not carried out', 'failure'],
  ])('keeps the intent of a kill that answers %s, and sends it again only when confirmed again', async (outcome, detail, audit) => {
    await running();
    const { systemctl, kill } = deafSystemd(outcome);
    const { request, confirm } = handlers(depsFor({ systemctl }));
    expect(await confirm((await request()).confirmation)).toMatchObject({ state: 'stopping', stopTimedOut: true, detail });
    expect(await stored()).toMatchObject({ desired: 'stopped', op: { kind: 'forceKill', phase: outcome } });
    expect(lines().at(-1)).toMatchObject({ outcome: audit, details: { handoff: outcome } });
    // Longer than the watcher's poll: it only looks.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(kill).toHaveBeenCalledTimes(1);
    const first = (await stored()).op?.attemptId;
    await confirm((await request()).confirmation);
    expect(kill).toHaveBeenCalledTimes(2);
    expect((await stored()).op?.attemptId).not.toBe(first);
    // The retry is not taken for a timed-out stop.
    expect(lines().map((line) => (line['details'] as { reason: string }).reason)).toEqual(Array(4).fill('user_requested'));
    await expect(start()).rejects.toMatchObject(refused('conflict'));
  });

  it('watches the server although the outcome of the kill cannot be stored', async () => {
    await running();
    const systemctl = killing(async (name) => {
      await fake.kill(name);
      return 'unknown';
    });
    const setProcessState = vi.fn((...args: Parameters<typeof store.setProcessState>) =>
      args[2].op?.phase === 'unknown' ? Promise.reject(new Error('disk full')) : store.setProcessState(...args));
    const { request, confirm } = handlers(depsFor({ systemctl, store: { ...store, setProcessState } }));
    await confirm((await request()).confirmation);
    await settled('stopped');
  });

  it('keeps watching when a start is refused over processes the kill left', async () => {
    await running();
    const { systemctl } = deafSystemd('unknown');
    const deps = depsFor({ systemctl });
    const { request, confirm } = handlers(deps);
    await confirm((await request()).confirmation);
    await expect(start(deps)).rejects.toMatchObject(refused('conflict'));
    expect(await stored()).toMatchObject({ lifecycle: 'stopping', op: { kind: 'forceKill' } });
    await fake.kill(UNIT);
    await settled('stopped');
  });

  it('can be started again once nothing is left, although no watcher settled the kill', async () => {
    await running();
    const ended = new AbortController();
    ended.abort();
    // As after a restart of the supervisor: the intent is stored and nothing follows it.
    const { request, confirm } = handlers(depsFor({ signal: ended.signal }));
    await confirm((await request()).confirmation);
    await vi.waitFor(async () => { expect(await state()).toMatchObject({ state: 'stopped' }); });
    // A start that is accepted is watched for up to two seconds, longer than `waitFor` gives by default.
    await vi.waitFor(async () => { await start(); }, { timeout: 10_000 });
    await settled('running');
    expect(fake.launches(UNIT)).toBe(2);
  });

  it('is not undone by the watch of the start whose run it ends', async () => {
    await register({ stop: { kind: 'none' } });
    const systemctl = scripted(script({
      onStart: async (startId) => {
        const { registrationId } = await stored();
        const op = { kind: 'forceKill' as const, attemptId: OTHER, startId, actor, requestedAt: new Date().toISOString(), phase: 'requested', prevDesired: 'running' as const, applyUpdate: false };
        await store.setProcessState('alpha', registrationId, { lifecycle: 'stopping', desired: 'stopped', op });
      },
    }));
    await start(depsOf({ systemctl }));
    expect(await stored()).toMatchObject({ lifecycle: 'stopping', desired: 'stopped', op: { kind: 'forceKill' } });
  });

  it('signals nothing when the intent cannot be written', async () => {
    await running();
    const { systemctl, kill } = deafSystemd('done');
    const failing = { ...store, setProcessState: vi.fn().mockRejectedValueOnce(new Error('disk full')).mockImplementation((...args: Parameters<typeof store.setProcessState>) => store.setProcessState(...args)) };
    const { request, confirm } = handlers(depsFor({ systemctl, store: failing }));
    const { confirmation } = await request();
    await expect(confirm(confirmation)).rejects.toThrow('disk full');
    expect(kill).not.toHaveBeenCalled();
    expect(lines().at(-1)).toMatchObject({ outcome: 'failure', details: { stage: 'confirmed' } });
    expect(await stored()).not.toHaveProperty('op');
  });
});
