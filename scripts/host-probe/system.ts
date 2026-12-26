// What the checks do to the host, as root: run commands, control the probe's units, read their logs.
import { execFile } from 'node:child_process';
import { chmodSync, closeSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { CFG_DIR, EVENT_DIR, GAME_USER, SUP_USER, UNIT_DIR, unitOf, type ServerConfig } from './names.ts';
import { need } from './report.ts';

export interface Ran {
  readonly code: number;
  readonly out: string;
  readonly err: string;
}

export interface Event {
  readonly t: number;
  readonly role: string;
  readonly pid: number;
  readonly event: string;
  readonly [key: string]: unknown;
}

/** Raised by `halt`: a command or wait begun before it never returns to its caller. */
let epoch = 0;
/** The commands that have not ended. */
const pending = new Set<Promise<void>>();

/**
 * Stops whatever is under way from going any further, so it cannot create anything more while the
 * probe cleans up, and waits for the commands already running to end.
 */
export async function halt(): Promise<void> {
  epoch += 1;
  await Promise.all(pending);
}

/**
 * Runs a command without a shell.
 * @param file - The command.
 * @param args - Its arguments.
 * @returns The exit code and output; it never rejects, and never resolves if `halt` came first.
 */
export function run(file: string, args: string[]): Promise<Ran> {
  const begun = epoch;
  return new Promise((resolve) => {
    let ended: () => void = () => undefined;
    const done = new Promise<void>((settle) => {
      ended = settle;
    });
    pending.add(done);
    execFile(file, args, { timeout: 120_000 }, (error, out, err) => {
      pending.delete(done);
      ended();
      const code = error === null ? 0 : typeof error.code === 'number' ? error.code : 1;
      if (begun === epoch) resolve({ code, out: out.trim(), err: err.trim() || (error?.message ?? '') });
    });
  });
}

/**
 * Runs a command that must succeed.
 * @param file - The command.
 * @param args - Its arguments.
 * @returns Its output.
 * @throws {Error} When it fails.
 */
export async function must(file: string, ...args: string[]): Promise<string> {
  const ran = await run(file, args);
  need(ran.code === 0, `${file} ${args.join(' ')}: ${ran.err}`);
  return ran.out;
}

/**
 * Runs a command as the supervisor's user.
 * @param command - The command and its arguments.
 * @returns How it went.
 */
export function asSup(...command: string[]): Promise<Ran> {
  return run('runuser', ['-u', SUP_USER, '--', ...command]);
}

/**
 * Holds back the result of anything but a command (a timer, a socket) from a caller that `halt`
 * has since stopped.
 * @param work - What is awaited; it must not reject.
 * @returns Its result, unless `halt` came first.
 */
export function unlessHalted<T>(work: Promise<T>): Promise<T> {
  const begun = epoch;
  return new Promise((resolve) => {
    void work.then((value) => {
      if (begun === epoch) resolve(value);
    });
  });
}

/**
 * Waits.
 * @param ms - How long.
 * @returns A promise that resolves then, unless `halt` came first.
 */
export function sleep(ms: number): Promise<void> {
  return unlessHalted(new Promise((resolve) => setTimeout(resolve, ms)));
}

/**
 * Polls until something holds.
 * @param what - Said when it never does.
 * @param test - Tried a few times a second.
 * @param seconds - How long to try.
 * @returns What the test returned.
 * @throws {Error} When the time is up.
 */
export async function waitFor<T>(what: string, test: () => T | Promise<T>, seconds = 30): Promise<NonNullable<T>> {
  const end = Date.now() + seconds * 1000;
  for (;;) {
    const value = await test();
    if (value !== undefined && value !== null && value !== false) return value;
    need(Date.now() < end, `timed out waiting for ${what}`);
    await sleep(250);
  }
}

/**
 * A server's event log.
 * @param id - The server ID.
 * @returns The events so far.
 */
export function events(id: string): Event[] {
  try {
    const lines = readFileSync(`${EVENT_DIR}/${id}.jsonl`, 'utf8').split('\n').filter(Boolean);
    return lines.map((line) => JSON.parse(line) as Event);
  } catch {
    return [];
  }
}

/**
 * Waits for an event.
 * @param id - The server ID.
 * @param name - The event.
 * @param seconds - How long to try.
 * @returns The first one.
 */
export function eventOf(id: string, name: string, seconds = 30): Promise<Event> {
  return waitFor(`${name} from ${id}`, () => events(id).find((entry) => entry.event === name), seconds);
}

/**
 * Properties of a unit, read as the supervisor's user.
 * @param unit - The unit.
 * @param names - The properties.
 * @returns Their values.
 */
export async function show(unit: string, ...names: string[]): Promise<Record<string, string>> {
  const ran = await asSup('systemctl', 'show', unit, `--property=${names.join(',')}`);
  need(ran.code === 0, `systemctl show as ${SUP_USER}: ${ran.err}`);
  return Object.fromEntries(ran.out.split('\n').map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
}

/**
 * Whether a process can still run.
 * @param pid - The process.
 * @returns False once it has exited, reaped or not.
 */
export function alive(pid: unknown): boolean {
  try {
    const stat = readFileSync(`/proc/${String(pid)}/stat`, 'utf8');
    return !['Z', 'X'].includes(stat[stat.lastIndexOf(')') + 2] ?? 'X');
  } catch {
    return false;
  }
}

/**
 * Writes a unit drop-in for one server and reloads.
 * @param id - The server ID.
 * @param lines - `[Service]` settings.
 */
export async function override(id: string, ...lines: string[]): Promise<void> {
  const dir = `${UNIT_DIR}/${unitOf(id)}.d`;
  await must('mkdir', '-p', dir);
  writeFileSync(`${dir}/probe.conf`, `[Service]\n${lines.join('\n')}\n`);
  await must('systemctl', 'daemon-reload');
}

/**
 * Makes a server's event log, empty and writable by the two test users only. The directory is
 * root's, so nobody else can put a link where root is about to write.
 * @param id - The server ID.
 */
export async function createLog(id: string): Promise<void> {
  const log = `${EVENT_DIR}/${id}.jsonl`;
  rmSync(log, { force: true });
  closeSync(openSync(log, 'wx', 0o660));
  await must('chown', `${GAME_USER}:${SUP_USER}`, log);
  chmodSync(log, 0o660);
}

/**
 * Configures a server and starts its unit.
 * @param id - The server ID.
 * @param config - How its processes behave.
 * @returns The holder's ready event.
 */
export async function start(id: string, config: ServerConfig = {}): Promise<Event> {
  writeFileSync(`${CFG_DIR}/${id}.json`, JSON.stringify(config), { mode: 0o644 });
  await createLog(id);
  await must('systemctl', 'start', unitOf(id));
  const ready = await eventOf(id, 'holder-ready');
  await eventOf(id, 'game-start');
  return ready;
}

/**
 * Removes a server's processes and failed state, so the next check starts clean.
 * @param id - The server ID.
 */
export async function destroy(id: string): Promise<void> {
  await run('systemctl', ['kill', '--kill-whom=cgroup', '--signal=SIGKILL', unitOf(id)]);
  await run('systemctl', ['stop', unitOf(id)]);
  await run('systemctl', ['reset-failed', unitOf(id)]);
}
