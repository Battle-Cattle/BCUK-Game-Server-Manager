import { randomUUID } from 'node:crypto';
import type { ActivityEvent, ErrorCode, OperationName } from '@gsm/contract';
import { appendAuditLine, type Logger } from '@gsm/contract/runtime';

/** A role name the audit schema can carry; any other text is left out rather than failing the line. */
const ROLE = /^[a-z][a-z0-9_-]{0,31}$/u;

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

/** A change that happened to a server's registration. */
export interface ChangeRecord {
  readonly type: 'server.register' | 'server.remove';
  readonly serverId: string;
  readonly userId: string;
  readonly role: string;
  readonly requestId: string;
  readonly definitionHash: string;
  /** `failure` when the change took effect although the call then failed. */
  readonly outcome: 'success' | 'failure';
}

/** Writes the supervisor's audit lines and remembers whether the last write worked, for `health`. */
export interface AuditSink {
  /**
   * Writes one audit line for a refused request (ADR 0002 section 6, #105). A failed write is
   * logged and remembered, never thrown: the client still gets its refusal.
   * @param record - The refusal.
   */
  refused(record: RefusalRecord): void;
  /**
   * Writes one audit line for a registration change that has happened. A failed write is logged and
   * remembered, never thrown: the change stands, so the call must still succeed.
   * @param record - The change.
   */
  changed(record: ChangeRecord): void;
  /**
   * @returns True when the most recent append failed (cleared by the next successful append).
   */
  failing(): boolean;
}

/**
 * The audit event for a refused request.
 * @param record - The refusal.
 * @returns The event, without its ID, time and source.
 */
function refusalEvent(record: RefusalRecord): Omit<ActivityEvent, 'id' | 'occurredAt' | 'source'> {
  return {
    type: 'supervisor.request_refused',
    actor: { type: 'system', id: 'supervisor' },
    outcome: record.code === 'unauthorized' ? 'denied' : 'failure',
    ...(record.serverId === undefined ? {} : { serverId: record.serverId }),
    ...(record.requestId === undefined ? {} : { requestId: record.requestId }),
    details: { refusal: record.code, status: record.status, ...(record.operation === undefined ? {} : { operation: record.operation }) },
  };
}

/**
 * Creates the sink for an audit directory.
 * @param auditDir - The audit directory.
 * @param log - The logger.
 * @returns The sink.
 */
export function createAuditSink(auditDir: string, log: Logger): AuditSink {
  let failed = false;
  const append = (event: Omit<ActivityEvent, 'id' | 'occurredAt' | 'source'>, context: object): void => {
    try {
      appendAuditLine(auditDir, { id: randomUUID(), occurredAt: new Date().toISOString(), source: 'supervisor', ...event });
      failed = false;
    } catch {
      failed = true;
      log.error(context, 'audit line could not be written');
    }
  };
  return {
    refused: (record) => { append(refusalEvent(record), { code: record.code }); },
    changed: (record) => {
      append({
        type: record.type,
        actor: { type: 'user', id: record.userId },
        outcome: record.outcome,
        serverId: record.serverId,
        requestId: record.requestId,
        details: { definitionHash: record.definitionHash, ...(ROLE.test(record.role) ? { role: record.role } : {}) },
      }, { type: record.type, serverId: record.serverId });
    },
    failing: () => failed,
  };
}
