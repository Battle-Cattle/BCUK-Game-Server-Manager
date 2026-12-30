import Type, { type Static, type TSchema } from 'typebox';
import { PlayerCountResultSchema } from '../adapter/player-count.ts';
import { ActorSchema, NameSchema, ProtocolVersionSchema, RegistrationIdSchema, SERVER_STATES, ServerIdSchema } from './common.ts';
import { JobIdSchema, JobLineSchema, JobReportSchema } from './jobs.ts';
import { RegistrationSchema, SecretsSchema } from './registration.ts';

/** The longest one `inactivity.hold` call can ask to hold for. */
export const MAX_HOLD_MS = 600_000;
const strict = { additionalProperties: false } as const;
const Ack = Type.Object({ accepted: Type.Literal(true) }, strict);
const OnServer = { serverId: ServerIdSchema, actor: ActorSchema };
/** For an operation that acts on one registration, so a delayed one cannot act on another. */
const OnRegistration = { ...OnServer, registrationId: RegistrationIdSchema };
const OnJob = { ...OnServer, jobId: JobIdSchema };
const ReasonField = Type.String({ minLength: 1, maxLength: 200, pattern: '^[^\\0]*$' });
const Timestamp = Type.String({ minLength: 1, maxLength: 40 });

/** The state of one server as the supervisor knows it (ADR 0002 sections 6 and 8). */
export const ServerStateSchema = Type.Object(
  {
    serverId: ServerIdSchema,
    state: Type.Enum(SERVER_STATES),
    desired: Type.Union([Type.Literal('running'), Type.Literal('stopped')]),
    runId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
    since: Timestamp,
    stopTimedOut: Type.Boolean(),
    /** Why the state is `stale`, `failed` or `unknown`; fixed text, never a log line. */
    detail: Type.Optional(Type.String({ maxLength: 200 })),
  },
  strict,
);
export type ServerStateReport = Static<typeof ServerStateSchema>;

/** A change of a server's state, or of whether its stop has timed out (`streamEvents`). */
const StateChange = Type.Object(
  { serverId: ServerIdSchema, state: Type.Enum(SERVER_STATES), stopTimedOut: Type.Boolean(), at: Timestamp, seq: Type.Integer({ minimum: 0 }) },
  strict,
);
const ConsoleLine = Type.Object({ serverId: ServerIdSchema, seq: Type.Integer({ minimum: 0 }), at: Timestamp, text: Type.String({ maxLength: 4096 }) }, strict);

/** Policy data for inactivity shutdown (ADR 0002 section 8, ADR 0005 section 6); the engine is #61 and #62. */
export const InactivityPolicySchema = Type.Object(
  {
    enabled: Type.Boolean(),
    graceMinutes: Type.Integer({ minimum: 1, maximum: 1440 }),
    recovery: Type.Union([
      Type.Object({ kind: Type.Literal('report-only') }, strict),
      Type.Object({ kind: Type.Literal('retry-graceful'), attempts: Type.Integer({ minimum: 1, maximum: 10 }), intervalSeconds: Type.Integer({ minimum: 10, maximum: 3600 }) }, strict),
    ]),
  },
  strict,
);
export type InactivityPolicy = Static<typeof InactivityPolicySchema>;

/** The answer to `health`. */
export const HealthReportSchema = Type.Object(
  {
    status: Type.Union([Type.Literal('ok'), Type.Literal('degraded')]),
    protocol: ProtocolVersionSchema,
    uptimeSeconds: Type.Integer({ minimum: 0 }),
    servers: Type.Integer({ minimum: 0 }),
    /** Whether the supervisor can write its state directory and its audit spool; `degraded` when either is not `ok`. */
    stateDir: Type.Union([Type.Literal('ok'), Type.Literal('unavailable')]),
    spool: Type.Union([Type.Literal('ok'), Type.Literal('unavailable')]),
  },
  strict,
);
export type HealthReport = Static<typeof HealthReportSchema>;

/** What the supervisor knows of a protocol operation: its name, its schemas and the minor that added it. */
export interface OperationSpec {
  readonly request: TSchema;
  /** For a streaming operation, the schema of one streamed item. */
  readonly response: TSchema;
  readonly streaming: boolean;
  /** The first protocol minor that has the operation. A client sends nothing older supervisors do not declare. */
  readonly sinceMinor: number;
}

const op = (request: TSchema, response: TSchema, streaming = false): OperationSpec => ({ request, response, streaming, sinceMinor: 0 });

/**
 * The closed operation set (ADR 0002 section 7 plus ADR 0005). No request carries a command line
 * to run: only IDs, registered data and the fixed fields below. `applyUpdate` exists on `start`
 * and `restart` only, and takes no path.
 */
export const OPERATIONS = {
  registerDefinition: op(
    Type.Object({ ...OnRegistration, registration: RegistrationSchema, secrets: Type.Optional(SecretsSchema) }, strict),
    Type.Object({ serverId: ServerIdSchema, definitionHash: Type.String({ minLength: 1, maxLength: 128 }) }, strict),
  ),
  removeDefinition: op(Type.Object(OnRegistration, strict), Ack),
  start: op(Type.Object({ ...OnServer, applyUpdate: Type.Optional(Type.Literal(true)) }, strict), ServerStateSchema),
  gracefulStop: op(Type.Object(OnServer, strict), ServerStateSchema),
  restart: op(Type.Object({ ...OnServer, applyUpdate: Type.Optional(Type.Literal(true)) }, strict), ServerStateSchema),
  requestForceKill: op(
    Type.Object(OnServer, strict),
    Type.Object({ confirmation: Type.String({ minLength: 1, maxLength: 128 }), expiresInMs: Type.Integer({ minimum: 1 }), runId: Type.String({ minLength: 1, maxLength: 64 }) }, strict),
  ),
  confirmForceKill: op(Type.Object({ ...OnServer, confirmation: Type.String({ minLength: 1, maxLength: 128 }), reason: ReasonField }, strict), ServerStateSchema),
  sendConsoleInput: op(
    Type.Object({ ...OnServer, text: Type.String({ minLength: 1, maxLength: 1024, pattern: '^[^\\0\\r\\n]*$' }) }, strict),
    Ack,
  ),
  getState: op(Type.Object({ serverId: ServerIdSchema }, strict), ServerStateSchema),
  listStates: op(Type.Object({}, strict), Type.Object({ servers: Type.Array(ServerStateSchema, { maxItems: 1000 }) }, strict)),
  streamEvents: op(Type.Object({ serverId: Type.Optional(ServerIdSchema), afterSeq: Type.Optional(Type.Integer({ minimum: 0 })) }, strict), StateChange, true),
  streamConsole: op(Type.Object({ serverId: ServerIdSchema, afterSeq: Type.Optional(Type.Integer({ minimum: 0 })) }, strict), ConsoleLine, true),
  setInactivityPolicy: op(Type.Object({ ...OnServer, policy: InactivityPolicySchema }, strict), Ack),
  getInactivityState: op(
    Type.Object({ serverId: ServerIdSchema }, strict),
    Type.Object(
      {
        serverId: ServerIdSchema,
        policy: InactivityPolicySchema,
        count: PlayerCountResultSchema,
        countdownRemainingMs: Type.Optional(Type.Integer({ minimum: 0 })),
        holdUntil: Type.Optional(Timestamp),
      },
      strict,
    ),
  ),
  health: op(Type.Object({}, strict), HealthReportSchema),
  'inactivity.hold': op(
    Type.Object({ ...OnRegistration, reason: Type.Union([Type.Literal('backup'), Type.Literal('save')]), ttlMs: Type.Integer({ minimum: 1000, maximum: MAX_HOLD_MS }) }, strict),
    Type.Object({ holdUntil: Timestamp }, strict),
  ),
  /**
   * Starts a registered job of a registered server. It is idempotent on the server, `actor.userId` and
   * `actor.requestId`: sending one again answers the same `jobId` and runs nothing, so a lost reply is
   * safe to retry, and the same key with another job or other options is `conflict`. A new request ID
   * starts a new job.
   */
  runJob: op(
    Type.Object({ ...OnServer, job: NameSchema, options: Type.Optional(Type.Array(NameSchema, { maxItems: 16, uniqueItems: true })) }, strict),
    Type.Object({ jobId: JobIdSchema }, strict),
  ),
  getJob: op(Type.Object({ serverId: ServerIdSchema, jobId: JobIdSchema }, strict), JobReportSchema),
  /** The job's console. Both are refused to any user but the one who started the job. */
  sendJobInput: op(Type.Object({ ...OnJob, text: Type.String({ minLength: 1, maxLength: 256, pattern: '^[^\\0\\r\\n]*$' }) }, strict), Ack),
  streamJob: op(Type.Object({ ...OnJob, afterSeq: Type.Optional(Type.Integer({ minimum: 0 })) }, strict), JobLineSchema, true),
} as const satisfies Record<string, OperationSpec>;

export type OperationName = keyof typeof OPERATIONS;
export const OPERATION_NAMES = Object.keys(OPERATIONS) as readonly OperationName[];
