import { execFile, type ExecFileException } from 'node:child_process';
import { SERVER_ID_PATTERN } from '@gsm/contract';

/** The states `systemctl show` gives a unit (systemd's `ActiveState`). */
const ACTIVE_STATES = ['active', 'reloading', 'inactive', 'failed', 'activating', 'deactivating', 'maintenance', 'refreshing'] as const;

/** What `systemctl show` says of a server's unit. */
export interface UnitShow {
  readonly activeState: (typeof ACTIVE_STATES)[number];
  readonly subState: string;
  /** Why the last run ended as it did, for example `resources` for a start over left-over processes. */
  readonly result: string;
  /** The `InvocationID` of the current or last run; empty for a unit that has none. */
  readonly invocationId: string;
  /** The unit's cgroup path; empty while it has none. */
  readonly controlGroup: string;
  /**
   * When the unit last began to start, as `CLOCK_MONOTONIC` microseconds of this boot: `0` when it has not, or
   * systemd has since forgotten it. Absent when it cannot be read.
   */
  readonly lastStartedMonotonicUs?: string;
}

/**
 * How an action ended: `failed` when `systemctl` said no or could not be run, `unknown` when it did not
 * finish, so it may or may not have been carried out.
 */
export type SystemctlOutcome = 'done' | 'failed' | 'unknown';

/**
 * The only things the supervisor asks of systemd (ADR 0002 sections 4 and 8). A graceful stop is not one:
 * it goes to the holder. Each method takes a server's unit name and refuses any other.
 */
export interface SystemctlClient {
  /** @returns What systemd says of the unit, or undefined when that cannot be read or understood. */
  show(unit: string): Promise<UnitShow | undefined>;
  start(unit: string): Promise<SystemctlOutcome>;
  /** Forced termination: `SIGKILL` to the unit's whole cgroup, so no PID is named. */
  kill(unit: string): Promise<SystemctlOutcome>;
}

/** How `systemctl` is run. */
export interface SystemctlOptions {
  /** The program and any arguments before systemctl's own; only tests change it. */
  readonly command?: readonly [string, ...string[]];
  /** How long one call may take. */
  readonly timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 30_000;
/** Far above any answer to the properties asked for. */
const MAX_OUTPUT_BYTES = 64 * 1024;

/** The properties asked for, by the field each fills, with what a value may look like. */
const PROPERTIES = {
  activeState: ['ActiveState', new RegExp(`^(?:${ACTIVE_STATES.join('|')})$`, 'u')],
  subState: ['SubState', /^[a-z-]{1,40}$/u],
  result: ['Result', /^[a-z-]{1,40}$/u],
  invocationId: ['InvocationID', /^(?:[0-9a-f]{32})?$/u],
  controlGroup: ['ControlGroup', /^(?:\/.{0,4000})?$/u],
} as const;

/** When the unit last left `inactive`. A wall-clock time would not do: the clock can be stepped. */
const STARTED_PROPERTY = 'InactiveExitTimestampMonotonic';
const MICROSECONDS = /^\d{1,20}$/u;

/**
 * Whether a name is a server's unit, the only kind the supervisor may name (ADR 0002 section 5, rule 1).
 * @param unit - The name.
 * @returns True for `gsm-server@<id>.service` with a valid ID.
 */
export function isServerUnit(unit: string): boolean {
  const id = /^gsm-server@(.*)\.service$/u.exec(unit)?.[1];
  return id !== undefined && new RegExp(SERVER_ID_PATTERN, 'u').test(id);
}

/**
 * Reads the answer of `systemctl show`. Anything but each property asked for, once, with a value that
 * makes sense, is not an answer; only the time of the last start may be missing.
 * @param text - The standard output.
 * @returns What it says, or undefined.
 */
function parseShow(text: string): UnitShow | undefined {
  const values = new Map<string, string>();
  const lines = text.split('\n').filter((line) => line !== '');
  for (const line of lines) {
    const at = line.indexOf('=');
    values.set(line.slice(0, at), line.slice(at + 1));
  }
  const wanted = Object.entries(PROPERTIES);
  if (lines.length !== wanted.length + (values.has(STARTED_PROPERTY) ? 1 : 0)) return undefined;
  const fields: [string, string][] = [];
  for (const [field, [name, shape]] of wanted) {
    const value = values.get(name);
    if (value === undefined || !shape.test(value)) return undefined;
    fields.push([field, value]);
  }
  const started = values.get(STARTED_PROPERTY) ?? '';
  if (MICROSECONDS.test(started)) fields.push(['lastStartedMonotonicUs', started]);
  return Object.fromEntries(fields) as unknown as UnitShow;
}

/**
 * How a call that did not succeed ended.
 * @param error - What `execFile` reported.
 * @returns `failed` for a non-zero exit (a number) or a program that could not be run (a system error
 *   name); `unknown` when the call was cut short, for its time or its output, or ended by a signal.
 */
function outcomeOf(error: ExecFileException): SystemctlOutcome {
  const { code, killed } = error;
  const cutShort = killed === true || code === undefined || code === null || code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
  return cutShort ? 'unknown' : 'failed';
}

/** How one call of `systemctl` went. */
interface Ran {
  readonly outcome: SystemctlOutcome;
  readonly output: string;
}

/**
 * The client of the real `systemctl`, run without a shell and never prompting.
 * @param options - How it is run.
 * @returns The client. Its calls never reject.
 */
export function createSystemctlClient(options: SystemctlOptions = {}): SystemctlClient {
  const [file, ...before] = options.command ?? ['/usr/bin/systemctl'];
  const timeout = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const run = (unit: string, args: readonly string[]): Promise<Ran> => {
    if (!isServerUnit(unit)) return Promise.resolve({ outcome: 'failed', output: '' });
    const settings = { timeout, killSignal: 'SIGKILL', maxBuffer: MAX_OUTPUT_BYTES, env: { LC_ALL: 'C', TZ: 'UTC' } } as const;
    return new Promise((resolve) => {
      execFile(file, [...before, '--no-ask-password', ...args, '--', unit], settings, (error, output) => {
        if (error === null) resolve({ outcome: 'done', output });
        else resolve({ outcome: outcomeOf(error), output: '' });
      });
    });
  };

  return {
    show: async (unit) => {
      const names = [...Object.values(PROPERTIES).map(([name]) => name), STARTED_PROPERTY];
      const { outcome, output } = await run(unit, ['show', `--property=${names.join(',')}`]);
      return outcome === 'done' ? parseShow(output) : undefined;
    },
    start: async (unit) => (await run(unit, ['start'])).outcome,
    kill: async (unit) => (await run(unit, ['kill', '--kill-whom=cgroup', '--signal=SIGKILL'])).outcome,
  };
}
