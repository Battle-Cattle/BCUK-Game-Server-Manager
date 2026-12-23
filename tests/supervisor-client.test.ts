import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Secret } from '@gsm/contract/runtime';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSupervisorClient, type SupervisorClient } from '../apps/api/src/supervisor/client.ts';
import { startIpcServer, type IpcOptions, type IpcServer } from '../apps/supervisor/src/ipc/server.ts';

const SECRET = 'correct-horse-battery-staple-secret';
const actor = { userId: 'u1', role: 'admin', requestId: 'req-1' };
const onServer = { serverId: 'alpha', actor };
const gid = process.getgid?.() ?? 0;
const log = { error: vi.fn(), info: vi.fn(), warn: vi.fn(), fatal: vi.fn(), debug: vi.fn() };

let dir: string;
let ipc: IpcServer | undefined;

const supervisor = async (extra: Partial<IpcOptions> = {}): Promise<void> => {
  ipc = await startIpcServer({ socketPath: join(dir, 's.sock'), socketGroup: String(gid), stateDir: dir, auditDir: join(dir, 'audit'), secret: new Secret(SECRET), log: log as never, ...extra });
};
const stop = async (): Promise<void> => {
  await ipc?.close();
  ipc = undefined;
};
const client = (secret = SECRET, timeoutMs = 5000): SupervisorClient =>
  createSupervisorClient({ socketPath: join(dir, 's.sock'), secret: new Secret(secret), log: log as never, timeoutMs, retryDelayMs: 1 });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'gsm-real-'));
});
afterEach(async () => {
  await stop();
  rmSync(dir, { recursive: true, force: true });
});

describe('supervisor client against the supervisor interface', () => {
  it('makes a health round trip', async () => {
    await supervisor();
    expect(await client().health()).toMatchObject({ connection: 'connected', report: { status: 'ok', protocol: { major: 1, minor: 0 } } });
  });

  it('is refused with a wrong secret', async () => {
    await supervisor();
    expect(await client('not-the-secret').call('start', onServer)).toEqual({ ok: false, problem: 'refused', code: 'unauthorized' });
  });

  it('times out when the supervisor does not answer in time', async () => {
    await supervisor({ handlers: { getState: () => new Promise(() => {}) } });
    expect(await client(SECRET, 100).call('getState', { serverId: 'alpha' })).toEqual({ ok: false, problem: 'timeout' });
  });

  it('reconnects after the supervisor restarts', async () => {
    await supervisor();
    const api = client();
    await api.health();
    await stop();
    expect(await api.health()).toEqual({ connection: 'reconnecting', failure: { problem: 'unreachable' } });
    await supervisor();
    expect(await api.health()).toMatchObject({ connection: 'connected' });
  });

  it('shows every operation without a handler as unavailable', async () => {
    await supervisor();
    const api = client();
    expect(await api.call('gracefulStop', onServer)).toEqual({ ok: false, problem: 'unavailable' });
    expect(await api.call('getState', { serverId: 'alpha' })).toEqual({ ok: false, problem: 'unavailable' });
    expect(api.offers('gracefulStop')).toBe(false);
    expect(api.offers('health')).toBe(true);
  });
});
