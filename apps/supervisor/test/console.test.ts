import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, get, type IncomingMessage, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { HolderLine } from '@gsm/contract/launch';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { holderLines, openHolderConsole } from '../src/console/holder-stream.ts';
import { consoleHandlers, type ConsoleDeps } from '../src/console/stream.ts';
import { createConsoleFeed } from '../src/holder/feed.ts';
import { readHistory } from '../src/holder/history.ts';
import { sendStream, type Sink, type StreamSource } from '../src/ipc/stream.ts';
import type { DefinitionStore } from '../src/store/definitions.ts';

const AT = '2026-12-29T10:00:00.000Z';
const line = (seq: number, text = `line ${String(seq)}`): HolderLine => ({ seq, at: AT, text });
const entries = (...seqs: number[]): string => seqs.map((seq) => `${JSON.stringify(line(seq))}\n`).join('');

let dir: string;
let logs: string;
let servers: Server[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'gsm-console-'));
  logs = join(dir, 'logs', 'alpha');
  mkdirSync(logs, { recursive: true });
  servers = [];
});
afterEach(() => {
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
  rmSync(dir, { recursive: true, force: true });
});

const write = (name: string, text: string): void => { writeFileSync(join(logs, name), text); };
async function seqs(afterSeq: number, directory = logs): Promise<number[]> {
  const found: number[] = [];
  for await (const entry of readHistory(directory, afterSeq)) found.push(entry.seq);
  return found;
}

/**
 * A sink that keeps what it is sent, and whose client can be made to leave.
 * @returns The sink, what it got and how to leave.
 */
function collector(): { sink: Sink; items: { seq: number; serverId?: string }[]; leave: () => void } {
  const items: { seq: number; serverId?: string }[] = [];
  const gone = new AbortController();
  return {
    items,
    leave: () => { gone.abort(); },
    sink: {
      signal: gone.signal,
      send: (item) => {
        items.push(item as { seq: number });
        return Promise.resolve(!gone.signal.aborted);
      },
    },
  };
}

/**
 * Serves on a socket in the test's directory.
 * @param name - The socket's name.
 * @param handle - What answers.
 * @returns The path.
 */
async function serve(name: string, handle: Parameters<typeof createServer>[1]): Promise<string> {
  const server = createServer(handle);
  servers.push(server);
  const path = join(dir, name);
  await new Promise<void>((resolve) => server.listen(path, resolve));
  return path;
}

describe('reading a log back', () => {
  it('gives the lines of every file after a number, oldest first, once', async () => {
    write('console.2.log', entries(0, 1));
    write('console.1.log', `${entries(2, 3)}not an entry\n${entries(3)}`);
    write('console.log', `${entries(4, 5)}{"seq":6`);
    expect(await seqs(-1)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(await seqs(3)).toEqual([4, 5]);
    expect(await seqs(5)).toEqual([]);
  });

  it('keeps the older files when the current one is between two, and copes with a huge broken line', async () => {
    write('console.1.log', `${'x'.repeat(200_000)}\n${entries(1)}`);
    expect(await seqs(-1)).toEqual([1]);
  });

  it('passes over a name that a rotation has left free', async () => {
    write('console.2.log', entries(0, 1));
    write('console.log', entries(2));
    expect(await seqs(-1)).toEqual([0, 1, 2]);
  });

  it('keeps a file whose end does not tell its numbers, and reads it for what it has', async () => {
    write('console.1.log', `${entries(0, 1)}${'\n'.repeat(100_000)}`);
    write('console.log', entries(2));
    expect(await seqs(0)).toEqual([1, 2]);
  });

  it('reads no more files or bytes than it is allowed, and stops when told to', async () => {
    write('console.2.log', entries(0));
    write('console.1.log', entries(1));
    write('console.log', entries(2, 3));
    const read = async (limits: Parameters<typeof readHistory>[2]): Promise<number[]> => {
      const found: number[] = [];
      for await (const entry of readHistory(logs, -1, limits)) found.push(entry.seq);
      return found;
    };
    expect(await read({ files: 2 })).toEqual([1, 2, 3]);
    // The end of a file only, and none of the line cut there.
    expect(await read({ files: 1, fileBytes: entries(3).length + 5 })).toEqual([3]);
    const gone = new AbortController();
    gone.abort();
    expect(await read({ signal: gone.signal })).toEqual([]);
  });

  it('closes its files when it is returned before a line was asked for', async () => {
    write('console.log', entries(0));
    const open = (): number => readdirSync('/proc/self/fd').length;
    const before = open();
    const history = readHistory(logs, -1);
    expect(open()).toBe(before + 1);
    await history.return();
    expect(open()).toBe(before);
  });

  it('can be left part of the way', async () => {
    write('console.1.log', entries(0, 1));
    write('console.log', entries(2));
    const history = readHistory(logs, -1);
    expect((await history.next()).value).toMatchObject({ seq: 0 });
    expect((await history.return()).done).toBe(true);
  });

  it('reads nothing through a linked directory or a file that is not one', async () => {
    write('console.log', entries(0));
    symlinkSync(logs, join(dir, 'logs', 'beta'));
    expect(await seqs(-1, join(dir, 'logs', 'beta'))).toEqual([]);
    expect(await seqs(-1, join(dir, 'logs', 'gamma'))).toEqual([]);
    mkdirSync(join(logs, 'console.1.log'));
    expect(await seqs(-1)).toEqual([0]);
  });
});

describe('the console feed', () => {
  it('sends the log and then what is published, without repeats, until it closes', async () => {
    write('console.log', entries(0, 1));
    const feed = createConsoleFeed();
    feed.open(logs);
    const source = feed.stream(0);
    // Published before the log is read: in both, and sent once.
    feed.publish(line(1));
    const { sink, items } = collector();
    const done = source(sink);
    await vi.waitFor(() => { expect(items).toHaveLength(1); });
    feed.publish(line(2));
    await vi.waitFor(() => { expect(items.map((item) => item.seq)).toEqual([1, 2]); });
    feed.close();
    await done;
  });

  it('drops a client with too many empty lines waiting', async () => {
    const feed = createConsoleFeed();
    feed.open(logs);
    const source = feed.stream(-1);
    for (let seq = 0; seq <= 9000; seq += 1) feed.publish(line(seq, ''));
    const { sink, items } = collector();
    await expect(source(sink)).rejects.toMatchObject({ code: 'busy' });
    expect(items).toEqual([]);
  });

  it('refuses before there is a log and beyond its clients, and frees a place when one leaves', async () => {
    const feed = createConsoleFeed();
    expect(() => feed.stream(-1)).toThrow('busy');
    feed.open(logs);
    const clients = Array.from({ length: 4 }, () => ({ source: feed.stream(-1), ...collector() }));
    const done = clients.map(({ source, sink }) => source(sink));
    expect(() => feed.stream(-1)).toThrow('busy');
    clients[0]?.leave();
    await done[0];
    expect(() => feed.stream(-1)).not.toThrow();
    feed.close();
    await Promise.all(done);
  });

  it('drops a client that does not take its lines, without waiting on it', async () => {
    const feed = createConsoleFeed();
    feed.open(logs);
    const source = feed.stream(-1);
    let taken: (() => void) | undefined;
    const sent: unknown[] = [];
    const done = source({
      signal: new AbortController().signal,
      send: (item) => new Promise((resolve) => {
        sent.push(item);
        taken = () => { resolve(true); };
      }),
    });
    await sleep(10);
    feed.publish(line(0));
    await vi.waitFor(() => { expect(sent).toHaveLength(1); });
    // More than may wait while the first line is still not taken.
    for (let seq = 1; seq <= 300; seq += 1) feed.publish(line(seq, 'x'.repeat(4096)));
    taken?.();
    await expect(done).rejects.toMatchObject({ code: 'busy' });
    expect(sent).toHaveLength(1);
  });
});

describe('a stream over HTTP', () => {
  const connect = (path: string): Promise<IncomingMessage> => new Promise((resolve) => { get({ socketPath: path, path: '/' }, resolve); });

  it('drops a client that stops reading', async () => {
    const outcome = vi.fn();
    const source: StreamSource = async (sink) => {
      const big = 'x'.repeat(64 * 1024);
      while (await sink.send(big));
      outcome(sink.signal.aborted);
    };
    const path = await serve('slow.sock', (_request, response) => { void sendStream(response, {}, source, 100); });
    const response = await connect(path);
    response.on('error', () => undefined);
    response.pause();
    await vi.waitFor(() => { expect(outcome).toHaveBeenCalled(); }, { timeout: 5000 });
    response.destroy();
  });

  it('waits for a client that is only slow, and tells the source when it leaves', async () => {
    const left = vi.fn();
    let sent = 0;
    const source: StreamSource = async (sink) => {
      while (await sink.send('x'.repeat(64 * 1024))) sent += 1;
      left();
    };
    const path = await serve('ok.sock', (_request, response) => { void sendStream(response, {}, source, 5000); });
    const response = await connect(path);
    response.pause();
    await sleep(200);
    response.resume();
    await vi.waitFor(() => { expect(sent).toBeGreaterThan(200); }, { timeout: 5000 });
    response.destroy();
    await vi.waitFor(() => { expect(left).toHaveBeenCalled(); });
  });
});

describe('a client dropped while it is sent the log', () => {
  it('is sent no more of it', async () => {
    write('console.log', entries(0, 1, 2));
    const feed = createConsoleFeed();
    feed.open(logs);
    let taken: (() => void) | undefined;
    const sent: unknown[] = [];
    const done = feed.stream(-1)({
      signal: new AbortController().signal,
      send: (item) => new Promise((resolve) => {
        sent.push(item);
        taken = () => { resolve(true); };
      }),
    });
    await vi.waitFor(() => { expect(sent).toHaveLength(1); });
    for (let seq = 3; seq <= 303; seq += 1) feed.publish(line(seq, 'x'.repeat(4096)));
    taken?.();
    await expect(done).rejects.toMatchObject({ code: 'busy' });
    expect(sent).toHaveLength(1);
  });
});

describe('a holder that sends what it should not', () => {
  const lines = async (body: string | undefined, status = 200): Promise<number[] | undefined> => {
    const path = await serve(`${String(servers.length)}.sock`, (_request, response) => {
      response.writeHead(status);
      if (body === undefined) response.destroy();
      else response.end(body);
    });
    const answer = await openHolderConsole(path, -1, new AbortController().signal);
    if (answer === undefined || answer === 'gone') return undefined;
    const found: number[] = [];
    for await (const entry of holderLines(answer)) found.push(entry.seq);
    return found;
  };

  it('is read only as far as it makes sense', async () => {
    expect(await lines(`${entries(0)}nonsense\n${entries(1)}`)).toEqual([0]);
    expect(await lines(`${entries(0)}${'x'.repeat(100_000)}`)).toEqual([0]);
    expect(await lines(`${'x'.repeat(100_000)}\n${entries(1)}`)).toEqual([]);
    expect(await lines('', 503)).toBeUndefined();
    expect(await openHolderConsole(join(dir, 'none.sock'), -1, new AbortController().signal)).toBe('gone');
  });
});

describe('streamConsole', () => {
  let registrationId: string | undefined;
  const deps = (): ConsoleDeps => ({
    store: { read: () => Promise.resolve(registrationId === undefined ? undefined : { registrationId }) } as unknown as DefinitionStore,
    gameStateDir: dir,
    consoleDir: dir,
    log: { error: vi.fn() } as never,
    caps: { logFiles: 5, logFileBytes: 1024 * 1024 },
    pollConsoleMs: 20,
  });
  const open = (request: object = {}): Promise<StreamSource> => consoleHandlers(deps()).streamConsole?.({ serverId: 'alpha', ...request }) as Promise<StreamSource>;

  beforeEach(() => {
    registrationId = 'one';
  });

  it('refuses a server that is not registered', async () => {
    registrationId = undefined;
    await expect(open()).rejects.toMatchObject({ code: 'unknown-server' });
  });

  it('follows the log, then a holder, then the log again, sending no line twice', async () => {
    write('console.log', entries(0, 1));
    const { sink, items } = collector();
    const done = (await open({ afterSeq: 0 }))(sink);
    await vi.waitFor(() => { expect(items).toEqual([{ serverId: 'alpha', ...line(1) }]); });
    // A holder that repeats what was sent and has more, as after a new start.
    await serve('alpha.sock', (_request, response) => { response.end(entries(1, 2)); });
    await vi.waitFor(() => { expect(items.map((item) => item.seq)).toEqual([1, 2]); });
    servers.pop()?.close();
    write('console.log', entries(0, 1, 2, 3));
    await vi.waitFor(() => { expect(items.map((item) => item.seq)).toEqual([1, 2, 3]); });
    // Another registration of the ID ends the stream.
    registrationId = 'two';
    await done;
    expect(items).toHaveLength(3);
  });

  it('stops in the middle of a holder’s lines once the registration is gone', async () => {
    let seq = 0;
    await serve('alpha.sock', (_request, response) => {
      const timer = setInterval(() => { response.write(entries(seq++)); }, 5);
      response.on('close', () => { clearInterval(timer); });
    });
    const { sink, items } = collector();
    const done = (await open())(sink);
    await vi.waitFor(() => { expect(items.length).toBeGreaterThan(2); });
    registrationId = undefined;
    await done;
  });

  it('ends once the registration is gone though its holder says nothing more', async () => {
    let closed = false;
    await serve('alpha.sock', (_request, response) => {
      response.write(entries(0));
      response.on('close', () => { closed = true; });
    });
    const { sink, items } = collector();
    const done = (await open())(sink);
    await vi.waitFor(() => { expect(items).toHaveLength(1); });
    registrationId = 'two';
    await done;
    await vi.waitFor(() => { expect(closed).toBe(true); });
  });

  it('ends when its client leaves', async () => {
    write('console.log', entries(0));
    const { sink, items, leave } = collector();
    const done = (await open())(sink);
    await vi.waitFor(() => { expect(items).toHaveLength(1); });
    leave();
    await done;
  });

  it('waits while a holder does not give its console', async () => {
    await serve('alpha.sock', (_request, response) => { response.writeHead(503).end(); });
    const { sink, items, leave } = collector();
    const done = (await open())(sink);
    await sleep(100);
    expect(items).toEqual([]);
    leave();
    await done;
  });
});
