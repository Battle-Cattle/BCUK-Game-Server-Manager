import Type, { type Static } from 'typebox';
import Value from 'typebox/value';
import { ActorSchema, ProtocolVersionSchema, ServerIdSchema } from '../protocol/common.ts';
import { ErrorResponseSchema, type ErrorCode } from '../protocol/errors.ts';
import { directory, parseRecord, ProcessSchema, RECORD_VERSION, type ParsedRecord } from './records.ts';

/**
 * What the supervisor and a server's holder share (ADR 0002 sections 5, 6 and 10): how a start is handed
 * over, the record the holder keeps of it, and what is said over the holder's socket.
 */

const strict = { additionalProperties: false } as const;
const Uuid = Type.String({ pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' });
const Timestamp = Type.String({ minLength: 1, maxLength: 40 });
const Hash = Type.String({ pattern: '^[0-9a-f]{64}$' });
/** One command-line argument as the holder reads it back. */
const Argument = Type.String({ maxLength: 4096 });
/**
 * The 256 arguments of a launch and the executable, plus what `#!` lines put before them: Linux follows up
 * to five interpreters that are scripts themselves, each adding itself and at most one option.
 */
const Argv = Type.Array(Argument, { minItems: 1, maxItems: 267 });

/** `start/<id>.json`: written by the supervisor before it starts the unit, read by the holder, which gets only the ID. */
const StartRequestSchema = Type.Object(
  {
    schemaVersion: Type.Literal(RECORD_VERSION),
    serverId: ServerIdSchema,
    /** New for every start; the holder's record is kept under it. */
    startId: Uuid,
    /** The launch record the holder must find, so a changed one is not run. */
    definitionHash: Hash,
    /** The objects the supervisor verified. The holder opens each and refuses any other. */
    directories: Type.Object({ install: directory, data: directory, working: directory }, strict),
    /** Apply staged files at this start: asked for, or following an expected-restart exit (ADR 0002 section 9). */
    applyUpdate: Type.Boolean(),
  },
  strict,
);
export type StartRequest = Static<typeof StartRequestSchema>;

/** The game process as the holder started it. */
const GameSchema = Type.Object({ ...ProcessSchema.properties, argv: Argv }, strict);

const ExitSchema = Type.Union([
  Type.Object({ at: Timestamp, code: Type.Integer({ minimum: 0, maximum: 255 }) }, strict),
  Type.Object({ at: Timestamp, signal: Type.String({ pattern: '^SIG[A-Z0-9]{1,10}$' }) }, strict),
]);

/**
 * The holder's record of one start, written before the first side effect of the pre-start action and never
 * overwritten by a later start. `stopAccepted` is added before a stop is acknowledged, `exit` once.
 */
const HolderRecordSchema = Type.Object(
  {
    schemaVersion: Type.Literal(RECORD_VERSION),
    serverId: ServerIdSchema,
    startId: Uuid,
    definitionHash: Hash,
    bootId: Type.String({ minLength: 1, maxLength: 64 }),
    /** The unit's `InvocationID`; absent where systemd does not say (host check G2). */
    runId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
    holder: ProcessSchema,
    preStart: Type.Enum(['none', 'pending', 'succeeded', 'failed']),
    /** Absent until the game is spawned. */
    game: Type.Optional(GameSchema),
    /** When the definition's readiness signal was seen, with `game` recorded again just before. */
    readyAt: Type.Optional(Timestamp),
    /** The ready game's identity cannot be recorded, so `game` is not it and the run must not be managed. */
    unrecordable: Type.Optional(Type.Literal(true)),
    /** No actor when the stop came from systemd (`ExecStop`). */
    stopAccepted: Type.Optional(Type.Object({ at: Timestamp, attemptId: Uuid, actor: Type.Optional(ActorSchema) }, strict)),
    exit: Type.Optional(ExitSchema),
  },
  strict,
);
export type HolderRecord = Static<typeof HolderRecordSchema>;

/** One line of output, redacted, as the holder stores and streams it. */
export const HolderLineSchema = Type.Object({ seq: Type.Integer({ minimum: 0 }), at: Timestamp, text: Type.String({ maxLength: 4096 }) }, strict);
export type HolderLine = Static<typeof HolderLineSchema>;

/** Every request says which protocol its sender speaks. */
const request = { protocol: ProtocolVersionSchema };

/**
 * The holder's socket protocol. A holder outlives a supervisor upgrade, so both sides check the major
 * version: the holder refuses a request of another major before acting on it.
 */
export const HOLDER_OPERATIONS = {
  /**
   * The holder's attestation of the run (ADR 0002 section 5, rule 5) and whether it is ready. `childPid` is
   * there while a game process runs, even one that `game` cannot describe: it is for waiting on the game,
   * never for signalling it.
   */
  attest: {
    request: Type.Object(request, strict),
    response: Type.Object(
      {
        protocol: ProtocolVersionSchema,
        startId: Uuid,
        holder: ProcessSchema,
        childPid: Type.Optional(Type.Integer({ minimum: 1 })),
        game: Type.Optional(GameSchema),
        readyAt: Type.Optional(Timestamp),
      },
      strict,
    ),
  },
  /** Run the stop strategy of the run that `startId` names; acknowledged once recorded. */
  stop: {
    request: Type.Object({ ...request, startId: Uuid, attemptId: Uuid, actor: ActorSchema }, strict),
    response: Type.Object({ accepted: Type.Literal(true) }, strict),
  },
  /**
   * `gsm-holder-stop`: systemd is stopping the unit, so whatever runs is stopped. No game is started after
   * it, so an answer without `childPid` means there is none to wait for.
   */
  shutdown: {
    request: Type.Object(request, strict),
    response: Type.Object({ accepted: Type.Literal(true), childPid: Type.Optional(Type.Integer({ minimum: 1 })) }, strict),
  },
  /**
   * Recent output, then lines as they arrive: a stream of `HolderLineSchema` lines, one JSON value to a
   * line, after `afterSeq` when given. It ends when the game's output does.
   */
  console: {
    request: Type.Object({ ...request, afterSeq: Type.Optional(Type.Integer({ minimum: 0 })) }, strict),
    response: HolderLineSchema,
  },
  /**
   * A line a person typed for the game of the run that `startId` names. It passes the registered input
   * filter; `written` is false while the write is still waiting on a game slow to
   * read: the line is queued, and whether it will reach the game is not yet known. Neither says the game
   * accepted it.
   */
  input: {
    request: Type.Object({ ...request, startId: Uuid, text: Type.String({ minLength: 1, maxLength: 1024, pattern: '^[^\\0\\r\\n]*$' }) }, strict),
    response: Type.Object({ accepted: Type.Literal(true), written: Type.Boolean() }, strict),
  },
} as const;

export type HolderOperation = keyof typeof HOLDER_OPERATIONS;
export type HolderRequest<N extends HolderOperation> = Static<(typeof HOLDER_OPERATIONS)[N]['request']>;
export type HolderResponse<N extends HolderOperation> = Static<(typeof HOLDER_OPERATIONS)[N]['response']>;

/**
 * Whether a body is the request of an operation of the holder's socket.
 * @param operation - The operation.
 * @param body - The parsed body.
 * @returns True when it matches the schema.
 */
export function isHolderRequest<N extends HolderOperation>(operation: N, body: unknown): body is HolderRequest<N> {
  return Value.Check(HOLDER_OPERATIONS[operation].request, body);
}

/**
 * Whether a body is the response of an operation of the holder's socket.
 * @param operation - The operation.
 * @param body - The parsed body.
 * @returns True when it matches the schema.
 */
export function isHolderResponse<N extends HolderOperation>(operation: N, body: unknown): body is HolderResponse<N> {
  return Value.Check(HOLDER_OPERATIONS[operation].response, body);
}

/**
 * The code of a holder's refusal.
 * @param body - The parsed body.
 * @returns The code, or undefined when the body is not an error.
 */
export function holderRefusal(body: unknown): ErrorCode | undefined {
  return Value.Check(ErrorResponseSchema, body) ? body.error.code : undefined;
}

/**
 * Reads one line of a console log.
 * @param text - The line, without its newline.
 * @returns The entry, or undefined when it is not one.
 */
export function parseHolderLine(text: string): HolderLine | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return Value.Check(HolderLineSchema, parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Reads the text of a `start/<id>.json` file.
 * @param serverId - The server the file is named for.
 * @param text - The file's contents.
 * @returns The request, or why it cannot be used.
 */
export function parseStartRequest(serverId: string, text: string): ParsedRecord<StartRequest> {
  return parseRecord(StartRequestSchema, serverId, text);
}

/**
 * Reads the text of a holder's record.
 * @param serverId - The server it is kept for.
 * @param text - The file's contents.
 * @returns The record, or why it cannot be used.
 */
export function parseHolderRecord(serverId: string, text: string): ParsedRecord<HolderRecord> {
  return parseRecord(HolderRecordSchema, serverId, text);
}
