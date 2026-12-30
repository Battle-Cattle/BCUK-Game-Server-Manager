import { spawn, spawnSync } from 'node:child_process';
import type * as ChildProcessModule from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { definitionHash, parseHolderLine, parseHolderRecord, type HolderRecord } from '@gsm/contract/launch';
import type { Registration } from '@gsm/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { holdDirectories } from '../src/holder/directories.ts';
import { run } from '../src/holder/main.ts';
import { openRunLog } from '../src/holder/record.ts';

// The real `spawn`, watched, so a test can say no game was started.
vi.mock('node:child_process', async (importOriginal) => {
  const original = await importOriginal<typeof ChildProcessModule>();
  return { ...original, spawn: vi.fn(original.spawn) };
});

const uid = process.getuid?.() ?? 0;
const FIRST = '11111111-1111-4111-8111-111111111111';
const SECOND = '22222222-2222-4222-8222-222222222222';

/** Writes its environment, directory and arguments beside the install, then exits as told. */
const GAME = `
const { writeFileSync } = require('node:fs');
writeFileSync('ran.json', JSON.stringify({ env: process.env, cwd: process.cwd(), args: process.argv.slice(1) }));
setTimeout(() => process.exit(Number(process.argv[1])), 300);
`;

describe('gsm-holder', () => {
  let dir: string;
  let install: string;
  let env: NodeJS.ProcessEnv;
  let output: string[];

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'gsm-holder-')));
    install = join(dir, 'install');
    for (const name of ['install', 'state/launch', 'state/start', 'game']) mkdirSync(join(dir, name), { recursive: true });
    writeFileSync(join(dir, 'policy.json'), JSON.stringify({ runtimes: { node: process.execPath, gone: join(dir, 'gone'), script: join(dir, 'launcher') }, environment: ['VALUE'] }), { mode: 0o600 });
    env = { GSM_STATE_DIR: join(dir, 'state'), GSM_GAME_STATE_DIR: join(dir, 'game'), GSM_POLICY_PATH: join(dir, 'policy.json'), GSM_CONSOLE_DIR: dir, INVOCATION_ID: 'run-1' };
    output = [];
    vi.mocked(spawn).mockClear();
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => output.push(String(chunk)) > 0);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  const registration = (change: Partial<Registration['definition']> = {}): Registration => ({
    definition: {
      executable: 'node',
      arguments: ['-e', GAME, '--', '0'],
      workingDirectory: '.',
      environment: { VALUE: '$(echo no)' },
      limits: {},
      ports: [],
      readiness: { kind: 'log-line', pattern: 'ready', anchored: false, timeoutMs: 1000 },
      stop: { kind: 'none' },
      expectedRestartExitCodes: [],
      preStart: { kind: 'none' },
      probe: { kind: 'none' },
      ...change,
    },
    consoleFilter: { refuseInput: [], redactOutput: [] },
    directories: { install, data: install },
  });

  const identity = (path: string): { path: string; device: string; inode: string } => {
    const { dev, ino } = statSync(path, { bigint: true });
    return { path, device: String(dev), inode: String(ino) };
  };

  // Writes what the supervisor writes before it starts the unit.
  const handOver = (stored: Registration, startId = FIRST, expected = definitionHash(stored)): void => {
    const directory = identity(install);
    writeFileSync(join(dir, 'state/launch/alpha.json'), JSON.stringify({ schemaVersion: 1, serverId: 'alpha', definitionHash: definitionHash(stored), registration: stored }));
    writeFileSync(
      join(dir, 'state/start/alpha.json'),
      JSON.stringify({ schemaVersion: 1, serverId: 'alpha', startId, definitionHash: expected, directories: { install: directory, data: directory, working: directory }, applyUpdate: false }),
    );
  };

  // Changes what the start request says about its directories.
  const rename = (change: (directories: Record<'install' | 'data' | 'working', { path: string; inode: string }>) => void): void => {
    const path = join(dir, 'state/start/alpha.json');
    const request = JSON.parse(readFileSync(path, 'utf8')) as { directories: Parameters<typeof change>[0] };
    change(request.directories);
    writeFileSync(path, JSON.stringify(request));
  };

  const hold = (args: string[] = ['alpha']): Promise<number> => run(args, env, uid);
  const recordPath = (startId = FIRST): string => join(dir, 'game/runs/alpha', `${startId}.json`);
  const record = (startId = FIRST): HolderRecord => {
    const parsed = parseHolderRecord('alpha', readFileSync(recordPath(startId), 'utf8'));
    if (parsed.kind !== 'ok') throw new Error(parsed.kind);
    return parsed.record;
  };
  const ran = (): { env: Record<string, string>; cwd: string; args: string[] } => JSON.parse(readFileSync(join(install, 'ran.json'), 'utf8')) as ReturnType<typeof ran>;

  // A stand-in for the unit's cgroup, as a delegated cgroup v2 one cannot be made here.
  const fakeCgroups = (path = '/gsm.slice/gsm-server@alpha.service'): { roots: { mount: string; self: string }; unit: string } => {
    const roots = { mount: join(dir, 'cgroup'), self: join(dir, 'self-cgroup') };
    mkdirSync(join(roots.mount, path), { recursive: true });
    writeFileSync(roots.self, `0::${path}\n`);
    return { roots, unit: join(roots.mount, path) };
  };
  const read = (...path: string[]): string => readFileSync(join(...path), 'utf8');
  const mode = (path: string): number => statSync(path).mode & 0o777;

  it('runs the game in a sub-cgroup with its limits set, which others can list', async () => {
    const { roots, unit } = fakeCgroups();
    handOver(registration({ limits: { memoryMb: 512, tasks: 64, cpuWeight: 50 } }));
    const previous = process.umask(0o007);
    try {
      expect(await run(['alpha'], env, uid, roots)).toBe(0);
    } finally {
      process.umask(previous);
    }
    expect(read(unit, 'holder/cgroup.procs')).toBe(String(process.pid));
    expect(read(unit, 'cgroup.subtree_control')).toBe('+memory +pids +cpu');
    expect(read(unit, 'game/memory.max')).toBe(String(512 * 1024 * 1024));
    expect(read(unit, 'game/pids.max')).toBe('64');
    expect(read(unit, 'game/cpu.weight')).toBe('50');
    expect(read(unit, 'game/cgroup.procs')).toBe(String(record().game?.pid));
    expect([mode(join(unit, 'holder')), mode(join(unit, 'game'))]).toEqual([0o755, 0o755]);
  });

  it('enables only the controllers it needs', async () => {
    const { roots, unit } = fakeCgroups();
    handOver(registration({ limits: { tasks: 64 } }));
    expect(await run(['alpha'], env, uid, roots)).toBe(0);
    expect(read(unit, 'cgroup.subtree_control')).toBe('+pids');
    expect(readdirSync(join(unit, 'game')).sort()).toEqual(['cgroup.procs', 'pids.max']);
  });

  it('leaves the cgroup alone when no limit is asked for', async () => {
    const { roots, unit } = fakeCgroups();
    handOver(registration());
    expect(await run(['alpha'], env, uid, roots)).toBe(0);
    expect(readdirSync(unit)).toEqual([]);
  });

  it('keeps a game that cannot be moved, and says so', async () => {
    const { roots, unit } = fakeCgroups();
    mkdirSync(join(unit, 'game/cgroup.procs'), { recursive: true });
    handOver(registration({ limits: { tasks: 64 } }));
    expect(await run(['alpha'], env, uid, roots)).toBe(0);
    expect(output.join('')).toContain('without its own resource limits');
  });

  it.each([
    ['the holder is not in its own unit', '/user.slice/session-1.scope', undefined],
    ['a limit cannot be written', '/gsm.slice/gsm-server@alpha.service', 'game/pids.max'],
  ])('runs nothing when %s', async (_name, path, blocked) => {
    const { roots, unit } = fakeCgroups(path);
    if (blocked !== undefined) mkdirSync(join(unit, blocked), { recursive: true });
    handOver(registration({ limits: { tasks: 64 } }));
    expect(await run(['alpha'], env, uid, roots)).toBe(65);
    expect(spawn).not.toHaveBeenCalled();
    expect(existsSync(recordPath())).toBe(false);
  });

  it('runs the definition without a shell and records the run', async () => {
    handOver(registration());
    expect(await hold()).toBe(0);
    expect(ran()).toEqual({ env: { VALUE: '$(echo no)' }, cwd: install, args: ['0'] });
    const { dev, ino } = statSync(process.execPath, { bigint: true });
    const executable = { device: String(dev), inode: String(ino) };
    expect(record()).toMatchObject({
      startId: FIRST,
      definitionHash: definitionHash(registration()),
      runId: 'run-1',
      preStart: 'none',
      holder: { pid: process.pid },
      game: { executable, argv: [process.execPath, '-e', GAME, '--', '0'] },
      exit: { code: 0 },
    });
    expect(statSync(recordPath()).mode & 0o777).toBe(0o640);
    expect(readdirSync(join(dir, 'game/runs/alpha'))).toEqual([`${FIRST}.json`]);
  });

  it('records the exit of a game that ends at once, or by a signal', async () => {
    handOver(registration({ arguments: ['-e', 'process.exit(3)'] }));
    expect(await hold()).toBe(0);
    expect(record().exit).toMatchObject({ code: 3 });
    handOver(registration({ arguments: ['-e', "process.kill(process.pid, 'SIGKILL')"] }), SECOND);
    expect(await hold()).toBe(0);
    expect(record(SECOND).exit).toMatchObject({ signal: 'SIGKILL' });
  });

  it("keeps the earlier start's record when a later one runs", async () => {
    handOver(registration());
    await hold();
    const earlier = readFileSync(recordPath(), 'utf8');
    handOver(registration(), SECOND);
    delete env['INVOCATION_ID'];
    expect(await hold()).toBe(0);
    expect(readFileSync(recordPath(), 'utf8')).toBe(earlier);
    expect(record(SECOND).runId).toBeUndefined();
  });

  it('runs nothing twice for one start', async () => {
    handOver(registration());
    await hold();
    const first = readFileSync(recordPath(), 'utf8');
    rmSync(join(install, 'ran.json'));
    // A file beyond the count, which opening the log would remove.
    writeFileSync(join(dir, 'game/logs/alpha/console.9.log'), 'keep');
    vi.mocked(spawn).mockClear();
    expect(await hold()).toBe(74);
    expect(existsSync(join(dir, 'game/logs/alpha/console.9.log'))).toBe(true);
    expect(spawn).not.toHaveBeenCalled();
    expect(existsSync(join(install, 'ran.json'))).toBe(false);
    expect(readFileSync(recordPath(), 'utf8')).toBe(first);
  });

  it('runs nothing when the record cannot be written', async () => {
    writeFileSync(join(dir, 'game/runs'), '');
    // A file beyond the count, which only a start with a record may remove.
    mkdirSync(join(dir, 'game/logs/alpha'), { recursive: true });
    writeFileSync(join(dir, 'game/logs/alpha/console.9.log'), 'keep');
    handOver(registration());
    expect(await hold()).toBe(74);
    expect(existsSync(join(dir, 'game/logs/alpha/console.9.log'))).toBe(true);
    expect(spawn).not.toHaveBeenCalled();
    expect(existsSync(join(install, 'ran.json'))).toBe(false);
  });

  it('runs and records nothing when the first record could not be read back', async () => {
    env['INVOCATION_ID'] = 'x'.repeat(65);
    handOver(registration());
    expect(await hold()).toBe(74);
    expect(spawn).not.toHaveBeenCalled();
    expect(existsSync(recordPath())).toBe(false);
  });

  it.each<[string, () => void]>([
    ['there is no start request', () => { handOver(registration()); rmSync(join(dir, 'state/start/alpha.json')); }],
    ['there is no launch record', () => { handOver(registration()); rmSync(join(dir, 'state/launch/alpha.json')); }],
    ['the start request is corrupt', () => { handOver(registration()); writeFileSync(join(dir, 'state/start/alpha.json'), '{'); }],
    ['the launch record is corrupt', () => { handOver(registration()); writeFileSync(join(dir, 'state/launch/alpha.json'), '{}'); }],
    ['the launch record is newer-version', () => { handOver(registration()); writeFileSync(join(dir, 'state/launch/alpha.json'), '{"schemaVersion":2}'); }],
    ['the launch record is corrupt', () => { handOver(registration()); rmSync(join(dir, 'state/launch/alpha.json')); mkdirSync(join(dir, 'state/launch/alpha.json')); }],
    ['the definition is not the one the start asks for', () => { handOver(registration(), FIRST, 'a'.repeat(64)); }],
    ['the executable is not a registered runtime', () => { handOver(registration({ executable: 'java' })); }],
    ['the pre-start action is not supported', () => { handOver(registration({ preStart: { kind: 'copy-staged-files', from: 'a', to: 'b' } })); }],
    ['applying an update is not supported', () => {
      handOver(registration());
      const path = join(dir, 'state/start/alpha.json');
      writeFileSync(path, JSON.stringify({ ...(JSON.parse(readFileSync(path, 'utf8')) as object), applyUpdate: true }));
    }],
    ['the start does not name the registered directories', () => { handOver(registration()); rename((directories) => { directories.working = { ...directories.working, path: dir }; }); }],
    ['the data directory is not the one the start verified', () => { handOver(registration()); rename((directories) => { directories.data = { ...directories.data, inode: '1' }; }); }],
  ])('runs and records nothing when %s', async (reason, arrange) => {
    arrange();
    expect(await hold()).toBe(65);
    expect(output.join('')).toContain(reason);
    expect(spawn).not.toHaveBeenCalled();
    expect(existsSync(join(install, 'ran.json'))).toBe(false);
    expect(existsSync(join(dir, 'game/runs'))).toBe(false);
  });

  it.each<[string, () => void]>([
    ['a link to the directory itself', () => { renameSync(install, join(dir, 'moved')); symlinkSync(join(dir, 'moved'), install); }],
    ["a link to another server's directory", () => { mkdirSync(join(dir, 'other')); rmSync(install, { recursive: true }); symlinkSync(join(dir, 'other'), install); }],
    ['another directory', () => { renameSync(install, join(dir, 'moved')); mkdirSync(install); }],
    ['a file', () => { rmSync(install, { recursive: true }); writeFileSync(install, ''); }],
    ['nothing', () => { rmSync(install, { recursive: true }); }],
  ])('refuses a directory swapped for %s after it was verified', async (_name, swap) => {
    handOver(registration());
    swap();
    expect(await hold()).toBe(65);
    expect(output.join('')).toContain('the install directory is not the one the start verified');
    expect(spawn).not.toHaveBeenCalled();
    expect(existsSync(join(dir, 'game/runs'))).toBe(false);
  });

  it('refuses a link higher up the path, even to the very same directory', async () => {
    const parent = join(dir, 'parent');
    mkdirSync(parent);
    renameSync(install, join(parent, 'install'));
    install = join(parent, 'install');
    handOver(registration());
    renameSync(parent, join(dir, 'moved'));
    symlinkSync(join(dir, 'moved'), parent);
    expect(await hold()).toBe(65);
    expect(spawn).not.toHaveBeenCalled();
  });

  it('does not call a fault that says nothing about the directory a refusal', async () => {
    const directory = { ...identity(install), path: `${install}\0` };
    await expect(holdDirectories({ install: directory, data: directory, working: directory })).rejects.toMatchObject({ code: 'ERR_INVALID_ARG_VALUE' });
  });

  it('runs in the verified directory when its path is swapped after it was opened', async () => {
    const { spawn: realSpawn } = await vi.importActual<typeof ChildProcessModule>('node:child_process');
    mkdirSync(join(dir, 'other'));
    vi.mocked(spawn).mockImplementationOnce((...args: Parameters<typeof spawn>) => {
      renameSync(install, join(dir, 'moved'));
      symlinkSync(join(dir, 'other'), install);
      return realSpawn(...args);
    });
    handOver(registration());
    expect(await hold()).toBe(0);
    expect(readdirSync(join(dir, 'other'))).toEqual([]);
    expect(JSON.parse(readFileSync(join(dir, 'moved/ran.json'), 'utf8'))).toMatchObject({ cwd: join(dir, 'moved') });
  });

  it('holds every directory while the game runs, hands none to it, and then lets go', async () => {
    mkdirSync(join(install, 'world'));
    const held = (): string[] => readdirSync('/proc/self/fd').flatMap((fd) => {
      try {
        const target = readlinkSync(`/proc/self/fd/${fd}`);
        return target.startsWith(install) ? [target] : [];
      } catch {
        return [];
      }
    });
    // Lists what it was given that points into the install, then stays until released (or gives up after ten seconds).
    const look = `const fs = require('node:fs'); const got = fs.readdirSync('/proc/self/fd').flatMap((fd) => { try { const to = fs.readlinkSync('/proc/self/fd/' + fd); return to.startsWith(process.argv[1]) ? [to] : []; } catch { return []; } }); fs.writeFileSync('given.json', JSON.stringify(got)); setInterval(() => { if (fs.existsSync('release')) process.exit(0); }, 20); setTimeout(() => process.exit(1), 10000)`;
    handOver(registration({ workingDirectory: 'world', arguments: ['-e', look, '--', install] }));
    rename((directories) => { directories.working = identity(join(install, 'world')); });
    const ending = hold();
    try {
      await vi.waitFor(() => { expect(existsSync(join(install, 'world/given.json'))).toBe(true); }, { timeout: 5000 });
      expect(held().sort()).toEqual([install, install, join(install, 'world')]);
    } finally {
      // Also after a failure, so that no game outlives its test.
      writeFileSync(join(install, 'world/release'), '');
      await ending;
    }
    expect(await ending).toBe(0);
    expect(JSON.parse(readFileSync(join(install, 'world/given.json'), 'utf8'))).toEqual([]);
    expect(held()).toEqual([]);
  });

  it('writes a readable record for a script runtime with as many arguments as a launch may have', async () => {
    writeFileSync(join(dir, 'launcher'), `#!${process.execPath} --no-warnings\nsetTimeout(() => process.exit(0), 300);\n`, { mode: 0o700 });
    handOver(registration({ executable: 'script', arguments: Array.from({ length: 256 }, () => 'a') }));
    expect(await hold()).toBe(0);
    expect(record().game?.argv).toHaveLength(259);
    expect(record().exit).toMatchObject({ code: 0 });
  });

  it('records a script whose interpreter is a script', async () => {
    writeFileSync(join(dir, 'inner'), `#!${process.execPath} --no-warnings\nsetTimeout(() => process.exit(0), 300);\n`, { mode: 0o700 });
    writeFileSync(join(dir, 'launcher'), `#!${join(dir, 'inner')} --option\n`, { mode: 0o700 });
    handOver(registration({ executable: 'script', arguments: Array.from({ length: 256 }, () => 'a') }));
    expect(await hold()).toBe(0);
    expect(record().game?.argv).toHaveLength(261);
  });

  it('reports a game that cannot be started when not even its input pipe could be made', async () => {
    vi.mocked(spawn).mockImplementationOnce(() => {
      const child = new EventEmitter();
      process.nextTick(() => child.emit('error', new Error('EMFILE')));
      return child as unknown as ReturnType<typeof spawn>;
    });
    handOver(registration());
    expect(await hold()).toBe(69);
    expect(record()).not.toHaveProperty('exit');
  });

  it('reports a game that cannot be started when spawn throws', async () => {
    vi.mocked(spawn).mockImplementationOnce(() => {
      throw new Error('ENAMETOOLONG');
    });
    handOver(registration());
    expect(await hold()).toBe(69);
    expect(record()).not.toHaveProperty('exit');
  });

  it("runs nothing when the launch record's own hash is not its registration's", async () => {
    handOver(registration());
    const path = join(dir, 'state/launch/alpha.json');
    writeFileSync(path, JSON.stringify({ ...(JSON.parse(readFileSync(path, 'utf8')) as object), definitionHash: 'a'.repeat(64) }));
    expect(await hold()).toBe(65);
    expect(spawn).not.toHaveBeenCalled();
  });

  it('drops an identity that could not be read back, and keeps the record readable for the exit', async () => {
    handOver(registration());
    const start = { schemaVersion: 1, serverId: 'alpha', startId: FIRST, definitionHash: 'a'.repeat(64), applyUpdate: false } as const;
    const directory = { path: install, device: '1', inode: '2' };
    const log = await openRunLog(join(dir, 'game'), { ...start, directories: { install: directory, data: directory, working: directory } }, undefined);
    const game = { pid: 11, startTicks: '1', executable: { device: '1', inode: '2' }, argv: ['x'.repeat(4097)] };
    await expect(log.add({ game })).rejects.toThrow(RangeError);
    // Within the schema, and over the size a stored file may have.
    await expect(log.add({ game: { ...game, argv: Array.from({ length: 257 }, () => 'x'.repeat(4096)) } })).rejects.toThrow(RangeError);
    // It would fit, but leave no room for the exit.
    const full = { ...game, argv: [...Array.from({ length: 255 }, () => 'x'.repeat(4096)), ''] };
    const spare = 1024 * 1024 - Buffer.byteLength(JSON.stringify({ ...record(), game: full }));
    full.argv[255] = 'x'.repeat(spare - 20);
    await expect(log.add({ game: full })).rejects.toThrow(RangeError);
    await log.add({ exit: { at: '2026-12-25T00:00:00.000Z', code: 8 } });
    expect(record()).not.toHaveProperty('game');
    expect(record().exit).toMatchObject({ code: 8 });
  });

  it('keeps the identity recorded with readiness over a late one from the spawn', async () => {
    handOver(registration());
    const start = { schemaVersion: 1, serverId: 'alpha', startId: FIRST, definitionHash: 'a'.repeat(64), applyUpdate: false } as const;
    const directory = { path: install, device: '1', inode: '2' };
    const log = await openRunLog(join(dir, 'game'), { ...start, directories: { install: directory, data: directory, working: directory } }, undefined);
    const game = { pid: 11, startTicks: '1', executable: { device: '1', inode: '2' }, argv: ['ready'] };
    await log.add({ game, readyAt: '2026-12-28T00:00:00.000Z' });
    await log.add({ game: { ...game, argv: ['launcher'] } });
    expect(record().game).toEqual(game);
  });

  it('keeps holding the game, and says so, when the record can no longer be updated', async () => {
    // The game puts a directory where its own record is, so the exit cannot be written over it.
    const replace = `const fs = require('node:fs'); setTimeout(() => { fs.rmSync(process.argv[1]); fs.mkdirSync(process.argv[1]); }, 300)`;
    handOver(registration({ arguments: ['-e', replace, '--', recordPath()] }));
    expect(await hold()).toBe(74);
    expect(output.join('')).toContain('the run record cannot be updated');
    expect(output.join('')).toContain('the game has ended');
  }, 20_000);

  it('reports a runtime that cannot be started, and records no exit for it', async () => {
    handOver(registration({ executable: 'gone' }));
    expect(await hold()).toBe(69);
    expect(record()).not.toHaveProperty('game');
    expect(record()).not.toHaveProperty('exit');
  });

  it.each([[[]], [['../alpha']], [['alpha', 'beta']]])('refuses the arguments %j', async (args) => {
    expect(await hold(args)).toBe(64);
  });

  it('exits 78 without a policy', async () => {
    rmSync(join(dir, 'policy.json'));
    expect(await hold()).toBe(78);
  });

  const lines = (): string[] =>
    readFileSync(join(dir, 'game/logs/alpha/console.log'), 'utf8')
      .split('\n')
      .flatMap((line) => parseHolderLine(line)?.text ?? []);

  it('logs both outputs of the game, redacted', async () => {
    const speak = `process.stdout.write('Enter code: SECRET-1\\nready'); process.stderr.write('oops SECRET-2 code: x\\nEnter code: SECRET-3')`;
    const stored: Registration = { ...registration({ arguments: ['-e', speak] }), consoleFilter: { refuseInput: [], redactOutput: [{ afterPrefix: 'Enter code: ' }] } };
    handOver(stored);
    expect(await hold()).toBe(0);
    expect(lines().sort()).toEqual(['Enter code: [redacted]', 'Enter code: [redacted]', 'oops SECRET-2 code: x', 'ready']);
    expect(output.join('')).not.toMatch(/SECRET-[13]/u);
    expect(readFileSync(join(dir, 'game/logs/alpha/console.log'), 'utf8')).not.toMatch(/SECRET-[13]/u);
  });

  it('records the exit and stops reading when something the game started keeps its output open', async () => {
    // What it leaves behind ends when released (or gives up after twenty seconds), so no test signals a PID.
    const stay = `setInterval(() => { if (require('node:fs').existsSync('release')) process.exit(0); }, 20); setTimeout(() => process.exit(1), 20000)`;
    const leave = `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(stay)}], { stdio: 'inherit', detached: true }).unref(); process.stdout.write('bye')`;
    handOver(registration({ arguments: ['-e', leave] }));
    try {
      expect(await hold()).toBe(0);
      expect(record().exit).toMatchObject({ code: 0 });
      expect(lines()).toEqual(['bye']);
    } finally {
      writeFileSync(join(install, 'release'), '');
    }
  }, 20_000);

  it('runs and records nothing when the console log cannot be opened', async () => {
    writeFileSync(join(dir, 'game/logs'), '');
    handOver(registration());
    expect(await hold()).toBe(74);
    expect(spawn).not.toHaveBeenCalled();
    expect(existsSync(join(dir, 'game/runs'))).toBe(false);
  });

  it('keeps its own NODE_V8_COVERAGE from the game, as a real process', () => {
    handOver(registration());
    // The policy file is root's in production; here it is this user's, so the entry point is driven by `run`.
    const entry = fileURLToPath(new URL('../src/holder/main.ts', import.meta.url));
    const script = `process.exit(await (await import(${JSON.stringify(entry)})).run(['alpha'], process.env, ${String(uid)}))`;
    const holder = spawnSync(process.execPath, ['--conditions=gsm-source', '--input-type=module', '-e', script], {
      env: { ...env, NODE_V8_COVERAGE: join(dir, 'coverage') },
      encoding: 'utf8',
      timeout: 20_000,
    });
    expect(holder.status, holder.stdout + holder.stderr).toBe(0);
    expect(ran().env).toEqual({ VALUE: '$(echo no)' });
  });
});
