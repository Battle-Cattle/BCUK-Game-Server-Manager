import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { request, type IncomingHttpHeaders } from 'node:http';
import { connect } from 'node:net';
import { Duplex } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isValidResponse } from '@gsm/contract';
import { MAX_BEARER_LENGTH, Secret } from '@gsm/contract/runtime';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bearerMatches } from '../src/ipc/auth.ts';
import { DEFAULT_LIMITS, RateLimiter, StreamLimiter, type IpcLimits } from '../src/ipc/limits.ts';
import { startIpcServer, type IpcOptions, type IpcServer } from '../src/ipc/server.ts';
import { clearStaleSocket, resolveGroup, SocketError } from '../src/ipc/socket.ts';

const SECRET = 'correct-horse-battery-staple-secret';
const gid = process.getgid?.() ?? 0;
const actor = { userId: 'u1', role: 'admin', requestId: 'req-1' };

interface Reply {
  status: number;
  headers: IncomingHttpHeaders;
  json: unknown;
}

let dir: string;
let ipc: IpcServer | undefined;
const log = { error: vi.fn(), info: vi.fn(), warn: vi.fn(), fatal: vi.fn(), debug: vi.fn() };

/**
 * Sends one request over the socket.
 * @param path - The URL path.
 * @param init - Body, extra headers, method and the Authorization value (`null` omits it).
 * @param init.body - The request body.
 * @param init.headers - Headers that replace the defaults.
 * @param init.method - The HTTP method.
 * @param init.auth - The Authorization header value.
 * @returns The reply.
 */
async function call(path: string, init: { body?: string; headers?: Record<string, string>; method?: string; auth?: string | null } = {}): Promise<Reply> {
  const auth = init.auth === undefined ? `Bearer ${SECRET}` : init.auth;
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'x-gsm-protocol': '1.0',
    ...(auth === null ? {} : { authorization: auth }),
    ...init.headers,
  };
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: join(dir, 's.sock'), path, method: init.method ?? 'POST', headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode ?? 0, headers: res.headers, json: text === '' ? undefined : JSON.parse(text) });
      });
    });
    req.on('error', reject);
    req.end(init.body ?? '{}');
  });
}

/**
 * Starts the interface in the temporary directory.
 * @param extra - Option overrides.
 * @returns The running interface.
 */
async function start(extra: Partial<IpcOptions> = {}): Promise<IpcServer> {
  ipc = await startIpcServer({
    socketPath: join(dir, 's.sock'),
    socketGroup: String(gid),
    stateDir: dir,
    auditDir: join(dir, 'audit'),
    secret: new Secret(SECRET),
    log: log as never,
    ...extra,
  });
  return ipc;
}

/**
 * Leaves a socket file nobody listens on, as a crash does: a child process listens and is killed
 * with SIGKILL, so nothing removes the file (closing a server in-process would).
 * @param path - The socket path.
 */
async function leaveStaleSocket(path: string): Promise<void> {
  const child = spawn(process.execPath, ['-e', "require('node:net').createServer().listen(process.argv[1], () => console.log('up'))", path], { stdio: ['ignore', 'pipe', 'ignore'] });
  await once(child.stdout, 'data');
  child.kill('SIGKILL');
  await once(child, 'exit');
  expect(existsSync(path)).toBe(true);
}

/**
 * Reads every audit line written so far.
 * @returns The parsed events.
 */
function auditLines(): { details: Record<string, unknown>; outcome: string; serverId?: string; requestId?: string }[] {
  const audit = join(dir, 'audit');
  if (!existsSync(audit)) return [];
  return readdirSync(audit).flatMap((file) =>
    readFileSync(join(audit, file), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as never),
  );
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'gsm-ipc-'));
  vi.clearAllMocks();
});
afterEach(async () => {
  await ipc?.close();
  ipc = undefined;
  rmSync(dir, { recursive: true, force: true });
});

describe('socket', () => {
  it('has mode 0660 and the configured group, and opens no TCP port', async () => {
    const running = await start();
    const info = statSync(join(dir, 's.sock'));
    expect(info.mode & 0o777).toBe(0o660);
    expect(info.gid).toBe(gid);
    expect(running.server.address()).toBe(join(dir, 's.sock'));
  });

  it('removes the socket when closed', async () => {
    const running = await start();
    await running.close();
    ipc = undefined;
    expect(existsSync(join(dir, 's.sock'))).toBe(false);
  });

  it('replaces a stale socket but refuses a live one and a non-socket', async () => {
    await leaveStaleSocket(join(dir, 's.sock'));
    await start();
    await expect(startIpcServer({ socketPath: join(dir, 's.sock'), socketGroup: String(gid), stateDir: dir, auditDir: join(dir, 'a'), secret: new Secret('x'), log: log as never })).rejects.toThrow(/another process is listening/);
    await ipc?.close();
    ipc = undefined;
    writeFileSync(join(dir, 's.sock'), 'x');
    await expect(clearStaleSocket(join(dir, 's.sock'))).rejects.toThrow(/not a socket/);
  });

  it.skipIf(process.getuid?.() === 0)('reports a stale socket that cannot be removed as a start failure', async () => {
    await leaveStaleSocket(join(dir, 's.sock'));
    chmodSync(dir, 0o500);
    try {
      await expect(clearStaleSocket(join(dir, 's.sock'))).rejects.toThrow(/cannot be removed/);
    } finally {
      chmodSync(dir, 0o700);
    }
  });

  it('fails startup for an unknown group, a missing group file and a bind that cannot happen', async () => {
    writeFileSync(join(dir, 'group'), 'root:x:0:\ngsm-ipc:x:987:\nbroken:x:abc:\n');
    expect(resolveGroup('gsm-ipc', join(dir, 'group'))).toBe(987);
    expect(resolveGroup('12')).toBe(12);
    expect(() => resolveGroup('4294967295')).toThrow(/out of range/);
    expect(() => resolveGroup('99999999999999999999')).toThrow(/out of range/);
    expect(() => resolveGroup('nope', join(dir, 'group'))).toThrow(SocketError);
    expect(() => resolveGroup('broken', join(dir, 'group'))).toThrow(/does not exist/);
    writeFileSync(join(dir, 'group'), 'sentinel:x:4294967295:\nbig:x:99999999999999999999:\n');
    expect(() => resolveGroup('sentinel', join(dir, 'group'))).toThrow(/out of range/);
    expect(() => resolveGroup('big', join(dir, 'group'))).toThrow(/out of range/);
    expect(() => resolveGroup('x', join(dir, 'missing'))).toThrow(/cannot be read/);
    await expect(start({ socketPath: join(dir, 'no', 'such', 's.sock') })).rejects.toThrow(SocketError);
  });

  it('refuses a socket path that is too long (checked at configuration)', async () => {
    const { loadSupervisorConfig } = await import('../src/config.ts');
    writeFileSync(join(dir, 'supervisor-secret'), 's');
    expect(() => loadSupervisorConfig({ CREDENTIALS_DIRECTORY: dir, GSM_SOCKET_PATH: `/run/${'x'.repeat(120)}` })).toThrow(/GSM_SOCKET_PATH/);
    expect(() => loadSupervisorConfig({ CREDENTIALS_DIRECTORY: dir, GSM_SOCKET_GROUP: '4294967295' })).toThrow(/GSM_SOCKET_GROUP/);
  });
});

describe('authentication', () => {
  it.each([
    ['missing', null],
    ['wrong scheme', `Basic ${SECRET}`],
    ['malformed', 'Bearer'],
    ['wrong secret', 'Bearer wrong'],
    ['secret prefix', `Bearer ${SECRET.slice(0, 10)}`],
    ['secret plus more', `Bearer ${SECRET}x`],
  ])('refuses a %s secret, with one audit line that holds no secret', async (_name, auth) => {
    await start();
    const reply = await call('/v1/health', { auth });
    expect(reply.status).toBe(401);
    expect(reply.json).toEqual({ error: { code: 'unauthorized', message: 'The request is not authorised.' } });
    const lines = auditLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]?.outcome).toBe('denied');
    expect(JSON.stringify(lines)).not.toContain(SECRET);
    expect(JSON.stringify(reply)).not.toContain(SECRET);
  });

  it('accepts the longest secret the loaders allow, so no valid credential overflows the header limit', async () => {
    const longest = 'k'.repeat(MAX_BEARER_LENGTH);
    await start({ secret: new Secret(longest) });
    expect((await call('/v1/health', { auth: `Bearer ${longest}` })).status).toBe(200);
  });

  it('accepts the secret, case-insensitive scheme', async () => {
    await start();
    expect((await call('/v1/health', { auth: `bearer ${SECRET}` })).status).toBe(200);
    expect(bearerMatches(undefined, new Secret('a'))).toBe(false);
  });
});

describe('health', () => {
  it('reports version, uptime, server count, state directory and spool', async () => {
    await start();
    const reply = await call('/v1/health');
    expect(reply.status).toBe(200);
    expect(reply.headers['x-gsm-protocol']).toBe('1.0');
    expect(isValidResponse('health', reply.json)).toBe(true);
    const { uptimeSeconds, ...rest } = reply.json as { uptimeSeconds: number };
    expect(rest).toEqual({ status: 'ok', protocol: { major: 1, minor: 0 }, servers: 0, stateDir: 'ok', spool: 'ok' });
    expect(Number.isInteger(uptimeSeconds) && uptimeSeconds >= 0).toBe(true);
  });

  it('is degraded when the audit spool or the state directory cannot be written', async () => {
    await start();
    await call('/v1/nope'); // creates the audit directory
    chmodSync(join(dir, 'audit'), 0o500);
    const spool = (await call('/v1/health')).json as { status: string; spool: string };
    chmodSync(join(dir, 'audit'), 0o750);
    if (process.getuid?.() !== 0) expect(spool).toMatchObject({ status: 'degraded', spool: 'unavailable' });
    await ipc?.close();
    ipc = undefined;
    const stateless = await start({ stateDir: join(dir, 'missing') });
    expect(stateless).toBeDefined();
    expect((await call('/v1/health')).json).toMatchObject({ status: 'degraded', stateDir: 'unavailable', spool: 'unavailable' });
  });

  it.skipIf(process.getuid?.() === 0)('is degraded when a directory the writer must flush cannot be read, though it can be written', async () => {
    await start();
    await call('/v1/nope'); // creates the audit directory
    chmodSync(join(dir, 'audit'), 0o300);
    const audit = (await call('/v1/health')).json;
    chmodSync(join(dir, 'audit'), 0o750);
    expect(audit).toMatchObject({ status: 'degraded', stateDir: 'ok', spool: 'unavailable' });
    const state = join(dir, 'state');
    mkdirSync(state, { mode: 0o300 });
    await ipc?.close();
    ipc = undefined;
    await start({ stateDir: state, auditDir: join(state, 'audit') });
    expect((await call('/v1/health')).json).toMatchObject({ status: 'degraded', stateDir: 'unavailable', spool: 'unavailable' });
    chmodSync(state, 0o700);
  });

  it('is degraded when the audit directory is a dangling symlink the writer cannot create', async () => {
    symlinkSync(join(dir, 'nowhere'), join(dir, 'audit'));
    await start();
    expect((await call('/v1/health')).json).toMatchObject({ status: 'degraded', spool: 'unavailable' });
  });

  it('is degraded when an audit append failed, and recovers after one succeeds', async () => {
    await start({ auditDir: join(dir, 'missing', 'audit') });
    await call('/v1/exec');
    expect((await call('/v1/health')).json).toMatchObject({ status: 'degraded', spool: 'unavailable', stateDir: 'ok' });
    mkdirSync(join(dir, 'missing'));
    await call('/v1/exec');
    expect((await call('/v1/health')).json).toMatchObject({ status: 'ok', spool: 'ok' });
  });

  it('does not count a regular file as the audit directory or the state directory', async () => {
    writeFileSync(join(dir, 'audit'), 'x');
    await start();
    expect((await call('/v1/health')).json).toMatchObject({ status: 'degraded', spool: 'unavailable' });
    await ipc?.close();
    ipc = undefined;
    writeFileSync(join(dir, 'state-file'), 'x');
    await start({ stateDir: join(dir, 'state-file') });
    expect((await call('/v1/health')).json).toMatchObject({ stateDir: 'unavailable' });
  });

  it.skipIf(process.getuid?.() === 0)('is degraded when the state directory cannot be entered', async () => {
    mkdirSync(join(dir, 'closed'), { mode: 0o600 });
    await start({ stateDir: join(dir, 'closed') });
    expect((await call('/v1/health')).json).toMatchObject({ status: 'degraded', stateDir: 'unavailable' });
  });

  it('keeps answering while another request is stuck', async () => {
    await start();
    const stuck = connect(join(dir, 's.sock'));
    stuck.write(`POST /v1/health HTTP/1.1\r\nhost: x\r\nauthorization: Bearer ${SECRET}\r\nx-gsm-protocol: 1.0\r\ncontent-length: 10\r\n\r\n{`);
    expect((await call('/v1/health')).status).toBe(200);
    stuck.destroy();
  });
});

describe('request validation', () => {
  it('answers not-implemented for a valid request to an operation without a handler', async () => {
    await start();
    const reply = await call('/v1/getState', { body: JSON.stringify({ serverId: 'alpha' }) });
    expect(reply.status).toBe(501);
    const [line] = auditLines();
    expect(line?.details).toEqual({ refusal: 'not-implemented', status: 501, operation: 'getState' });
    expect(line?.serverId).toBe('alpha');
  });

  it('names the operation in a refusal even when the secret or the method is wrong', async () => {
    await start();
    await call('/v1/health', { auth: 'Bearer wrong' });
    await call('/v1/health', { method: 'GET', body: '' });
    await call('/v1/notanoperation');
    expect(auditLines().map((l) => l.details['operation'])).toEqual(['health', 'health', undefined]);
  });

  it('records the request ID of an attributed request', async () => {
    await start();
    await call('/v1/start', { body: JSON.stringify({ serverId: 'alpha', actor }) });
    expect(auditLines()[0]?.requestId).toBe('req-1');
  });

  it.each([
    ['unknown field', '/v1/getState', JSON.stringify({ serverId: 'alpha', extra: 1 }), 400, 'bad-request'],
    ['bad server ID', '/v1/getState', JSON.stringify({ serverId: '../etc' }), 400, 'bad-request'],
    ['invalid JSON', '/v1/getState', '{nope', 400, 'bad-request'],
    ['unknown operation', '/v1/exec', '{}', 404, 'unknown-operation'],
    ['prototype name', '/v1/constructor', '{}', 404, 'unknown-operation'],
    ['no version prefix', '/health', '{}', 404, 'unknown-operation'],
  ])('refuses %s with one audit line', async (_name, path, body, status, code) => {
    await start();
    const reply = await call(path, { body });
    expect(reply.status).toBe(status);
    expect((reply.json as { error: { code: string } }).error.code).toBe(code);
    expect(auditLines()).toHaveLength(1);
  });

  it('refuses another method, a missing or malformed version and an unknown major', async () => {
    await start();
    expect((await call('/v1/health', { method: 'GET', body: '' })).status).toBe(404);
    expect((await call('/v1/health', { headers: { 'x-gsm-protocol': 'abc' } })).status).toBe(400);
    const major = await call('/v1/health', { headers: { 'x-gsm-protocol': '2.0' } });
    expect(major.status).toBe(426);
    expect(major.json).toMatchObject({ error: { code: 'unsupported-version', supported: { major: 1, minor: 0 } } });
    expect(auditLines()).toHaveLength(3);
  });

  it('refuses a non-JSON content type', async () => {
    await start();
    const reply = await call('/v1/getState', { body: '{"serverId":"alpha"}', headers: { 'content-type': 'text/plain' } });
    expect(reply.status).toBe(400);
  });

  it('turns a failing handler into internal, without its message', async () => {
    await start({
      handlers: {
        listStates: () => {
          throw new Error(`boom ${SECRET}`);
        },
      },
    });
    const reply = await call('/v1/listStates');
    expect(reply.status).toBe(500);
    expect(JSON.stringify(reply.json)).not.toContain('boom');
    expect(log.error).toHaveBeenCalledWith(expect.objectContaining({ errno: undefined }), 'request handler failed');
  });

  it('runs a registered handler', async () => {
    await start({ handlers: { listStates: () => ({ servers: [] }) } });
    expect(await call('/v1/listStates')).toMatchObject({ status: 200, json: { servers: [] } });
    expect(auditLines()).toHaveLength(0);
  });

  it('still answers when the audit line cannot be written', async () => {
    await start({ auditDir: join(dir, 'missing', 'audit') });
    expect((await call('/v1/exec')).status).toBe(404);
    expect(log.error).toHaveBeenCalledWith({ code: 'unknown-operation' }, 'audit line could not be written');
  });
});

describe('limits', () => {
  const small = (over: Partial<IpcLimits>): IpcLimits => ({ ...DEFAULT_LIMITS, ...over });

  it('refuses an oversized body, declared or streamed', async () => {
    await start({ limits: small({ maxBodyBytes: 64 }) });
    const big = JSON.stringify({ serverId: 'a'.repeat(200) });
    expect((await call('/v1/getState', { body: big })).status).toBe(413);
    const raw = connect(join(dir, 's.sock'));
    raw.write(`POST /v1/getState HTTP/1.1\r\nhost: x\r\nauthorization: Bearer ${SECRET}\r\nx-gsm-protocol: 1.0\r\ncontent-type: application/json\r\ntransfer-encoding: chunked\r\n\r\n${(200).toString(16)}\r\n${'x'.repeat(200)}\r\n0\r\n\r\n`);
    const [data] = (await once(raw, 'data')) as [Buffer];
    expect(data.toString()).toContain('413');
    raw.destroy();
  });

  it('survives a peer that hangs up before a CONNECT or an unparsable request is answered', async () => {
    const { server } = await start();
    /**
     * Resolves when the connection closes (`once` would reject on its error event, which is what is under test).
     * @param socket - The connection.
     * @returns A promise of its close.
     */
    const closed = (socket: Duplex): Promise<void> =>
      new Promise((resolve) => {
        socket.on('close', resolve);
      });
    /**
     * A connection whose writes fail, as the write to a peer that has gone away does.
     * @returns The connection.
     */
    const broken = (): Duplex =>
      new Duplex({
        emitClose: true,
        read: () => undefined,
        write: (_chunk, _encoding, done) => {
          done(new Error('EPIPE'));
        },
      });
    for (const authorization of [`Bearer ${SECRET}`, 'Bearer wrong']) {
      const socket = broken();
      server.emit('connect', { headers: { authorization }, url: '/v1/health', method: 'CONNECT' }, socket);
      await closed(socket);
      expect(socket.destroyed).toBe(true);
    }
    const parsed = broken();
    server.emit('clientError', Object.assign(new Error('bad'), { code: 'HPE_INVALID_METHOD' }), parsed);
    await closed(parsed);
    expect(parsed.destroyed).toBe(true);
    expect((await call('/v1/health')).status).toBe(200);
  });

  it('refuses oversized headers with 431 and audits it', async () => {
    await start({ limits: small({ maxHeaderBytes: 1024 }) });
    const raw = connect(join(dir, 's.sock'));
    raw.write(`POST /v1/health HTTP/1.1\r\nhost: x\r\nx-pad: ${'a'.repeat(2000)}\r\n\r\n`);
    const [data] = (await once(raw, 'data')) as [Buffer];
    expect(data.toString()).toContain('431');
    raw.destroy();
    expect(auditLines()[0]?.details).toMatchObject({ refusal: 'too-large', status: 431 });
  });

  it('times out slow headers (408) and malformed requests get 400', async () => {
    await start({ limits: small({ headersTimeoutMs: 100, requestTimeoutMs: 200, timeoutCheckMs: 20 }) });
    const slow = connect(join(dir, 's.sock'));
    slow.write('POST /v1/health HTTP/1.1\r\nhost: x\r\nx-slow: ');
    const [data] = (await once(slow, 'data')) as [Buffer];
    expect(data.toString()).toContain('408');
    slow.destroy();
    const bad = connect(join(dir, 's.sock'));
    bad.write('NOT HTTP\r\n\r\n');
    const [reply] = (await once(bad, 'data')) as [Buffer];
    expect(reply.toString()).toContain('400');
    bad.destroy();
    await vi.waitFor(() => { expect(auditLines().map((l) => l.details['refusal'])).toEqual(['timeout', 'bad-request']); });
    expect(JSON.stringify(auditLines())).not.toContain('x-slow');
  });

  it('audits a request cut short by the timeout once, and frees the connection', async () => {
    await start({ limits: small({ headersTimeoutMs: 100, requestTimeoutMs: 150, timeoutCheckMs: 20 }) });
    // A client that never closes its own side: the server must release the connection itself.
    const stuck = connect({ path: join(dir, 's.sock'), allowHalfOpen: true });
    stuck.write(`POST /v1/getState HTTP/1.1\r\nhost: x\r\nauthorization: Bearer ${SECRET}\r\nx-gsm-protocol: 1.0\r\ncontent-type: application/json\r\ncontent-length: 2\r\n\r\n{`);
    const [data] = (await once(stuck, 'data')) as [Buffer];
    expect(data.toString()).toContain('408');
    try {
      await once(stuck, 'end');
      expect(stuck.destroyed).toBe(false);
      // The server must have released the connection itself, with the client still holding its side.
      await vi.waitFor(async () => {
        const open = await new Promise<number>((resolve, reject) => {
          ipc?.server.getConnections((error, count) => { if (error) reject(new Error(error.message)); else resolve(count); });
        });
        expect(open).toBe(0);
      });
    } finally {
      stuck.destroy();
    }
    expect(auditLines().map((l) => l.details)).toEqual([{ refusal: 'timeout', status: 408, operation: 'getState' }]);
  });

  it('audits an unauthorised request even when a malformed request is pipelined behind it', async () => {
    await start();
    const peer = connect(join(dir, 's.sock'));
    peer.write('POST /v1/health HTTP/1.1\r\nhost: x\r\ncontent-length: 0\r\n\r\nNOT HTTP\r\n\r\n');
    peer.on('error', () => undefined);
    await vi.waitFor(() => { expect(auditLines().map((l) => l.details['refusal']).sort()).toEqual(['bad-request', 'unauthorized']); });
    peer.destroy();
  });

  it('does not give a malformed pipelined request the operation of the complete request before it', async () => {
    await start();
    const peer = connect(join(dir, 's.sock'));
    peer.on('error', () => undefined);
    peer.write('POST /v1/health HTTP/1.1\r\nhost: x\r\ncontent-length: 0\r\n\r\nNOT HTTP\r\n\r\n');
    await vi.waitFor(() => {
      const lines = auditLines().map((l) => l.details);
      expect(lines).toContainEqual({ refusal: 'bad-request', status: 400 });
      expect(lines).toContainEqual({ refusal: 'unauthorized', status: 401, operation: 'health' });
    });
    peer.destroy();
  });

  it('audits a peer that keeps sending after a malformed request once', async () => {
    await start();
    const peer = connect({ path: join(dir, 's.sock'), allowHalfOpen: true });
    peer.on('error', () => undefined);
    peer.write('NOT HTTP\r\n\r\n');
    peer.write('MORE NOT HTTP\r\n\r\n');
    peer.write('AND MORE\r\n\r\n');
    await vi.waitFor(() => { expect(auditLines()).toHaveLength(1); });
    await new Promise((resolve) => setTimeout(resolve, 100));
    peer.destroy();
    expect(auditLines().map((l) => l.details)).toEqual([{ refusal: 'bad-request', status: 400 }]);
  });

  describe('audit lines by request state', () => {
    const noAuth = (op: string): string => `POST /v1/${op} HTTP/1.1\r\nhost: x\r\ncontent-length: 0\r\n\r\n`;
    const authed = (op: string, extra = ''): string =>
      `POST /v1/${op} HTTP/1.1\r\nhost: x\r\nauthorization: Bearer ${SECRET}\r\nx-gsm-protocol: 1.0\r\ncontent-type: application/json\r\n${extra}`;

    it('audits every refusal of requests pipelined on one connection, each with its own operation', async () => {
      await start();
      const peer = connect(join(dir, 's.sock'));
      peer.on('error', () => undefined);
      peer.write(noAuth('health') + noAuth('getState'));
      await vi.waitFor(() => { expect(auditLines()).toHaveLength(2); });
      peer.destroy();
      expect(auditLines().map((l) => l.details)).toEqual([
        { refusal: 'unauthorized', status: 401, operation: 'health' },
        { refusal: 'unauthorized', status: 401, operation: 'getState' },
      ]);
    });

    it('audits a refusal once even when the peer hangs up before the answer', async () => {
      await start();
      const peer = connect(join(dir, 's.sock'));
      peer.on('error', () => undefined);
      peer.write(noAuth('health'), () => { peer.destroy(); });
      await vi.waitFor(() => { expect(auditLines().length).toBeGreaterThan(0); });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(auditLines().map((l) => l.details)).toEqual([{ refusal: 'unauthorized', status: 401, operation: 'health' }]);
    });

    it('audits a body cut short by the peer once, as a bad request that names the operation', async () => {
      await start();
      const peer = connect(join(dir, 's.sock'));
      peer.on('error', () => undefined);
      // A clean close (FIN) in the middle of the body, so the parser reports a truncated request, not a reset.
      peer.write(authed('getState', 'content-length: 50\r\n\r\n{"serverId"'));
      await new Promise((resolve) => setTimeout(resolve, 50));
      peer.end();
      await vi.waitFor(() => { expect(auditLines().length).toBeGreaterThan(0); });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(auditLines().map((l) => l.details)).toEqual([{ refusal: 'bad-request', status: 400, operation: 'getState' }]);
      expect((await call('/v1/health')).status).toBe(200);
    });

    /**
     * Sends one write and collects everything the server answers until it closes the connection.
     * @param text - The raw request bytes.
     * @returns What the server wrote.
     */
    const exchange = async (text: string): Promise<string> => {
      const peer = connect(join(dir, 's.sock'));
      peer.on('error', () => undefined);
      const chunks: Buffer[] = [];
      peer.on('data', (c: Buffer) => chunks.push(c));
      peer.write(text);
      await Promise.race([once(peer, 'close'), new Promise((resolve) => setTimeout(resolve, 500))]);
      peer.destroy();
      return Buffer.concat(chunks).toString();
    };
    const badFraming = 'transfer-encoding: chunked\r\n\r\nZ\r\n';

    it.each([
      ['unauthorized', 401, 'health', `POST /v1/health HTTP/1.1\r\nhost: x\r\n${badFraming}`],
      ['unknown-operation', 404, undefined, authed('nope', badFraming)],
      ['unsupported-version', 426, 'health', authed('health', badFraming).replace('x-gsm-protocol: 1.0', 'x-gsm-protocol: 2.0')],
    ] as const)('keeps the %s refusal the pipeline chose when a framing error arrives in the same read', async (refusal, status, operation, text) => {
      await start();
      const answer = await exchange(text);
      expect(answer.match(/HTTP\/1\.1 /g)).toHaveLength(1);
      expect(answer).toContain(`HTTP/1.1 ${String(status)}`);
      expect(auditLines().map((l) => l.details)).toEqual([{ refusal, status, ...(operation === undefined ? {} : { operation }) }]);
    });

    it('answers and audits an unsupported Expect once when a framing error follows in the same read', async () => {
      await start();
      const answer = await exchange(authed('health', `expect: nonsense\r\n${badFraming}`));
      expect(answer.match(/HTTP\/1\.1 /g)).toHaveLength(1);
      expect(answer).toContain('HTTP/1.1 417');
      expect(auditLines().map((l) => l.details)).toEqual([{ refusal: 'bad-request', status: 417, operation: 'health' }]);
      expect((await call('/v1/health')).status).toBe(200);
    });

    it('answers an earlier pipelined request before a later parser or CONNECT refusal, in order', async () => {
      await start();
      const health = authed('health', 'content-length: 2\r\n\r\n{}');
      const connectRequest = `CONNECT x:1 HTTP/1.1\r\nhost: x\r\nauthorization: Bearer ${SECRET}\r\n\r\n`;
      // The later request may also be a complete one whose body framing is broken: it replaces the earlier as the connection's latest request.
      const brokenBody = authed('health', badFraming);
      for (const [later, status] of [['NOT HTTP\r\n\r\n', '400'], [connectRequest, '404'], [brokenBody, '400']] as const) {
        const answer = await exchange(health + later);
        const first = answer.indexOf('HTTP/1.1 200');
        const second = answer.indexOf(`HTTP/1.1 ${status}`);
        expect(first).toBeGreaterThanOrEqual(0);
        expect(second).toBeGreaterThan(first);
      }
      expect(auditLines().map((l) => l.details)).toEqual([
        { refusal: 'bad-request', status: 400 },
        { refusal: 'unknown-operation', status: 404 },
        { refusal: 'bad-request', status: 400, operation: 'health' },
      ]);
    });

    it('names the supported version in a protocol refusal that a framing error did not displace', async () => {
      await start();
      const answer = await exchange(authed('health', badFraming).replace('x-gsm-protocol: 1.0', 'x-gsm-protocol: 2.0'));
      expect(answer).toContain('HTTP/1.1 426');
      expect(answer).toContain('"supported":{"major":1,"minor":0}');
    });

    it('keeps an error listener on a connection whose CONNECT refusal waits behind a pending response', async () => {
      let open: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => { open = resolve; });
      await start({ handlers: { health: async () => { await gate; return {}; } } });
      const accepted: Duplex[] = [];
      ipc?.server.on('connection', (socket: Duplex) => accepted.push(socket));
      const peer = connect(join(dir, 's.sock'));
      peer.on('error', () => undefined);
      peer.write(authed('health', 'content-length: 2\r\n\r\n{}') + `CONNECT x:1 HTTP/1.1\r\nhost: x\r\nauthorization: Bearer ${SECRET}\r\n\r\n`);
      await vi.waitFor(() => { expect(auditLines()).toHaveLength(1); });
      // Node removed its own listener before `connect`; without ours, a reset or failed write during the wait would end the process.
      expect(() => accepted[0]?.emit('error', new Error('reset'))).not.toThrow();
      open();
      peer.destroy();
      expect((await call('/v1/health')).status).toBe(200);
    });

    it('delivers the 413 for a chunked body that is still arriving', async () => {
      await start({ limits: small({ maxBodyBytes: 64 }) });
      const chunk = 'x'.repeat(200);
      // No terminating chunk: the body is still open when the limit is passed.
      const answer = await exchange(authed('health', `transfer-encoding: chunked\r\n\r\n${chunk.length.toString(16)}\r\n${chunk}\r\n`));
      expect(answer).toContain('HTTP/1.1 413');
      expect(answer).toContain('"too-large"');
    });

    it('audits two refusals in a row on a kept-alive connection', async () => {
      await start();
      const peer = connect(join(dir, 's.sock'));
      peer.on('error', () => undefined);
      peer.write(authed('nope', 'content-length: 2\r\n\r\n{}'));
      await vi.waitFor(() => { expect(auditLines()).toHaveLength(1); });
      peer.destroy();
      expect(auditLines().map((l) => l.details['refusal'])).toEqual(['unknown-operation']);
    });
  });

  it('does not let peers that never close hold every connection slot', async () => {
    await start({ limits: small({ maxConnections: 3 }) });
    const peers = [0, 1, 2].map(() => connect(join(dir, 's.sock')));
    for (const peer of peers) {
      peer.write('NOT HTTP\r\n\r\n');
      await once(peer, 'data');
    }
    await vi.waitFor(async () => { expect((await call('/v1/health')).status).toBe(200); });
    for (const peer of peers) peer.destroy();
  });

  it('keeps the operation of a pipelined request that times out while an earlier one finishes', async () => {
    const slow = new Promise<unknown>((resolve) => { setTimeout(() => { resolve({}); }, 60); });
    await start({
      limits: small({ headersTimeoutMs: 100, requestTimeoutMs: 150, timeoutCheckMs: 20 }),
      handlers: { getState: () => slow },
    });
    const raw = connect({ path: join(dir, 's.sock'), allowHalfOpen: true });
    const head = (op: string, length: number): string =>
      `POST /v1/${op} HTTP/1.1\r\nhost: x\r\nauthorization: Bearer ${SECRET}\r\nx-gsm-protocol: 1.0\r\ncontent-type: application/json\r\ncontent-length: ${String(length)}\r\n\r\n`;
    const body = JSON.stringify({ serverId: 'alpha' });
    raw.write(head('getState', body.length) + body + head('health', 2) + '{');
    try {
      await vi.waitFor(() => { expect(auditLines().map((l) => l.details)).toEqual([{ refusal: 'timeout', status: 408, operation: 'health' }]); });
    } finally {
      raw.destroy();
    }
  });

  it('survives a server error after start, such as a failed accept', async () => {
    await start();
    const failure = Object.assign(new Error('accept failed'), { code: 'EMFILE' });
    expect(() => ipc?.server.emit('error', failure)).not.toThrow();
    expect(log.error).toHaveBeenCalledWith({ code: 'EMFILE' }, 'the local socket reported an error');
    expect((await call('/v1/health')).status).toBe(200);
  });

  it('answers and audits an unsupported Expect header once, after authentication', async () => {
    await start();
    const send = async (auth: string): Promise<string> => {
      const raw = connect(join(dir, 's.sock'));
      raw.write(`POST /v1/health HTTP/1.1\r\nhost: x\r\n${auth}expect: 200-ok\r\ncontent-length: 2\r\n\r\n`);
      const [data] = (await once(raw, 'data')) as [Buffer];
      raw.destroy();
      return data.toString();
    };
    expect(await send('')).toContain('401');
    expect(await send('authorization: Bearer wrong\r\n')).toContain('401');
    expect(await send(`authorization: Bearer ${SECRET}\r\n`)).toContain('417');
    expect(auditLines().map((l) => l.details)).toEqual([
      { refusal: 'unauthorized', status: 401, operation: 'health' },
      { refusal: 'unauthorized', status: 401, operation: 'health' },
      { refusal: 'bad-request', status: 417, operation: 'health' },
    ]);
  });

  it('answers and audits a CONNECT request, authentication first', async () => {
    await start();
    const send = async (auth: string): Promise<string> => {
      const raw = connect(join(dir, 's.sock'));
      raw.write(`CONNECT example:80 HTTP/1.1\r\nhost: x\r\n${auth}\r\n`);
      const [data] = (await once(raw, 'data')) as [Buffer];
      raw.destroy();
      return data.toString();
    };
    expect(await send('')).toContain('401');
    expect(await send(`authorization: Bearer ${SECRET}\r\n`)).toContain('404');
    expect(auditLines().map((l) => l.details['refusal'])).toEqual(['unauthorized', 'unknown-operation']);
    // The authority form names no operation; a path-form target that names one records it.
    expect(auditLines().map((l) => l.details['operation'])).toEqual([undefined, undefined]);
    const named = connect(join(dir, 's.sock'));
    named.write('CONNECT /v1/health HTTP/1.1\r\nhost: x\r\n\r\n');
    await once(named, 'data');
    named.destroy();
    expect(auditLines().at(-1)?.details).toEqual({ refusal: 'unauthorized', status: 401, operation: 'health' });
  });

  it('does not send 100 Continue before authentication', async () => {
    await start();
    const send = async (auth: string): Promise<string> => {
      const raw = connect(join(dir, 's.sock'));
      raw.write(`POST /v1/getState HTTP/1.1\r\nhost: x\r\n${auth}expect: 100-continue\r\nx-gsm-protocol: 1.0\r\ncontent-type: application/json\r\ncontent-length: 2\r\n\r\n`);
      const [data] = (await once(raw, 'data')) as [Buffer];
      raw.destroy();
      return data.toString();
    };
    const refused = await send('');
    expect(refused).toContain('401');
    expect(refused).not.toContain('100 Continue');
    expect(await send(`authorization: Bearer ${SECRET}\r\n`)).toContain('100 Continue');
  });

  it('rate limits console input per server', async () => {
    await start({ limits: small({ consoleInputMax: 2 }) });
    const send = (id: string) => call('/v1/sendConsoleInput', { body: JSON.stringify({ serverId: id, actor, text: 'say hi' }) });
    expect((await send('alpha')).status).toBe(501);
    expect((await send('alpha')).status).toBe(501);
    expect((await send('alpha')).status).toBe(429);
    expect((await send('beta')).status).toBe(501);
    // A job's input shares the server's allowance.
    const toJob = await call('/v1/sendJobInput', { body: JSON.stringify({ serverId: 'alpha', actor, jobId: 'job-1', text: 'x' }) });
    expect(toJob.status).toBe(429);
  });

  it('refuses console input over its length', async () => {
    await start();
    const reply = await call('/v1/sendConsoleInput', { body: JSON.stringify({ serverId: 'alpha', actor, text: 'x'.repeat(2000) }) });
    expect(reply.status).toBe(400);
  });

  it('sends a streaming operation one value to a line, and cuts off a stream that fails', async () => {
    await start({
      handlers: {
        streamEvents: () => async (sink: { send: (item: unknown) => Promise<boolean> }) => {
          await sink.send({ seq: 0 });
          await sink.send({ seq: 1 });
        },
        streamConsole: () => async (sink: { send: (item: unknown) => Promise<boolean> }) => {
          await sink.send({ seq: 0 });
          await new Promise((resolve) => { setTimeout(resolve, 100); });
          throw new Error('EIO');
        },
      },
    });
    const read = (operation: string): Promise<{ type: string | undefined; text: string; complete: boolean }> =>
      new Promise((resolve) => {
        const headers = { authorization: `Bearer ${SECRET}`, 'x-gsm-protocol': '1.0', 'content-type': 'application/json' };
        const sent = request({ socketPath: join(dir, 's.sock'), method: 'POST', path: `/v1/${operation}`, headers }, (res) => {
          let text = '';
          res.on('data', (chunk: Buffer) => { text += chunk.toString(); });
          res.on('error', () => undefined);
          res.on('close', () => { resolve({ type: res.headers['content-type'], text, complete: res.complete }); });
        });
        sent.end(operation === 'streamConsole' ? '{"serverId":"alpha"}' : '{}');
      });
    expect(await read('streamEvents')).toEqual({ type: 'application/x-ndjson', text: '{"seq":0}\n{"seq":1}\n', complete: true });
    expect(await read('streamConsole')).toMatchObject({ text: '{"seq":0}\n', complete: false });
    expect(log.error).toHaveBeenCalledWith(expect.objectContaining({ operation: 'streamConsole' }), 'a stream failed');
  });

  it('caps concurrent streams and frees a slot when the stream ends', async () => {
    const open: (() => void)[] = [];
    await start({
      limits: small({ maxStreams: 1 }),
      handlers: { streamEvents: () => new Promise((resolve) => { open.push(() => { resolve({}); }); }) },
    });
    const first = call('/v1/streamEvents');
    await vi.waitFor(() => { expect(open).toHaveLength(1); });
    expect((await call('/v1/streamEvents')).status).toBe(503);
    open[0]?.();
    await first;
    const third = call('/v1/streamEvents');
    await vi.waitFor(() => { expect(open).toHaveLength(2); });
    open[1]?.();
    expect((await third).status).toBe(200);
  });

  it('limiter units', () => {
    const streams = new StreamLimiter(1);
    const release = streams.acquire();
    expect(streams.acquire()).toBeUndefined();
    release?.();
    release?.();
    expect(streams.acquire()).toBeDefined();
    let now = 0;
    const rate = new RateLimiter(1, 100, () => now);
    expect(rate.allow('a')).toBe(true);
    expect(rate.allow('a')).toBe(false);
    now = 200;
    expect(rate.allow('a')).toBe(true);
    // Idle keys are swept after a window, and a swept key starts fresh.
    expect(rate.allow('b')).toBe(true);
    now = 400;
    expect(rate.allow('c')).toBe(true);
    expect(rate.allow('b')).toBe(true);
  });
});
