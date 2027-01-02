import type { StateRecord } from '@gsm/contract/launch';
import type { AdoptDeps } from './adopt.ts';
import type { Evidence } from './report.ts';
import { follow, type StopDeps } from './stop-watch.ts';

/** What settling the records a supervisor finds at startup works with. */
export interface ReconcileDeps extends AdoptDeps, StopDeps {
  /** When this boot began, in milliseconds since the epoch; only tests set it. */
  readonly bootedAt?: number;
  /** How often the servers are looked at; only tests shorten it. */
  readonly retryMs?: number;
}

/** A record and what is seen of its server. */
export interface Found {
  readonly record: StateRecord;
  readonly evidence: Evidence;
  /** What it records was before the host's last boot; undefined when that cannot be told. */
  readonly rebooted: boolean | undefined;
}

/** What is begun once the server's lock is released: a watch or a start, which take it themselves. */
export type FollowUp = () => Promise<unknown>;

/** What one look at a record leaves: something to begin, and whether the record is to be looked at again. */
export interface Pass {
  readonly next?: FollowUp | undefined;
  readonly again: boolean;
}

export const SETTLED: Pass = { again: false };
export const UNSETTLED: Pass = { again: true };

/**
 * Watches a stop, restart or forced termination to its end, as the supervisor that began it would have. A
 * restart whose game has ended is started by that watch.
 * @param deps - What reconciliation works with.
 * @param record - The record, with its operation.
 * @returns What to begin.
 */
export function watched(deps: ReconcileDeps, record: StateRecord): Pass {
  const { serverId, op } = record;
  if (op === undefined) return SETTLED;
  const restart = op.kind === 'restart' ? { serverId, actor: op.actor } : undefined;
  return { again: false, next: () => follow(deps, serverId, op.attemptId, restart, true) };
}

