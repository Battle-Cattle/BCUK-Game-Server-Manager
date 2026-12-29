import type { ErrorCode, OperationName, ServerStateReport } from '@gsm/contract';
import type { Logger } from '@gsm/contract/runtime';
import { setTimeout as sleep } from 'node:timers/promises';
import type { AuditSink } from '../ipc/audit.ts';
import { RefusedError, STATUS } from '../ipc/refusal.ts';
import { unreadableReport } from './report.ts';

/** The latest a lifecycle operation is answered, from when it was asked for: before the API stops waiting. */
const ANSWER_MS = 7000;

/** What answering in time works with. */
export interface AnswerDeps {
  readonly audit: AuditSink;
  readonly log: Logger;
  /** Only tests shorten it. */
  readonly answerMs?: number;
}

/** The request being answered. */
export interface Answered {
  readonly operation: OperationName;
  readonly serverId: string;
  readonly requestId: string;
  /** True for a request whose refusal is already audited. */
  readonly audited?: boolean;
}

/**
 * A request that failed after it was answered. The interface audits a refusal it answers with, so one
 * that comes too late for that is audited here.
 * @param deps - What answering works with.
 * @param request - The request.
 * @param error - What was thrown.
 */
function lateFailure(deps: AnswerDeps, request: Answered, error: unknown): void {
  const { operation, serverId, requestId } = request;
  deps.log.warn({ serverId, operation, err: error }, 'a request failed after it was answered');
  if (!(error instanceof RefusedError) || request.audited === true) return;
  const code: ErrorCode = error.code;
  deps.audit.refused({ code, status: STATUS[code], operation, serverId, requestId });
}

/**
 * Answers before the API stops waiting. An operation can wait for `systemctl` and a holder, so the answer
 * may have to be `unknown`: the work goes on, and settles the record as it would have.
 * @param deps - What answering works with.
 * @param request - The request.
 * @param work - The operation, already begun.
 * @returns What the operation answers, or `unknown` when it has not finished in time.
 */
export async function answerWithin(deps: AnswerDeps, request: Answered, work: Promise<ServerStateReport>): Promise<ServerStateReport> {
  const { operation, serverId } = request;
  const timer = new AbortController();
  const late = sleep(deps.answerMs ?? ANSWER_MS, undefined, { signal: timer.signal }).then(() => {
    work.catch((error: unknown) => { lateFailure(deps, request, error); });
    return unreadableReport(serverId, `the ${operation} had not finished in time`);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    timer.abort();
  }
}
