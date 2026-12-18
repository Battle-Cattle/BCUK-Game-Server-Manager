import type { PlayerCountResult, UnavailableReason } from '../index.ts';

/** A scripted stand-in for the supervisor's probe runner, so inactivity tests can see valid, stale and unavailable counts. */
export interface MockCountSource {
  /** Records a sample read now. */
  setCount(count: number): void;
  /** Makes every read unavailable with this reason. */
  setUnavailable(reason: UnavailableReason): void;
  /** Moves the monotonic clock forward. */
  advance(ms: number): void;
  /** Reads the count the way the supervisor would: a result past `maxAgeMs` is `stale`, never `ok`. */
  read(): PlayerCountResult;
}

/**
 * Creates a count source with its own monotonic clock.
 * @param maxAgeMs - How long a sample stays fresh.
 * @returns The source; it starts `unavailable (not_ready)`.
 */
export function createMockCountSource(maxAgeMs: number): MockCountSource {
  if (!Number.isFinite(maxAgeMs) || maxAgeMs < 0) throw new RangeError(`maxAgeMs must be a finite, non-negative number: ${String(maxAgeMs)}`);
  let now = 0;
  let sample: { count: number; at: number } | undefined;
  let failure: UnavailableReason | undefined = 'not_ready';
  let failingSince = 0;
  return {
    setCount(count) {
      if (!Number.isInteger(count) || count < 0) throw new RangeError(`count must be a non-negative integer: ${String(count)}`);
      sample = { count, at: now };
      failure = undefined;
    },
    setUnavailable(reason) {
      failure = reason;
      failingSince = now;
    },
    advance(ms: number) {
      if (!Number.isFinite(ms) || ms < 0) throw new RangeError('the monotonic clock cannot move backwards');
      now += ms;
    },
    read() {
      if (failure) return { status: 'unavailable', reason: failure, sinceMs: now - failingSince };
      const taken = sample as { count: number; at: number };
      const ageMs = now - taken.at;
      if (ageMs >= maxAgeMs) return { status: 'unavailable', reason: 'stale', sinceMs: ageMs - maxAgeMs };
      return { status: 'ok', count: taken.count, source: 'mock:http-json:query', ageMs, maxAgeMs, validForMs: maxAgeMs - ageMs, sampledAt: new Date(taken.at).toISOString() };
    },
  };
}
