// What the checks do to the host, as root: run commands, control the probe's units, read their logs.
import { execFile } from 'node:child_process';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { CFG_DIR, EVENT_DIR, SUP_USER, UNIT_DIR, unitOf, type ServerConfig } from './names.ts';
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

/**
 * Runs a command without a shell.
 * @param file - The command.
 * @param args - Its arguments.
 * @returns The exit code and output; it never rejects.
 */
export function run(file: string, args: string[]): Promise<Ran> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: 120_000 }, (error, out, err) => {
      const code = error === null ? 0 : typeof error.code === 'number' ? error.code : 1;
      resolve({ code, out: out.trim(), err: err.trim() || (error?.message ?? '') });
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
 * Waits.
 * @param ms - How long.
 * @returns A promise that resolves then.
 */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
 * Configures a server and starts its unit.
 * @param id - The server ID.
 * @param config - How its processes behave.
 * @returns The holder's ready event.
 */
export async function start(id: string, config: ServerConfig = {}): Promise<Event> {
  writeFileSync(`${CFG_DIR}/${id}.json`, JSON.stringify(config), { mode: 0o644 });
  // Made here so that every test user can append to it, whatever the writer's umask.
  const log = `${EVENT_DIR}/${id}.jsonl`;
  writeFileSync(log, '');
  chmodSync(log, 0o666);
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
