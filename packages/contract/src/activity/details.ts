import Type, { type TSchema } from 'typebox';
import Value from 'typebox/value';
import { MAX_DETAILS_ENTRIES } from './redact.ts';
import { ERROR_CODES } from '../protocol/errors.ts';
import { OPERATION_NAMES } from '../protocol/operations.ts';
import { ActivityEventSchema, type ActivityEvent, type ActivityEventType } from './events.ts';

/**
 * Closed `details` schemas, one per event type (spec 18, #105). The activity log is append-only, so
 * a secret that reaches it cannot be removed. Each type therefore names its fields and their types,
 * refuses any other field, and uses a fixed set of values or a narrow identifier pattern wherever a
 * field could otherwise hold free text. A recorder builds `details` from these fixed fields, never
 * from a raw request, command line or console text (console input is recorded as its size only,
 * ADR 0002). `redactDetails` stays as the second line of defence.
 */

/** A vendor token prefix (Stripe, GitHub, Slack, AWS, JWT): never part of an identifier of any kind. */
const NO_VENDOR_TOKEN = '(?!.*(?:(?:sk|pk|rk)_(?:live|test)_|gh[pousr]_|github_pat_|xox[abprs]-|glpat-|(?:^|[._:-])sk-|AKIA[0-9A-Z]{8}|eyJ))';
/** An unbroken run of 24 or more letters and digits, which real names with separators do not have but a token does. */
const NO_LONG_RUN = '(?!.*[A-Za-z0-9]{24})';
/** A short name: a permission, config field or key id. No spaces, so prose does not fit, and nothing credential-shaped. */
const Ident = Type.String({ pattern: `^${NO_VENDOR_TOKEN}${NO_LONG_RUN}[A-Za-z][A-Za-z0-9._:-]{0,63}$` });
/**
 * A configuration field name taken from an adapter's own configuration schema. These can be long
 * camel-case names (`allowNetherPortalsCreation`), so the run rule does not apply; the vendor-prefix
 * rule does. A recorder takes the name from the schema, never from a request.
 */
const ConfigField = Type.String({ pattern: `^${NO_VENDOR_TOKEN}[A-Za-z][A-Za-z0-9._-]{0,63}$` });
/**
 * An id from a registry the manager itself defines (an adapter or a launch definition). It has exactly
 * the shape the registry accepts (`AdapterDescriptorSchema`, launch definitions), so every registered id
 * can be recorded, including long runs of letters and digits or a prefix such as `xoxb-`. It is never
 * request data: a recorder takes it from the registry, so no credential-shape rule applies here.
 */
const RegistryId = Type.String({ pattern: '^[a-z][a-z0-9._-]{0,63}$' });
/** A Discord id (a decimal snowflake). */
const DiscordId = Type.String({ pattern: '^[0-9]{5,32}$' });
const Count = Type.Integer({ minimum: 0, maximum: 1_000_000_000 });

/** A launch-definition hash: exactly the 64 hex characters of SHA-256, which the identifier patterns above would refuse. */
const Sha256 = Type.String({ pattern: '^[0-9a-f]{64}$' });

/** A role name. It comes from the request, so nothing credential-shaped passes. */
const Role = Type.String({ pattern: `^${NO_VENDOR_TOKEN}${NO_LONG_RUN}[a-z][a-z0-9_-]{0,31}$` });

/** The size of secrets set or removed, in bytes. Nothing else about them is recorded. */
const SecretChange = Type.Object(
  { size: Count, role: Type.Optional(Role) },
  { additionalProperties: false },
);

/**
 * The hash, and the role the actor was acting with (ADR 0002 section 7). `lost` marks a change that had
 * been made and that a restart found had not survived.
 */
const Definition = Type.Object(
  { definitionHash: Sha256, role: Type.Optional(Role), lost: Type.Optional(Type.Literal(true)) },
  { additionalProperties: false },
);

const Empty = Type.Object({}, { additionalProperties: false });

/** Why a server was started, stopped or restarted. */
const LifecycleReason = Type.Enum(['user', 'schedule', 'inactivity', 'update', 'backup', 'boot', 'crash_recovery']);

/** What the holder answered a stop, whether it ran past its deadline, and who asked. */
const StopOutcome = {
  handoff: Type.Optional(Type.Enum(['done', 'failed', 'unknown'])),
  timedOut: Type.Optional(Type.Boolean()),
  role: Type.Optional(Role),
};

const Created = Type.Object({ adapter: RegistryId, launchDefinitionId: Type.Optional(RegistryId) }, { additionalProperties: false });

/**
 * Whether a role may be recorded in an event. A recorder leaves out one that may not, since an event
 * with it would be refused whole.
 * @param role - The role from the request.
 * @returns True when it may be recorded.
 */
export function isRecordableRole(role: string): boolean {
  return Value.Check(Role, role);
}

/** What each event type may carry. The keys are checked against the type catalogue at compile time. */
export const ACTIVITY_DETAILS_SCHEMAS: Readonly<Record<ActivityEventType, TSchema>> = {
  'server.created': Created,
  'server.imported': Created,
  'server.deleted': Type.Object({ filesDeleted: Type.Boolean() }, { additionalProperties: false }),
  // `applyUpdate` is the explicit intent to apply staged files at this start, which ADR 0002 requires the audit to show.
  // `handoff` is what the service manager answered, so a start that was only asked for is not read as one that ran.
  'server.start': Type.Object(
    {
      reason: Type.Optional(LifecycleReason),
      applyUpdate: Type.Optional(Type.Boolean()),
      handoff: Type.Optional(Type.Enum(['done', 'failed', 'unknown'])),
      role: Type.Optional(Role),
    },
    { additionalProperties: false },
  ),
  // `timedOut` marks the line of a stop whose game had not ended by the deadline.
  'server.stop': Type.Object({ reason: Type.Optional(LifecycleReason), graceful: Type.Optional(Type.Boolean()), ...StopOutcome }, { additionalProperties: false }),
  'server.restart': Type.Object({ reason: Type.Optional(LifecycleReason), applyUpdate: Type.Optional(Type.Boolean()), ...StopOutcome }, { additionalProperties: false }),
  'server.crash': Type.Object(
    {
      exitCode: Type.Optional(Type.Integer({ minimum: -255, maximum: 255 })),
      signal: Type.Optional(Type.String({ pattern: '^SIG[A-Z0-9]{1,12}$' })),
      restartScheduled: Type.Optional(Type.Boolean()),
    },
    { additionalProperties: false },
  ),
  // What reconciliation settled a server as, and why. A crash is a `server.crash` line instead.
  'server.state_settled': Type.Object(
    {
      state: Type.Enum(['stopped', 'failed']),
      cause: Type.Enum(['stop', 'host_stop', 'reboot', 'update_interrupted', 'restart_limit', 'restart_refused']),
    },
    { additionalProperties: false },
  ),
  // One line for the request and one for its confirmation; `handoff` is what the service manager answered.
  'server.forced_termination': Type.Object(
    {
      stage: Type.Enum(['requested', 'confirmed']),
      reason: Type.Enum(['stop_timeout', 'user_requested']),
      graceSeconds: Type.Optional(Type.Integer({ minimum: 0, maximum: 86_400 })),
      handoff: Type.Optional(Type.Enum(['done', 'failed', 'unknown'])),
      role: Type.Optional(Role),
    },
    { additionalProperties: false },
  ),
  'server.config_changed': Type.Object({ fields: Type.Array(ConfigField, { minItems: 1, maxItems: 32 }) }, { additionalProperties: false }),
  'server.install_failed': Type.Object(
    {
      stage: Type.Enum(['download', 'verify', 'extract', 'configure']),
      cause: Type.Enum(['network', 'checksum', 'disk_space', 'permission', 'unsupported', 'unknown']),
    },
    { additionalProperties: false },
  ),
  // The supervisor stored or removed a launch definition (#140). Only its hash is recorded, never its content.
  'server.register': Definition,
  'server.remove': Definition,
  // The supervisor's own secret store (#151).
  'server.secret_set': SecretChange,
  'server.secret_removed': SecretChange,
  // The inactivity countdown was held (#152): why, and for how long after the cap.
  'server.hold_set': Type.Object(
    { reason: Type.Enum(['backup', 'save']), ttlMs: Count, role: Type.Optional(Role) },
    { additionalProperties: false },
  ),
  // A registered job was asked for (#154). No argument or option is recorded.
  'server.job_requested': Type.Object(
    { job: RegistryId, toolId: RegistryId, role: Type.Optional(Role) },
    { additionalProperties: false },
  ),
  // A registered directory was no longer the one registered when it was about to be used (#123). No path is recorded.
  'server.directory_refused': Type.Object({ cause: Type.Enum(['changed', 'claimed']) }, { additionalProperties: false }),
  // A request the supervisor's local interface refused (#121): the error code (`refusal`, since redaction masks a key named `code`), the HTTP status and the operation when the
  // path named one. It is built from these fixed values, never from the request's headers, path or body.
  'supervisor.request_refused': Type.Object(
    { refusal: Type.Enum(ERROR_CODES), status: Type.Integer({ minimum: 400, maximum: 599 }), operation: Type.Optional(Type.Enum(OPERATION_NAMES)) },
    { additionalProperties: false },
  ),
  'auth.sign_in': Type.Object({ method: Type.Enum(['discord']) }, { additionalProperties: false }),
  'auth.sign_in_failed': Type.Object(
    { reason: Type.Enum(['denied', 'state_mismatch', 'provider_error', 'not_mapped', 'expired']) },
    { additionalProperties: false },
  ),
  'auth.sign_out': Empty,
  'auth.session_ended': Type.Object({ reason: Type.Enum(['expired', 'revoked', 'idle', 'signed_out']) }, { additionalProperties: false }),
  'auth.permission_denied': Type.Object({ permission: Ident }, { additionalProperties: false }),
  'auth.grant_changed': Type.Object(
    {
      subjectId: DiscordId,
      change: Type.Enum(['granted', 'revoked', 'changed']),
      permissions: Type.Array(Ident, { maxItems: MAX_DETAILS_ENTRIES }),
    },
    { additionalProperties: false },
  ),
  'auth.mapping_changed': Type.Object(
    { change: Type.Enum(['added', 'removed', 'changed']), discordId: DiscordId, mappedCount: Type.Optional(Count) },
    { additionalProperties: false },
  ),
  'auth.service_key_used': Type.Object({ keyId: Ident }, { additionalProperties: false }),
  'auth.service_key_rotated': Type.Object({ keyId: Ident, previousKeyId: Type.Optional(Ident) }, { additionalProperties: false }),
  'auth.recovery_issued': Type.Object({ expiresAt: Type.Optional(Type.String({ format: 'date-time', maxLength: 40 })) }, { additionalProperties: false }),
  'auth.recovery_redeemed': Empty,
};

/**
 * Whether an event matches the envelope schema and its type's own `details` schema. Missing
 * `details` count as an empty object, so a type with a required field refuses an event without any.
 * @param value - The candidate event.
 * @returns True when it may be stored or spooled. The event time must also be one `Date.parse` reads.
 */
export function isValidActivityEvent(value: unknown): value is ActivityEvent {
  if (!Value.Check(ActivityEventSchema, value)) return false;
  // The `date-time` format accepts forms `Date.parse` cannot read (such as a bracketed zone name);
  // the API orders by the parsed time, so an event it cannot parse would be refused after the fact.
  if (!Number.isFinite(Date.parse(value.occurredAt))) return false;
  const details = value.details ?? {};
  // Lengths are bounded first: the schema walk and the hole scan both visit every index, so a
  // huge sparse array must be refused before either runs.
  if (hasOversizedArray(details)) return false;
  return Value.Check(ACTIVITY_DETAILS_SCHEMAS[value.type], details) && !hasSparseArray(details);
}

/**
 * True when a details value is an array with an unpopulated index. The schema check skips holes,
 * but JSON writes them as `null`, so such an event would be stored outside its own schema.
 * @param details - The event's details.
 * @returns True when any array value has a hole.
 */
function hasSparseArray(details: Readonly<Record<string, unknown>>): boolean {
  return Object.values(details).some((entry) => Array.isArray(entry) && hasHole(entry));
}

/**
 * True when a details value is an array longer than any schema allows. Checked by length alone.
 * @param details - The event's details.
 * @returns True when any array value exceeds `MAX_DETAILS_ENTRIES`.
 */
function hasOversizedArray(details: Readonly<Record<string, unknown>>): boolean {
  return Object.values(details).some((entry) => Array.isArray(entry) && entry.length > MAX_DETAILS_ENTRIES);
}

/**
 * True when an array has an index below its length that is not an own property.
 * @param entry - The array to scan.
 * @returns True when any index is a hole.
 */
function hasHole(entry: readonly unknown[]): boolean {
  for (let i = 0; i < entry.length; i++) {
    if (!Object.hasOwn(entry, i)) return true;
  }
  return false;
}
