import { setTimeout as sleep } from 'node:timers/promises';
import type { Actor } from '@gsm/contract';
import type { OperationRecord, StateRecord } from '@gsm/contract/launch';
import type { StopRecord } from '../ipc/audit.ts';
import { RefusedError } from '../ipc/refusal.ts';
import { evidenceOf } from './evidence.ts';
import { stopPastDeadline, type Evidence } from './report.ts';
import { ENDED, marked, save, type Attempt, type Verdict } from './settle.ts';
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
 * What the deadline settles for a stop whose game is still there: it is reported once, and nothing is killed.
 * @param deps - What stopping works with.
 * @param record - The record.
 * @param op - Its stop.
 */
async function overdue(deps: StopDeps, record: StateRecord, op: OperationRecord): Promise<void> {
  if (op.phase === 'timed-out' || record.lifecycle !== 'stopping' || !stopPastDeadline(record)) return;
  const change: NonNullable<Verdict['change']> = { ...marked(record, 'stopping', 'the stop timed out'), op: { ...op, phase: 'timed-out' } };
  const line = (): void => {
    const kind = op.kind === 'restart' ? 'restart' : 'stop';
    audit(deps, kind, { serverId: record.serverId, actor: op.actor }, { outcome: 'failure', timedOut: true });
  };
  try {
    await save(deps.store, record, change);
  } catch (error) {
    // In place although the write failed, so no later look would write the line.
    const now = await deps.store.read(record.serverId);
    if (now?.op?.attemptId === op.attemptId && now.op.phase === 'timed-out') line();
    throw error;
  }
  line();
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
    if (!(error instanceof RefusedError)) throw error;
    // Left-over processes marked it `stale`: that mark, the run and the operation stay for reconciliation.
    if ((await deps.store.read(record.serverId))?.lifecycle === 'stale') {
      audit(deps, 'restart', request, { outcome: 'failure' });
      return 'done';
    }
    await save(deps.store, record, { lifecycle: 'failed', desired: 'running', detail: 'the server was stopped but could not be started again' });
    audit(deps, 'restart', request, { outcome: 'failure' });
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
  if (!nothingLeft(await evidenceOf(deps, record))) {
    await overdue(deps, record, op);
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
