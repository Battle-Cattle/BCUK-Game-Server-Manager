import Type, { type Static } from 'typebox';

/** Upper bound for every free-text launch field, so a registration carries no unbounded string. */
const MAX_TEXT = 1024;
const Name = Type.String({ pattern: '^[a-z][a-z0-9_-]{0,31}$' });
/** A path relative to the install root; canonicalised and checked by the holder, never a shell fragment. No line breaks. */
const RelativePath = Type.String({ minLength: 1, maxLength: MAX_TEXT, pattern: '^(?!/)(?![\\s\\S]*(^|/)\\.\\.(/|$))[^\\0\\r\\n]+$' });
/** An argument name such as `--bind`; the closed set of arguments is the adapter's. */
const ArgumentName = Type.String({ pattern: '^-{0,2}[A-Za-z][A-Za-z0-9_-]{0,31}$' });
const NoNul = Type.String({ pattern: '^[^\\0]*$', maxLength: MAX_TEXT });
const Text = Type.String({ minLength: 1, maxLength: MAX_TEXT, pattern: '^[^\\0]*$' });

/** One line written to the game's input: a line break would send a second command. */
const Line = Type.String({ minLength: 1, maxLength: MAX_TEXT, pattern: '^[^\\0\\r\\n]*$' });

/** A port with its protocol, so conflicts are checked per protocol and bind address (ADR 0005 section 5). */
export const PortDefinitionSchema = Type.Object(
  {
    name: Name,
    protocol: Type.Union([Type.Literal('tcp'), Type.Literal('udp')]),
    purpose: Type.Union([Type.Literal('game'), Type.Literal('management'), Type.Literal('query'), Type.Literal('other')]),
    exposure: Type.Union([Type.Literal('public'), Type.Literal('loopback')]),
    default: Type.Integer({ minimum: 1, maximum: 65535 }),
    bindArgument: Type.Optional(ArgumentName),
  },
  { additionalProperties: false },
);
export type PortDefinition = Static<typeof PortDefinitionSchema>;

/**
 * Readiness signals, closed set v1. The holder watches for it; a game not ready within `timeoutMs` is
 * `failed`, not `running`, and is not killed.
 */
export const ReadinessSignalSchema = Type.Union([
  Type.Object({ kind: Type.Literal('log-line'), pattern: Text, anchored: Type.Boolean(), timeoutMs: Type.Integer({ minimum: 1 }) }, { additionalProperties: false }),
  Type.Object({ kind: Type.Literal('port-listening'), port: Name, timeoutMs: Type.Integer({ minimum: 1 }) }, { additionalProperties: false }),
]);

/** Stop strategies, closed set. `none` means no graceful stop is known (ADR 0002 section 8). */
export const StopStrategySchema = Type.Union([
  Type.Object({ kind: Type.Literal('stdin-command'), command: Line, timeoutMs: Type.Integer({ minimum: 1 }) }, { additionalProperties: false }),
  Type.Object(
    { kind: Type.Literal('signal'), signal: Type.Union([Type.Literal('SIGTERM'), Type.Literal('SIGINT')]), timeoutMs: Type.Integer({ minimum: 1 }) },
    { additionalProperties: false },
  ),
  Type.Object({ kind: Type.Literal('none') }, { additionalProperties: false }),
]);
export type StopStrategy = Static<typeof StopStrategySchema>;

/** Pre-start actions, closed set v1 (ADR 0005 section 5). */
export const PreStartActionSchema = Type.Union([
  Type.Object({ kind: Type.Literal('none') }, { additionalProperties: false }),
  Type.Object({ kind: Type.Literal('copy-staged-files'), from: RelativePath, to: RelativePath }, { additionalProperties: false }),
]);

/** Probe kinds, closed set v1. The status ping is deliberately not one (ADR 0005 section 5). */
export const ProbeDefinitionSchema = Type.Union([
  Type.Object({ kind: Type.Literal('none') }, { additionalProperties: false }),
  Type.Object(
    {
      kind: Type.Union([Type.Literal('jsonrpc-websocket'), Type.Literal('http-json')]),
      port: Name,
      request: Text,
      extractor: Type.Union([Type.Literal('number-field'), Type.Literal('array-length')]),
      requestTimeoutMs: Type.Integer({ minimum: 1 }),
      maxAgeMs: Type.Integer({ minimum: 1 }),
      /** The cache a source may add to a sample's age; 0 or a bypass request is what makes a count inactivity-grade. */
      cacheAllowanceMs: Type.Integer({ minimum: 0 }),
      /** Names the test that verified a non-zero allowance or the bypass; required when either is used. */
      verifiedBy: Type.Optional(Text),
      cacheBypassRequest: Type.Optional(Text),
      secretId: Type.Optional(Name),
    },
    { additionalProperties: false },
  ),
]);
export type ProbeDefinition = Static<typeof ProbeDefinitionSchema>;

/** What the supervisor is given to run a game: validated data from closed sets, never a command line (ADR 0005 section 5). */
export const LaunchDefinitionSchema = Type.Object(
  {
    /** A name in the supervisor's runtimes registry, never a path. */
    executable: Type.String({ minLength: 1, maxLength: 255, pattern: '^(?!\\.\\.?$)[^\\0/]+$' }),
    arguments: Type.Array(NoNul, { maxItems: 256 }),
    workingDirectory: RelativePath,
    environment: Type.Record(Type.String({ pattern: '^[A-Za-z_][A-Za-z0-9_]{0,127}$' }), NoNul, { maxProperties: 128, additionalProperties: false }),
    limits: Type.Object(
      { memoryMb: Type.Optional(Type.Integer({ minimum: 1 })), tasks: Type.Optional(Type.Integer({ minimum: 1 })), cpuWeight: Type.Optional(Type.Integer({ minimum: 1 })) },
      { additionalProperties: false },
    ),
    ports: Type.Array(PortDefinitionSchema, { maxItems: 32 }),
    readiness: ReadinessSignalSchema,
    stop: StopStrategySchema,
    expectedRestartExitCodes: Type.Array(Type.Integer({ minimum: 1, maximum: 255 }), { maxItems: 8 }),
    preStart: PreStartActionSchema,
    probe: ProbeDefinitionSchema,
  },
  { additionalProperties: false },
);
export type LaunchDefinition = Static<typeof LaunchDefinitionSchema>;

/**
 * Whether a probe produces inactivity-grade counts: it must be a real probe whose sample cannot
 * be an unbounded-age cache (a zero allowance, or a verified bypass request for the recheck).
 * @param probe - The probe definition.
 * @returns True when the count may feed the inactivity countdown.
 */
export function isInactivityGrade(probe: ProbeDefinition): boolean {
  if (probe.kind === 'none') return false;
  if (probe.cacheAllowanceMs === 0) return true;
  return probe.verifiedBy !== undefined && probe.cacheBypassRequest !== undefined;
}
