import Type, { type Static } from 'typebox';

/** The server ID pattern of ADR 0002 section 7: lower case, digits and hyphens, at most 40 characters. */
export const SERVER_ID_PATTERN = '^[a-z0-9][a-z0-9-]{0,39}$';
export const ServerIdSchema = Type.String({ pattern: SERVER_ID_PATTERN });

/** The manager's identity for one registration of a server ID: a UUID, never reused (#97). */
export const RegistrationIdSchema = Type.String({ pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' });

/** An identifier for something the supervisor or the manager names (a secret, a tool, a port, a reason). */
export const NameSchema = Type.String({ pattern: '^[a-z][a-z0-9_-]{0,31}$' });

/** Upper bound for every free-text field, so no request carries an unbounded string. */
export const MAX_TEXT = 256;
export const TextSchema = Type.String({ minLength: 1, maxLength: MAX_TEXT, pattern: '^[^\\0]*$' });

/** Attribution passed with a sensitive request. It is attribution, not proof (ADR 0002 section 7). */
export const ActorSchema = Type.Object(
  {
    userId: Type.String({ minLength: 1, maxLength: 64, pattern: '^[^\\0]*$' }),
    role: Type.String({ minLength: 1, maxLength: 32, pattern: '^[^\\0]*$' }),
    requestId: Type.String({ minLength: 1, maxLength: 64, pattern: '^[A-Za-z0-9._-]+$' }),
  },
  { additionalProperties: false },
);
export type Actor = Static<typeof ActorSchema>;

/**
 * A value that is shown to the supervisor once and never echoed: the `x-secret` annotation marks it,
 * and a test refuses any response schema that contains one.
 */
export const SecretValueSchema = Type.String({ minLength: 1, maxLength: 1024, pattern: '^[^\\0]*$', 'x-secret': true });

/** The `major.minor` protocol version (ADR 0002 section 7). */
export const ProtocolVersionSchema = Type.Object(
  { major: Type.Integer({ minimum: 1, maximum: 9999 }), minor: Type.Integer({ minimum: 0, maximum: 9999 }) },
  { additionalProperties: false },
);
export type ProtocolVersion = Static<typeof ProtocolVersionSchema>;

/** Lifecycle states reported for a server (ADR 0002 section 8). Never guessed: a lost record is `unknown`. */
export const SERVER_STATES = ['unknown', 'stopped', 'starting', 'running', 'stopping', 'failed', 'stale'] as const;
export type ServerState = (typeof SERVER_STATES)[number];
