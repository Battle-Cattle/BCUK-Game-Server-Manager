import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import type * as Fs from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isValidResponse, SERVER_STATES, type Registration } from '@gsm/contract';
import { definitionHash, type Policy, type StateRecord } from '@gsm/contract/launch';
import { Secret, type Logger } from '@gsm/contract/runtime';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAuditSink } from '../src/ipc/audit.ts';
import { startIpcServer, type IpcServer } from '../src/ipc/server.ts';
import { activeHold, holdHandlers } from '../src/inactivity/hold.ts';
import { jobHandlers } from '../src/jobs/handlers.ts';
import { createToolRegistry } from '../src/jobs/registry.ts';
import { registrationHandlers } from '../src/registration/handlers.ts';
import { createKeyedLock } from '../src/registration/lock.ts';
import { createChangeLedger } from '../src/registration/changes.ts';
import { createOwedStore } from '../src/store/owed.ts';
import { changesSecretFile } from '../src/registration/secrets.ts';
import { createDefinitionStore } from '../src/store/definitions.ts';
import { createSecretStore } from '../src/store/secrets.ts';

/** Fails one kind of file system call on paths containing a fragment, while set. */
const fault = vi.hoisted(() => ({
  unlink: '',
  rename: '',
  /** Fails the directory sync after a file under `servers/` was renamed into place. */
  serversSync: false,
  /** Fails the next open of a path containing this, once. */
  openOnce: '',
  /** After a file under `servers/` is renamed or unlinked, fails the next read of a record. */
  unreadableAfterChange: false,
  /** Run before a launch file is renamed into place. */
  beforeLaunchRename: undefined as (() => Promise<unknown>) | undefined,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof Fs>();
  const check = (fragment: string, path: unknown): void => {
    if (fragment !== '' && String(path).includes(fragment)) throw Object.assign(new Error('injected'), { code: 'EIO' });
  };
  return {
    ...real,
    open: async (...args: Parameters<typeof real.open>) => {
      if (fault.serversSync && String(args[0]).endsWith('/servers')) throw Object.assign(new Error('injected'), { code: 'EIO' });
      if (fault.openOnce !== '' && String(args[0]).includes(fault.openOnce)) {
        fault.openOnce = '';
        throw Object.assign(new Error('injected'), { code: 'EIO' });
      }
      return await real.open(...args);
    },
    unlink: async (path: string) => {
      check(fault.unlink, path);
      await real.unlink(path);
      if (fault.unreadableAfterChange && path.endsWith('/servers/alpha.json')) fault.openOnce = 'alpha.json';
    },
    rename: async (from: string, to: string) => {
      check(fault.rename, to);
      if (to.includes('/launch/')) await fault.beforeLaunchRename?.();
      await real.rename(from, to);
      if (fault.unreadableAfterChange && to.endsWith('/servers/alpha.json')) fault.openOnce = 'alpha.json';
    },
  };
});

const SECRET = 'correct-horse-battery-staple-secret';
const actor = { userId: 'u1', role: 'admin', requestId: 'req-1' };
const registrationId = '11111111-1111-4111-8111-111111111111';
let policy: Policy = {
  runtimes: { java: '/usr/bin/java' },
  environment: ['GREETING'],
  caps: { memoryMb: 100, tasks: 10, stopTimeoutMs: 1000, startupTimeoutMs: 900_000, logFileBytes: 10_485_760, logFiles: 5, probeRequestTimeoutMs: 200, probeMaxAgeMs: 300, probeCacheAllowanceMs: 40, holdMs: 600_000 },
};
const template: Omit<Registration, 'directories'> = {
  definition: {
    executable: 'java',
    arguments: ['-jar', 'ARGUMENT-VALUE.jar'],
    workingDirectory: 'alpha',
    environment: { GREETING: 'ENVIRONMENT-VALUE' },
    limits: {},
    ports: [],
    readiness: { kind: 'log-line', pattern: 'ready', anchored: false, timeoutMs: 60_000 },
    stop: { kind: 'none' },
    expectedRestartExitCodes: [],
    preStart: { kind: 'none' },
    probe: { kind: 'none' },
  },
  consoleFilter: { refuseInput: [], redactOutput: [] },
};
let registration: Registration;
let other: Registration;
/**
 * @returns The permitted install root of the test.
 */
const root = (): string => join(dir, 'games');
const rootsOf = (name: string): Registration['directories'] => ({ install: join(root(), name), data: join(root(), name) });
/**
 * Makes a server's directory, with the working directory the definition names inside it.
 * @param name - The directory's name under the install root.
 */
function makeInstall(name: string): void {
  mkdirSync(join(root(), name, 'alpha'), { recursive: true });
}

let dir: string;
let ipc: IpcServer;
const log = { error: vi.fn(), info: vi.fn(), warn: vi.fn(), fatal: vi.fn(), debug: vi.fn() };
/**
 * The object itself is only functions, which do not serialise.
 * @returns Everything passed to the logger.
 */
const logged = (): unknown[] => Object.values(log).map((method) => method.mock.calls);
/** The mock as the logger the code takes; asserted once, where no parameter type is there to accept the mock itself. */
const logger = log as unknown as Logger;
const toolsDir = (): string => join(dir, 'tools');
/**
 * Admits a tool to the registry, as the manager would.
 * @param name - The tool.
 * @param bytes - Its content.
 * @param pinned - The content whose digest is pinned.
 */
function admit(name: string, bytes = 'TOOL', pinned = bytes): void {
  writeFileSync(join(toolsDir(), name), bytes, { mode: 0o755 });
  writeFileSync(join(toolsDir(), `${name}.json`), JSON.stringify({ sha256: createHash('sha256').update(pinned).digest('hex') }), { mode: 0o644 });
}
const stateFile = (): string => join(dir, 'servers', 'alpha.json');
const launchFile = (): string => join(dir, 'launch', 'alpha.json');
const setState = (lifecycle: string): void => {
  const record = JSON.parse(readFileSync(stateFile(), 'utf8')) as Record<string, unknown>;
  record['lifecycle'] = lifecycle;
  writeFileSync(stateFile(), JSON.stringify(record));
};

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
  call('registerDefinition', { serverId: 'alpha', registrationId, actor, registration: value, ...extra });
const remove = (): ReturnType<typeof call> => call('removeDefinition', { serverId: 'alpha', registrationId, actor });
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
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'gsm-reg-')));
  makeInstall('a');
  registration = { ...template, directories: rootsOf('a') };
  other = { ...registration, definition: { ...registration.definition, arguments: ['-jar', 'other.jar'] } };
  vi.clearAllMocks();
  const auditDir = join(dir, 'audit');
  const audit = createAuditSink(auditDir, logger);
  policy = { ...policy, tools: { directory: toolsDir(), ownerUid: Number.parseInt(String(process.getuid?.() ?? 0), 10) } };
  const store = createDefinitionStore(dir, policy);
  const serverLock = createKeyedLock();
  mkdirSync(toolsDir(), { mode: 0o755 });
  const tools = createToolRegistry(policy.tools);
  ipc = await startIpcServer({
    socketPath: join(dir, 's.sock'),
    socketGroup: String(process.getgid?.() ?? 0),
    stateDir: dir,
    auditDir,
    audit,
    serverCount: () => store.count(),
    secret: new Secret(SECRET),
    log: logger,
    handlers: {
      ...registrationHandlers({ store, secrets: createSecretStore(dir), policy, installRoot: root(), tools, audit, changes: createChangeLedger({ audit, owed: createOwedStore(dir), store, secrets: createSecretStore(dir), log: logger }), log: logger, serverLock }),
      ...holdHandlers({ store, maxMs: policy.caps.holdMs, audit, log: logger, serverLock }),
      ...jobHandlers({ store, tools, audit, log: logger, serverLock }),
    },
  });
});
afterEach(async () => {
  fault.unlink = '';
  fault.rename = '';
  fault.serversSync = false;
  fault.openOnce = '';
  fault.unreadableAfterChange = false;
  fault.beforeLaunchRename = undefined;
  await ipc.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('registerDefinition and removeDefinition', () => {
  it('refuses to remove or replace a running server for another registration, and starts a stopped one afresh', async () => {
    const next = '22222222-2222-4222-8222-222222222222';
    expect(await register()).toMatchObject({ status: 200 });
    // A delayed removal that names an earlier registration.
    expect(await call('removeDefinition', { serverId: 'alpha', registrationId: next, actor })).toMatchObject(refusal(409, 'conflict'));
    setState('running');
    expect(await register(registration, { registrationId: next })).toMatchObject(refusal(409, 'conflict'));
    setState('failed');
    expect(await register(registration, { registrationId: next })).toMatchObject({ status: 200 });
    expect(JSON.parse(readFileSync(stateFile(), 'utf8'))).toMatchObject({ registrationId: next, lifecycle: 'stopped' });
  });

  it('registers and removes, writing one audit line each with the hash and no definition value', async () => {
    const hash = definitionHash(registration);
    const registered = await register();
    expect(registered).toEqual({ status: 200, json: { serverId: 'alpha', definitionHash: hash } });
    expect(isValidResponse('registerDefinition', registered.json)).toBe(true);
    expect((await call('health', {})).json).toMatchObject({ servers: 1 });
    expect(await remove()).toEqual({ status: 200, json: { accepted: true } });
    expect((await call('health', {})).json).toMatchObject({ servers: 0 });
    expect(existsSync(stateFile()) || existsSync(launchFile())).toBe(false);
    const line = { source: 'supervisor', serverId: 'alpha', requestId: 'req-1', outcome: 'success', actor: { type: 'user', id: 'u1' }, details: { definitionHash: hash, role: 'admin' } };
    expect(changes()).toMatchObject([{ ...line, type: 'server.register' }, { ...line, type: 'server.remove' }]);
    expect(JSON.stringify(changes())).not.toMatch(/VALUE/);
  });

  it('accepts an identical definition in every state, restoring the launch file, and audits it again', async () => {
    await register();
    let lines = 1;
    for (const state of SERVER_STATES) {
      lines += 1;
      setState(state);
      rmSync(launchFile());
      expect(await register()).toMatchObject({ status: 200 });
      expect(existsSync(launchFile())).toBe(true);
      expect(readFileSync(stateFile(), 'utf8')).toContain(`"lifecycle":"${state}"`);
    }
    expect(changes()).toHaveLength(lines);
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

  it('refuses to change or remove a server with an operation in flight, whatever its state', async () => {
    await register();
    const record = JSON.parse(readFileSync(stateFile(), 'utf8')) as Record<string, unknown>;
    const op = { kind: 'start', attemptId: registrationId, startId: registrationId, actor, requestedAt: '2026-12-27T10:00:00.000Z', phase: 'requested', prevDesired: 'stopped', applyUpdate: false };
    writeFileSync(stateFile(), JSON.stringify({ ...record, lifecycle: 'failed', op }));
    expect(await register(other)).toMatchObject(refusal(409, 'conflict'));
    expect(await remove()).toMatchObject(refusal(409, 'conflict'));
  });

  it.each(['stopped', 'failed'])('changes and removes a server that is %s', async (state) => {
    await register();
    setState(state);
    expect(await register(other)).toMatchObject({ status: 200, json: { definitionHash: definitionHash(other) } });
    expect(await remove()).toMatchObject({ status: 200 });
  });

  it('refuses a secret no probe names, an invalid definition and an unknown server, saving and recording nothing', async () => {
    const unnamed = await register(registration, { secrets: { probe: 'hunter2' } });
    expect(unnamed).toMatchObject({ json: { error: { code: 'refused' } } });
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

  it('records a failed repeat only when it repaired the files', async () => {
    await register();
    fault.rename = join('servers', 'alpha.json');
    expect(await register()).toMatchObject(refusal(500, 'internal'));
    expect(changes()).toHaveLength(1);
    rmSync(launchFile());
    expect(await register()).toMatchObject(refusal(500, 'internal'));
    expect(changes()).toMatchObject([{ outcome: 'success' }, { type: 'server.register', outcome: 'failure' }]);
  });

  it('writes and records nothing when the files cannot be read before the save', async () => {
    await register();
    fault.openOnce = join('launch', 'alpha.json');
    fault.rename = join('servers', 'alpha.json');
    const files = (): string[] => [readFileSync(stateFile(), 'utf8'), readFileSync(launchFile(), 'utf8')];
    const before = files();
    expect(await register(other)).toMatchObject(refusal(500, 'internal'));
    expect(files()).toEqual(before);
    expect(changes()).toHaveLength(1);
  });

  it('records a change that took effect although nothing can be read afterwards', async () => {
    await register();
    fault.serversSync = true;
    fault.unreadableAfterChange = true;
    expect(await register(other)).toMatchObject(refusal(500, 'internal'));
    fault.openOnce = '';
    // Nothing is changed over a change that cannot be made durable.
    expect(await remove()).toMatchObject(refusal(500, 'internal'));
    expect(changes().slice(1)).toMatchObject([{ type: 'server.register', outcome: 'failure' }]);
    fault.serversSync = false;
    fault.unreadableAfterChange = false;
    fault.openOnce = '';
    expect((await remove()).status).toBe(200);
    expect(changes().slice(1)).toMatchObject([{ type: 'server.register', outcome: 'failure' }, { type: 'server.remove', outcome: 'success' }]);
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

  it('holds a remove back while a register of the same server is writing', async () => {
    await register();
    const gate = Promise.withResolvers<undefined>();
    const reached = Promise.withResolvers<undefined>();
    fault.beforeLaunchRename = () => {
      reached.resolve(undefined);
      return gate.promise;
    };
    const registering = register(other);
    await reached.promise;
    const removing = remove();
    // Long enough for an unserialised remove to have deleted the state file.
    await new Promise((resolve) => { setTimeout(resolve, 100); });
    expect(existsSync(stateFile())).toBe(true);
    gate.resolve(undefined);
    expect([(await registering).status, (await removing).status]).toEqual([200, 200]);
    expect(existsSync(stateFile()) || existsSync(launchFile())).toBe(false);
  });

  it('records a change that was committed although the save then failed, once', async () => {
    await register();
    fault.serversSync = true;
    expect(await register(other)).toMatchObject(refusal(500, 'internal'));
    // The same definition again changes nothing, so a second failure adds no line.
    expect(await register(other)).toMatchObject(refusal(500, 'internal'));
    expect(changes()).toMatchObject([{ outcome: 'success' }, { type: 'server.register', outcome: 'failure', details: { definitionHash: definitionHash(other) } }]);
    expect(changes()).toHaveLength(2);
    expect(log.error).toHaveBeenCalledWith({ operation: 'registerDefinition', serverId: 'alpha', errno: 'EIO' }, expect.any(String));
  });

  it('logs and audits a failure whose caller has already hung up', async () => {
    const gate = Promise.withResolvers<undefined>();
    const reached = Promise.withResolvers<undefined>();
    fault.beforeLaunchRename = () => {
      reached.resolve(undefined);
      return gate.promise;
    };
    const headers = { 'content-type': 'application/json', 'x-gsm-protocol': '1.0', authorization: `Bearer ${SECRET}` };
    const sent = request({ socketPath: join(dir, 's.sock'), path: '/v1/registerDefinition', method: 'POST', headers });
    sent.on('error', () => undefined);
    sent.end(JSON.stringify({ serverId: 'alpha', registrationId, actor, registration }));
    await reached.promise;
    sent.destroy();
    await new Promise((resolve) => { setTimeout(resolve, 50); });
    fault.rename = join('servers', 'alpha.json');
    gate.resolve(undefined);
    await vi.waitFor(() => { expect(log.error).toHaveBeenCalledWith({ operation: 'registerDefinition', serverId: 'alpha', errno: 'EIO' }, expect.any(String)); });
  });

  it('leaves out a role the audit schema cannot carry', async () => {
    await call('registerDefinition', { serverId: 'alpha', registrationId, actor: { ...actor, role: 'Not A Role' }, registration });
    // Credential-shaped: recording it would get the whole line refused.
    await call('registerDefinition', { serverId: 'alpha', registrationId, actor: { ...actor, role: 'xoxb-1234567890' }, registration });
    expect(changes()).toHaveLength(2);
    expect(changes()[1]?.['details']).not.toHaveProperty('role');
    expect(changes()[0]?.['details']).not.toHaveProperty('role');
  });

  it('reports degraded health when the server records cannot be listed', async () => {
    writeFileSync(join(dir, 'servers'), 'not a directory');
    expect((await call('health', {})).json).toMatchObject({ status: 'degraded', stateDir: 'unavailable', spool: 'ok', servers: 0 });
  });
});

describe('registered directories (#123)', () => {
  const at = (directories: Registration['directories']): Registration => ({ ...registration, directories });
  const registerAs = (serverId: string, value: Registration): ReturnType<typeof call> => call('registerDefinition', { serverId, registrationId, actor, registration: value });
  const recorded = (): Record<string, { path: string; inode: string }> =>
    (JSON.parse(readFileSync(stateFile(), 'utf8')) as { directories: Record<string, { path: string; inode: string }> }).directories;

  it('records the path, device and inode of each directory', async () => {
    expect(await register()).toMatchObject({ status: 200 });
    const stats = statSync(join(root(), 'a'), { bigint: true });
    expect(recorded()['install']).toEqual({ path: join(root(), 'a'), device: String(stats.dev), inode: String(stats.ino) });
    expect(recorded()['working']).toMatchObject({ path: join(root(), 'a', 'alpha') });
  });

  it('refuses a registration without the roots', async () => {
    expect(await call('registerDefinition', { serverId: 'alpha', registrationId, actor, registration: template })).toMatchObject(refusal(400, 'bad-request'));
  });

  it('refuses a directory that is missing, a file, a link, reached through a link or outside the install root', async () => {
    makeInstall('b');
    symlinkSync(join(root(), 'b'), join(root(), 'link'));
    symlinkSync(root(), join(dir, 'alias'));
    writeFileSync(join(root(), 'file'), '');
    mkdirSync(join(dir, 'outside', 'alpha'), { recursive: true });
    const inside = join(root(), 'b');
    for (const path of [join(root(), 'none'), join(root(), 'file'), join(root(), 'link'), join(dir, 'alias', 'b'), join(dir, 'outside'), root()]) {
      expect(await register(at({ install: path, data: inside }))).toMatchObject(refusal(403, 'refused'));
      expect(await register(at({ install: inside, data: path }))).toMatchObject(refusal(403, 'refused'));
    }
    expect(existsSync(stateFile())).toBe(false);
  });

  it('refuses a working directory that is a link out of the install root, and everything when the root is missing', async () => {
    rmSync(join(root(), 'a', 'alpha'), { recursive: true });
    mkdirSync(join(dir, 'outside'));
    symlinkSync(join(dir, 'outside'), join(root(), 'a', 'alpha'));
    expect(await register()).toMatchObject(refusal(403, 'refused'));
    rmSync(root(), { recursive: true });
    expect(await register()).toMatchObject(refusal(403, 'refused'));
  });

  it('refuses a directory equal to, inside or around one of another server', async () => {
    makeInstall('a/nested');
    makeInstall('b');
    await register(at(rootsOf('a/nested')));
    expect(await registerAs('beta', at(rootsOf('a/nested')))).toMatchObject(refusal(409, 'conflict'));
    expect(await registerAs('beta', at(rootsOf('a')))).toMatchObject(refusal(409, 'conflict'));
    expect(await registerAs('beta', at({ install: join(root(), 'b'), data: join(root(), 'a', 'nested', 'alpha') }))).toMatchObject(refusal(409, 'conflict'));
    expect(await registerAs('beta', at(rootsOf('b')))).toMatchObject({ status: 200 });
    expect(changes()).toHaveLength(2);
  });

  it('refuses a directory that the recorded path of another server now leads to', async () => {
    makeInstall('b');
    await register();
    renameSync(join(root(), 'a'), join(root(), 'moved'));
    symlinkSync(join(root(), 'b'), join(root(), 'a'));
    expect(await registerAs('beta', at(rootsOf('b')))).toMatchObject(refusal(409, 'conflict'));
  });

  it('refuses the directory of another server, or one inside it, after it was renamed', async () => {
    mkdirSync(join(root(), 'a', 'world'));
    await register();
    renameSync(join(root(), 'a'), join(root(), 'moved'));
    expect(await registerAs('beta', at(rootsOf('moved')))).toMatchObject(refusal(409, 'conflict'));
    const inside = join(root(), 'moved', 'world');
    mkdirSync(join(inside, 'alpha'));
    expect(await registerAs('beta', at({ install: inside, data: inside }))).toMatchObject(refusal(409, 'conflict'));
  });

  it('claims nothing while the directory of another server is not where it was recorded', async () => {
    await register();
    makeInstall('b');
    renameSync(join(root(), 'a'), join(root(), 'b', 'child'));
    expect(await registerAs('beta', at(rootsOf('b')))).toMatchObject(refusal(409, 'conflict'));
    expect(log.error).toHaveBeenCalledWith({ serverId: 'beta', moved: ['alpha'] }, expect.any(String));
    expect(await remove()).toMatchObject({ status: 200 });
    expect(await registerAs('beta', at(rootsOf('b')))).toMatchObject({ status: 200 });
  });

  it('refuses a name that may not be UTF-8', async () => {
    makeInstall('a\uFFFD');
    expect(await register(at(rootsOf('a\uFFFD')))).toMatchObject(refusal(403, 'refused'));
  });

  it('lets one of two concurrent registrations claim a directory', async () => {
    const answers = await Promise.all([registerAs('alpha', registration), registerAs('beta', registration)]);
    expect(answers.map((answer) => answer.status).sort((a, b) => a - b)).toEqual([200, 409]);
  });

  it('claims nothing while the record of another server cannot be read', async () => {
    mkdirSync(join(dir, 'servers'));
    writeFileSync(join(dir, 'servers', 'beta.json'), 'not json');
    expect(await register()).toMatchObject(refusal(409, 'conflict'));
    expect(log.error).toHaveBeenCalledWith({ serverId: 'alpha', unreadable: ['beta'] }, expect.any(String));
  });

  it('repairs a registration that claims nothing new while the record of another server cannot be read', async () => {
    await register();
    writeFileSync(join(dir, 'servers', 'beta.json'), 'not json');
    rmSync(launchFile());
    expect(await register()).toMatchObject({ status: 200 });
    expect(existsSync(launchFile())).toBe(true);
  });

  it('treats the same paths naming other directories as a change', async () => {
    await register();
    const before = recorded()['install']?.inode;
    renameSync(join(root(), 'a'), join(root(), 'old'));
    makeInstall('a');
    setState('running');
    expect(await register()).toMatchObject(refusal(409, 'conflict'));
    expect(recorded()['install']?.inode).toBe(before);
    setState('stopped');
    fault.serversSync = true;
    expect(await register()).toMatchObject(refusal(500, 'internal'));
    expect(recorded()['install']?.inode).not.toBe(before);
    expect(changes()).toMatchObject([{ outcome: 'success' }, { type: 'server.register', outcome: 'failure' }]);
  });
});

describe('secrets', () => {
  const PLANTED = 'planted-secret-value';
  const secretFile = (): string => join(dir, 'secrets', 'alpha');
  const probed = (secretId?: string): Registration => ({
    ...registration,
    definition: {
      ...registration.definition,
      ports: [{ name: 'query', protocol: 'tcp', purpose: 'query', exposure: 'loopback', default: 25_575 }],
      probe: { kind: 'http-json', port: 'query', request: '/players', extractor: 'number-field', requestTimeoutMs: 100, maxAgeMs: 200, cacheAllowanceMs: 0, ...(secretId === undefined ? {} : { secretId }) },
    },
  });
  const send = (value: string, secretId = 'probe'): ReturnType<typeof call> => register(probed(secretId), { secrets: { [secretId]: value } });
  const kept = (): unknown => JSON.parse(readFileSync(secretFile(), 'utf8'));
  const secretLines = (): Record<string, unknown>[] => changes().filter((line) => String(line['type']).startsWith('server.secret_'));
  /**
   * @returns Every file under the state directory but the secrets, as one text.
   */
  const elsewhere = (): string =>
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && !entry.parentPath.endsWith('secrets'))
      .map((entry) => readFileSync(join(entry.parentPath, entry.name), 'utf8'))
      .join('');

  it('keeps a secret in a file only the supervisor reads, and nowhere else', async () => {
    const answer = await send(PLANTED);
    expect(answer).toMatchObject({ status: 200, json: { definitionHash: definitionHash(probed('probe')) } });
    expect(kept()).toEqual({ probe: PLANTED });
    expect(statSync(secretFile()).mode & 0o777).toBe(0o600);
    expect(statSync(secretFile()).uid).toBe(process.getuid?.());
    expect(statSync(join(dir, 'secrets')).mode & 0o777).toBe(0o700);
    expect(secretLines()).toMatchObject([{ type: 'server.secret_set', serverId: 'alpha', requestId: 'req-1', details: { size: PLANTED.length, role: 'admin' } }]);
    expect(JSON.stringify([answer, logged(), elsewhere()])).not.toContain(PLANTED);
  });

  it('keeps the stored secret when a registration sends none, and records only a change', async () => {
    await send(PLANTED);
    expect(await register(probed('probe'))).toMatchObject({ status: 200 });
    expect(await send(PLANTED)).toMatchObject({ status: 200 });
    expect(kept()).toEqual({ probe: PLANTED });
    expect(secretLines()).toHaveLength(1);
  });

  it('takes writing what the file already holds as no change to it', () => {
    const file = new Map([['probe', new Secret(PLANTED)]]);
    const same = { file, stored: new Map(), next: new Map([['probe', new Secret(PLANTED)]]) };
    expect(changesSecretFile(same)).toBe(false);
    expect(changesSecretFile({ ...same, next: new Map([['probe', new Secret('replacement')]]) })).toBe(true);
  });

  it('takes another secret only from a stopped or failed server', async () => {
    await send(PLANTED);
    setState('running');
    expect(await send('replacement')).toMatchObject(refusal(409, 'conflict'));
    expect(kept()).toEqual({ probe: PLANTED });
    expect(await send(PLANTED)).toMatchObject({ status: 200 });
    setState('failed');
    expect(await send('replacement')).toMatchObject({ status: 200 });
    expect(kept()).toEqual({ probe: 'replacement' });
    expect(secretLines()).toMatchObject([{ type: 'server.secret_set' }, { type: 'server.secret_set', details: { size: 'replacement'.length } }]);
  });

  it('removes a secret the probe no longer names', async () => {
    await send(PLANTED);
    expect(await register(probed('other'), { secrets: { other: 'second' } })).toMatchObject({ status: 200 });
    expect(kept()).toEqual({ other: 'second' });
    expect(await register(probed())).toMatchObject({ status: 200 });
    expect(existsSync(secretFile())).toBe(false);
    expect(secretLines().map((line) => [line['type'], (line['details'] as { size: number }).size])).toEqual([
      ['server.secret_set', PLANTED.length],
      ['server.secret_set', 6],
      ['server.secret_removed', PLANTED.length],
      ['server.secret_removed', 6],
    ]);
  });

  describe('when another registration replaces a server', () => {
    const next = { registrationId: '22222222-2222-4222-8222-222222222222' };

    it.each<[string, () => ReturnType<typeof call>]>([
      ['with a secret under another name', () => register(probed('other'), { ...next, secrets: { other: 'second' } })],
      ['with a probe that needs none', () => register(probed(), next)],
      ['naming the same secret without a value', () => register(probed('probe'), next)],
    ])('gives the old one its secret back when the save fails, %s', async (_, replace) => {
      await send(PLANTED);
      fault.rename = join('launch', 'alpha.json');
      expect(await replace()).toMatchObject(refusal(500, 'internal'));
      fault.rename = '';
      expect(kept()).toEqual({ probe: PLANTED });
      expect(JSON.parse(readFileSync(stateFile(), 'utf8'))).toMatchObject({ registrationId });
    });

    it('keeps the old secret until the new registration is committed, then drops it', async () => {
      await send(PLANTED);
      let during: unknown;
      fault.beforeLaunchRename = () => {
        during = kept();
        return Promise.resolve();
      };
      expect(await register(probed('other'), { ...next, secrets: { other: 'second' } })).toMatchObject({ status: 200 });
      fault.beforeLaunchRename = undefined;
      expect(during).toEqual({ probe: PLANTED, other: 'second' });
      expect(kept()).toEqual({ other: 'second' });
    });

    it('never lets the new one take the old secret', async () => {
      await send(PLANTED);
      expect(await register(probed('probe'), next)).toMatchObject({ status: 200 });
      expect(existsSync(secretFile())).toBe(false);
    });
  });

  it('removes the secret with the server', async () => {
    await send(PLANTED);
    expect(await remove()).toMatchObject({ status: 200 });
    expect(existsSync(secretFile())).toBe(false);
    expect(secretLines().at(-1)).toMatchObject({ type: 'server.secret_removed', details: { size: PLANTED.length } });
  });

  it('clears the secret an interrupted removal left, when the removal is repeated', async () => {
    await send(PLANTED);
    fault.unlink = join('secrets', 'alpha');
    expect(await remove()).toMatchObject(refusal(500, 'internal'));
    expect(existsSync(secretFile())).toBe(true);
    expect(changes().at(-1)).toMatchObject({ type: 'server.remove', outcome: 'failure' });
    fault.unlink = '';
    expect(await remove()).toMatchObject(refusal(404, 'unknown-server'));
    expect(existsSync(secretFile())).toBe(false);
    expect(secretLines().at(-1)).toMatchObject({ type: 'server.secret_removed' });
  });

  it('never gives a new registration the secret an earlier one left behind', async () => {
    await send(PLANTED);
    fault.unlink = join('secrets', 'alpha');
    await remove();
    fault.unlink = '';
    expect(await register(probed('probe'))).toMatchObject({ status: 200 });
    expect(existsSync(secretFile())).toBe(false);
  });

  it('leaves the stored secret as it is when the save is refused', async () => {
    await send(PLANTED);
    writeFileSync(launchFile(), JSON.stringify({ schemaVersion: 2 }));
    expect(await send('replacement')).toMatchObject(refusal(409, 'conflict'));
    expect(kept()).toEqual({ probe: PLANTED });
    expect(secretLines()).toHaveLength(1);
  });

  it('does not keep a leftover secret when the new registration fails after committing', async () => {
    await send(PLANTED);
    fault.unlink = join('secrets', 'alpha');
    await remove();
    fault.unlink = '';
    fault.serversSync = true;
    expect(await register(probed('probe'))).toMatchObject(refusal(500, 'internal'));
    fault.serversSync = false;
    expect(await register(probed('probe'))).toMatchObject({ status: 200 });
    expect(existsSync(secretFile())).toBe(false);
  });

  it('puts the previous secret back when the new definition is not committed', async () => {
    await send(PLANTED);
    fault.rename = join('launch', 'alpha');
    expect(await register(probed('other'), { secrets: { other: 'replacement' } })).toMatchObject(refusal(500, 'internal'));
    expect(kept()).toEqual({ probe: PLANTED });
    expect(await send('replacement')).toMatchObject(refusal(500, 'internal'));
    expect(kept()).toEqual({ probe: PLANTED });
    expect(changes().filter((line) => line['type'] === 'server.register').map((line) => line['outcome'])).toEqual(['success', 'failure', 'failure']);
  });

  it('removes the secret of a first registration that is not committed', async () => {
    fault.rename = join('launch', 'alpha');
    expect(await send(PLANTED)).toMatchObject(refusal(500, 'internal'));
    expect(existsSync(secretFile())).toBe(false);
  });

  it('logs a secret that cannot be put back', async () => {
    await send(PLANTED);
    // The launch file fails, and the secret cannot be written back.
    fault.beforeLaunchRename = () => {
      fault.rename = join('secrets', 'alpha');
      return Promise.reject(Object.assign(new Error('injected'), { code: 'EIO' }));
    };
    expect(await send('replacement')).toMatchObject(refusal(500, 'internal'));
    expect(kept()).toEqual({ probe: 'replacement' });
    expect(log.error).toHaveBeenCalledWith(expect.objectContaining({ serverId: 'alpha' }), 'the previous secrets could not be restored');
    expect(JSON.stringify(log.error.mock.calls)).not.toContain(PLANTED);
  });

  it('records a failure when a secret the new definition drops cannot be removed, and never takes it up again', async () => {
    await send(PLANTED);
    fault.unlink = join('secrets', 'alpha');
    expect(await register(probed())).toMatchObject(refusal(500, 'internal'));
    expect(changes().at(-1)).toMatchObject({ type: 'server.register', outcome: 'failure' });
    fault.unlink = '';
    expect(await register(probed('probe'))).toMatchObject({ status: 200 });
    expect(existsSync(secretFile())).toBe(false);
  });

  it('writes an unchanged secret again, without recording it again', async () => {
    await send(PLANTED);
    fault.rename = join('secrets', 'alpha');
    expect(await send(PLANTED)).toMatchObject(refusal(500, 'internal'));
    fault.rename = '';
    expect(await send(PLANTED)).toMatchObject({ status: 200 });
    expect(secretLines()).toHaveLength(1);
  });

  it('keeps the old secret beside the new one until the new definition is committed', async () => {
    await send(PLANTED);
    let during: unknown;
    fault.beforeLaunchRename = () => {
      during = kept();
      return Promise.resolve();
    };
    expect(await register(probed('other'), { secrets: { other: 'replacement' } })).toMatchObject({ status: 200 });
    expect(during).toEqual({ probe: PLANTED, other: 'replacement' });
    expect(kept()).toEqual({ other: 'replacement' });
  });

  it('removes a left-over secret before committing a definition that names it, and records the removal', async () => {
    await send(PLANTED);
    fault.unlink = join('secrets', 'alpha');
    expect(await register(probed())).toMatchObject(refusal(500, 'internal'));
    fault.unlink = '';
    let during: boolean | undefined;
    fault.beforeLaunchRename = () => {
      during = existsSync(secretFile());
      return Promise.resolve();
    };
    expect(await register(probed('probe'))).toMatchObject({ status: 200 });
    expect(during).toBe(false);
    expect(secretLines().at(-1)).toMatchObject({ type: 'server.secret_removed' });
  });

  it('records a failure when only a left-over secret was removed before the save failed', async () => {
    await send(PLANTED);
    fault.unlink = join('secrets', 'alpha');
    expect(await register(probed())).toMatchObject(refusal(500, 'internal'));
    fault.unlink = '';
    const before = changes().length;
    fault.rename = join('launch', 'alpha');
    expect(await register(probed())).toMatchObject(refusal(500, 'internal'));
    expect(existsSync(secretFile())).toBe(false);
    expect(changes().slice(before).filter((line) => line['type'] === 'server.register')).toMatchObject([{ outcome: 'failure' }]);
  });

  it('leaves no partial file when the write fails, and saves no definition', async () => {
    fault.rename = join('secrets', 'alpha');
    expect(await send(PLANTED)).toMatchObject(refusal(500, 'internal'));
    expect(readdirSync(join(dir, 'secrets'))).toEqual([]);
    expect(existsSync(stateFile()) || existsSync(launchFile())).toBe(false);
    expect(changes()).toEqual([]);
    expect(JSON.stringify(logged())).not.toContain(PLANTED);
  });

  it.each(['{"probe":"planted-secret-value"', '{"probe":1}', '["x"]', 'null'])('replaces a file that cannot be used: %s', async (text) => {
    await send(PLANTED);
    writeFileSync(secretFile(), text);
    expect(await send(PLANTED)).toMatchObject({ status: 200 });
    expect(kept()).toEqual({ probe: PLANTED });
    expect(JSON.stringify(logged())).not.toContain(PLANTED);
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

describe('inactivity.hold', () => {
  const START = Date.parse('2026-01-01T00:00:00.000Z');
  const MINUTE = 60_000;
  const at = (ms: number): string => new Date(START + ms).toISOString();
  const hold = (ttlMs: number, reason = 'backup', serverId = 'alpha'): ReturnType<typeof call> =>
    call('inactivity.hold', { serverId, registrationId, actor, reason, ttlMs });
  const held = (ms: number): object => ({ status: 200, json: { holdUntil: at(ms) } });
  const storedHold = (): unknown => (JSON.parse(readFileSync(stateFile(), 'utf8')) as Record<string, unknown>)['holdUntil'];
  const holdLines = (): Record<string, unknown>[] => changes().filter((line) => line['type'] === 'server.hold_set');

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: START });
    await register();
  });
  afterEach(() => { vi.useRealTimers(); });

  it('refuses a renewal meant for the registration this one replaced', async () => {
    const next = '22222222-2222-4222-8222-222222222222';
    expect(await register(registration)).toMatchObject({ status: 200 });
    expect(await hold(60_000)).toMatchObject({ status: 200 });
    expect(await register(registration, { registrationId: next })).toMatchObject({ status: 200 });
    expect(await hold(60_000)).toMatchObject(refusal(409, 'conflict'));
    expect(storedHold()).toBeUndefined();
    expect(holdLines()).toHaveLength(1);
  });

  it('stores the hold, answers when it ends and audits each call', async () => {
    const answer = await hold(MINUTE);
    expect(answer).toEqual(held(MINUTE));
    expect(isValidResponse('inactivity.hold', answer.json)).toBe(true);
    expect(storedHold()).toBe(at(MINUTE));
    expect(holdLines()).toMatchObject([
      { serverId: 'alpha', requestId: 'req-1', outcome: 'success', actor: { id: 'u1' }, details: { reason: 'backup', ttlMs: MINUTE, role: 'admin' } },
    ]);
  });

  /**
   * Sends a hold to a handler whose policy caps one call at five seconds.
   * @param ttlMs - What the call asks for.
   * @returns The handler's answer.
   */
  const holdCapped = async (ttlMs: number): Promise<unknown> => {
    const audit = createAuditSink(join(dir, 'audit'), logger);
    const store = createDefinitionStore(dir, policy);
    const handlers = holdHandlers({ store, maxMs: 5000, audit, log: logger, serverLock: createKeyedLock() });
    return await handlers['inactivity.hold']?.({ serverId: 'alpha', registrationId, actor, reason: 'save', ttlMs });
  };

  it('caps each call, not the total, at the policy cap', async () => {
    expect(await holdCapped(MINUTE)).toEqual({ holdUntil: at(5000) });
    vi.setSystemTime(START + 4000);
    expect(await holdCapped(MINUTE)).toEqual({ holdUntil: at(9000) });
    expect(holdLines()).toMatchObject([{ details: { ttlMs: 5000 } }, { details: { ttlMs: 5000 } }]);
  });

  it('keeps a longer hold granted before the policy cap was lowered', async () => {
    await hold(10 * MINUTE);
    expect(await holdCapped(1000)).toEqual({ holdUntil: at(10 * MINUTE) });
  });

  it('is renewed, and an expired one does not count', async () => {
    await hold(MINUTE);
    vi.setSystemTime(START + 50_000);
    expect(await hold(MINUTE)).toEqual(held(50_000 + MINUTE));
    vi.setSystemTime(START + 10 * MINUTE);
    expect(await hold(1000, 'save')).toEqual(held(10 * MINUTE + 1000));
  });

  it('is brought back within the cap by a call after the clock moved back', async () => {
    await hold(MINUTE);
    vi.setSystemTime(START - 60 * MINUTE);
    expect(await hold(1000, 'save')).toEqual(held(-50 * MINUTE));
  });

  it('is never shortened by a shorter one', async () => {
    await hold(10 * MINUTE);
    expect(await hold(1000, 'save')).toEqual(held(10 * MINUTE));
    expect(storedHold()).toBe(at(10 * MINUTE));
  });

  it('survives a registration change and a restart', async () => {
    await hold(MINUTE);
    expect(await register(other)).toMatchObject({ status: 200 });
    expect(storedHold()).toBe(at(MINUTE));
    const store = createDefinitionStore(dir, policy);
    expect(await store.read('alpha')).toMatchObject({ holdUntil: at(MINUTE) });
    expect(await store.loadForStart('alpha')).toMatchObject({ ok: true });
  });

  it('refuses an unknown server and a corrupt record', async () => {
    expect(await hold(MINUTE, 'backup', 'beta')).toMatchObject(refusal(404, 'unknown-server'));
    writeFileSync(stateFile(), 'not json');
    expect(await hold(MINUTE)).toMatchObject(refusal(409, 'conflict'));
    expect(holdLines()).toEqual([]);
  });

  it('records nothing when the hold cannot be written', async () => {
    fault.rename = '/servers/';
    expect(await hold(MINUTE)).toMatchObject({ status: 500 });
    expect(storedHold()).toBeUndefined();
    expect(holdLines()).toEqual([]);
  });

  it('records a failure when the hold is written but the call fails', async () => {
    fault.serversSync = true;
    expect(await hold(MINUTE)).toMatchObject({ status: 500 });
    expect(storedHold()).toBe(at(MINUTE));
    expect(holdLines()).toMatchObject([{ outcome: 'failure' }]);
  });
});

describe('activeHold', () => {
  const now = Date.parse('2026-01-01T00:00:00.000Z');
  const ends = (holdUntil?: string): number | undefined => activeHold({ holdUntil } as StateRecord, now);

  it.each([
    ['no hold', undefined, undefined],
    ['one that has expired', '2026-01-01T00:00:00.000Z', undefined],
    ['one still running', '2026-01-01T00:00:00.500Z', now + 500],
    ['one a clock moved back left far ahead', '2026-01-02T00:00:00.000Z', now + 600_000],
  ])('reads %s', (_, holdUntil, expected) => {
    expect(ends(holdUntil)).toBe(expected);
  });
});

describe('jobs (#154)', () => {
  const job = {
    name: 'download',
    toolId: 'downloader',
    arguments: ['--download'],
    options: [{ name: 'force', arguments: ['--force'] }],
    workingDirectory: 'alpha',
    environment: {},
    limits: {},
    timeoutMs: 1000,
    consoleCommands: [],
    redactOutput: [],
  };
  const withJobs = (change: object = {}): Registration => ({ ...registration, jobs: [{ ...job, ...change }] });
  const run = (extra: object = {}): ReturnType<typeof call> => call('runJob', { serverId: 'alpha', actor, job: 'download', ...extra });
  const requests = (): Record<string, unknown>[] => changes().filter((line) => line['type'] === 'server.job_requested');

  it('stores valid jobs, then records a valid request and answers not-implemented', async () => {
    admit('downloader');
    expect(await register(withJobs())).toMatchObject({ status: 200 });
    expect(await run({ options: ['force'] })).toMatchObject(refusal(501, 'not-implemented'));
    expect(requests()).toEqual([expect.objectContaining({ serverId: 'alpha', outcome: 'failure', details: { job: 'download', toolId: 'downloader', role: 'admin' } })]);
  });

  it('records a tool name that looks like a long token', async () => {
    admit('downloadhytaleserverfiles');
    await register(withJobs({ toolId: 'downloadhytaleserverfiles' }));
    await run();
    expect(requests()).toMatchObject([{ details: { toolId: 'downloadhytaleserverfiles' } }]);
  });

  it('tells a missing registry from a missing tool', async () => {
    const owner = process.getuid?.() ?? 0;
    expect(await createToolRegistry({ directory: join(dir, 'absent'), ownerUid: owner }).verify('downloader')).toEqual({ ok: false, problem: 'no-registry' });
    expect(await createToolRegistry({ directory: toolsDir(), ownerUid: owner }).verify('downloader')).toEqual({ ok: false, problem: 'unknown' });
  });

  it.each(['starting', 'running'])('refuses a job for a server that is %s', async (state) => {
    admit('downloader');
    await register(withJobs());
    setState(state);
    expect(await run()).toMatchObject(refusal(409, 'conflict'));
    expect(requests()).toHaveLength(0);
  });

  it('refuses a job for an unregistered server', async () => {
    expect(await run()).toMatchObject(refusal(404, 'unknown-server'));
  });

  it.each([
    ['an unregistered tool', { toolId: 'other' }],
    ['an environment name not allowed', { environment: { PATH: '/tmp' } }],
    ['a limit above its cap', { limits: { memoryMb: 101 } }],
    ['too many arguments with every option', { arguments: Array.from({ length: 256 }, () => 'a') }],
  ])('refuses a registration with %s, storing nothing', async (_name, change) => {
    admit('downloader');
    expect(await register(withJobs(change))).toMatchObject(refusal(403, 'refused'));
    expect(existsSync(stateFile())).toBe(false);
  });

  it('refuses an unknown job, an unknown option and anything else in the request', async () => {
    admit('downloader');
    await register(withJobs());
    expect(await run({ job: 'bootstrap' })).toMatchObject(refusal(403, 'refused'));
    expect(await run({ options: ['force', 'delete'] })).toMatchObject(refusal(403, 'refused'));
    expect(await run({ options: ['--force; rm -rf /'] })).toMatchObject(refusal(400, 'bad-request'));
    expect(await run({ arguments: ['-c'] })).toMatchObject(refusal(400, 'bad-request'));
    expect(requests()).toEqual([]);
  });

  it('refuses a stored job the policy no longer allows', async () => {
    admit('downloader');
    // Only the job sets a variable, so only the job's check can refuse it.
    const definition = { ...registration.definition, environment: {} };
    await register({ ...withJobs({ environment: { GREETING: 'x' } }), definition });
    expect(await createDefinitionStore(dir, policy).loadForStart('alpha')).toMatchObject({ ok: true });
    for (const strict of [{ ...policy, environment: [] }, { ...policy, tools: undefined }]) {
      expect(await createDefinitionStore(dir, strict).loadForStart('alpha')).toMatchObject({ ok: false });
    }
  });

  it.each([
    ['swapped', (): void => { writeFileSync(join(toolsDir(), 'downloader'), 'OTHER'); }],
    ['removed', (): void => { rmSync(join(toolsDir(), 'downloader')); }],
    ['writable by others', (): void => { chmodSync(join(toolsDir(), 'downloader'), 0o757); }],
    ['a link', (): void => {
      renameSync(join(toolsDir(), 'downloader'), join(toolsDir(), 'real'));
      symlinkSync(join(toolsDir(), 'real'), join(toolsDir(), 'downloader'));
    }],
    ['without its digest', (): void => { writeFileSync(join(toolsDir(), 'downloader.json'), '{}'); }],
    ['with a record that is not JSON', (): void => { writeFileSync(join(toolsDir(), 'downloader.json'), 'x'); }],
    ['in a directory others can write', (): void => { chmodSync(toolsDir(), 0o777); }],
  ])('refuses to run a tool that is %s', async (_name, tamper) => {
    admit('downloader');
    await register(withJobs());
    tamper();
    expect(await run()).toMatchObject(refusal(403, 'refused'));
    expect(requests()).toEqual([]);
  });

  it('keeps a removal behind a registration that is still checking its tool', async () => {
    let release = (): void => undefined;
    const checking = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started = (): void => undefined;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const store = createDefinitionStore(dir, policy);
    const tools = {
      verify: () => {
        started();
        return checking.then(() => ({ ok: true as const, path: 'unused' }));
      },
    };
    const audit = createAuditSink(join(dir, 'audit'), logger);
    const serverLock = createKeyedLock();
    const handlers = registrationHandlers({ store, secrets: createSecretStore(dir), policy, installRoot: root(), tools, audit, changes: createChangeLedger({ audit, owed: createOwedStore(dir), store, secrets: createSecretStore(dir), log: logger }), log: logger, serverLock });
    const registered = handlers.registerDefinition?.({ serverId: 'alpha', registrationId, actor, registration: withJobs() });
    // The removal is sent while the tool check is still running.
    await running;
    const removed = handlers.removeDefinition?.({ serverId: 'alpha', registrationId, actor: { ...actor, requestId: 'req-2' } });
    release();
    await Promise.all([registered, removed]);
    expect(await store.read('alpha')).toBeUndefined();
  });

  it('knows no tool without a registry, under another owner or by a path', async () => {
    admit('downloader');
    const owner = Number.parseInt(String(process.getuid?.() ?? 0), 10);
    expect(await createToolRegistry(undefined).verify('downloader')).toEqual({ ok: false, problem: 'no-registry' });
    expect(await createToolRegistry({ directory: toolsDir(), ownerUid: owner + 1 }).verify('downloader')).toEqual({ ok: false, problem: 'untrusted' });
    const tools = createToolRegistry({ directory: toolsDir(), ownerUid: owner });
    expect(await tools.verify('../tools/downloader')).toEqual({ ok: false, problem: 'unknown' });
    expect(await tools.verify('downloader')).toEqual({ ok: true, path: join(toolsDir(), 'downloader') });
  });
});
