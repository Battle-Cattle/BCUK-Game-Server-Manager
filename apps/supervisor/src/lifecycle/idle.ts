import type { ServerState } from '@gsm/contract';
import type { StateRecord } from '@gsm/contract/launch';

/** The stored states in which nothing of a server runs. */
const IDLE: ReadonlySet<ServerState> = new Set<ServerState>(['stopped', 'failed']);

/**
 * Whether a server's record leaves it free to be changed: not starting or running, and with no operation
 * in flight. It is the stored state, which only an operation changes until #25 reconciles it.
 * @param record - The stored record.
 * @returns True when a definition may be changed or removed, or a job run.
 */
export function isIdle(record: StateRecord): boolean {
  return IDLE.has(record.lifecycle) && record.op === undefined;
}
