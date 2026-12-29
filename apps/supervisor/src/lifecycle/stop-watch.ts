import { setTimeout as sleep } from 'node:timers/promises';
import type { Actor } from '@gsm/contract';
import type { OperationRecord, StateRecord } from '@gsm/contract/launch';
import type { StopRecord } from '../ipc/audit.ts';
import { RefusedError } from '../ipc/refusal.ts';
import { evidenceOf } from './evidence.ts';
import { stopPastDeadline, type Evidence } from './report.ts';
import { ENDED, marked, save, type Attempt } from './settle.ts';
import { launch, prepare, type StartDeps } from './start.ts';

/** How often a stop is looked at, before and after its deadline. */
const POLL_MS = 500;
const OVERDUE_POLL_MS = 5000;

/** What stopping works with. */
export interface StopDeps extends StartDeps {
  /** Where the holders' sockets are. */
  readonly consoleDir: string;
  /** Only tests shorten it. */
  readonly pollStopMs?: number;
}

/** A `gracefulStop` or `restart` request that passed its schema. */
export interface StopBody {
  readonly serverId: string;
  readonly actor: Actor;
  readonly applyUpdate?: true;
}

export type Kind = 'stop' | 'restart';

/** What an audit line of a stop holds beyond the request. */
type StopLine = Pick<StopRecord, 'outcome' | 'handoff' | 'timedOut'>;

/**
 * One audit line for a stop or restart.
 * @param deps - What stopping works with.
 * @param kind - Which was asked.
 * @param request - The server and who asked.
 * @param line - The outcome and what is known of it.
 */
export function audit(deps: StopDeps, kind: Kind, request: StopBody, line: StopLine): void {
  const { serverId, actor } = request;
  const { userId, role, requestId } = actor;
  const applyUpdate = kind === 'restart' ? { applyUpdate: request.applyUpdate === true } : {};
  deps.audit.stopped({ type: `server.${kind}`, serverId, userId, role, requestId, ...applyUpdate, ...line });
}

/**
 * The state of a server with nothing of it left, once a stop is done with it.
 * @param deps - What stopping works with.
 * @param record - The record, read under the lock still held.
 */
export async function saveStopped(deps: StopDeps, record: StateRecord): Promise<void> {
  await save(deps.store, record, { lifecycle: 'stopped', desired: 'stopped' });
}

/**
 * Whether nothing of a server is left to stop.
 * @param evidence - What can be seen.
 * @returns True for an ended unit with no process.
 */
export function nothingLeft(evidence: Evidence): boolean {
  return evidence.unit !== undefined && ENDED.has(evidence.unit.activeState) && !evidence.processes;
}

/**
 * Whether a stop's game had not ended by its deadline, as far as can be seen: a unit that cannot be read
 * says nothing, and a game found ended is judged by when the holder saw it exit.
 * @param record - The record.
 * @param evidence - What can be seen.
 * @returns True when the deadline was missed.
 */
function missedDeadline(record: StateRecord, evidence: Evidence): boolean {
  const { unit, holder } = evidence;
  if (unit === undefined || !stopPastDeadline(record)) return false;
  if (!nothingLeft(evidence)) return true;
  return typeof holder !== 'string' && holder.exit !== undefined && Date.parse(holder.exit.at) > Date.parse(record.op?.deadline ?? '');
}

/** The stops whose timeout line this process has written. */
const timeoutsAudited = new Set<string>();

/**
 * Writes the audit line of a stop that missed its deadline, once. It comes before the record is changed,
 * so that neither a failed write nor another operation taking the record can lose it.
 * @param deps - What stopping works with.
 * @param record - The record, with its stop.
 * @param evidence - What can be seen.
 */
export function auditTimeout(deps: StopDeps, record: StateRecord, evidence: Evidence): void {
  const { op, serverId } = record;
  // A `timed-out` phase was stored after its line, by this process or an earlier one.
  if (op === undefined || op.phase === 'timed-out' || timeoutsAudited.has(op.attemptId) || !missedDeadline(record, evidence)) return;
  timeoutsAudited.add(op.attemptId);
  const kind = op.kind === 'restart' ? 'restart' : 'stop';
  audit(deps, kind, { serverId, actor: op.actor }, { outcome: 'failure', timedOut: true });
}

/**
 * What the deadline settles for a stop whose game is still there: the record says so, and nothing is killed.
 * @param deps - What stopping works with.
 * @param record - The record.
 * @param op - Its stop.
 * @param evidence - What can be seen.
 */
async function overdue(deps: StopDeps, record: StateRecord, op: OperationRecord, evidence: Evidence): Promise<void> {
  if (op.phase === 'timed-out' || record.lifecycle !== 'stopping' || !missedDeadline(record, evidence)) return;
  await save(deps.store, record, { ...marked(record, 'stopping', 'the stop timed out'), op: { ...op, phase: 'timed-out' } });
}

/** What one look at a stop leaves to do. */
type Looked = 'done' | 'waiting' | 'overdue' | { readonly start: Attempt; readonly request: StopBody };

/**
 * The start half of a restart whose game has ended, checked as any start is. The caller holds the server's lock.
 * @param deps - What stopping works with.
 * @param record - The record.
 * @param op - The restart.
 * @returns The start to launch, or `done` when it must not be started.
 */
async function startAgain(deps: StopDeps, record: StateRecord, op: OperationRecord): Promise<Looked> {
  const request = { serverId: record.serverId, actor: op.actor };
  try {
    return { start: await prepare(deps, request, op.attemptId), request };
  } catch (error) {
    const left = await deps.store.read(record.serverId).catch(() => undefined);
    if (!(error instanceof RefusedError)) {
      // A restart still on record is tried again at the next look.
      if (left?.op?.attemptId !== op.attemptId) audit(deps, 'restart', request, { outcome: 'failure' });
      throw error;
    }
    audit(deps, 'restart', request, { outcome: 'failure' });
    // Left-over processes marked it `stale`: that mark, the run and the operation stay for reconciliation.
    if (left?.lifecycle !== 'stale') {
      await save(deps.store, record, { lifecycle: 'failed', desired: 'running', detail: 'the server was stopped but could not be started again' });
    }
    return 'done';
  }
}

/**
 * Looks at a stop once and stores what that settles. It is done only when the game has ended: an
 * acknowledged stop proves no delivery. The caller holds the server's lock.
 * @param deps - What stopping works with.
 * @param serverId - The server.
 * @param attemptId - The stop being watched.
 * @returns What is left to do; `done` also when the record has moved on to another operation, or is `stale`,
 *   which is not touched until it is reconciled.
 */
async function look(deps: StopDeps, serverId: string, attemptId: string): Promise<Looked> {
  const record = await deps.store.read(serverId);
  const op = record?.op;
  if (record === undefined || op?.attemptId !== attemptId || record.lifecycle === 'stale') return 'done';
  const evidence = await evidenceOf(deps, record);
  auditTimeout(deps, record, evidence);
  if (!nothingLeft(evidence)) {
    await overdue(deps, record, op, evidence);
    return stopPastDeadline(record) ? 'overdue' : 'waiting';
  }
  if (op.kind === 'restart') return startAgain(deps, record, op);
  await saveStopped(deps, record);
  return 'done';
}

/**
 * Watches a stop until the game has ended or another operation has taken its place, past its deadline too,
 * without holding the server's lock between looks. A restart then starts the server.
 * @param deps - What stopping works with.
 * @param serverId - The server.
 * @param attemptId - The stop.
 */
export async function follow(deps: StopDeps, serverId: string, attemptId: string): Promise<void> {
  while (deps.signal?.aborted !== true) {
    let looked: Looked = 'waiting';
    try {
      looked = await deps.serverLock(serverId, () => look(deps, serverId, attemptId));
    } catch (error) {
      deps.log.error({ serverId, err: error }, 'a stop cannot be looked at');
    }
    if (looked === 'done') return;
    if (typeof looked !== 'string') {
      await launch(deps, looked.request, looked.start);
      return;
    }
    const wait = deps.pollStopMs ?? (looked === 'overdue' ? OVERDUE_POLL_MS : POLL_MS);
    await sleep(wait, undefined, { ref: false, signal: deps.signal }).catch(() => undefined);
  }
}
