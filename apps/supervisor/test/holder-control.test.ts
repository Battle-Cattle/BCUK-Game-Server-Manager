import { spawn, type ChildProcess } from 'node:child_process';
import type * as ChildProcesses from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { createServer, Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { Registration } from '@gsm/contract';
import { definitionHash, isHolderResponse, parseHolderRecord, type HolderRecord, type HolderResponse } from '@gsm/contract/launch';
import { createLogger } from '@gsm/contract/runtime';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { askHolder } from '../src/holder/client.ts';
import { createRunControl, type RunControl } from '../src/holder/control.ts';
import { createConsoleFeed } from '../src/holder/feed.ts';
import { holderLines, openHolderConsole } from '../src/console/holder-stream.ts';
import { run } from '../src/holder/main.ts';
import { openRunLog, type RunLog } from '../src/holder/record.ts';
import { holderSocketPath } from '../src/holder/socket-path.ts';
import { runStopHelper } from '../src/holder/stop-helper.ts';
import { identifyOwnProcess } from '../src/identity/proc.ts';
import * as files from '../src/store/files.ts';

vi.mock('../src/store/files.ts', async (original) => {
  const real = await original<typeof files>();
  return { ...real, writeFileAtomically: vi.fn(real.writeFileAtomically) };
});

vi.mock('node:child_process', async (original) => {
  const real = await original<typeof ChildProcesses>();
  return { ...real, spawn: vi.fn(real.spawn) };
});

const uid = process.getuid?.() ?? 0;
const START = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const ATTEMPT = '33333333-3333-4333-8333-333333333333';
const NEXT_ATTEMPT = '44444444-4444-4444-8444-444444444444';
const ACTOR = { userId: 'u1', role: 'admin', requestId: 'r1' };
const PROTOCOL = { major: 1, minor: 0 };

/**
 * A game that notes what reaches it. With `obey` it saves and ends on `save-and-quit` or `SIGINT`; with
 * `ignore` it goes on. `SIGTERM` never ends it. It gives up by itself after a while.
 */
const GAME = `
const { appendFileSync, writeFileSync } = require('node:fs');
const obey = process.argv[1] === 'obey';
const note = (what) => appendFileSync('got.log', what + '\\n');
const quit = () => { if (obey) setTimeout(() => { writeFileSync('saved', ''); process.exit(0); }, 600); };
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => { note(line); if (line.startsWith('say ')) console.log(line.slice(4)); if (line === 'save-and-quit') quit(); });
process.on('SIGINT', () => { note('SIGINT'); quit(); });
process.on('SIGTERM', () => note('SIGTERM'));
writeFileSync('up', '');
setTimeout(() => process.exit(9), 30000);
`;

type Stop = Registration['definition']['stop'];
type Attestation = HolderResponse<'attest'>;

const byCommand: Stop = { kind: 'stdin-command', command: 'save-and-quit', timeoutMs: 1000 };
const bySignal: Stop = { kind: 'signal', signal: 'SIGINT', timeoutMs: 1000 };

describe('the holder socket', () => {
  let dir: string;
  let install: string;
  let env: NodeJS.ProcessEnv;
  let socket: string;
  let games: { pid: number; startTicks: string }[];
  let processes: ChildProcess[];
  let holding: Promise<number> | undefined;

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'gsm-ctl-')));
    install = join(dir, 'install');
    for (const name of ['install', 'state/launch', 'state/start', 'game']) mkdirSync(join(dir, name), { recursive: true });
    writeFileSync(join(dir, 'policy.json'), JSON.stringify({ runtimes: { node: process.execPath } }), { mode: 0o600 });
    env = { GSM_STATE_DIR: join(dir, 'state'), GSM_GAME_STATE_DIR: join(dir, 'game'), GSM_POLICY_PATH: join(dir, 'policy.json'), GSM_CONSOLE_DIR: dir };
    socket = holderSocketPath(dir, 'alpha');
    games = [];
    processes = [];
    holding = undefined;
    vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  });
  afterEach(async () => {
    // Only the same process: the PID of a game that has ended may be another's by now.
    for (const { pid, startTicks } of games) {
      if (identifyOwnProcess(pid)?.startTicks !== startTicks) continue;
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Ended since the check.
      }
    }
    for (const child of processes) child.kill('SIGKILL');
    await holding;
    vi.restoreAllMocks();
    vi.mocked(spawn).mockClear();
    rmSync(dir, { recursive: true, force: true });
  });

  const identity = (path: string): { path: string; device: string; inode: string } => {
    const { dev, ino } = statSync(path, { bigint: true });
    return { path, device: String(dev), inode: String(ino) };
  };

  const handOver = (stop: Stop, mode: 'obey' | 'ignore' = 'obey'): void => {
    const registration: Registration = {
      definition: {
        executable: 'node',
        arguments: ['-e', GAME, '--', mode],
        workingDirectory: '.',
        environment: {},
        limits: {},
        ports: [],
        readiness: { kind: 'log-line', pattern: 'ready', anchored: false, timeoutMs: 1000 },
        stop,
        expectedRestartExitCodes: [],
        preStart: { kind: 'none' },
        probe: { kind: 'none' },
      },
      // The holder's own stop command is not filtered.
      consoleFilter: { refuseInput: [{ match: 'exact', text: 'save-and-quit' }], redactOutput: [] },
      directories: { install, data: install },
    };
    const directory = identity(install);
    const hash = definitionHash(registration);
    writeFileSync(join(dir, 'state/launch/alpha.json'), JSON.stringify({ schemaVersion: 1, serverId: 'alpha', definitionHash: hash, registration }));
    writeFileSync(
      join(dir, 'state/start/alpha.json'),
      JSON.stringify({ schemaVersion: 1, serverId: 'alpha', startId: START, definitionHash: hash, directories: { install: directory, data: directory, working: directory }, applyUpdate: false }),
    );
  };

  const recordPath = (): string => join(dir, 'game/runs/alpha', `${START}.json`);
  const record = (): HolderRecord => {
    const parsed = parseHolderRecord('alpha', readFileSync(recordPath(), 'utf8'));
    if (parsed.kind !== 'ok') throw new Error(parsed.kind);
    return parsed.record;
  };
  const got = (): string[] => (existsSync(join(install, 'got.log')) ? readFileSync(join(install, 'got.log'), 'utf8').split('\n').filter(Boolean) : []);

  const attest = async (): Promise<Attestation | undefined> => {
    const answer = await askHolder(socket, 'attest', {}, 5000);
    return answer.kind === 'ok' && isHolderResponse('attest', answer.body) ? answer.body : undefined;
  };

  // Until the holder answers for a game that has set up its handlers.
  const ready = async (): Promise<Attestation> => {
    let answer = await attest();
    while (answer?.game === undefined || !existsSync(join(install, 'up'))) {
      await sleep(50);
      answer = await attest();
    }
    games.push(answer.game);
    return answer;
  };

  const start = async (stop: Stop, mode: 'obey' | 'ignore' = 'obey'): Promise<Attestation> => {
    handOver(stop, mode);
    holding = run(['alpha'], env, uid);
    return ready();
  };

  // The holder as systemd runs it: its own process. Only the policy file's owner differs from production.
  const startProcess = async (stop: Stop, mode: 'obey' | 'ignore' = 'obey'): Promise<ChildProcess> => {
    handOver(stop, mode);
    const entry = fileURLToPath(new URL('../src/holder/main.ts', import.meta.url));
    const script = `process.exit(await (await import(${JSON.stringify(entry)})).run(['alpha'], process.env, ${String(uid)}))`;
    const holder = spawn(process.execPath, ['--conditions=gsm-source', '--input-type=module', '-e', script], { env, stdio: 'ignore' });
    processes.push(holder);
    await ready();
    return holder;
  };

  const helperProcess = (): ChildProcess => {
    const entry = fileURLToPath(new URL('../src/holder/stop-helper.ts', import.meta.url));
    const helper = spawn(process.execPath, ['--conditions=gsm-source', entry, 'alpha'], { env, stdio: 'ignore' });
    processes.push(helper);
    return helper;
  };

  const exitOf = async (child: ChildProcess): Promise<number | null> => {
    if (child.exitCode === null && child.signalCode === null) await once(child, 'exit');
    return child.exitCode;
  };

  const stopRun = (attemptId = ATTEMPT, startId = START): ReturnType<typeof askHolder> => askHolder(socket, 'stop', { startId, attemptId, actor: ACTOR }, 5000);

  it('attests the executables and command line of itself and the game', async () => {
    const attestation = await start(byCommand);
    const { dev, ino } = statSync(process.execPath, { bigint: true });
    const executable = { device: String(dev), inode: String(ino) };
    expect(attestation).toMatchObject({ protocol: PROTOCOL, startId: START, holder: { pid: process.pid, executable }, game: { executable, argv: [process.execPath, '-e', GAME, '--', 'obey'] } });
    expect(statSync(socket).mode & 0o777).toBe(0o660);
    await vi.waitFor(() => { expect(record().game).toEqual(attestation.game); });
  });

  it.each([
    ['a console command', byCommand, 'save-and-quit'],
    ['a signal', bySignal, 'SIGINT'],
  ])('stops the game by %s, on record before it is acknowledged', async (_name, stop, seen) => {
    await start(stop);
    expect(await stopRun()).toEqual({ kind: 'ok', body: { accepted: true } });
    expect(record().stopAccepted).toMatchObject({ attemptId: ATTEMPT, actor: ACTOR });
    expect(existsSync(join(install, 'saved'))).toBe(false);
    expect(await holding).toBe(0);
    expect(got()).toEqual([seen]);
    expect(record()).toMatchObject({ stopAccepted: { attemptId: ATTEMPT }, exit: { code: 0 } });
    expect(existsSync(socket)).toBe(false);
  });

  it.each([
    ['a console command', byCommand],
    ['a signal', bySignal],
  ])('leaves a game that ignores %s running, and tries again only for a new attempt', async (_name, stop) => {
    const { game } = await start(stop, 'ignore');
    await stopRun();
    await stopRun();
    await vi.waitFor(() => { expect(got()).toHaveLength(1); });
    await stopRun(NEXT_ATTEMPT);
    await vi.waitFor(() => { expect(got()).toHaveLength(2); });
    // A late repeat of the first attempt is not sent again.
    await stopRun();
    await sleep(300);
    expect(got()).toHaveLength(2);
    expect(record().stopAccepted?.attemptId).toBe(NEXT_ATTEMPT);
    expect((await attest())?.game).toEqual(game);
  });

  it('takes a stop off the record when the game closed its input before it could be sent', async () => {
    await start(byCommand, 'ignore');
    await vi.waitFor(() => { expect(record().game).toBeDefined(); });
    const real = (await vi.importActual<typeof files>('../src/store/files.ts')).writeFileAtomically;
    const game = vi.mocked(spawn).mock.results[0]?.value as ChildProcess;
    vi.mocked(files.writeFileAtomically).mockImplementationOnce(async (...args) => {
      await real(...args);
      game.stdin?.destroy();
    });
    expect(await stopRun()).toEqual({ kind: 'refused', code: 'conflict' });
    expect(record().stopAccepted).toBeUndefined();
    expect(got()).toEqual([]);
  });

  it('leaves an unsent stop out of later writes when taking it off the record fails', async () => {
    await start(byCommand, 'ignore');
    await vi.waitFor(() => { expect(record().game).toBeDefined(); });
    const real = (await vi.importActual<typeof files>('../src/store/files.ts')).writeFileAtomically;
    const game = vi.mocked(spawn).mock.results[0]?.value as ChildProcess;
    vi.mocked(files.writeFileAtomically)
      .mockImplementationOnce(async (...args) => {
        await real(...args);
        game.stdin?.destroy();
      })
      .mockRejectedValueOnce(new Error('disk full'));
    expect(await stopRun()).toEqual({ kind: 'refused', code: 'conflict' });
    process.kill(games[0]?.pid ?? 0, 'SIGKILL');
    await holding;
    expect(record().exit).toBeDefined();
    expect(record().stopAccepted).toBeUndefined();
  });

  it('refuses another major, another start and a malformed request before doing anything', async () => {
    await start(byCommand);
    const post = (path: string, body: string): Promise<{ status: number | undefined; text: string }> =>
      new Promise((resolve, reject) => {
        const sent = request({ socketPath: socket, method: 'POST', path }, (response) => {
          let text = '';
          response.on('data', (chunk: Buffer) => (text += chunk.toString()));
          response.on('end', () => { resolve({ status: response.statusCode, text }); });
        });
        sent.on('error', reject);
        sent.end(body);
      });
    const stop = { protocol: PROTOCOL, startId: START, attemptId: ATTEMPT, actor: ACTOR };
    const later = await post('/v1/stop', JSON.stringify({ ...stop, protocol: { major: 2, minor: 0 }, extra: true }));
    expect(later.status).toBe(426);
    expect(JSON.parse(later.text)).toMatchObject({ error: { code: 'unsupported-version', supported: PROTOCOL } });
    expect((await post('/v1/shutdown', JSON.stringify({ protocol: { major: 2, minor: 0 } }))).status).toBe(426);
    expect(await stopRun(ATTEMPT, OTHER)).toEqual({ kind: 'refused', code: 'conflict' });
    expect((await post('/v1/stop', JSON.stringify({ ...stop, extra: true }))).status).toBe(400);
    expect((await post('/v1/stop', '{')).status).toBe(400);
    expect((await post('/v1/stop', 'null')).status).toBe(400);
    // Room for the longest input written as escapes, and no more.
    expect((await post('/v1/stop', 'x'.repeat(13_000))).status).toBe(400);
    expect((await post('/v1/stop', 'x'.repeat(17_000))).status).toBe(413);
    expect((await post('/v1/restart', '{}')).status).toBe(404);
    expect((await post('/v1/constructor', '{}')).status).toBe(404);
    expect(record().stopAccepted).toBeUndefined();
    expect(got()).toEqual([]);
  });

  it('refuses a stop it cannot record, sends nothing and never records it later', async () => {
    await start(byCommand);
    await vi.waitFor(() => { expect(record().game).toBeDefined(); });
    vi.mocked(files.writeFileAtomically).mockRejectedValueOnce(new Error('disk full'));
    expect(await stopRun()).toEqual({ kind: 'refused', code: 'internal' });
    expect(got()).toEqual([]);
    // Ends the game some other way, so another write follows the refused one.
    process.kill(games[0]?.pid ?? 0, 'SIGKILL');
    await holding;
    expect(record().exit).toBeDefined();
    expect(record().stopAccepted).toBeUndefined();
  });

  it('for `ExecStop`, waits for the game to save and the holder to end', async () => {
    const holder = await startProcess(byCommand);
    const helper = helperProcess();
    expect(await exitOf(helper)).toBe(0);
    expect(existsSync(join(install, 'saved'))).toBe(true);
    expect(existsSync(socket)).toBe(false);
    expect(await exitOf(holder)).toBe(0);
    expect(record()).toMatchObject({ exit: { code: 0 } });
    expect(record().stopAccepted).toMatchObject({ attemptId: expect.any(String) as string });
    expect(record().stopAccepted).not.toHaveProperty('actor');
  }, 20_000);

  it('for `ExecStop` of a game that ignores the stop, goes on waiting', async () => {
    await startProcess(byCommand, 'ignore');
    const helper = helperProcess();
    await vi.waitFor(() => { expect(got()).toEqual(['save-and-quit']); }, { timeout: 5000 });
    await sleep(1000);
    expect(helper.exitCode).toBeNull();
  }, 20_000);

  it('for `ExecStop`, waits for a game that outlives its holder', async () => {
    const holder = await startProcess(byCommand, 'ignore');
    const helper = helperProcess();
    await vi.waitFor(() => { expect(got()).toEqual(['save-and-quit']); }, { timeout: 5000 });
    holder.kill('SIGKILL');
    await exitOf(holder);
    await sleep(1000);
    expect(helper.exitCode).toBeNull();
    process.kill(games[0]?.pid ?? 0, 'SIGKILL');
    expect(await exitOf(helper)).toBe(0);
  }, 20_000);

  it('logs an error of the listening socket and goes on serving', async () => {
    const listen = vi.spyOn(Server.prototype, 'listen');
    await start(byCommand);
    const server = listen.mock.contexts[0] as Server;
    server.emit('error', Object.assign(new Error('accept'), { code: 'EMFILE' }));
    expect(await attest()).toBeDefined();
  });

  it('runs the stop strategy on `SIGTERM`, once', async () => {
    const holder = await startProcess(bySignal, 'ignore');
    holder.kill('SIGTERM');
    holder.kill('SIGTERM');
    await vi.waitFor(() => { expect(got()).toEqual(['SIGINT']); });
    expect(await askHolder(socket, 'shutdown', {}, 5000)).toEqual({ kind: 'ok', body: { accepted: true, childPid: games[0]?.pid } });
    await sleep(300);
    expect(got()).toEqual(['SIGINT']);
    expect(holder.exitCode).toBeNull();
  }, 20_000);

  it('keeps the supervisor stop on record when systemd stops the unit after it', async () => {
    await start(byCommand, 'ignore');
    await stopRun();
    expect(await askHolder(socket, 'shutdown', {}, 5000)).toMatchObject({ kind: 'ok' });
    await vi.waitFor(() => { expect(got()).toHaveLength(2); });
    expect(record().stopAccepted?.attemptId).toBe(ATTEMPT);
  });

  it('sends nothing for the strategy `none`, to a request or a `SIGTERM`', async () => {
    const holder = await startProcess({ kind: 'none' });
    expect(await stopRun()).toEqual({ kind: 'refused', code: 'refused' });
    expect(await runStopHelper(['alpha'], env)).toBe(0);
    holder.kill('SIGTERM');
    await sleep(500);
    expect(got()).toEqual([]);
    expect((await attest())?.game).toBeDefined();
    expect(record().stopAccepted).toBeUndefined();
  }, 20_000);

  it('does not start a game once systemd has asked for a stop', async () => {
    handOver(byCommand);
    const before = process.listeners('SIGTERM');
    holding = run(['alpha'], env, uid);
    let listener: (() => void) | undefined;
    while (listener === undefined) {
      await new Promise((resolve) => setImmediate(resolve));
      listener = process.listeners('SIGTERM').find((added) => !before.includes(added)) as (() => void) | undefined;
    }
    listener();
    expect(await holding).toBe(0);
    expect(existsSync(join(install, 'up'))).toBe(false);
    expect(record().game).toBeUndefined();
    expect(process.listeners('SIGTERM')).toEqual(before);
  });

  it('replaces the socket a killed holder left behind', async () => {
    const holder = await startProcess(byCommand);
    holder.kill('SIGKILL');
    await exitOf(holder);
    expect(existsSync(socket)).toBe(true);
    rmSync(recordPath());
    rmSync(join(install, 'up'));
    holding = run(['alpha'], env, uid);
    await ready();
    expect((await attest())?.holder.pid).toBe(process.pid);
  }, 20_000);

  // A holder that gives one answer per request and then stops listening, so it dies with its game alive.
  const dyingHolder = async (answers: readonly [number, object][]): Promise<void> => {
    let asked = 0;
    const dying = createServer((connection) => {
      const [status, body] = answers[asked] ?? [500, {}];
      asked += 1;
      // Before the last answer, so whoever asks next finds nobody.
      if (asked === answers.length) dying.close();
      connection.resume().end(`HTTP/1.1 ${String(status)} Answer\r\nconnection: close\r\n\r\n${JSON.stringify(body)}`);
    });
    await new Promise<void>((resolve) => dying.listen(socket, resolve));
  };
  const sleeper = async (): Promise<ChildProcess> => {
    const game = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)']);
    processes.push(game);
    await once(game, 'spawn');
    return game;
  };
  const holderSays = (child: object): [number, object] => {
    const holder = { pid: process.pid, startTicks: '1', executable: { device: '1', inode: '1' } };
    return [200, { protocol: PROTOCOL, startId: START, holder, ...child }];
  };

  it.each([
    ['described, and dies before it answers the stop', (pid: number) => [holderSays({ childPid: pid, game: identifyOwnProcess(pid) })]],
    ['it cannot describe', (pid: number) => [holderSays({ childPid: pid }), [200, { accepted: true, childPid: pid }]]],
    ['spawned after the first look', (pid: number) => [holderSays({}), [200, { accepted: true, childPid: pid }]]],
  ] as [string, (pid: number) => [number, object][]][])('for `ExecStop`, waits for a game %s', async (_name, answers) => {
    const game = await sleeper();
    await dyingHolder(answers(game.pid ?? 0));
    let returned: number | undefined;
    const helper = runStopHelper(['alpha'], env).then((code) => (returned = code));
    await sleep(1000);
    expect(returned).toBeUndefined();
    game.kill('SIGKILL');
    expect(await helper).toBe(0);
  });

  it.each([
    ['never says which game it runs', [[500, { error: { code: 'internal', message: 'no' } }], [500, {}]]],
    ['had no game and dies before it answers the stop', [holderSays({})]],
  ] as [string, [number, object][]][])('for `ExecStop`, goes on waiting when the holder %s', async (_name, answers) => {
    await dyingHolder(answers);
    const abort = new AbortController();
    let returned: number | undefined;
    const helper = runStopHelper(['alpha'], env, abort.signal).then((code) => (returned = code));
    await sleep(1000);
    expect(returned).toBeUndefined();
    abort.abort();
    expect(await helper).toBe(69);
  });

  const say = (text: string, startId = START): ReturnType<typeof askHolder> => askHolder(socket, 'input', { startId, text }, 5000);

  /**
   * Reads the console until it ends.
   * @param afterSeq - Lines up to this number are left out.
   * @param into - Takes each line as it arrives.
   */
  const read = async (afterSeq: number, into: string[]): Promise<void> => {
    const answer = await openHolderConsole(socket, afterSeq, new AbortController().signal);
    if (answer === undefined || answer === 'gone') throw new Error('no console');
    for await (const line of holderLines(answer)) into.push(`${String(line.seq)} ${line.text}`);
  };

  it('types a line for the game, and keeps a refused one from it', async () => {
    await start(byCommand);
    for (const text of ['save-and-quit', 'SAVE-AND-QUIT ', 'say\u0007']) expect(await say(text)).toEqual({ kind: 'refused', code: 'refused' });
    expect(await say('say hello', OTHER)).toEqual({ kind: 'refused', code: 'conflict' });
    expect(await say('two\nlines')).toEqual({ kind: 'refused', code: 'bad-request' });
    expect(await say('say hello')).toEqual({ kind: 'ok', body: { accepted: true, written: true } });
    await vi.waitFor(() => { expect(got()).toEqual(['say hello']); });
  });

  it('streams what the log holds and then each new line, until the game ends', async () => {
    await start(byCommand);
    await say('say one');
    await vi.waitFor(() => { expect(readFileSync(join(dir, 'game/logs/alpha/console.log'), 'utf8')).toContain('one'); });
    const all: string[] = [];
    const later: string[] = [];
    const reading = [read(-1, all), read(0, later)];
    await vi.waitFor(() => { expect(all).toEqual(['0 one']); });
    await say('say two');
    await vi.waitFor(() => { expect(later).toEqual(['1 two']); });
    await stopRun();
    await Promise.all(reading);
    expect(all).toEqual(['0 one', '1 two']);
    expect(await holding).toBe(0);
  });

  describe('with something already at the socket', () => {
    let other: Server;
    afterEach(async () => {
      await new Promise((resolve) => other.close(resolve));
    });

    it('runs and records nothing when another holder is listening', async () => {
      other = createServer((connection) => connection.destroy());
      await new Promise<void>((resolve) => other.listen(socket, resolve));
      handOver(byCommand);
      expect(await run(['alpha'], env, uid)).toBe(69);
      expect(existsSync(recordPath())).toBe(false);
      expect(existsSync(join(install, 'up'))).toBe(false);
    });

    it('asks again when an answer is lost, and reports a holder that refuses', async () => {
      let asked = 0;
      other = createServer((connection) => {
        asked += 1;
        connection.resume();
        // The first is the attestation, the second the first try at the stop.
        if (asked <= 2) connection.destroy();
        else connection.end('HTTP/1.1 426 Upgrade Required\r\nconnection: close\r\n\r\n{"error":{"code":"unsupported-version","message":"no"}}');
      });
      await new Promise<void>((resolve) => other.listen(socket, resolve));
      expect(await runStopHelper(['alpha'], env)).toBe(69);
      expect(asked).toBe(3);
    });

    it.each(['not json', '{}'])('takes %j from an error as no answer', async (body) => {
      other = createServer((connection) => connection.resume().end(`HTTP/1.1 500 Error\r\nconnection: close\r\n\r\n${body}`));
      await new Promise<void>((resolve) => other.listen(socket, resolve));
      expect(await askHolder(socket, 'attest', {}, 5000)).toEqual({ kind: 'no-answer' });
    });
  });

  it('has nothing to stop when no holder is listening', async () => {
    expect(await askHolder(socket, 'attest', {}, 1000)).toEqual({ kind: 'gone' });
    expect(await runStopHelper(['alpha'], env)).toBe(0);
  });

  it('refuses bad arguments and configuration in the helper', async () => {
    expect(await runStopHelper([], env)).toBe(64);
    expect(await runStopHelper(['../x'], env)).toBe(64);
    expect(await runStopHelper(['alpha', 'beta'], env)).toBe(64);
    expect(await runStopHelper(['alpha'], { GSM_CONSOLE_DIR: 'relative' })).toBe(78);
    const long = { ...env, GSM_CONSOLE_DIR: `/${'x'.repeat(99)}` };
    expect(await runStopHelper(['alpha'], long)).toBe(78);
    handOver(byCommand);
    expect(await run(['alpha'], long, uid)).toBe(78);
  });
});

describe('a control with no game to reach', () => {
  const control = (stop: Stop = byCommand): RunControl => createRunControl({ startId: START, strategy: stop, log: createLogger('test', 'error'), feed: createConsoleFeed(), refuseInput: [] });
  const stop = { protocol: PROTOCOL, startId: START, attemptId: ATTEMPT, actor: ACTOR };
  let children: ChildProcess[] = [];
  const confirm = vi.fn(() => Promise.resolve());
  const unused: RunLog = { add: () => Promise.reject(new Error('unused')), confirm };
  afterEach(() => {
    for (const child of children) child.kill('SIGKILL');
    children = [];
    vi.restoreAllMocks();
  });
  const game = (script: string): ChildProcess => {
    const child = spawn(process.execPath, ['-e', script], { stdio: ['pipe', 'pipe', 'ignore'] });
    children.push(child);
    return child;
  };

  it('refuses a stop before the spawn and after the end, and attests no game', async () => {
    const run = control();
    await expect(run.stop(stop)).rejects.toMatchObject({ code: 'conflict' });
    expect(run.attest()).not.toHaveProperty('game');
    const ended = game('');
    run.attach(ended, unused);
    await once(ended, 'exit');
    await expect(run.stop(stop)).rejects.toMatchObject({ code: 'conflict' });
    expect(run.attest()).not.toHaveProperty('game');
    await run.shutdown();
    expect(confirm).not.toHaveBeenCalled();
  });

  it('refuses a command for a game that has closed its input', async () => {
    const run = control();
    const child = game('setTimeout(() => {}, 30000)');
    run.attach(child, unused);
    child.stdin?.destroy();
    await expect(run.stop(stop)).rejects.toMatchObject({ code: 'conflict' });
    expect(confirm).not.toHaveBeenCalled();
    await run.shutdown();
    expect(run.stopRequested()).toBe(true);
  });

  it('refuses a command whose write fails, as the game has closed its end of the input', async () => {
    const run = control();
    const child = game(`require('node:fs').closeSync(0); console.log('closed'); setTimeout(() => {}, 30000)`);
    child.stdin?.on('error', () => undefined);
    if (child.stdout !== null) await once(child.stdout, 'data');
    expect(child.stdin?.writable).toBe(true);
    const add = vi.fn(() => Promise.resolve());
    run.attach(child, { add, confirm });
    await expect(run.stop(stop)).rejects.toMatchObject({ code: 'conflict' });
    expect(add).toHaveBeenCalledWith({ stopAccepted: undefined });
  });

  it('acknowledges a command a game is slow to read, and takes it back when the write fails', async () => {
    const run = control();
    const child = game('setTimeout(() => {}, 30000)');
    child.stdin?.on('error', () => undefined);
    child.stdin?.write('x'.repeat(4 * 1024 * 1024));
    const add = vi.fn(() => Promise.resolve());
    run.attach(child, { add, confirm });
    await run.stop(stop);
    expect(add).not.toHaveBeenCalled();
    child.kill('SIGKILL');
    await vi.waitFor(() => { expect(add).toHaveBeenCalledWith({ stopAccepted: undefined }); });
  });

  it('puts no failed stop back on record when two unfinished writes both fail', async () => {
    const run = control();
    const child = game('setTimeout(() => {}, 30000)');
    child.stdin?.on('error', () => undefined);
    child.stdin?.write('x'.repeat(4 * 1024 * 1024));
    const add = vi.fn(() => Promise.resolve());
    run.attach(child, { add, confirm });
    await run.stop(stop);
    await run.stop({ ...stop, attemptId: NEXT_ATTEMPT });
    child.kill('SIGKILL');
    await vi.waitFor(() => { expect(add).toHaveBeenCalledWith({ stopAccepted: undefined }); });
    await sleep(100);
    expect(add).toHaveBeenCalledTimes(1);
  });

  it('leaves out a game whose command line the contract cannot carry', () => {
    const run = control();
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)', 'x'.repeat(5000)]);
    children.push(child);
    run.attach(child, unused);
    const answer = run.attest();
    expect(answer).not.toHaveProperty('game');
    expect(answer.childPid).toBe(child.pid);
    expect(answer.holder.pid).toBe(process.pid);
  });

  it('stops the game at shutdown even when that cannot be recorded', async () => {
    const run = control(bySignal);
    const child = game('setTimeout(() => {}, 30000)');
    run.attach(child, { ...unused, confirm: () => Promise.reject(new Error('disk full')) });
    await run.shutdown();
    await once(child, 'exit');
    expect(child.signalCode).toBe('SIGINT');
  });
});

describe('a stop on record', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'gsm-confirm-'));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it('counts once the file is replaced, even if making that durable fails', async () => {
    const directory = { path: dir, device: '1', inode: '1' };
    const log = await openRunLog(dir, { schemaVersion: 1, serverId: 'alpha', startId: START, definitionHash: '0'.repeat(64), directories: { install: directory, data: directory, working: directory }, applyUpdate: false }, undefined);
    const real = (await vi.importActual<typeof files>('../src/store/files.ts')).writeFileAtomically;
    vi.mocked(files.writeFileAtomically).mockImplementationOnce(async (path, text, mode, renamed) => {
      await real(path, text, mode, renamed);
      throw new Error('sync failed');
    });
    await log.confirm({ stopAccepted: { at: 'now', attemptId: ATTEMPT } });
    await log.add({ exit: { at: 'now', code: 0 } });
    const parsed = parseHolderRecord('alpha', readFileSync(join(dir, 'runs/alpha', `${START}.json`), 'utf8'));
    expect(parsed).toMatchObject({ kind: 'ok', record: { stopAccepted: { attemptId: ATTEMPT }, exit: { code: 0 } } });
  });
});
