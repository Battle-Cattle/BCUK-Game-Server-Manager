import type { Actor } from '@gsm/contract';
import type { StateRecord } from '@gsm/contract/launch';
import type { AuditSink, StopRecord } from '../ipc/audit.ts';
import { stopPastDeadline, type Evidence } from './report.ts';
import { ENDED } from './settle.ts';

/** Where stop and restart lines are written. */
interface AuditDeps {
  readonly audit: AuditSink;
}

/** A `gracefulStop` or `restart` request that passed its schema. */
export interface StopBody {
  readonly serverId: string;
  readonly actor: Actor;
  readonly applyUpdate?: true;
}

export type Kind = 'stop' | 'restart';

/** What an audit line of a stop holds beyond the request. */
type StopLine = Pick<StopRecord, 'outcome' | 'handoff' | 'timedOut' | 'id' | 'once'>;

/**
 * One audit line for a stop or restart.
 * @param deps - Where it is written.
 * @param kind - Which was asked.
 * @param request - The server and who asked.
 * @param line - The outcome and what is known of it.
 * @returns What {@link AuditSink.stopped} answers.
 */
export function audit(deps: AuditDeps, kind: Kind, request: StopBody, line: StopLine): boolean {
  const { serverId, actor } = request;
  const { userId, role, requestId } = actor;
  const applyUpdate = kind === 'restart' ? { applyUpdate: request.applyUpdate === true } : {};
  return deps.audit.stopped({ type: `server.${kind}`, serverId, userId, role, requestId, ...applyUpdate, ...line });
}

/**
 * Whether nothing of a server is left to stop.
 * @param evidence - What can be seen.
 * @returns True for an ended unit with no process.
 */
export function nothingLeft(evidence: Evidence): boolean {
  return evidence.unit !== undefined && ENDED.has(evidence.unit.activeState) && !evidence.processes;
}

/** How long past a deadline the holder of a game that met it may take to end: longer than it drains output for. */
const HOLDER_END_MS = 10_000;

/**
 * Whether a stop's game had not ended by its deadline, as far as can be seen: a unit that cannot be read
 * says nothing, and a game the holder saw exit is judged by when. Its holder stays a little after it, so a
 * unit still there is not a missed deadline until that has had its time.
 * @param record - The record.
 * @param evidence - What can be seen.
 * @returns True when the deadline was missed.
 */
export function missedDeadline(record: StateRecord, evidence: Evidence): boolean {
  const { unit, holder } = evidence;
  if (unit === undefined || !stopPastDeadline(record)) return false;
  const deadline = Date.parse(record.op?.deadline ?? '');
  const exit = typeof holder === 'string' ? undefined : holder.exit;
  const inTime = exit !== undefined && Date.parse(exit.at) <= deadline;
  if (nothingLeft(evidence)) return exit !== undefined && !inTime;
  return !inTime || Date.now() > deadline + HOLDER_END_MS;
}

/**
 * Writes the failure a restart still owes when its start half is found not to have run the game, once. It
 * comes before the start's operation is dropped, which is all that says it was a restart's.
 * @param deps - Where the line is written.
 * @param record - The record, with its start.
 * @throws {Error} When the line cannot be written: the record must then stay as it is.
 */
export function auditRestartLost(deps: AuditDeps, record: StateRecord): void {
  const { op, serverId } = record;
  if (op?.restartLineId === undefined) return;
  const line = { outcome: 'failure', id: op.restartLineId, once: true } as const;
  if (!audit(deps, 'restart', { serverId, actor: op.actor }, line)) throw new Error('the line of a failed restart cannot be written');
}

/** The stops whose timeout line this process has written. */
const timeoutsAudited = new Set<string>();

/** The stops this process has recorded as ending with nothing to show when. */
const unjudgedAudited = new Set<string>();

/**
 * Records that a stop past its deadline ended with nothing to show whether it met it, so that dropping the
 * operation does not drop the question. No deadline is claimed to have been missed.
 * @param deps - Where the line is written.
 * @param record - The record, with its stop.
 * @param evidence - What can be seen.
 * @throws {Error} When the line cannot be written: the record must then stay as it is.
 */
function auditUnjudged(deps: AuditDeps, record: StateRecord, evidence: Evidence): void {
  const { op, serverId } = record;
  const { holder } = evidence;
  if (op?.kind !== 'stop' || op.phase === 'timed-out' || unjudgedAudited.has(op.attemptId)) return;
  if (!stopPastDeadline(record) || !nothingLeft(evidence) || (typeof holder !== 'string' && holder.exit !== undefined)) return;
  // Not the attempt's ID, which is the missed-deadline line's.
  if (!audit(deps, 'stop', { serverId, actor: op.actor }, { outcome: 'failure' })) {
    throw new Error('the line of a stop with no known end cannot be written');
  }
  unjudgedAudited.add(op.attemptId);
}

/**
 * Writes the audit line of a stop that missed its deadline, or that ended with nothing to show whether it
 * did, once. It comes before the record is changed, so that neither a failed write nor another operation
 * taking the record can lose it.
 * @param deps - Where the line is written.
 * @param record - The record, with its stop.
 * @param evidence - What can be seen.
 * @returns True when the deadline was missed and its line is written: only then may the record say so.
 * @throws {Error} When the line can neither be written nor kept: the record must then stay as it is.
 */
export function auditTimeout(deps: AuditDeps, record: StateRecord, evidence: Evidence): boolean {
  auditUnjudged(deps, record, evidence);
  const { op, serverId } = record;
  // A `timed-out` phase was stored after its line, by this process or an earlier one.
  if (op === undefined) return false;
  if (op.phase === 'timed-out') return true;
  // A deadline given anew is judged again, though its line was written for the old one.
  if (!missedDeadline(record, evidence)) return false;
  if (timeoutsAudited.has(op.attemptId)) return true;
  const kind = op.kind === 'restart' ? 'restart' : 'stop';
  // Named for the attempt, so that a line written again after a restart is the same event.
  if (!audit(deps, kind, { serverId, actor: op.actor }, { outcome: 'failure', timedOut: true, id: op.attemptId })) {
    throw new Error('the line of a missed deadline cannot be written or kept');
  }
  timeoutsAudited.add(op.attemptId);
  return true;
}
