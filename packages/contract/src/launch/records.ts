import Type, { type Static, type TSchema } from 'typebox';
import Value from 'typebox/value';
import { ActorSchema, RegistrationIdSchema, SERVER_STATES, ServerIdSchema } from '../protocol/common.ts';
import { RegistrationSchema } from '../protocol/registration.ts';

/** The version of both stored files. A higher one is refused and never overwritten. */
export const RECORD_VERSION = 1;

/** What both files hold: one registration and the hash it was stored under. */
const stored = {
  schemaVersion: Type.Literal(RECORD_VERSION),
  serverId: ServerIdSchema,
  definitionHash: Type.String({ pattern: '^[0-9a-f]{64}$' }),
  registration: RegistrationSchema,
};

/** `launch/<id>.json`: what the holder reads. It holds no secrets (ADR 0002 section 6). */
const LaunchRecordSchema = Type.Object(stored, { additionalProperties: false });
export type LaunchRecord = Static<typeof LaunchRecordSchema>;

/** A device or inode number, as decimal text: it can be larger than a JSON number holds exactly. */
const FileNumber = Type.String({ pattern: '^[0-9]{1,20}$' });

/** Which directory a registered path named when it was registered. */
export const directory = Type.Object({ path: Type.String({ minLength: 1, maxLength: 8192 }), device: FileNumber, inode: FileNumber }, { additionalProperties: false });

/** A process as `/proc` identifies it, and the file it runs. */
export const ProcessSchema = Type.Object(
  {
    pid: Type.Integer({ minimum: 2 }),
    /** Start time in clock ticks since boot; it only identifies a process together with the boot ID. */
    startTicks: FileNumber,
    /** Attested by the holder, which runs as the same user; the supervisor cannot read it (ADR 0002 section 5). */
    executable: Type.Object({ device: FileNumber, inode: FileNumber }, { additionalProperties: false }),
  },
  { additionalProperties: false },
);

const Uuid = Type.String({ pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' });
/** A time as `toISOString` writes it. */
const Instant = Type.String({ format: 'date-time', maxLength: 40, pattern: String.raw`^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:[0-5]\d\.\d{3}Z$` });
const Desired = Type.Union([Type.Literal('running'), Type.Literal('stopped')]);
/** The identity systemd or the holder gives one run of a unit. */
const RunId = Type.String({ minLength: 1, maxLength: 64 });

/**
 * The one operation that can be interrupted (ADR 0002 section 6): written before its first side effect
 * and cleared when it completes.
 */
const OperationRecordSchema = Type.Object(
  {
    kind: Type.Enum(['start', 'stop', 'restart', 'forceKill', 'updateRestart']),
    /** New for every attempt; a stop attempt's is sent to the holder. */
    attemptId: Uuid,
    /** The run it acts on; a start has none until the run is recorded. */
    runId: Type.Optional(RunId),
    /** The start it creates or applies to, which names the holder's record. */
    startId: Type.Optional(Uuid),
    actor: ActorSchema,
    requestedAt: Instant,
    /** For stops and starts. */
    deadline: Type.Optional(Instant),
    /** How far it got, in the words of the operation that wrote it. */
    phase: Type.String({ minLength: 1, maxLength: 32 }),
    prevDesired: Desired,
    applyUpdate: Type.Boolean(),
    /** For a start: `CLOCK_MONOTONIC` in microseconds when it was asked for, and the boot that counts in. */
    requestedMonotonicUs: Type.Optional(FileNumber),
    bootId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
    /** For a start that is the second half of a restart: the ID of the line if the restart fails. */
    restartLineId: Type.Optional(Uuid),
    /** For a stop the inactivity countdown asked for (#61): it is not delivered late. */
    inactivity: Type.Optional(Type.Literal(true)),
    /** For a start the supervisor made itself, after an expected-restart exit: its audit line names no person. */
    automatic: Type.Optional(Type.Literal(true)),
    /** For a forced termination, why it was first allowed: a later one records the same. */
    reason: Type.Optional(Type.Enum(['stop_timeout', 'user_requested'])),
  },
  { additionalProperties: false },
);
export type OperationRecord = Static<typeof OperationRecordSchema>;

/** The identity of one run of a server's unit, written when the unit starts (ADR 0002 section 5). */
const RunRecordSchema = Type.Object(
  {
    unit: Type.String({ minLength: 1, maxLength: 128 }),
    runId: RunId,
    /** The start that made the run; the holder's record is kept under it. */
    startId: Uuid,
    bootId: Type.String({ minLength: 1, maxLength: 64 }),
    holder: ProcessSchema,
    game: ProcessSchema,
    workingDirectory: directory,
    definitionHash: stored.definitionHash,
    startedAt: Type.String({ minLength: 1, maxLength: 40 }),
    /** By when the game had to be ready. A start that timed out keeps no operation to say it. */
    readyBy: Type.Optional(Instant),
    /** The user the supervisor that started the run ran as. */
    supervisorUid: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);
export type RunRecord = Static<typeof RunRecordSchema>;

/** `servers/<id>.json`: the supervisor's record of a server. */
const StateRecordSchema = Type.Object(
  {
    ...stored,
    registrationId: RegistrationIdSchema,
    lifecycle: Type.Enum(SERVER_STATES),
    desired: Desired,
    /** When `lifecycle` last changed. */
    stateSince: Instant,
    /** The last registration change committed, which its audit line is named for. */
    changeId: Type.Optional(Uuid),
    /** Why the state is what it is; fixed text, never a log line. */
    detail: Type.Optional(Type.String({ maxLength: 200 })),
    /** How many times in a row the game has been started again after an expected-restart exit. */
    expectedRestarts: Type.Optional(Type.Integer({ minimum: 0, maximum: 1000 })),
    /** An operation that has not completed. */
    op: Type.Optional(OperationRecordSchema),
    /** The run last started, for as long as it may still be alive. */
    run: Type.Optional(RunRecordSchema),
    /** Until when the inactivity countdown is held (`inactivity.hold`, ADR 0005 section 6); a past time holds nothing. */
    holdUntil: Type.Optional(Instant),
    directories: Type.Object({ install: directory, data: directory, working: directory }, { additionalProperties: false }),
  },
  { additionalProperties: false },
);
export type StateRecord = Static<typeof StateRecordSchema>;

export type ParsedRecord<T> = { readonly kind: 'ok'; readonly record: T } | { readonly kind: 'corrupt' } | { readonly kind: 'newer-version' };

/**
 * Reads the text of a stored file.
 * @param schema - The record's schema.
 * @param serverId - The server the file is named for; a record for another one is corrupt.
 * @param text - The file's contents.
 * @returns The record, or why it cannot be used.
 */
export function parseRecord<T extends { readonly serverId: string }>(schema: TSchema, serverId: string, text: string): ParsedRecord<T> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { kind: 'corrupt' };
  }
  if (isNewer(parsed)) return { kind: 'newer-version' };
  if (!Value.Check(schema, parsed)) return { kind: 'corrupt' };
  const record = parsed as T;
  return record.serverId === serverId ? { kind: 'ok', record } : { kind: 'corrupt' };
}

/**
 * Reads the text of a `servers/<id>.json` file.
 * @param serverId - The server the file is named for.
 * @param text - The file's contents.
 * @returns The record, or why it cannot be used.
 */
export function parseStateRecord(serverId: string, text: string): ParsedRecord<StateRecord> {
  return parseRecord(StateRecordSchema, serverId, text);
}

/**
 * Reads the text of a `launch/<id>.json` file.
 * @param serverId - The server the file is named for.
 * @param text - The file's contents.
 * @returns The record, or why it cannot be used.
 */
export function parseLaunchRecord(serverId: string, text: string): ParsedRecord<LaunchRecord> {
  return parseRecord(LaunchRecordSchema, serverId, text);
}

/**
 * Whether a file was written by a later version, whatever else it holds.
 * @param parsed - The parsed JSON.
 * @returns True when its version is higher than this one.
 */
function isNewer(parsed: unknown): boolean {
  if (typeof parsed !== 'object' || parsed === null || !('schemaVersion' in parsed)) return false;
  return typeof parsed.schemaVersion === 'number' && parsed.schemaVersion > RECORD_VERSION;
}
