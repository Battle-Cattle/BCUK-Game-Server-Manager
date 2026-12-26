// The dummy processes that run inside the probe's units: holder, game, stop helper and supervisor,
// and the reads G7 makes as the supervisor's user. Run as `node unit.ts <role> <id>`.
import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, closeSync, fsyncSync, mkdirSync, openSync, readFileSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { connect, createServer, type Socket } from 'node:net';
import { createInterface } from 'node:readline';
import type * as Directories from '../../apps/supervisor/src/holder/directories.ts';
import type * as Proc from '../../apps/supervisor/src/identity/proc.ts';
import { CFG_DIR, EVENT_DIR, SOCKET_DIR, type ServerConfig } from './names.ts';

const [role = '', id = '', ...rest] = process.argv.slice(2);
const socketPath = `${SOCKET_DIR}/${id}.sock`;
/** The unified hierarchy. */
const CGROUP_ROOT = '/sys/fs/cgroup';

/**
 * Loads a file of the supervisor's own code, which the set-up copies next to this one.
 * @param name - The file.
 * @returns The module.
 */
async function copied<T>(name: 'directories.ts' | 'proc.ts'): Promise<T> {
  return (await import(`${import.meta.dirname}/${name}`)) as T;
}

/**
 * Appends one line to the server's event log and syncs it, so it survives a shutdown.
 * @param event - What happened.
 * @param data - Its details.
 */
function record(event: string, data: Record<string, unknown> = {}): void {
  const file = openSync(`${EVENT_DIR}/${id}.jsonl`, 'a', 0o666);
  writeSync(file, `${JSON.stringify({ t: Date.now(), role, pid: process.pid, event, ...data })}\n`);
  fsyncSync(file);
  closeSync(file);
}

/**
 * The server's configuration.
 * @returns It.
 */
function config(): ServerConfig {
  return JSON.parse(readFileSync(`${CFG_DIR}/${id}.json`, 'utf8')) as ServerConfig;
}

/**
 * This process's cgroup directory.
 * @returns The path below the cgroup mount.
 */
function ownCgroup(): string {
  return `${CGROUP_ROOT}${/^0::(.*)$/m.exec(readFileSync('/proc/self/cgroup', 'utf8'))?.[1] ?? ''}`;
}

/**
 * Sends one request to a holder and reads its one-line answer.
 * @param request - The request.
 * @returns The connection and the answer.
 */
function ask(request: string): Promise<{ socket: Socket; answer: string }> {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath, () => {
      // Only once connected: a reader attached earlier would raise a failed connect as its own error.
      createInterface({ input: socket }).once('line', (answer) => {
        resolve({ socket, answer });
      });
      socket.write(`${request}\n`);
    });
    socket.once('error', reject);
  });
}

/**
 * G4: moves the holder into a sub-cgroup, enables the controllers and makes the game's, with limits.
 * @returns The game's cgroup directory.
 */
function makeCgroups(): string {
  const unit = ownCgroup();
  mkdirSync(`${unit}/holder`);
  writeFileSync(`${unit}/holder/cgroup.procs`, String(process.pid));
  writeFileSync(`${unit}/cgroup.subtree_control`, '+memory +pids');
  mkdirSync(`${unit}/game`);
  // Under the unit's `UMask=0007` it is closed to other users, so the supervisor could not list it.
  const made = (statSync(`${unit}/game`).mode & 0o777).toString(8);
  for (const name of ['holder', 'game']) chmodSync(`${unit}/${name}`, 0o755);
  record('cgroup-mode', { made });
  writeFileSync(`${unit}/game/memory.max`, String(128 * 1024 * 1024));
  writeFileSync(`${unit}/game/pids.max`, '48');
  return `${unit}/game`;
}

/**
 * Starts the game, in the held working directory and the sub-cgroup when the configuration asks.
 * @returns The game.
 */
async function startGame(): Promise<ChildProcess> {
  const { directories, subcgroup } = config();
  let cwd: string | undefined;
  if (directories !== undefined) {
    const { holdDirectories } = await copied<typeof Directories>('directories.ts');
    cwd = (await holdDirectories(directories)).cwd;
  }
  const game = subcgroup === true ? makeCgroups() : undefined;
  const child = spawn(process.execPath, [import.meta.filename, 'game', id], { cwd, stdio: ['pipe', 'inherit', 'inherit'] });
  if (game !== undefined) {
    writeFileSync(`${game}/cgroup.procs`, String(child.pid));
    record('cgroup-ready', { game });
  }
  return child;
}

/**
 * Answers one request on the console socket.
 * @param request - `attest`, `stop`, or a line for the game.
 * @param socket - The connection.
 * @param game - The game.
 */
async function serve(request: string, socket: Socket, game: ChildProcess): Promise<void> {
  if (request === 'attest') {
    const { identifyOwnProcess } = await copied<typeof Proc>('proc.ts');
    socket.write(`${JSON.stringify({ holder: identifyOwnProcess(process.pid), game: identifyOwnProcess(game.pid ?? 0) })}\n`);
    return;
  }
  if (request === 'stop') game.once('exit', () => socket.end('stopped\n'));
  game.stdin?.write(`${request}\n`);
  if (request !== 'stop') socket.end('sent\n');
}

/** The holder: owns the game's pipes and the console socket, and lives as long as the game. */
async function holder(): Promise<void> {
  process.on('SIGTERM', () => {
    record('holder-sigterm');
  });
  // As ADR 0002 section 10 has it: a live holder on the path means no second one.
  const live = await ask('attest').catch(() => undefined);
  if (live !== undefined) {
    record('holder-refused');
    process.exit(1);
  }
  const { rmSync } = await import('node:fs');
  rmSync(socketPath, { force: true });
  const game = await startGame();
  const server = createServer((socket) => {
    socket.on('error', () => socket.destroy());
    createInterface({ input: socket }).on('line', (line) => void serve(line, socket, game));
  });
  process.umask(0o117);
  server.listen(socketPath, () => {
    record('holder-ready', { game: game.pid });
  });
  game.once('exit', (code, signal) => {
    record('game-exit', { code, signal });
    server.close();
    setTimeout(() => process.exit(0), 500);
  });
}

/** G4: the game raises its own limit, then takes memory until something stops it. */
function hogMemory(): void {
  writeFileSync(`${ownCgroup()}/memory.max`, 'max');
  const held: Buffer[] = [];
  setInterval(() => {
    held.push(Buffer.alloc(16 * 1024 * 1024, 1));
    record('allocated', { mb: held.length * 16 });
    if (held.length > 64) process.exit(3);
  }, 100);
}

/** G4: the game raises its own limit, then starts processes until it is refused. */
function hogTasks(): void {
  // Both of the game's own limits, so that only the slice's task limit is left to stop it.
  writeFileSync(`${ownCgroup()}/memory.max`, 'max');
  writeFileSync(`${ownCgroup()}/pids.max`, 'max');
  let started = 0;
  const next = (): void => {
    const child = spawn('/bin/sleep', ['60'], { stdio: 'ignore' });
    child.once('error', (error: NodeJS.ErrnoException) => {
      record('tasks-refused', { started, code: error.code });
    });
    child.once('spawn', () => {
      started += 1;
      if (started < 200) next();
      else record('tasks-unbounded', { started });
    });
  };
  next();
}

/**
 * The console commands of the dummy game.
 * @param line - One line of input.
 */
function command(line: string): void {
  if (line === 'hog-memory') hogMemory();
  if (line === 'hog-tasks') hogTasks();
  if (line !== 'stop') return;
  record('game-stop-command');
  if (config().stubborn === true) return;
  setTimeout(() => {
    record('game-saved');
    process.exit(0);
  }, 1000);
}

/** The game. */
function game(): void {
  const { stubborn } = config();
  process.on('SIGTERM', () => {
    record('game-sigterm');
    if (stubborn !== true) process.exit(0);
  });
  process.on('SIGPIPE', () => undefined);
  createInterface({ input: process.stdin }).on('line', command);
  setInterval(() => undefined, 1000);
  record('game-start', { cwd: process.cwd() });
}

/** `ExecStop`: runs the stop strategy and waits for the game; does nothing for `none`. */
async function stop(): Promise<void> {
  if (config().strategy === 'none') {
    record('execstop-nothing');
    return;
  }
  record('execstop');
  const { socket } = await ask('stop');
  socket.destroy();
  record('execstop-done');
}

/** The dummy supervisor: connects to a holder, and again whenever the connection is lost. */
function supervisor(): void {
  const attach = (): void => {
    void ask('attest').then(
      ({ socket, answer }) => {
        record('supervisor-connected', { attestation: JSON.parse(answer) as unknown });
        socket.once('close', attach);
      },
      () => setTimeout(attach, 500),
    );
  };
  attach();
}

/**
 * Whether a file can be read.
 * @param path - The file.
 * @returns Its text, or undefined.
 */
function tryRead(path: string): Promise<string | undefined> {
  return readFile(path, 'utf8').catch(() => undefined);
}

/**
 * The `cgroup.procs` files of a tree, and whether each could be read.
 * @param dir - The unit's cgroup directory.
 * @returns One entry per cgroup.
 */
async function cgroupTree(dir: string): Promise<{ dir: string; pids?: string[] }[]> {
  const { readdir } = await import('node:fs/promises');
  const pids = (await tryRead(`${dir}/cgroup.procs`))?.split('\n').filter(Boolean);
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const below = await Promise.all(entries.filter((entry) => entry.isDirectory()).map((entry) => cgroupTree(`${dir}/${entry.name}`)));
  return [{ dir, pids }, ...below.flat()];
}

/** G7: what the supervisor's user can read about a game process. Arguments: PID, unit cgroup. */
async function inspect(): Promise<void> {
  const [pid = '', unit = ''] = rest;
  const readable: Record<string, boolean> = {};
  for (const name of ['stat', 'cgroup', 'status', 'cmdline']) readable[name] = (await tryRead(`/proc/${pid}/${name}`)) !== undefined;
  const { socket, answer } = await ask('attest');
  socket.destroy();
  const { readProcess } = await copied<typeof Proc>('proc.ts');
  const out = { readable, facts: await readProcess(Number(pid)), tree: await cgroupTree(`${CGROUP_ROOT}${unit}`), attestation: JSON.parse(answer) as unknown };
  process.stdout.write(JSON.stringify(out));
}

const ROLES: Record<string, () => unknown> = { holder, game, stop, supervisor, inspect };
await ROLES[role]?.();
