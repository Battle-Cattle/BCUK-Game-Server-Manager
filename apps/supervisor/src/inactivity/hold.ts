import { MAX_HOLD_MS, type Actor, type OperationName } from '@gsm/contract';
import type { StateRecord } from '@gsm/contract/launch';
import type { Logger } from '@gsm/contract/runtime';
import type { AuditSink, HoldRecord } from '../ipc/audit.ts';
import { RefusedError } from '../ipc/refusal.ts';
import type { Handler } from '../ipc/router.ts';
import { stored } from '../ipc/stored.ts';
import type { KeyedLock } from '../registration/lock.ts';
import type { DefinitionStore } from '../store/definitions.ts';

/** What the hold operation works with. */
export interface HoldDeps {
  readonly store: DefinitionStore;
  /** The longest one call may hold for, from the policy file. */
  readonly maxMs: number;
  readonly audit: AuditSink;
  readonly log: Logger;
  /** The per-server lock that registration also takes. */
  readonly serverLock: KeyedLock;
}

/** An `inactivity.hold` request that passed its schema. */
interface HoldRequest {
  readonly serverId: string;
  readonly registrationId: string;
  readonly actor: Actor;
  readonly reason: 'backup' | 'save';
  readonly ttlMs: number;
}

/**
 * When the hold on a server ends, never further from now than any call could set ({@link MAX_HOLD_MS}).
 * The policy's lower cap limits new calls only, so lowering it does not shorten a hold already granted.
 * A clock moved back leaves a stored time beyond that: it reads as `MAX_HOLD_MS` ahead at every read
 * until the clock is that close to it, unless a call stores a nearer one first.
 * @param record - The server's record.
 * @param now - The time, in milliseconds since the epoch.
 * @returns The end of the hold, or undefined when the server is not held.
 */
export function activeHold(record: StateRecord, now: number): number | undefined {
  if (record.holdUntil === undefined) return undefined;
  const until = Math.min(Date.parse(record.holdUntil), now + MAX_HOLD_MS);
  return until > now ? until : undefined;
}

/**
 * `inactivity.hold`. A hold only ever moves its end later, so a short one for a save cannot cut off a
 * longer one for a backup.
 * @param deps - What the operation works with.
 * @param request - The request.
 * @returns The response.
 * @throws {RefusedError} `unknown-server`, or `conflict` for another registration or a record that cannot be used.
 */
async function hold(deps: HoldDeps, request: HoldRequest): Promise<{ holdUntil: string }> {
  const { serverId, actor, reason } = request;
  return deps.serverLock(serverId, async () => {
    const record = await stored(deps.log, serverId, () => deps.store.read(serverId));
    if (record === undefined) throw new RefusedError('unknown-server');
    // A late renewal must fail, so that the work it was for learns that its hold is gone.
    if (record.registrationId !== request.registrationId) throw new RefusedError('conflict');
    const ttlMs = Math.min(request.ttlMs, deps.maxMs);
    const now = Date.now();
    const holdUntil = new Date(Math.max(now + ttlMs, activeHold(record, now) ?? 0)).toISOString();
    const line: Omit<HoldRecord, 'outcome'> = { serverId, userId: actor.userId, role: actor.role, requestId: actor.requestId, reason, ttlMs };
    const progress = { written: false };
    try {
      await deps.store.setHold(record, holdUntil, () => { progress.written = true; });
    } catch (error) {
      if (progress.written) deps.audit.held({ ...line, outcome: 'failure' });
      throw error;
    }
    deps.audit.held({ ...line, outcome: 'success' });
    return { holdUntil };
  });
}

/**
 * The handler for holding the inactivity countdown (ADR 0005 section 6). Nothing clears a hold: it
 * ends by expiry.
 * @param deps - Store, cap, audit sink, logger and the per-server lock.
 * @returns The handler, for the local interface.
 */
export function holdHandlers(deps: HoldDeps): Readonly<Partial<Record<OperationName, Handler>>> {
  // The router has checked the request against the operation's schema before a handler sees it.
  return { 'inactivity.hold': (request) => hold(deps, request as unknown as HoldRequest) };
}
