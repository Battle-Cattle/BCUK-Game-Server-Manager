import Type, { type Static } from 'typebox';
import Value from 'typebox/value';
import { SERVER_STATES, ServerIdSchema } from '../protocol/common.ts';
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
const directory = Type.Object({ path: Type.String({ minLength: 1, maxLength: 8192 }), device: FileNumber, inode: FileNumber }, { additionalProperties: false });

/** `servers/<id>.json`: the supervisor's record of a server. Later parts add process state and identity. */
const StateRecordSchema = Type.Object(
  {
    ...stored,
    lifecycle: Type.Enum(SERVER_STATES),
    /** Until when the inactivity countdown is held (`inactivity.hold`, ADR 0005 section 6); a past time holds nothing. */
    holdUntil: Type.Optional(Type.String({ maxLength: 40, pattern: String.raw`^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$` })),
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
function parseRecord<T extends LaunchRecord | StateRecord>(
  schema: typeof LaunchRecordSchema | typeof StateRecordSchema,
  serverId: string,
  text: string,
): ParsedRecord<T> {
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
