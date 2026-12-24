import { closeSync, constants, fstatSync, openSync, readSync, type Stats } from 'node:fs';
import Type from 'typebox';
import Value from 'typebox/value';
import { ConfigError } from '../runtime/config-error.ts';

/** The largest policy file that is read. */
const MAX_POLICY_BYTES = 64 * 1024;

/** The caps of ADR 0005 section 5, with the defaults of #137. Each can be set in the policy file. */
const DEFAULT_CAPS = {
  memoryMb: 8192,
  tasks: 1024,
  cpuWeight: 1000,
  stopTimeoutMs: 10 * 60_000,
  startupTimeoutMs: 15 * 60_000,
  // Each server's console log: at most this many files of at most this size.
  logFileBytes: 10 * 1024 * 1024,
  logFiles: 5,
  probeRequestTimeoutMs: 30_000,
  probeMaxAgeMs: 10 * 60_000,
  probeCacheAllowanceMs: 10 * 60_000,
  holdMs: 10 * 60_000,
};
export type Caps = Readonly<typeof DEFAULT_CAPS>;

const Cap = Type.Optional(Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }));
/** The longest delay a Node timer can hold; a longer one fires almost at once. */
const MAX_TIMER_MS = 2_147_483_647;
const TimeCap = Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_TIMER_MS }));

/** An absolute, normalised path to a file, so never `/` or one that ends in a slash. */
const FilePath = Type.String({ maxLength: 4096, pattern: String.raw`^(?![\s\S]*(?:^|/)\.\.?(?:/|$))/(?:[^/\0]+/)*[^/\0]+$` });

/** The policy file as written: every part may be left out. */
const PolicyFileSchema = Type.Object(
  {
    /** Runtime name, as a launch definition's `executable` uses it, to the absolute path that is run. */
    runtimes: Type.Optional(
      Type.Record(Type.String({ pattern: '^(?!\\.\\.?$)[^\\0/]{1,255}$' }), FilePath, { additionalProperties: false }),
    ),
    /** The manager's tool registry for jobs, and the user that must own it and everything in it. */
    tools: Type.Optional(
      Type.Object({ directory: FilePath, ownerUid: Type.Integer({ minimum: 0, maximum: 0xffff_fffe }) }, { additionalProperties: false }),
    ),
    /** The environment names a launch definition may set. */
    environment: Type.Optional(Type.Array(Type.String({ pattern: '^[A-Za-z_][A-Za-z0-9_]{0,127}$' }))),
    caps: Type.Optional(
      Type.Object(
        {
          memoryMb: Cap,
          tasks: Cap,
          // The range of the cgroup `cpu.weight` file.
          cpuWeight: Type.Optional(Type.Integer({ minimum: 1, maximum: 10_000 })),
          stopTimeoutMs: TimeCap,
          startupTimeoutMs: TimeCap,
          // Room for the longest line the holder writes.
          logFileBytes: Type.Optional(Type.Integer({ minimum: 64 * 1024, maximum: Number.MAX_SAFE_INTEGER })),
          logFiles: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
          // The longest one `inactivity.hold` call may hold for.
          holdMs: TimeCap,
          probeRequestTimeoutMs: TimeCap,
          probeMaxAgeMs: TimeCap,
          // Zero forbids any cache allowance.
          probeCacheAllowanceMs: Type.Optional(Type.Integer({ minimum: 0, maximum: MAX_TIMER_MS })),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);

/** What the root-owned file allows, with the defaults filled in. */
export interface Policy {
  readonly runtimes: Readonly<Record<string, string>>;
  readonly environment: readonly string[];
  readonly caps: Caps;
  /** Without it no tool is registered, so no job can be. */
  readonly tools?: { readonly directory: string; readonly ownerUid: number } | undefined;
}

/**
 * The reason a file cannot be trusted as policy, from what the open file itself reports.
 * @param stats - The status of the open file.
 * @param ownerUid - The user that must own it.
 * @returns A fixed reason, or nothing when the file is acceptable.
 */
function untrusted(stats: Stats, ownerUid: number): string | undefined {
  if (!stats.isFile()) return 'is not a regular file';
  if (stats.uid !== ownerUid) return 'is not owned by the required user';
  if ((stats.mode & 0o022) !== 0) return 'is writable by its group or by others';
  return undefined;
}

/**
 * Reads at most one byte more than the size limit from an open file, so the limit holds even if the file grows.
 * @param fd - The open file.
 * @returns The bytes read.
 */
function readBounded(fd: number): Buffer {
  const buffer = Buffer.alloc(MAX_POLICY_BYTES + 1);
  let length = 0;
  let read = 1;
  while (read > 0 && length < buffer.length) {
    read = readSync(fd, buffer, length, buffer.length - length, null);
    length += read;
  }
  return buffer.subarray(0, length);
}

/**
 * Checks an open file and reads it, so what was checked is what is read.
 * @param fd - The open file.
 * @param ownerUid - The user that must own it.
 * @returns The file's text, or a fixed reason it cannot be used.
 * @throws {Error} When the file cannot be inspected or read.
 */
function readChecked(fd: number, ownerUid: number): { text: string } | { reason: string } {
  const reason = untrusted(fstatSync(fd), ownerUid);
  if (reason !== undefined) return { reason };
  const bytes = readBounded(fd);
  if (bytes.length > MAX_POLICY_BYTES) return { reason: 'is too large' };
  return { text: bytes.toString('utf8') };
}

/**
 * Closes a file that was only read. A failure to close changes nothing about what was read or refused.
 * @param fd - The open file.
 */
function closeQuietly(fd: number): void {
  try {
    closeSync(fd);
  } catch {
    // Nothing to report: the result is already decided.
  }
}

/**
 * Opens the policy file and reads it through that one handle. A symbolic link is not followed, and a
 * FIFO does not block the open. Every failure is a fixed reason, so it reaches the caller as a
 * configuration error.
 * @param path - The policy file.
 * @param ownerUid - The user that must own it.
 * @returns The file's text, or a fixed reason it cannot be used.
 */
function readTrusted(path: string, ownerUid: number): { text: string } | { reason: string } {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return { reason: 'cannot be opened (missing, unreadable or a symbolic link)' };
  }
  try {
    return readChecked(fd, ownerUid);
  } catch {
    return { reason: 'cannot be read' };
  } finally {
    closeQuietly(fd);
  }
}

/**
 * Parses the policy text, filling in the defaults.
 * @param text - The file's contents.
 * @returns The policy, or a fixed reason it is malformed.
 */
function parsePolicy(text: string): { policy: Policy } | { reason: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { reason: 'is not valid JSON' };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return { reason: 'is not a JSON object' };
  if (!Value.Check(PolicyFileSchema, parsed)) return { reason: 'does not match the policy schema' };
  return { policy: { runtimes: parsed.runtimes ?? {}, environment: parsed.environment ?? [], caps: { ...DEFAULT_CAPS, ...parsed.caps }, ...(parsed.tools === undefined ? {} : { tools: parsed.tools }) } };
}

/**
 * Loads the policy the supervisor and the holder both enforce. It comes only from this file, never from
 * the launch data being checked.
 * @param path - The policy file.
 * @param ownerUid - The user that must own it; root in production.
 * @returns The validated policy with its defaults filled in.
 * @throws {ConfigError} When the file is missing, untrusted or malformed. The message never quotes the file.
 */
export function loadPolicy(path: string, ownerUid = 0): Policy {
  const file = readTrusted(path, ownerUid);
  const result = 'reason' in file ? file : parsePolicy(file.text);
  if ('reason' in result) throw new ConfigError([`GSM_POLICY_PATH: the policy file ${result.reason}`]);
  return result.policy;
}
