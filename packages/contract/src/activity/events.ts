import Type, { type Static } from 'typebox';

/**
 * The activity and audit event types (spec 11 and 18, ADR 0003 section 11). The list is closed:
 * a later part adds its own types here (backup, restore, update, inactivity) with the code that
 * records them, so a reader can rely on the catalogue.
 */
export const ACTIVITY_EVENT_TYPES = [
  'server.created',
  'server.imported',
  'server.deleted',
  'server.start',
  'server.stop',
  'server.restart',
  'server.crash',
  'server.state_settled',
  'server.forced_termination',
  'server.config_changed',
  'server.install_failed',
  'server.register',
  'server.remove',
  'server.directory_refused',
  'server.secret_set',
  'server.secret_removed',
  'server.hold_set',
  'server.job_requested',
  'supervisor.request_refused',
  'auth.sign_in',
  'auth.sign_in_failed',
  'auth.sign_out',
  'auth.session_ended',
  'auth.permission_denied',
  'auth.grant_changed',
  'auth.mapping_changed',
  'auth.service_key_used',
  'auth.service_key_rotated',
  'auth.recovery_issued',
  'auth.recovery_redeemed',
] as const;
export type ActivityEventType = (typeof ACTIVITY_EVENT_TYPES)[number];

/** Who is responsible: a person, the bot's service key, the recovery path or a system process. */
export const ACTOR_TYPES = ['user', 'service', 'recovery', 'system'] as const;
export type ActorType = (typeof ACTOR_TYPES)[number];

/** The system processes that act on their own (spec 11): never a person. */
export const SYSTEM_ACTORS = ['supervisor', 'scheduler', 'inactivity-monitor', 'api'] as const;

/** Where the event was recorded. The supervisor writes its own file when the API is down (ADR 0002 D3). */
export const EVENT_SOURCES = ['api', 'supervisor'] as const;
export type EventSource = (typeof EVENT_SOURCES)[number];

/** How a request came in (ADR 0003 section 11). */
export const EVENT_VIA = ['browser', 'bot'] as const;

/** What happened to the action. */
export const EVENT_OUTCOMES = ['success', 'failure', 'denied'] as const;
export type EventOutcome = (typeof EVENT_OUTCOMES)[number];

/** The responsible party. `id` is a Discord id, a service key id or a system process name. */
export const ActivityActorSchema = Type.Object(
  {
    type: Type.Enum(ACTOR_TYPES),
    id: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
    via: Type.Optional(Type.Enum(EVENT_VIA)),
  },
  { additionalProperties: false },
);
export type ActivityActor = Static<typeof ActivityActorSchema>;

/**
 * An event as a recorder submits it. `id` is the idempotency key (a UUID the recorder makes), so
 * the same event ingested twice is stored once. `details` must match its type's closed schema (`details.ts`) and is redacted before
 * it is stored; it must carry no secret (spec 18).
 */
export const ActivityEventSchema = Type.Object(
  {
    id: Type.String({ pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' }),
    occurredAt: Type.String({ format: 'date-time', maxLength: 40 }),
    source: Type.Enum(EVENT_SOURCES),
    type: Type.Enum(ACTIVITY_EVENT_TYPES),
    serverId: Type.Optional(Type.String({ pattern: '^[a-z0-9][a-z0-9_-]{0,63}$' })),
    actor: ActivityActorSchema,
    outcome: Type.Enum(EVENT_OUTCOMES),
    requestId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
    details: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  },
  { additionalProperties: false },
);
export type ActivityEvent = Static<typeof ActivityEventSchema>;
