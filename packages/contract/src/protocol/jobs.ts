import Type, { type Static } from 'typebox';
import { LaunchDefinitionSchema } from '../adapter/launch.ts';
import { NameSchema, ServerIdSchema, TextSchema } from './common.ts';

/** The longest a job may run. */
const MAX_JOB_MS = 3_600_000;
const strict = { additionalProperties: false } as const;
const launch = LaunchDefinitionSchema.properties;
const Timestamp = Type.String({ minLength: 1, maxLength: 40 });
/** One line written to or matched against a job's input: a line break would send a second command. */
const Line = Type.String({ minLength: 1, maxLength: 256, pattern: '^[^\\0\\r\\n]*$' });

/**
 * A one-shot job a server registers (ADR 0005 section 7): a registry tool and everything it runs with.
 * A request can only name it and pick from its options, never add an argument, path, command,
 * environment or timeout.
 */
export const JobDefinitionSchema = Type.Object(
  {
    name: NameSchema,
    /** A name in the manager's tool registry, never a path. */
    toolId: NameSchema,
    /** Always passed, in this order. */
    arguments: launch.arguments,
    /** The closed set of extra arguments: the ones a request picks follow `arguments`, in the order listed here. */
    options: Type.Array(Type.Object({ name: NameSchema, arguments: launch.arguments }, strict), { maxItems: 16 }),
    workingDirectory: launch.workingDirectory,
    environment: launch.environment,
    limits: launch.limits,
    timeoutMs: Type.Integer({ minimum: 1000, maximum: MAX_JOB_MS }),
    /** The only console lines the job accepts, each matched whole. */
    consoleCommands: Type.Array(Line, { maxItems: 8 }),
    /**
     * What follows a prefix in the output is replaced before it is persisted. The job's own channel
     * still shows it to the actor who started the job, so they can act on a device-login code.
     */
    redactOutput: Type.Array(Type.Object({ afterPrefix: TextSchema }, strict), { maxItems: 16 }),
  },
  strict,
);
export type JobDefinition = Static<typeof JobDefinitionSchema>;

/** A job's ID, chosen by the supervisor. It is safe as a file or unit name part. */
export const JobIdSchema = Type.String({ pattern: '^[a-z0-9][a-z0-9-]{0,63}$' });

/**
 * How a job ended, or that it has not. `failed` is a job that could not be run or was killed, not a
 * non-zero exit. `unknown` is one a restart lost track of; it is never reported as `completed`.
 */
export const JobOutcomeSchema = Type.Union([
  Type.Object({ state: Type.Literal('running') }, strict),
  Type.Object({ state: Type.Literal('completed'), exitCode: Type.Integer({ minimum: 0, maximum: 255 }) }, strict),
  Type.Object({ state: Type.Literal('failed') }, strict),
  Type.Object({ state: Type.Literal('timed-out') }, strict),
  Type.Object({ state: Type.Literal('unknown') }, strict),
]);
export type JobOutcome = Static<typeof JobOutcomeSchema>;

/** What `getJob` answers. */
export const JobReportSchema = Type.Object(
  { serverId: ServerIdSchema, jobId: JobIdSchema, job: NameSchema, startedAt: Timestamp, endedAt: Type.Optional(Timestamp), outcome: JobOutcomeSchema },
  strict,
);
export type JobReport = Static<typeof JobReportSchema>;

/** One line of a job's output, sent only on the job's own channel. */
export const JobLineSchema = Type.Object({ jobId: JobIdSchema, seq: Type.Integer({ minimum: 0 }), at: Timestamp, text: Type.String({ maxLength: 4096 }) }, strict);
