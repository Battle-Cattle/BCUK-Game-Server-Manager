import type { StateRecord } from '@gsm/contract/launch';
import type { AuditSink } from '../ipc/audit.ts';

/**
 * Makes sure the audit line of a launched start is written while its operation is still on record: a
 * supervisor that stopped before writing it can only rebuild it from there. The line is the start's own, so
 * one already written is not repeated.
 * @param audit - Where the line is written.
 * @param record - The record, whose operation is about to be dropped or replaced.
 * @returns False when a start's line is not in the file.
 */
export function keepStartLine(audit: AuditSink, record: StateRecord): boolean {
  const { op, serverId } = record;
  if (op?.kind !== 'start') return true;
  const { userId, role, requestId } = op.actor;
  return audit.started({
    serverId,
    userId,
    role,
    requestId,
    applyUpdate: op.applyUpdate,
    outcome: 'success',
    handoff: 'unknown',
    attempt: { id: op.attemptId, requestedAt: op.requestedAt },
    once: true,
  });
}
