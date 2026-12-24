import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Secret } from '@gsm/contract/runtime';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSupervisorClient, type SupervisorClient, type SupervisorClientOptions } from '../src/supervisor/client.ts';

const log = { error: vi.fn(), info: vi.fn(), warn: vi.fn(), fatal: vi.fn(), debug: vi.fn() };
const actor = { userId: 'u1', role: 'admin', requestId: 'req-1' };
const onServer = { serverId: 'alpha', registrationId: '11111111-1111-4111-8111-111111111111', actor };
const health = (major = 1): object => ({ status: 'ok', protocol: { major, minor: 0 }, uptimeSeconds: 1, servers: 0, stateDir: 'ok', spool: 'ok' });
const failure = (code: string): object => ({ error: { code, message: 'no' } });

/** What the stand-in supervisor was sent. */
let seen: { readonly path: string; readonly body: Record<string, unknown> }[];
/** How it answers anything but `health`; `undefined` leaves the request unanswered. */
let answer: (path: string) => { status: number; body: unknown; after?: Promise<void> } | undefined;
/** Replaces the `health` answer. */
let healthReply: { status: number; body: unknown; after?: Promise<void> } | undefined;
let major: number;
/** Fields added to the `health` answer. */
let healthExtra: object;
let dir: string;
let server: Server;

const socket = (): string => join(dir, 's.sock');
const client = (extra: Partial<SupervisorClientOptions> = {}): SupervisorClient =>
  createSupervisorClient({ socketPath: socket(), secret: new Secret('correct-horse-battery-staple-secret'), log: log as never, retryDelayMs: 1, ...extra });
const paths = (): string[] => seen.map((request) => request.path);

/**
 * Records a request and answers it.
 * @param request - The request.
 * @param response - Where to answer.
 */
async function serve(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const chunk of request as AsyncIterable<Buffer>) chunks.push(chunk);
  const path = request.url ?? '';
  seen.push({ path, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown> });
  const reply = path === '/v1/health' ? (healthReply ?? { status: 200, body: { ...health(major), ...healthExtra } }) : answer(path);
  if (reply === undefined) return;
  if ('after' in reply) await reply.after;
  response.writeHead(reply.status).end(typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body));
}

const listen = async (): Promise<void> => {
  server = createServer((request, response) => void serve(request, response));
  await new Promise<void>((resolve) => server.listen(socket(), resolve));
};
const close = async (): Promise<void> => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
};

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'gsm-client-'));
  seen = [];
  major = 1;
  healthExtra = {};
  healthReply = undefined;
  answer = () => ({ status: 200, body: { accepted: true } });
  vi.clearAllMocks();
  await listen();
});
afterEach(async () => {
  await close();
  rmSync(dir, { recursive: true, force: true });
});

describe('supervisor client', () => {
  it('reads health once, then sends operations', async () => {
    const api = client();
    expect(await api.call('removeDefinition', onServer)).toEqual({ ok: true, value: { accepted: true } });
    expect(await api.call('removeDefinition', onServer)).toMatchObject({ ok: true });
    expect(paths()).toEqual(['/v1/health', '/v1/removeDefinition', '/v1/removeDefinition']);
    expect(log.info).toHaveBeenCalledTimes(1);
  });

  it('reports the health and the connection state', async () => {
    const api = client();
    expect(await api.health()).toEqual({ connection: 'connected', report: health() });
    await close();
    expect(await api.health()).toEqual({ connection: 'reconnecting', failure: { problem: 'unreachable' } });
    await listen();
    expect(await api.health()).toMatchObject({ connection: 'connected' });
  });

  it('is disconnected while the supervisor was never reached', async () => {
    await close();
    const api = client();
    expect(await api.call('getState', { serverId: 'alpha' })).toEqual({ ok: false, problem: 'unreachable' });
    expect(await api.health()).toEqual({ connection: 'disconnected', failure: { problem: 'unreachable' } });
    expect(api.offers('start')).toBe(true);
    await listen();
  });

  it('refuses a supervisor of another major and sends it nothing else', async () => {
    major = 2;
    const api = client();
    expect(await api.call('start', onServer)).toEqual({ ok: false, problem: 'unsupported-version' });
    expect(await api.health()).toEqual({ connection: 'refused-version', failure: { problem: 'unsupported-version' } });
    expect(api.offers('start')).toBe(false);
    expect(paths()).toEqual(['/v1/health', '/v1/health']);
  });

  it('takes an unsupported-version answer the same way', async () => {
    answer = () => ({ status: 426, body: failure('unsupported-version') });
    const api = client();
    expect(await api.call('start', onServer)).toEqual({ ok: false, problem: 'unsupported-version' });
    answer = () => ({ status: 200, body: { accepted: true } });
    await api.call('removeDefinition', onServer);
    expect(paths()).toEqual(['/v1/health', '/v1/start', '/v1/health', '/v1/removeDefinition']);
  });

  it('omits a newer field and does not send a newer operation', async () => {
    const api = client({ isAvailable: (name) => name !== 'runJob', fieldMinors: { start: { applyUpdate: 1 } } });
    expect(await api.call('runJob', { ...onServer, job: 'download' })).toEqual({ ok: false, problem: 'unavailable' });
    expect(api.offers('runJob')).toBe(false);
    answer = () => ({ status: 403, body: failure('refused') });
    await api.call('start', { ...onServer, applyUpdate: true });
    expect(paths()).toEqual(['/v1/health', '/v1/start']);
    expect(seen[1]?.body).toEqual(onServer);
  });

  it('corrects itself after the supervisor was replaced by an older one unseen', async () => {
    healthExtra = { protocol: { major: 1, minor: 1 } };
    const api = client({ fieldMinors: { start: { applyUpdate: 1 } } });
    await api.health();
    healthExtra = {};
    answer = () => ({ status: 400, body: failure('bad-request') });
    await api.call('start', { ...onServer, applyUpdate: true });
    await api.call('start', { ...onServer, applyUpdate: true });
    expect(seen.filter((request) => request.path === '/v1/start').map((request) => request.body)).toEqual([{ ...onServer, applyUpdate: true }, onServer]);
  });

  it('uses the version its own probe read when another call fails at the same moment', async () => {
    let release = (): void => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const newer = { status: 200, body: { ...health(), protocol: { major: 1, minor: 1 } } };
    healthReply = { ...newer, after: held };
    const api = client({ fieldMinors: { start: { applyUpdate: 1 } }, retries: 0 });
    const start = api.call('start', { ...onServer, applyUpdate: true });
    await vi.waitFor(() => {
      expect(paths()).toContain('/v1/health');
    });
    // A newer probe answers first, then another call's failure clears the cached version.
    healthReply = newer;
    await api.health();
    answer = (path) => (path === '/v1/getState' ? { status: 400, body: failure('bad-request') } : { status: 403, body: failure('refused') });
    await api.call('getState', { serverId: 'alpha' });
    release();
    await start;
    expect(seen.find((request) => request.path === '/v1/start')?.body).toEqual({ ...onServer, applyUpdate: true });
  });

  it('shows a not-implemented operation as unavailable until the supervisor may have changed', async () => {
    answer = () => ({ status: 501, body: failure('not-implemented') });
    const api = client();
    expect(await api.call('getState', { serverId: 'alpha' })).toEqual({ ok: false, problem: 'unavailable' });
    expect(paths()).toEqual(['/v1/health', '/v1/getState']);
    expect(api.offers('getState')).toBe(false);
    await api.health();
    expect(api.offers('getState')).toBe(false);
    healthExtra = { uptimeSeconds: 0 };
    await api.health();
    expect(api.offers('getState')).toBe(true);
  });

  it('forgets a not-implemented operation after the connection is lost', async () => {
    answer = () => ({ status: 501, body: failure('not-implemented') });
    const api = client();
    await api.call('getState', { serverId: 'alpha' });
    await close();
    await api.health();
    await listen();
    await api.health();
    expect(api.offers('getState')).toBe(true);
  });

  it('reports a rejected credential and no longer counts as connected', async () => {
    const api = client();
    await api.health();
    healthReply = { status: 401, body: failure('unauthorized') };
    expect(await api.health()).toEqual({ connection: 'disconnected', failure: { problem: 'refused', code: 'unauthorized' } });
  });

  it('clears a not-implemented mark when the operation answers', async () => {
    answer = () => ({ status: 501, body: failure('not-implemented') });
    const api = client();
    await api.call('removeDefinition', onServer);
    answer = () => ({ status: 200, body: { accepted: true } });
    await api.call('removeDefinition', onServer);
    expect(api.offers('removeDefinition')).toBe(true);
  });

  it('reads an error with fields a newer minor added', async () => {
    answer = () => ({ status: 501, body: { error: { code: 'not-implemented', message: 'no', added: true }, added: true } });
    expect(await client().call('start', onServer)).toEqual({ ok: false, problem: 'unavailable' });
  });

  /**
   * Sends `removeDefinition` and holds its answer while `between` runs.
   * @param api - The client.
   * @param reply - How the held request is answered.
   * @param reply.status - Its status.
   * @param reply.body - Its body.
   * @param between - What happens meanwhile.
   */
  async function overtaken(api: SupervisorClient, reply: { status: number; body: unknown }, between: () => Promise<unknown>): Promise<void> {
    let release = (): void => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    answer = () => ({ ...reply, after: held });
    const late = api.call('removeDefinition', onServer);
    await vi.waitFor(() => {
      expect(paths()).toContain('/v1/removeDefinition');
    });
    await between();
    release();
    await late;
  }

  const lacking = { status: 501, body: failure('not-implemented') };

  it('lets no older answer undo the state a newer health probe learned', async () => {
    const api = client();
    await overtaken(api, { status: 401, body: failure('unauthorized') }, () => api.health());
    healthReply = undefined;
    expect((await api.health()).connection).toBe('connected');
    expect(log.info).toHaveBeenCalledTimes(1);
  });

  it('keeps what an older answer says the same supervisor lacks', async () => {
    const api = client();
    await overtaken(api, lacking, () => api.health());
    expect(api.offers('removeDefinition')).toBe(false);
  });

  it('drops what an older answer says once the supervisor changed', async () => {
    const api = client();
    await overtaken(api, lacking, async () => {
      healthExtra = { uptimeSeconds: 0 };
      await api.health();
    });
    expect(api.offers('removeDefinition')).toBe(true);
  });

  it.each([
    ['first', 'connected', 2, 1],
    ['last', 'connected', 2, 1],
    ['first', 'refused-version', 1, 2],
    ['last', 'refused-version', 1, 2],
  ])('takes the later health probe when the earlier answers %s: %s', async (order, state, earlier, later) => {
    let release = (): void => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let releaseLater = (): void => {};
    const heldLater = new Promise<void>((resolve) => {
      releaseLater = resolve;
    });
    const api = client();
    healthReply = { status: 200, body: health(earlier), after: held };
    const one = api.health();
    await vi.waitFor(() => {
      expect(paths()).toHaveLength(1);
    });
    healthReply = { status: 200, body: health(later), after: heldLater };
    const two = api.health();
    await vi.waitFor(() => {
      expect(paths()).toHaveLength(2);
    });
    if (order === 'first') {
      release();
      await one;
      releaseLater();
      await two;
    } else {
      releaseLater();
      await two;
      release();
      await one;
    }
    expect(api.offers('start')).toBe(state === 'connected');
  });

  it('does not send a request JSON cannot hold', async () => {
    const api = client();
    const loop: Record<string, unknown> = { ...onServer };
    loop.loop = loop;
    expect(await api.call('removeDefinition', loop)).toEqual({ ok: false, problem: 'invalid-request' });
    expect(paths()).toEqual(['/v1/health']);
    // Nothing was sent, so the connection and the version are still known.
    await api.call('removeDefinition', onServer);
    expect(paths()).toEqual(['/v1/health', '/v1/removeDefinition']);
    expect(log.info).toHaveBeenCalledTimes(1);
  });

  it('does not send a request that throws while being read, or one with a header Node refuses', async () => {
    const api = client();
    const throwing = {
      ...onServer,
      get extra(): never {
        throw new Error('no');
      },
    };
    expect(await api.call('removeDefinition', throwing)).toEqual({ ok: false, problem: 'invalid-request' });
    expect(paths()).toEqual(['/v1/health']);
    const badSecret = client({ secret: new Secret('correct-horse-battery\nstaple-secret') });
    expect(await badSecret.health()).toEqual({ connection: 'disconnected', failure: { problem: 'invalid-request' } });
  });

  it('reports a body too deeply nested to clean as an invalid response', async () => {
    const depth = 20_000;
    healthReply = { status: 200, body: `{"status":${'{"x":'.repeat(depth)}0${'}'.repeat(depth)}}` };
    expect(await client().call('removeDefinition', onServer)).toEqual({ ok: false, problem: 'invalid-response' });
  });

  it('goes by the answer to the request sent last about what an operation does', async () => {
    let release = (): void => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    answer = () => ({ status: 200, body: { accepted: true }, after: held });
    const api = client();
    await api.health();
    const first = api.call('removeDefinition', onServer);
    await vi.waitFor(() => {
      expect(paths()).toContain('/v1/removeDefinition');
    });
    answer = () => ({ status: 501, body: failure('not-implemented') });
    await api.call('removeDefinition', onServer);
    release();
    expect(await first).toMatchObject({ ok: true });
    expect(api.offers('removeDefinition')).toBe(false);
  });

  it('keeps the version it remembers out of reach of the report it returns', async () => {
    const api = client({ isAvailable: (_name, supervisor) => supervisor.minor === 0 });
    const { report } = await api.health();
    Object.assign(report?.protocol ?? {}, { minor: 5 });
    expect(api.offers('removeDefinition')).toBe(true);
  });

  it('goes by a later probe for the minor when its own is overtaken', async () => {
    let release = (): void => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    healthReply = { status: 200, body: { ...health(), protocol: { major: 1, minor: 1 } }, after: held };
    const api = client({ fieldMinors: { start: { applyUpdate: 1 } } });
    const pending = api.call('start', { ...onServer, applyUpdate: true });
    await vi.waitFor(() => {
      expect(paths()).toContain('/v1/health');
    });
    healthReply = undefined;
    await api.health();
    release();
    await pending;
    expect(seen.at(-1)).toEqual({ path: '/v1/start', body: onServer });
  });

  it.each(['before', 'after'])('drops a version refusal %s a request sent later succeeds', async (order) => {
    const gates = [0, 1].map(() => {
      let release = (): void => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      return { held, release };
    });
    const [refusal, success] = gates as [(typeof gates)[number], (typeof gates)[number]];
    const api = client();
    await api.health();
    answer = () => ({ status: 400, body: failure('unsupported-version'), after: refusal.held });
    const first = api.call('removeDefinition', onServer);
    await vi.waitFor(() => {
      expect(paths()).toHaveLength(2);
    });
    answer = () => ({ status: 200, body: { accepted: true }, after: success.held });
    const second = api.call('removeDefinition', onServer);
    await vi.waitFor(() => {
      expect(paths()).toHaveLength(3);
    });
    const arrivals = [
      async (): Promise<void> => {
        refusal.release();
        expect(await first).toEqual({ ok: false, problem: 'unsupported-version' });
      },
      async (): Promise<void> => {
        success.release();
        expect(await second).toMatchObject({ ok: true });
      },
    ];
    for (const arrive of order === 'before' ? arrivals : arrivals.reverse()) await arrive();
    expect(api.offers('removeDefinition')).toBe(true);
  });

  it('keeps a version refusal that a probe sent earlier answers after', async () => {
    let release = (): void => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const api = client();
    await api.health();
    healthReply = { status: 200, body: health(), after: held };
    const probed = api.health();
    await vi.waitFor(() => {
      expect(paths()).toHaveLength(2);
    });
    answer = () => ({ status: 400, body: failure('unsupported-version') });
    await api.call('removeDefinition', onServer);
    release();
    expect(await probed).toMatchObject({ connection: 'refused-version' });
    expect(api.offers('removeDefinition')).toBe(false);
  });

  it('offers health again once a probe succeeds', async () => {
    const api = client();
    await api.health();
    healthReply = { status: 501, body: failure('not-implemented') };
    await api.health();
    expect(api.offers('health')).toBe(false);
    healthReply = undefined;
    await api.health();
    expect(api.offers('health')).toBe(true);
  });

  it.each([
    ['', undefined],
    [', even after a failed probe', { status: 401, body: failure('unauthorized') }],
  ])('does not send once a later probe has shown another major%s', async (_case, failed) => {
    let release = (): void => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    healthReply = { status: 200, body: health(), after: held };
    const api = client();
    const pending = api.call('removeDefinition', onServer);
    await vi.waitFor(() => {
      expect(paths()).toContain('/v1/health');
    });
    healthReply = { status: 200, body: health(2) };
    await api.health();
    if (failed !== undefined) {
      healthReply = failed;
      await api.health();
    }
    release();
    expect(await pending).toEqual({ ok: false, problem: 'unsupported-version' });
    expect(api.offers('removeDefinition')).toBe(false);
    expect(paths()).not.toContain('/v1/removeDefinition');
    healthReply = undefined;
    expect(await api.call('removeDefinition', onServer)).toMatchObject({ ok: true });
  });

  it.each([{ retries: Infinity }, { retries: -1 }, { retryDelayMs: 0.5 }, { timeoutMs: 0 }])('refuses the limit %o', (extra) => {
    expect(() => client(extra)).toThrow(RangeError);
  });

  it('keeps the timeout it was built with', async () => {
    const options = { socketPath: socket(), secret: new Secret('correct-horse-battery-staple-secret'), log: log as never, timeoutMs: 1000 };
    const api = createSupervisorClient(options);
    options.timeoutMs = -1;
    expect(await api.call('removeDefinition', onServer)).toMatchObject({ ok: true });
  });

  it('ignores response fields a newer minor added', async () => {
    healthExtra = { added: true };
    answer = () => ({ status: 200, body: { accepted: true, added: 1 } });
    const api = client();
    expect(await api.health()).toEqual({ connection: 'connected', report: health() });
    expect(await api.call('removeDefinition', onServer)).toEqual({ ok: true, value: { accepted: true } });
  });

  it.each([0, -1, 1.5, Number.NaN, 2 ** 31])('refuses a timeout of %s', (timeoutMs) => {
    expect(() => client({ timeoutMs })).toThrow(RangeError);
  });

  it('reports a protocol upgrade as an invalid response', async () => {
    await close();
    server = createServer((request) => request.socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: x\r\nConnection: Upgrade\r\n\r\n'));
    await new Promise<void>((resolve) => server.listen(socket(), resolve));
    expect(await client({ timeoutMs: 1000 }).call('start', onServer)).toEqual({ ok: false, problem: 'invalid-response' });
  });

  it.each(['start', 'gracefulStop', 'restart', 'removeDefinition'] as const)('never sends %s again', async (name) => {
    answer = () => undefined;
    expect(await client({ timeoutMs: 50 }).call(name, onServer)).toEqual({ ok: false, problem: 'timeout' });
    expect(paths()).toEqual(['/v1/health', `/v1/${name}`]);
  });

  it.each(['refused', 'conflict'])('reports a registration answered %s once', async (code) => {
    answer = () => ({ status: 403, body: failure(code) });
    expect(await client().call('registerDefinition', onServer)).toEqual({ ok: false, problem: 'refused', code });
    expect(paths()).toEqual(['/v1/health', '/v1/registerDefinition']);
  });

  it('sends a read again a bounded number of times', async () => {
    answer = () => ({ status: 503, body: failure('busy') });
    expect(await client().call('listStates', {})).toEqual({ ok: false, problem: 'refused', code: 'busy' });
    expect(paths().filter((path) => path === '/v1/listStates')).toHaveLength(3);
  });

  it.each(['bad-request', 'unknown-operation'])('reads the version again after %s', async (code) => {
    answer = () => ({ status: 400, body: failure(code) });
    const api = client();
    expect(await api.call('start', onServer)).toEqual({ ok: false, problem: 'refused', code });
    await api.call('start', onServer);
    expect(paths()).toEqual(['/v1/health', '/v1/start', '/v1/health', '/v1/start']);
  });

  it.each([
    ['a body that does not match the operation', 200, { wrong: true }],
    ['an error that does not match the contract', 500, { wrong: true }],
    ['a body that is not JSON', 200, 'x'],
    ['a body over the limit', 200, 'x'.repeat(4 * 1024 * 1024 + 1)],
  ])('reports %s as an invalid response', async (_name, status, body) => {
    answer = () => ({ status, body });
    expect(await client().call('start', onServer)).toEqual({ ok: false, problem: 'invalid-response' });
  });

  it('logs neither the secret nor a request', async () => {
    answer = () => ({ status: 403, body: failure('refused') });
    await client().call('sendConsoleInput', { ...onServer, text: 'CONSOLE-TEXT' });
    expect(JSON.stringify(Object.values(log).flatMap((method) => method.mock.calls))).not.toMatch(/CONSOLE-TEXT|correct-horse/u);
  });
});
