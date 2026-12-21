import { randomUUID } from 'node:crypto';
import type { ErrorCode, OperationName } from '@gsm/contract';
import { appendAuditLine, type Logger } from '@gsm/contract/runtime';

/** What is known about a refused request. Only fixed values: never a header, path or body. */
export interface RefusalRecord {
  readonly code: ErrorCode;
  readonly status: number;
  /** Set only when the path named an operation of the closed set. */
  readonly operation?: OperationName | undefined;
  /** Set only after the request body validated. */
  readonly serverId?: string | undefined;
  readonly requestId?: string | undefined;
}

/**
 * Writes one audit line for a refused request (ADR 0002 section 6, #105). A failed write is logged
 * and swallowed: the client still gets its refusal, and the failure shows in `health` as a degraded
 * spool.
 * @param auditDir - The audit directory.
 * @param log - The logger.
 * @param record - The refusal.
 */
export function auditRefusal(auditDir: string, log: Logger, record: RefusalRecord): void {
  try {
    appendAuditLine(auditDir, {
      id: randomUUID(),
      occurredAt: new Date().toISOString(),
      source: 'supervisor',
      type: 'supervisor.request_refused',
      actor: { type: 'system', id: 'supervisor' },
      outcome: record.code === 'unauthorized' ? 'denied' : 'failure',
      ...(record.serverId === undefined ? {} : { serverId: record.serverId }),
      ...(record.requestId === undefined ? {} : { requestId: record.requestId }),
      details: { refusal: record.code, status: record.status, ...(record.operation === undefined ? {} : { operation: record.operation }) },
    });
  } catch {
    log.error({ code: record.code }, 'audit line could not be written');
  }
}
