import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadSupervisorConfig } from '../src/config.ts';
import { run } from '../src/main.ts';

describe('supervisor startup', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'gsm-sup-'));
    writeFileSync(join(dir, 'supervisor-secret'), 'bearer\n');
    vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it('loads defaults and the credential', () => {
    const config = loadSupervisorConfig({ CREDENTIALS_DIRECTORY: dir });
    expect(config.stateDir).toBe('/var/lib/gsm-supervisor');
    expect(config.socketPath).toBe('/run/gsm/supervisor.sock');
    expect(config.socketGroup).toBe('gsm-ipc');
    expect(config.policyPath).toBe('/etc/gsm/policy.json');
    expect(config.ipcSecret.reveal()).toBe('bearer');
  });

  it('refuses a secret the bearer header cannot carry, at startup and naming only the credential', async () => {
    writeFileSync(join(dir, 'supervisor-secret'), 'two words\n');
    const env = { CREDENTIALS_DIRECTORY: dir };
    expect(() => loadSupervisorConfig(env)).toThrow(/supervisor-secret/);
    expect(() => loadSupervisorConfig(env)).not.toThrow(/two words/);
    expect(await run(env, new AbortController().signal)).toBe(78);
  });

  it('rejects a socket path over the Unix limit', () => {
    const env = { CREDENTIALS_DIRECTORY: dir, GSM_SOCKET_PATH: `/run/${'x'.repeat(100)}.sock` };
    expect(() => loadSupervisorConfig(env)).toThrow(/GSM_SOCKET_PATH/);
  });

  it('serves until stopped, then exits 0; invalid configuration is 78; a bad socket path is 69', async () => {
    const uid = process.getuid?.() ?? 0;
    writeFileSync(join(dir, 'policy.json'), '{}', { mode: 0o600 });
    const env = {
      GSM_POLICY_PATH: join(dir, 'policy.json'),
      CREDENTIALS_DIRECTORY: dir,
      GSM_STATE_DIR: dir,
      GSM_SOCKET_PATH: join(dir, 's.sock'),
      GSM_SOCKET_GROUP: String(process.getgid?.() ?? 0),
    };
    const stop = new AbortController();
    const running = run(env, stop.signal, uid);
    await vi.waitFor(() => { expect(existsSync(env.GSM_SOCKET_PATH)).toBe(true); });
    /**
     * Sends one operation to the running supervisor.
     * @param operation - The operation name.
     * @param body - The request body.
     * @returns The status and the answer.
     */
    const send = (operation: string, body: object): Promise<{ status: number | undefined; json: unknown }> =>
      new Promise((resolve, reject) => {
        const headers = { 'content-type': 'application/json', 'x-gsm-protocol': '1.0', authorization: 'Bearer bearer' };
        const sent = request({ socketPath: env.GSM_SOCKET_PATH, path: `/v1/${operation}`, method: 'POST', headers }, (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => { resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) }); });
        });
        sent.on('error', reject);
        sent.end(JSON.stringify(body));
      });
    // The registration handlers are wired: an unregistered server is unknown rather than not implemented.
    expect((await send('removeDefinition', { serverId: 'alpha', registrationId: '11111111-1111-4111-8111-111111111111', actor: { userId: 'u1', role: 'admin', requestId: 'req-1' } })).status).toBe(404);
    // So are the streams: the console refuses an unknown server, and the events follow the store.
    expect((await send('streamConsole', { serverId: 'alpha' })).status).toBe(404);
    expect((await send('streamEvents', { serverId: 'alpha' })).status).toBe(404);
    mkdirSync(join(dir, 'servers'), { recursive: true });
    writeFileSync(join(dir, 'servers', 'gamma.json'), '{}');
    const first = await new Promise<string>((resolve) => {
      const headers = { 'content-type': 'application/json', 'x-gsm-protocol': '1.0', authorization: 'Bearer bearer' };
      const sent = request({ socketPath: env.GSM_SOCKET_PATH, path: '/v1/streamEvents', method: 'POST', headers }, (res) => {
        let text = '';
        res.on('data', (chunk: Buffer) => {
          text += chunk.toString('utf8');
          if (!text.includes('\n')) return;
          resolve(text);
          sent.destroy();
        });
      });
      sent.on('error', () => undefined);
      sent.end('{}');
    });
    expect(JSON.parse(first.split('\n')[0] ?? '')).toMatchObject({ serverId: 'gamma', state: 'unknown' });
    // Asked for by name, a record that cannot be read is streamed too, not refused.
    const named = await new Promise<number | undefined>((resolve) => {
      const headers = { 'content-type': 'application/json', 'x-gsm-protocol': '1.0', authorization: 'Bearer bearer' };
      const sent = request({ socketPath: env.GSM_SOCKET_PATH, path: '/v1/streamEvents', method: 'POST', headers }, (res) => {
        resolve(res.statusCode);
        sent.destroy();
      });
      sent.on('error', () => undefined);
      sent.end(JSON.stringify({ serverId: 'gamma' }));
    });
    expect(named).toBe(200);
    rmSync(join(dir, 'servers', 'gamma.json'));
    // And `health` counts the store's records.
    mkdirSync(join(dir, 'servers'), { recursive: true });
    writeFileSync(join(dir, 'servers', 'beta.json'), '{}');
    expect((await send('health', {})).json).toMatchObject({ servers: 1 });
    stop.abort();
    expect(await running).toBe(0);
    // Records that cannot be listed do not keep the socket down.
    rmSync(join(dir, 'servers'), { recursive: true });
    writeFileSync(join(dir, 'servers'), '');
    const again = new AbortController();
    const unlisted = run(env, again.signal, uid);
    await vi.waitFor(() => { expect(existsSync(env.GSM_SOCKET_PATH)).toBe(true); });
    again.abort();
    expect(await unlisted).toBe(0);
    rmSync(join(dir, 'servers'));
    expect(await run({ ...env, GSM_LOG_LEVEL: 'loud' }, stop.signal)).toBe(78);
    expect(await run({}, stop.signal)).toBe(78);
    writeFileSync(env.GSM_SOCKET_PATH, 'not a socket');
    expect(await run(env, stop.signal, uid)).toBe(69);
    expect(await run({ ...env, GSM_POLICY_PATH: join(dir, 'none.json') }, stop.signal, uid)).toBe(78);
    expect(await run(env, stop.signal, uid === 1 ? 2 : 1)).toBe(78);
  });
});
