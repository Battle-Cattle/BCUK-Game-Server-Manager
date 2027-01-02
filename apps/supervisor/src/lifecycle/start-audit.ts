import type { StateRecord } from '@gsm/contract/launch';
import type { Logger } from '@gsm/contract/runtime';
import type { AuditSink } from '../ipc/audit.ts';
import type { SystemctlOutcome } from '../systemd/client.ts';

/** Where a start's line is written, and where a failure to is logged. */
interface Sinks {
  readonly audit: AuditSink;
  readonly log: Logger;
}

/**
 * The name under which the line of a start is owed.
 * @param attemptId - The start.
 * @returns The key.
 */
export function owedStartKey(attemptId: string): string {
  return `start:${attemptId}`;
}

/**
 * Makes sure the audit line of a launched start is written while its operation is still on record: a
 * supervisor that stopped before writing it can only rebuild it from there. The line is the start's own, so
 * one already written is not repeated.
 * @param deps - The audit sink and the logger.
 * @param record - The record, whose operation is about to be dropped or replaced.
 * @returns False when a start's line is not known to be in the file, also when the file cannot be read.
 */
export function keepStartLine(deps: Sinks, record: StateRecord): boolean {
  const { op, serverId } = record;
  if (op?.kind !== 'start') return true;
  const { userId, role, requestId } = op.actor;
  const line = {
    serverId,
    userId,
    role,
    requestId,
    applyUpdate: op.applyUpdate,
    outcome: 'success',
    handoff: 'unknown',
    attempt: { id: op.attemptId, requestedAt: op.requestedAt },
    once: true,
    ...(op.automatic === undefined ? {} : { automatic: op.automatic }),
  } as const;
  // Owed until it is known to be in the file: another line getting through says nothing about this one.
  const key = owedStartKey(op.attemptId);
  let written = false;
  try {
    written = deps.audit.started(line);
  } catch (error) {
    deps.log.error({ serverId, err: error }, 'the audit line of a start cannot be confirmed');
  }
  if (written) deps.audit.paid(key);
  else deps.audit.owing(key);
  return written;
}

/**
 * Whether a start that has ended may be settled. Its operation is all a line not yet written can be rebuilt
 * from, so it is kept until the line is in the file. A start systemd refused has its own line.
 * @param deps - The audit sink and the logger.
 * @param record - The record, whose operation settling would drop.
 * @param outcome - What `systemctl start` answered.
 * @returns False while the line is not known to be in the file.
 */
export function mayEndStart(deps: Sinks, record: StateRecord, outcome: SystemctlOutcome): boolean {
  return outcome === 'failed' || keepStartLine(deps, record);
}
