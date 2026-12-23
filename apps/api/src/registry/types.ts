import Type, { type Static } from 'typebox';
import type { ConfigSchemaError } from '../db/config-schemas.ts';

/** What the supervisor is asked to keep true. */
export const DESIRED_STATES = ['running', 'stopped'] as const;
/** What was last observed; `unknown` until the supervisor reports, never guessed (ADR 0002 section 6). */
export const OBSERVED_STATES = ['unknown', 'stopped', 'starting', 'running', 'stopping', 'failed', 'stale'] as const;
export type DesiredState = (typeof DESIRED_STATES)[number];
export type ObservedState = (typeof OBSERVED_STATES)[number];

/** A registered launch definition: a program and its arguments, never a shell line (spec 5). */
const LaunchConfigSchema = Type.Object(
  {
    executable: Type.String({ minLength: 1 }),
    args: Type.Array(Type.String()),
    env: Type.Record(Type.String({ pattern: '^[A-Za-z_][A-Za-z0-9_]*$' }), Type.String()),
  },
  { additionalProperties: false },
);

/** Runtime a server needs, for example a Java major version. */
const RuntimeRequirementsSchema = Type.Object(
  { runtime: Type.Optional(Type.String({ minLength: 1 })), minVersion: Type.Optional(Type.String({ minLength: 1 })) },
  { additionalProperties: false },
);

/** Limits where the platform supports them. */
const ResourceLimitsSchema = Type.Object(
  { memoryMb: Type.Optional(Type.Integer({ minimum: 1 })), cpuQuotaPercent: Type.Optional(Type.Integer({ minimum: 1 })) },
  { additionalProperties: false },
);

/** One network port a server claims. */
const PortSchema = Type.Object(
  {
    name: Type.String({ pattern: '^[a-z][a-z0-9_-]{0,31}$' }),
    port: Type.Integer({ minimum: 1, maximum: 65535 }),
    protocol: Type.Union([Type.Literal('tcp'), Type.Literal('udp')]),
  },
  { additionalProperties: false },
);

/** The fields a caller supplies to register a server. */
export const NewServerSchema = Type.Object(
  {
    id: Type.String({ pattern: '^[a-z0-9][a-z0-9_-]{0,63}$' }),
    displayName: Type.String({ minLength: 1, maxLength: 100 }),
    game: Type.String({ minLength: 1 }),
    edition: Type.String({ minLength: 1 }),
    implementation: Type.String({ minLength: 1 }),
    installDir: Type.String({ minLength: 1 }),
    dataDir: Type.Optional(Type.String({ minLength: 1 })),
    workingDir: Type.Optional(Type.String({ minLength: 1 })),
    launch: LaunchConfigSchema,
    runtimeRequirements: Type.Optional(RuntimeRequirementsSchema),
    resourceLimits: Type.Optional(ResourceLimitsSchema),
    ports: Type.Array(PortSchema),
    installSource: Type.Union([Type.Literal('manager'), Type.Literal('imported')]),
    /** The game block's data, at the adapter's newest schema version. */
    gameData: Type.Unknown(),
  },
  { additionalProperties: false },
);

export type NewServer = Static<typeof NewServerSchema>;
export type ServerPort = Static<typeof PortSchema>;

/** The fields that may change after registration; the id, game and install source are fixed. */
export const ServerUpdateSchema = Type.Partial(
  Type.Omit(NewServerSchema, ['id', 'game', 'installSource']),
  { additionalProperties: false },
);
export type ServerUpdate = Static<typeof ServerUpdateSchema>;

/**
 * One registration of a server. The id is a slug that can be registered again after a delete, so work
 * that may be delayed or retried names the registration it was meant for.
 */
export interface ServerRef {
  readonly id: string;
  /** Made at registration and never reused. */
  readonly registrationId: string;
}

/** A stored server instance (spec 6). */
export interface ServerRecord extends ServerRef {
  readonly displayName: string;
  readonly game: string;
  readonly edition: string;
  readonly implementation: string;
  readonly installDir: string;
  readonly dataDir: string;
  readonly workingDir: string;
  readonly launch: Static<typeof LaunchConfigSchema>;
  readonly runtimeRequirements: Static<typeof RuntimeRequirementsSchema>;
  readonly resourceLimits: Static<typeof ResourceLimitsSchema>;
  readonly ports: readonly ServerPort[];
  readonly installSource: 'manager' | 'imported';
  readonly desiredState: DesiredState;
  readonly observedState: ObservedState;
  readonly gameSchemaVersion: number;
  /** Undefined when the stored game block could not be read; see `configError`. */
  readonly gameData: unknown;
  /** Set when the stored game block is invalid or newer than this build, so the server shows as `config_invalid` (ADR 0005 section 8). */
  readonly configError?: ConfigSchemaError['code'];
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** Why a registry operation was refused. */
export type RegistryErrorCode =
  | 'invalid'
  | 'duplicate_id'
  | 'directory_overlap'
  | 'directory_changed'
  | 'port_conflict'
  | 'not_found'
  | 'stale_registration'
  | 'confirmation_required';

/** Raised when the registry refuses an operation; the message never includes configuration values. */
export class RegistryError extends Error {
  readonly code: RegistryErrorCode;

  /**
   * @param code - A stable machine-readable reason.
   * @param message - What is wrong, without secrets.
   */
  constructor(code: RegistryErrorCode, message: string) {
    super(message);
    this.name = 'RegistryError';
    this.code = code;
  }
}
