import { spawn } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Registration } from '@gsm/contract';
import { definitionHash, parseHolderRecord, type HolderRecord } from '@gsm/contract/launch';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listensOn } from '../src/holder/listening.ts';
import { run } from '../src/holder/main.ts';
import { createReadiness } from '../src/holder/readiness.ts';
import type { Logger } from '@gsm/contract/runtime';

const uid = process.getuid?.() ?? 0;
const START = '11111111-1111-4111-8111-111111111111';
/** Ends once the test says so, so that readiness can be looked for while the game runs. */
const UNTIL_RELEASED = "const { existsSync } = require('node:fs'); setInterval(() => { if (existsSync('release')) process.exit(0); }, 20);";

/**
 * @returns A port nothing listens on just now.
 */
async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as { port: number };
  server.close();
  await once(server, 'close');
  return port;
}

describe('readiness in the holder', () => {
  let dir: string;
  let install: string;
  let env: NodeJS.ProcessEnv;
  let ending: Promise<number> | undefined;

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'gsm-ready-')));
    install = join(dir, 'install');
    for (const name of ['install', 'state/launch', 'state/start', 'game']) mkdirSync(join(dir, name), { recursive: true });
    writeFileSync(join(dir, 'policy.json'), JSON.stringify({ runtimes: { node: process.execPath, sh: '/bin/sh' } }), { mode: 0o600 });
    env = { GSM_STATE_DIR: join(dir, 'state'), GSM_GAME_STATE_DIR: join(dir, 'game'), GSM_POLICY_PATH: join(dir, 'policy.json'), GSM_CONSOLE_DIR: dir };
    ending = undefined;
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  });
  afterEach(async () => {
    writeFileSync(join(install, 'release'), '');
    await ending;
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  const hold = (change: Partial<Registration['definition']>, redactOutput: Registration['consoleFilter']['redactOutput'] = []): Promise<number> => {
    const stored: Registration = {
      definition: {
        executable: 'node',
        arguments: ['-e', UNTIL_RELEASED],
        workingDirectory: '.',
        environment: {},
        limits: {},
        ports: [],
        readiness: { kind: 'log-line', pattern: 'Done', anchored: false, timeoutMs: 1000 },
        stop: { kind: 'none' },
        expectedRestartExitCodes: [],
        preStart: { kind: 'none' },
        probe: { kind: 'none' },
        ...change,
      },
      consoleFilter: { refuseInput: [], redactOutput },
      directories: { install, data: install },
    };
    const { dev, ino } = statSync(install, { bigint: true });
    const directory = { path: install, device: String(dev), inode: String(ino) };
    writeFileSync(join(dir, 'state/launch/alpha.json'), JSON.stringify({ schemaVersion: 1, serverId: 'alpha', definitionHash: definitionHash(stored), registration: stored }));
    writeFileSync(
      join(dir, 'state/start/alpha.json'),
      JSON.stringify({ schemaVersion: 1, serverId: 'alpha', startId: START, definitionHash: definitionHash(stored), directories: { install: directory, data: directory, working: directory }, applyUpdate: false }),
    );
    ending = run(['alpha'], env, uid);
    return ending;
  };

  const recordPath = (): string => join(dir, 'game/runs/alpha', `${START}.json`);
  const record = (): HolderRecord => {
    const parsed = parseHolderRecord('alpha', readFileSync(recordPath(), 'utf8'));
    if (parsed.kind !== 'ok') throw new Error(parsed.kind);
    return parsed.record;
  };
  const ready = (): Promise<void> => vi.waitFor(() => { expect(record().readyAt).toBeDefined(); }, { timeout: 5000 });
  const printing = (...lines: string[]): string[] => ['-e', `${lines.map((line) => `console.log(${JSON.stringify(line)});`).join('')}${UNTIL_RELEASED}`];

  it.each<[string, boolean, string]>([
    ['a line that holds the pattern', false, '[12:00] Done (3.2s)!'],
    ['a line that starts with an anchored pattern, colour codes aside', true, '\u001B[32mDone (3.2s)!'],
  ])('records readiness for %s', async (_what, anchored, line) => {
    void hold({ arguments: printing(line), readiness: { kind: 'log-line', pattern: 'Done', anchored, timeoutMs: 1000 } });
    await ready();
    expect(record()).not.toHaveProperty('unrecordable');
  });

  // Printed by the game's own code, as an argument may hold 1024 characters.
  it.each<[string, number, number]>([
    ['past what the log keeps of a line', 20_000, 0],
    ['across the edge of what is kept to look in', 8190, 20_000],
  ])('finds the pattern %s', async (_what, before, after) => {
    void hold({ arguments: ['-e', `console.log('x'.repeat(${String(before)}) + 'Done' + 'x'.repeat(${String(after)})); ${UNTIL_RELEASED}`] });
    await ready();
  });

  // Each write is drained first, so the holder reads the signal in more than one piece.
  const writing = (...pieces: string[]): string[] => [
    '-e',
    `const pieces = [${pieces.join(',')}]; const next = () => { const piece = pieces.shift(); if (piece !== undefined) process.stdout.write(piece, () => setTimeout(next, 50)); }; next(); ${UNTIL_RELEASED}`,
  ];

  it('finds the pattern split by more control characters than are kept to look in', async () => {
    void hold({ arguments: writing(String.raw`'x'.repeat(5000) + 'D' + '\u0001'.repeat(20000)`, String.raw`'one\n'`) });
    await ready();
  });

  it('does not find the pattern inside a terminal sequence longer than what is kept', async () => {
    const ended = hold({ arguments: writing(String.raw`'\u001B]0;' + 'x'.repeat(20000)`, String.raw`'Done\u0007end\n'`) });
    await vi.waitFor(() => { expect(readFileSync(join(dir, 'game/logs/alpha/console.log'), 'utf8')).toContain('"'); }, { timeout: 5000 });
    writeFileSync(join(install, 'release'), '');
    expect(await ended).toBe(0);
    expect(record()).not.toHaveProperty('readyAt');
  });

  it('runs nothing for a pattern with no visible text, which every line would match', async () => {
    expect(await hold({ readiness: { kind: 'log-line', pattern: '\u001B[32m', anchored: false, timeoutMs: 1000 } })).toBe(65);
    expect(existsSync(recordPath())).toBe(false);
  });

  it('matches the line as the game wrote it, before it is redacted', async () => {
    void hold({ arguments: printing('token: Done') }, [{ afterPrefix: 'token: ' }]);
    await ready();
  });

  it('does not count an anchored pattern in the middle of a line', async () => {
    const ended = hold({ arguments: printing('not Done', 'end'), readiness: { kind: 'log-line', pattern: 'Done', anchored: true, timeoutMs: 1000 } });
    await vi.waitFor(() => { expect(readFileSync(join(dir, 'game/logs/alpha/console.log'), 'utf8')).toContain('end'); }, { timeout: 5000 });
    writeFileSync(join(install, 'release'), '');
    expect(await ended).toBe(0);
    expect(record()).not.toHaveProperty('readyAt');
  });

  it.each<['tcp' | 'udp', (port: number) => string]>([
    ['tcp', (port) => `require('node:net').createServer().listen(${String(port)}, '127.0.0.1');`],
    ['udp', (port) => `require('node:dgram').createSocket('udp4').bind(${String(port)}, '127.0.0.1');`],
  ])('records readiness once the game listens on a %s port', async (protocol, listen) => {
    const port = await freePort();
    void hold({
      arguments: ['-e', `setTimeout(() => { ${listen(port)} }, 300); ${UNTIL_RELEASED}`],
      ports: [{ name: 'game', protocol, purpose: 'game', exposure: 'loopback', default: port }],
      readiness: { kind: 'port-listening', port: 'game', timeoutMs: 1000 },
    });
    await vi.waitFor(() => { expect(existsSync(recordPath())).toBe(true); });
    expect(record()).not.toHaveProperty('readyAt');
    await ready();
  });

  it('records the program a launcher execs before it is ready', async () => {
    const script = `console.log('Done'); ${UNTIL_RELEASED}`;
    void hold({ executable: 'sh', arguments: ['-c', 'sleep 0.3; exec "$0" -e "$1"', process.execPath, script] });
    await ready();
    const { dev, ino } = statSync(process.execPath, { bigint: true });
    expect(record().game).toMatchObject({ executable: { device: String(dev), inode: String(ino) }, argv: [process.execPath, '-e', script] });
  });

  it('marks a run whose ready game cannot be recorded, and does not call it ready', async () => {
    const script = `console.log('Done'); ${UNTIL_RELEASED}`;
    void hold({ executable: 'sh', arguments: ['-c', 'sleep 0.3; exec "$0" -e "$1" "$(printf %5000s x)"', process.execPath, script] });
    await vi.waitFor(() => { expect(record().unrecordable).toBe(true); }, { timeout: 5000 });
    expect(record()).not.toHaveProperty('readyAt');
  });

  // The store refuses a registration above this, and the launch schema an argument above 1024 characters.
  it('can record the game of the largest registration the supervisor stores', async () => {
    const large = Array.from({ length: 155 }, () => '\u0001'.repeat(1024));
    void hold({ arguments: ['-e', UNTIL_RELEASED, ...large] });
    await vi.waitFor(() => { expect(record().game?.argv).toHaveLength(large.length + 3); }, { timeout: 5000 });
  });
});

describe('createReadiness', () => {
  /** A logger for a watch that should log nothing; asserted here, where no parameter type is there to accept it. */
  const silent = {} as unknown as Logger;

  it('dates readiness from when the signal was seen, not from when it is recorded', async () => {
    const added: Partial<HolderRecord>[] = [];
    const log = { add: (change: Partial<HolderRecord>) => Promise.resolve(void added.push(change)), confirm: () => Promise.resolve() };
    const readiness = createReadiness({ readiness: { kind: 'log-line', pattern: 'Done', anchored: false, timeoutMs: 1000 }, ports: [] }, silent);
    const scan = readiness.scanner();
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)']);
    readiness.attach(child, log);
    scan('Done', true);
    const seen = Date.now();
    // Holds up everything that follows the signal.
    while (Date.now() < seen + 50);
    await vi.waitFor(() => { expect(added).toHaveLength(1); });
    expect(Date.parse(added[0]?.readyAt ?? '')).toBeLessThanOrEqual(seen);
    await readiness.close();
    child.kill('SIGKILL');
  });
});

describe('listensOn', () => {
  it("counts only the process's own sockets, and those of what it started", async () => {
    const socket = createSocket('udp4');
    socket.bind(0, '127.0.0.1');
    await once(socket, 'listening');
    const { port } = socket.address();
    try {
      expect(listensOn(process.pid, 'udp', port)).toBe(true);
      expect(listensOn(process.ppid, 'udp', port)).toBe(true);
      expect(listensOn(2 ** 30, 'udp', port)).toBe(false);
      expect(listensOn(process.pid, 'tcp', port)).toBe(false);
    } finally {
      socket.close();
    }
  });
});
