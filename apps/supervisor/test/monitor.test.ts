import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HolderRecord, RunRecord, StateRecord } from '@gsm/contract/launch';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readBootId } from '../src/identity/proc.ts';
import { auditUnseenExit } from '../src/lifecycle/exit-audit.ts';
import { isIdle } from '../src/lifecycle/idle.ts';
import { reconcileAll } from '../src/lifecycle/reconcile.ts';
import { restartOwed } from '../src/lifecycle/settle.ts';
import { auditTimeout } from '../src/lifecycle/stop-audit.ts';
import { stopHandlers } from '../src/lifecycle/stop.ts';
import { actor, audited, depsOf, dir, fake, record, register, script, scripted, setUp, start, store, tearDown, unit, UNIT, REGISTRATION, RUN, goneGame } from './lifecycle-fixture.ts';

let gate: string;
let deps: ReturnType<typeof depsOf>;

beforeEach(async () => {
  await setUp();
  gate = mkdtempSync(join(tmpdir(), 'gsm-gate-'));
  deps = depsOf({ watchMs: 100 });
});

afterEach(async () => {
  await tearDown();
  rmSync(gate, { recursive: true, force: true });
});

/** Says it is ready, and exits with code 3 once the gate is open. */
const ENDS = "console.log('ready'); setInterval(() => { if (require('node:fs').existsSync(process.argv[1])) process.exit(3); }, 20)";
/** Ends asking to be started again, shortly after saying it is ready. */
const ASKS = "console.log('ready'); setTimeout(() => process.exit(8), 300)";
/** Ends asking to be started again before it is ready. */
const ASKS_EARLY = "const fs = require('node:fs'); if (fs.existsSync(process.argv[1])) { console.log('ready'); setInterval(() => {}, 1000); } else { fs.writeFileSync(process.argv[1], ''); setTimeout(() => process.exit(8), 100); }";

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
 * A supervisor that is watching, with the server started under it and running.
 * @param game - The game's code.
 */
async function watching(game = ENDS): Promise<void> {
  await register({ arguments: ['-e', game, join(gate, 'open')], stop: { kind: 'stdin-command', command: 'stop', timeoutMs: 30_000 } });
  await reconcileAll({ ...deps, retryMs: 50 }, ['alpha']);
  await start(deps);
  await reaches('running');
}

// Each case runs real processes, which a loaded machine is slow to start.
describe('exits found while the supervisor runs', { timeout: 30_000 }, () => {
  it('records a crash, and leaves the server free to be changed', async () => {
    await watching();
    open();
    await reaches('failed');
    expect(await record()).toMatchObject({ detail: 'the game exited unexpectedly with code 3' });
    expect(isIdle(await current())).toBe(true);
    expect(audited('server.crash')).toMatchObject([{ details: { exitCode: 3 } }]);
  });

  it('does not take a requested stop for a crash', async () => {
    await watching("console.log('ready'); process.stdin.on('data', () => process.exit(0)); setInterval(() => {}, 1000)");
    await stopHandlers(deps).gracefulStop?.({ serverId: 'alpha', actor });
    await reaches('stopped');
    expect(isIdle(await current())).toBe(true);
    expect(audited('server.crash')).toHaveLength(0);
  });

  it('starts a game again at most three times in a row', async () => {
    await register({ arguments: ['-e', ASKS], expectedRestartExitCodes: [8] });
    await reconcileAll({ ...deps, retryMs: 50 }, ['alpha']);
    await start(deps);
    await reaches('failed');
    expect(await record()).toMatchObject({ detail: 'the server asked to be restarted too many times in a row' });
    expect(fake.launches(UNIT)).toBe(4);
    expect(audited()).toHaveLength(4);
    expect(audited('server.crash')).toHaveLength(0);
  });

  it('starts a game again that asked for it before it was ready', async () => {
    await register({ arguments: ['-e', ASKS_EARLY, join(gate, 'open')], expectedRestartExitCodes: [8] });
    await reconcileAll({ ...deps, retryMs: 50 }, ['alpha']);
    await start(deps);
    await reaches('running');
    expect(existsSync(join(gate, 'open'))).toBe(true);
    expect(fake.launches(UNIT)).toBe(2);
    expect(await record()).toMatchObject({ expectedRestarts: 1 });
  });

  it('writes the crash line of an end a request finds before the monitor does', async () => {
    await register({ arguments: ['-e', ENDS, join(gate, 'open')] });
    // No monitor in this supervisor: the request is the first to see the end.
    await start(deps);
    await reaches('running');
    open();
    await vi.waitFor(async () => { expect((await fake.show(UNIT))?.activeState).not.toBe('active'); }, { timeout: 5000 });
    expect(audited('server.crash')).toHaveLength(0);
    // The replacement is left running, so that it adds no second line.
    rmSync(join(gate, 'open'));
    await start(deps);
    expect(audited('server.crash')).toMatchObject([{ details: { exitCode: 3 } }]);
  });

  it('looks at a server again at once when its state changes, although it had backed off', async () => {
    await register();
    const { directories, definitionHash } = await current();
    const { pid, startTicks, executable } = goneGame();
    const game = { pid, startTicks, executable };
    const run: RunRecord = {
      unit: UNIT,
      runId: RUN,
      startId: '44444444-4444-4444-8444-444444444444',
      bootId: await readBootId(),
      holder: game,
      game,
      workingDirectory: directories.working,
      definitionHash,
      startedAt: '2026-12-30T12:00:00.000Z',
      supervisorUid: 0,
    };
    await store.setProcessState('alpha', REGISTRATION, { lifecycle: 'running', desired: 'running', run });
    // systemd cannot be asked, so the record stays unsettled and is looked at ever less often.
    const show = vi.fn(() => Promise.resolve(undefined));
    await reconcileAll({ ...deps, systemctl: { ...scripted(script({ shown: undefined })), show }, retryMs: 500 }, ['alpha']);
    await vi.waitFor(() => { expect(show.mock.calls.length).toBeGreaterThanOrEqual(3); }, { timeout: 5000 });
    const looks = show.mock.calls.length;
    await store.setProcessState('alpha', REGISTRATION, { lifecycle: 'failed', desired: 'running', run, detail: 'x' });
    // The next look was two seconds away.
    await vi.waitFor(() => { expect(show.mock.calls.length).toBeGreaterThan(looks); }, { timeout: 1200 });
  });

  it('writes the crash line of a start still on record that a request replaces', async () => {
    await register();
    const op = {
      kind: 'start' as const,
      attemptId: '55555555-5555-4555-8555-555555555555',
      startId: '44444444-4444-4444-8444-444444444444',
      actor,
      requestedAt: '2026-12-30T12:00:00.000Z',
      deadline: '2026-12-30T12:01:00.000Z',
      phase: 'requested',
      prevDesired: 'stopped' as const,
      applyUpdate: false,
    };
    const ended = { exit: { code: 3, at: '2026-12-30T12:00:01.000Z' } } as unknown as HolderRecord;
    auditUnseenExit(deps, { ...(await current()), lifecycle: 'starting', desired: 'running', op }, ended);
    expect(audited('server.crash')).toMatchObject([{ details: { exitCode: 3 } }]);
  });

  it('lets the operator start a server again whose start was given up on', async () => {
    const op = {
      kind: 'start' as const,
      attemptId: '55555555-5555-4555-8555-555555555555',
      startId: '44444444-4444-4444-8444-444444444444',
      actor,
      requestedAt: '2026-12-30T12:00:00.000Z',
      requestedMonotonicUs: '5',
      deadline: '2020-01-01T00:00:00.000Z',
      phase: 'requested',
      prevDesired: 'stopped' as const,
      applyUpdate: false,
    };
    await store.setProcessState('alpha', REGISTRATION, { lifecycle: 'starting', desired: 'running', op });
    const shown = script({ shown: unit({ lastStartedMonotonicUs: '0' }) });
    const given = depsOf({ systemctl: scripted(shown), watchMs: 0 });
    await start(given);
    expect(shown.starts).toBe(1);
    expect((await current()).op?.attemptId).not.toBe(op.attemptId);
  });

  it('does not watch a record that cannot be read as anything, and goes on', async () => {
    const path = join(dir, 'state/servers/alpha.json');
    await store.setProcessState('alpha', REGISTRATION, { lifecycle: 'unknown', desired: 'stopped' });
    const text = readFileSync(path, 'utf8');
    writeFileSync(path, '{');
    await reconcileAll({ ...deps, retryMs: 20 }, ['alpha']);
    await new Promise((resolve) => setTimeout(resolve, 200));
    writeFileSync(path, text);
    await reaches('stopped');
  });

  it('does not take an exit of another invocation for a request to restart', async () => {
    await register({ expectedRestartExitCodes: [8] });
    const run = { startId: '44444444-4444-4444-8444-444444444444', runId: 'a'.repeat(32) };
    const bound = { ...(await current()), run } as unknown as StateRecord;
    const ended = (runId?: string) => ({ ...(runId === undefined ? {} : { runId }), exit: { code: 8, at: '2026-12-30T12:00:01.000Z' } }) as unknown as HolderRecord;
    expect(restartOwed(bound, ended(run.runId))).toBe(true);
    expect(restartOwed(bound, ended())).toBe(true);
    expect(restartOwed(bound, ended('b'.repeat(32)))).toBe(false);
  });

  it('judges a deadline given anew, though the old one was missed and its line written', async () => {
    await register();
    const op = {
      kind: 'stop' as const,
      attemptId: '66666666-6666-4666-8666-666666666666',
      actor,
      requestedAt: '2026-12-30T12:00:00.000Z',
      deadline: '2020-01-01T00:00:00.000Z',
      phase: 'requested' as const,
      prevDesired: 'running' as const,
    };
    const stopping = { ...(await current()), lifecycle: 'stopping', desired: 'stopped', op } as unknown as StateRecord;
    const evidence = { unit: unit({ activeState: 'active' }), processes: true, holder: 'absent' as const };
    expect(auditTimeout(deps, stopping, evidence)).toBe(true);
    const renewed = { ...stopping, op: { ...op, deadline: new Date(Date.now() + 60_000).toISOString() } } as unknown as StateRecord;
    expect(auditTimeout(deps, renewed, evidence)).toBe(false);
  });
});
