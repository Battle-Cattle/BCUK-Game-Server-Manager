import { randomUUID } from 'node:crypto';
import type { ErrorCode, OperationName } from '@gsm/contract';
import { appendAuditLine, type Logger } from '@gsm/contract/runtime';

/** What is known about a refused request. Fixed values, plus the server and request IDs of a validated body (schema-limited identifiers kept for attribution): never a header, path or body text. */
interface RefusalRecord {
  readonly code: ErrorCode;
  readonly status: number;
  /** Set only when the path named an operation of the closed set. */
  readonly operation?: OperationName | undefined;
  /** Set only after the request body validated. */
  readonly serverId?: string | undefined;
  readonly requestId?: string | undefined;
}

/** Writes refusal audit lines and remembers whether the last write worked, for `health`. */
export interface AuditSink {
  /**
   * Writes one audit line for a refused request (ADR 0002 section 6, #105). A failed write is
   * logged and remembered, never thrown: the client still gets its refusal.
   * @param record - The refusal.
   */
  refused(record: RefusalRecord): void;
  /**
   * @returns True when the most recent append failed (cleared by the next successful append).
   */
  failing(): boolean;
}

/**
 * Creates the sink for an audit directory.
 * @param auditDir - The audit directory.
 * @param log - The logger.
 * @returns The sink.
 */
export function createAuditSink(auditDir: string, log: Logger): AuditSink {
  let failed = false;
  return {
    refused(record) {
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
        failed = false;
      } catch {
        failed = true;
        log.error({ code: record.code }, 'audit line could not be written');
      }
    },
    failing: () => failed,
  };
}
