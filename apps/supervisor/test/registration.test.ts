import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type * as Fs from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isValidResponse, SERVER_STATES, type Registration } from '@gsm/contract';
import { definitionHash, type Policy } from '@gsm/contract/launch';
import { Secret } from '@gsm/contract/runtime';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAuditSink } from '../src/ipc/audit.ts';
import { startIpcServer, type IpcServer } from '../src/ipc/server.ts';
import { registrationHandlers } from '../src/registration/handlers.ts';
import { createKeyedLock } from '../src/registration/lock.ts';
import { createDefinitionStore } from '../src/store/definitions.ts';

/** Fails one kind of file system call on paths containing a fragment, while set. */
const fault = vi.hoisted(() => ({ unlink: '', rename: '' }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof Fs>();
  const check = (fragment: string, path: unknown): void => {
    if (fragment !== '' && String(path).includes(fragment)) throw Object.assign(new Error('injected'), { code: 'EIO' });
  };
  return {
    ...real,
    unlink: async (path: string) => {
      check(fault.unlink, path);
      return real.unlink(path);
    },
    rename: async (from: string, to: string) => {
      check(fault.rename, to);
      return real.rename(from, to);
    },
  };
});

const SECRET = 'correct-horse-battery-staple-secret';
const actor = { userId: 'u1', role: 'admin', requestId: 'req-1' };
const policy: Policy = {
  runtimes: { java: '/usr/bin/java' },
  environment: ['GREETING'],
  caps: { memoryMb: 100, tasks: 10, cpuWeight: 50, stopTimeoutMs: 1000, probeRequestTimeoutMs: 200, probeMaxAgeMs: 300, probeCacheAllowanceMs: 40 },
};
const registration: Registration = {
  definition: {
    executable: 'java',
    arguments: ['-jar', 'ARGUMENT-VALUE.jar'],
    workingDirectory: 'alpha',
    environment: { GREETING: 'ENVIRONMENT-VALUE' },
    limits: {},
    ports: [],
    readiness: { kind: 'log-line', pattern: 'ready', anchored: false },
    stop: { kind: 'none' },
    expectedRestartExitCodes: [],
    preStart: { kind: 'none' },
    probe: { kind: 'none' },
  },
  consoleFilter: { refuseInput: [], redactOutput: [] },
};
const other: Registration = { ...registration, definition: { ...registration.definition, arguments: ['-jar', 'other.jar'] } };

let dir: string;
let ipc: IpcServer;
const log = { error: vi.fn(), info: vi.fn(), warn: vi.fn(), fatal: vi.fn(), debug: vi.fn() };
const stateFile = (): string => join(dir, 'servers', 'alpha.json');
const launchFile = (): string => join(dir, 'launch', 'alpha.json');
const setState = (lifecycle: string): void => { writeFileSync(stateFile(), JSON.stringify({ ...(JSON.parse(readFileSync(stateFile(), 'utf8')) as object), lifecycle })); };

/**
 * Sends one operation over the socket.
 * @param operation - The operation name.
 * @param body - The request body.
 * @returns The status and parsed answer.
 */
async function call(operation: string, body: object): Promise<{ status: number; json: unknown }> {
  return new Promise((resolve, reject) => {
    const headers = { 'content-type': 'application/json', 'x-gsm-protocol': '1.0', authorization: `Bearer ${SECRET}` };
    const req = request({ socketPath: join(dir, 's.sock'), path: `/v1/${operation}`, method: 'POST', headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => { resolve({ status: res.statusCode ?? 0, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) }); });
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

const register = (value: Registration = registration, extra: object = {}): ReturnType<typeof call> =>
  call('registerDefinition', { serverId: 'alpha', actor, registration: value, ...extra });
const remove = (): ReturnType<typeof call> => call('removeDefinition', { serverId: 'alpha', actor });
const refusal = (status: number, code: string): object => ({ status, json: { error: { code } } });

/**
 * @returns The audit lines of registration changes, in order.
 */
function changes(): Record<string, unknown>[] {
  const audit = join(dir, 'audit');
  if (!existsSync(audit)) return [];
  return readdirSync(audit)
    .flatMap((file) => readFileSync(join(audit, file), 'utf8').split('\n').filter(Boolean))
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((line) => line['type'] !== 'supervisor.request_refused');
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'gsm-reg-'));
  vi.clearAllMocks();
  const auditDir = join(dir, 'audit');
  const audit = createAuditSink(auditDir, log as never);
  const store = createDefinitionStore(dir, policy);
  ipc = await startIpcServer({
    socketPath: join(dir, 's.sock'),
    socketGroup: String(process.getgid?.() ?? 0),
    stateDir: dir,
    auditDir,
    audit,
    serverCount: () => store.count(),
    secret: new Secret(SECRET),
    log: log as never,
    handlers: registrationHandlers({ store, policy, audit, log: log as never }),
  });
});
afterEach(async () => {
  fault.unlink = '';
  fault.rename = '';
  await ipc.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('registerDefinition and removeDefinition', () => {
  it('registers and removes, writing one audit line each with the hash and no definition value', async () => {
    const hash = definitionHash(registration);
    const registered = await register();
    expect(registered).toEqual({ status: 200, json: { serverId: 'alpha', definitionHash: hash } });
    expect(isValidResponse('registerDefinition', registered.json)).toBe(true);
    expect((await call('health', {})).json).toMatchObject({ servers: 1 });
    expect(await remove()).toEqual({ status: 200, json: { accepted: true } });
    expect((await call('health', {})).json).toMatchObject({ servers: 0 });
    expect(existsSync(stateFile()) || existsSync(launchFile())).toBe(false);
    const line = { source: 'supervisor', serverId: 'alpha', requestId: 'req-1', outcome: 'success', actor: { type: 'user', id: 'u1' }, details: { definitionHash: hash } };
    expect(changes()).toMatchObject([{ ...line, type: 'server.register' }, { ...line, type: 'server.remove' }]);
    expect(JSON.stringify(changes())).not.toMatch(/VALUE/);
  });

  it('accepts an identical definition in every state, restoring the launch file, and audits it again', async () => {
    await register();
    for (const state of SERVER_STATES) {
      setState(state);
      rmSync(launchFile());
      expect(await register()).toMatchObject({ status: 200 });
      expect(existsSync(launchFile())).toBe(true);
      expect(readFileSync(stateFile(), 'utf8')).toContain(`"lifecycle":"${state}"`);
    }
    expect(changes()).toHaveLength(SERVER_STATES.length + 1);
  });

  it.each(['unknown', 'starting', 'running', 'stopping', 'stale'])('refuses to change or remove a server that is %s', async (state) => {
    await register();
    setState(state);
    const before = readFileSync(stateFile(), 'utf8');
    expect(await register(other)).toMatchObject(refusal(409, 'conflict'));
    expect(await remove()).toMatchObject(refusal(409, 'conflict'));
    expect(readFileSync(stateFile(), 'utf8')).toBe(before);
    expect(changes()).toHaveLength(1);
  });

  it.each(['stopped', 'failed'])('changes and removes a server that is %s', async (state) => {
    await register();
    setState(state);
    expect(await register(other)).toMatchObject({ status: 200, json: { definitionHash: definitionHash(other) } });
    expect(await remove()).toMatchObject({ status: 200 });
  });

  it('refuses secrets, an invalid definition and an unknown server, saving and recording nothing', async () => {
    expect(await register(registration, { secrets: { probe: 'hunter2' } })).toMatchObject(refusal(501, 'not-implemented'));
    expect(await register({ ...registration, definition: { ...registration.definition, executable: 'bash' } })).toMatchObject(refusal(403, 'refused'));
    expect(await remove()).toMatchObject(refusal(404, 'unknown-server'));
    expect(existsSync(stateFile()) || existsSync(launchFile())).toBe(false);
    expect(changes()).toEqual([]);
  });

  it('accepts a probe that names a secret', async () => {
    const probed: Registration = {
      ...registration,
      definition: {
        ...registration.definition,
        ports: [{ name: 'query', protocol: 'tcp', purpose: 'query', exposure: 'loopback', default: 25_575 }],
        probe: { kind: 'http-json', port: 'query', request: '/players', extractor: 'number-field', requestTimeoutMs: 100, maxAgeMs: 200, cacheAllowanceMs: 0, secretId: 'probe' },
      },
    };
    expect(await register(probed)).toMatchObject({ status: 200 });
  });

  it('answers conflict for a corrupt record and leaves it as it is', async () => {
    mkdirSync(join(dir, 'servers'));
    writeFileSync(stateFile(), 'not json');
    expect(await register()).toMatchObject(refusal(409, 'conflict'));
    expect(await remove()).toMatchObject(refusal(409, 'conflict'));
    expect(readFileSync(stateFile(), 'utf8')).toBe('not json');
    expect(log.error).toHaveBeenCalledWith({ serverId: 'alpha', problem: 'corrupt' }, expect.any(String));
  });

  it('still succeeds when the audit line cannot be written, and health says so', async () => {
    writeFileSync(join(dir, 'audit'), 'not a directory');
    expect(await register()).toMatchObject({ status: 200 });
    expect(existsSync(stateFile())).toBe(true);
    expect((await call('health', {})).json).toMatchObject({ status: 'degraded', spool: 'unavailable' });
    expect(log.error).toHaveBeenCalledWith({ type: 'server.register', serverId: 'alpha' }, expect.any(String));
  });

  it('completes a registration on the repeat after a failed write', async () => {
    await register();
    fault.rename = join('servers', 'alpha.json');
    expect(await register(other)).toMatchObject(refusal(500, 'internal'));
    fault.rename = '';
    expect(await register(other)).toMatchObject({ status: 200 });
    const hash = definitionHash(other);
    expect([readFileSync(stateFile(), 'utf8'), readFileSync(launchFile(), 'utf8')].every((text) => text.includes(hash))).toBe(true);
    expect(changes()).toHaveLength(2);
  });

  it('records a removal that failed after unregistering, and the repeat clears what is left', async () => {
    await register();
    fault.unlink = join('launch', 'alpha.json');
    expect(await remove()).toMatchObject(refusal(500, 'internal'));
    fault.unlink = '';
    expect(await remove()).toMatchObject(refusal(404, 'unknown-server'));
    expect(existsSync(launchFile())).toBe(false);
    expect(changes()).toMatchObject([{ type: 'server.register' }, { type: 'server.remove', outcome: 'failure' }]);
  });

  it('records nothing for a removal that unregistered nothing', async () => {
    await register();
    fault.unlink = join('servers', 'alpha.json');
    expect(await remove()).toMatchObject(refusal(500, 'internal'));
    expect(changes()).toHaveLength(1);
  });

  it('does not interleave a register and a remove of one server', async () => {
    await register();
    const results = await Promise.all([register(other), remove(), register()]);
    expect(results.map((result) => result.status)).toEqual([200, 200, 200]);
    expect(changes().map((line) => line['type'])).toHaveLength(4);
    expect(existsSync(stateFile())).toBe(existsSync(launchFile()));
  });
});

describe('the keyed lock', () => {
  it('runs tasks of one key in order, other keys at once, and survives a failed task', async () => {
    const lock = createKeyedLock();
    const order: string[] = [];
    const gate = Promise.withResolvers<undefined>();
    const first = lock('a', async () => {
      await gate.promise;
      order.push('first');
      throw new Error('failed task');
    });
    const second = lock('a', () => Promise.resolve(order.push('second')));
    await lock('b', () => Promise.resolve(order.push('other key')));
    gate.resolve(undefined);
    await expect(first).rejects.toThrow('failed task');
    await second;
    expect(order).toEqual(['other key', 'first', 'second']);
  });
});
