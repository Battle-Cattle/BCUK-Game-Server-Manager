import Type, { type Static } from 'typebox';

/** Why a count is unavailable (ADR 0005 section 6). */
export const UNAVAILABLE_REASONS = [
  'timeout',
  'refused',
  'malformed',
  'auth',
  'starting',
  'stopping',
  'not_ready',
  'held',
  'unsupported',
  'unverified_age',
  'stale',
] as const;
export type UnavailableReason = (typeof UNAVAILABLE_REASONS)[number];

/**
 * The supervisor's probe result. There is no number on the unavailable branch, so code cannot
 * read a count from it and no default of zero exists (spec 8, 12). Only the supervisor's probe
 * runner builds one; an adapter returns an {@link InformationalCount}.
 */
export const PlayerCountResultSchema = Type.Union([
  Type.Object(
    {
      status: Type.Literal('ok'),
      count: Type.Integer({ minimum: 0 }),
      source: Type.String({ minLength: 1 }),
      ageMs: Type.Number({ minimum: 0 }),
      maxAgeMs: Type.Number({ minimum: 0 }),
      validForMs: Type.Number({ minimum: 0 }),
      sampledAt: Type.String({ minLength: 1 }),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    { status: Type.Literal('unavailable'), reason: Type.Enum(UNAVAILABLE_REASONS), sinceMs: Type.Number({ minimum: 0 }) },
    { additionalProperties: false },
  ),
]);
export type PlayerCountResult = Static<typeof PlayerCountResultSchema>;

/** A count for display only; it has no age and can never start or continue a countdown (ADR 0005 section 6). */
export const InformationalCountSchema = Type.Union([
  Type.Object({ status: Type.Literal('ok'), count: Type.Integer({ minimum: 0 }), source: Type.String({ minLength: 1 }) }, { additionalProperties: false }),
  Type.Object({ status: Type.Literal('unavailable'), reason: Type.String({ minLength: 1 }) }, { additionalProperties: false }),
]);
export type InformationalCount = Static<typeof InformationalCountSchema>;

/**
 * Whether a result is usable for the inactivity countdown at this moment: `ok` and not past its deadline.
 * @param result - A result as read from the supervisor.
 * @param elapsedMs - Time since the receiver's own request started the clock (monotonic, never a cross-process timestamp).
 * @returns True only for a fresh `ok` result.
 */
export function isFresh(result: PlayerCountResult, elapsedMs: number): boolean {
  if (result.status !== 'ok') return false;
  // The deadline is never later than `maxAgeMs - ageMs`, whatever `validForMs` claims, so a sample at or past its maximum age is never fresh.
  return elapsedMs >= 0 && elapsedMs < Math.min(result.validForMs, result.maxAgeMs - result.ageMs);
}
