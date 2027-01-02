import type { ErrorCode } from '@gsm/contract';
import type { OperationRecord, RunRecord, StateRecord } from '@gsm/contract/launch';
import { askHolder } from '../holder/client.ts';
import { holderSocketPath } from '../holder/socket-path.ts';
import { RefusedError } from '../ipc/refusal.ts';
import { evidenceOf } from './evidence.ts';
import { readHolderRecord, type HolderRead } from './holder-record.ts';
import { TIMED_OUT } from './ready.ts';
import type { Evidence } from './report.ts';
import { wasReady } from './restore.ts';
import { marked, save } from './settle.ts';
import { audit, type Kind } from './stop-audit.ts';
import { noteDeadline, type StopDeps } from './stop-watch.ts';
import { requireVerified, STOP_MS } from './verified.ts';

/** What is said of a forced termination an earlier supervisor asked for and that has not ended the game. */
const UNKNOWN_KILL = 'the outcome of the forced termination is unknown';

/** The stops said to be handed over with no answer, so that sending one again does not say it again. */
const unanswered = new Set<string>();

/**
 * What resuming an operation leaves to do: `watch` it to its end, look at it again later, or nothing, for
 * one taken off the record.
 */
export type Resumed = 'watch' | 'retry' | 'cleared';

/** A record with a stop or restart on a run. */
interface Stopping {
  readonly record: StateRecord;
  readonly op: OperationRecord;
  readonly run: RunRecord;
}

/**
 * The holder's acceptance of this attempt. One of an earlier stop on the same run says nothing of it.
 * @param holder - The holder's record.
 * @param op - The operation.
 * @returns When it was accepted, or undefined.
 */
function acceptedAt(holder: HolderRead, op: OperationRecord): string | undefined {
  if (typeof holder === 'string' || holder.stopAccepted?.attemptId !== op.attemptId) return undefined;
  return holder.stopAccepted.at;
}

/**
 * Takes a stop the holder never took off the record: the game goes on as it was.
 * @param deps - What resuming works with.
 * @param stopping - The stop.
 * @param holder - The holder's record.
 */
async function clear(deps: StopDeps, stopping: Stopping, holder: HolderRead): Promise<void> {
  const { record, op, run } = stopping;
  const state = wasReady(run, holder) ? { lifecycle: 'running' as const } : { lifecycle: 'failed' as const, detail: TIMED_OUT };
  await save(deps.store, record, { ...state, desired: op.prevDesired, run });
  // Only now: a stop left on the record is sent again, so its refusal is not final before that.
  audit(deps, op.kind as Kind, { serverId: record.serverId, actor: op.actor }, { outcome: 'failure', handoff: 'failed' });
}

/**
 * Gives a stop that is only now delivered its whole time again.
 * @param deps - What resuming works with.
 * @param stopping - The stop.
 */
async function renew(deps: StopDeps, stopping: Stopping): Promise<void> {
  const { record, op, run } = stopping;
  const { stop } = record.registration.definition;
  const timeout = stop.kind === 'none' ? 0 : Math.min(stop.timeoutMs, deps.policy.caps.stopTimeoutMs);
  const next = { ...op, phase: 'requested', deadline: new Date(Date.now() + timeout).toISOString() };
  await save(deps.store, record, { lifecycle: 'stopping', desired: record.desired, run, op: next });
}

/**
 * Says, once, that a stop may or may not have been handed over.
 * @param deps - What resuming works with.
 * @param stopping - The stop.
 */
function sayUnanswered(deps: StopDeps, stopping: Stopping): void {
  const { record, op } = stopping;
  if (unanswered.has(op.attemptId)) return;
  unanswered.add(op.attemptId);
  audit(deps, op.kind as Kind, { serverId: record.serverId, actor: op.actor }, { outcome: 'success', handoff: 'unknown' });
}

/**
 * Notes a missed deadline on what can be seen now: the game may have ended while the holder was asked.
 * @param deps - What resuming works with.
 * @param record - The record.
 */
async function noteAfresh(deps: StopDeps, record: StateRecord): Promise<void> {
  await noteDeadline(deps, record, await evidenceOf(deps, record));
}

/**
 * What a holder's refusal of a stop leaves to do.
 * @param deps - What resuming works with.
 * @param stopping - The stop.
 * @param code - The holder's code.
 * @param holder - The holder's record, as read after the refusal.
 * @returns It is cleared, unless the holder only cannot take it just now, which says nothing of the stop, or
 *   its record cannot be read to say how the game was.
 */
async function turnedDown(deps: StopDeps, stopping: Stopping, code: ErrorCode, holder: HolderRead): Promise<Resumed> {
  if (code !== 'conflict' && code !== 'refused') {
    await noteAfresh(deps, stopping.record);
    return 'retry';
  }
  if (holder === 'unusable') return 'retry';
  await clear(deps, stopping, holder);
  return 'cleared';
}

/**
 * Sends a stop to the holder under its own `attemptId`, which the holder carries out once however often it
 * is sent. So a stop read as accepted is sent too: the holder may have taken that back since. Its deadline
 * is moved only once it is known to be handed over.
 * @param deps - What resuming works with.
 * @param stopping - The stop, on a run just verified.
 * @param evidence - What was seen before it was sent.
 * @returns What is left to do.
 */
async function deliver(deps: StopDeps, stopping: Stopping, evidence: Evidence): Promise<Resumed> {
  const { record, op, run } = stopping;
  const { serverId } = record;
  const before = acceptedAt(evidence.holder, op);
  const answer = await askHolder(holderSocketPath(deps.consoleDir, serverId), 'stop', { startId: run.startId, attemptId: op.attemptId, actor: op.actor }, STOP_MS);
  const holder = await readHolderRecord(deps.gameStateDir, serverId, run.startId);
  if (answer.kind === 'refused') return turnedDown(deps, stopping, answer.code, holder);
  const after = acceptedAt(holder, op);
  // Not answered, and the holder's record says nothing new: it may not have arrived, so it is sent again.
  if (answer.kind !== 'ok' && (after === undefined || after === before)) {
    if (answer.kind === 'no-answer' && before === undefined) sayUnanswered(deps, stopping);
    await noteAfresh(deps, record);
    return 'retry';
  }
  // Newly handed over, or accepted anew after the first acceptance was taken back: the game only now has it.
  if (before === undefined || (after !== undefined && after !== before)) {
    await renew(deps, stopping);
    audit(deps, op.kind as Kind, { serverId, actor: op.actor }, { outcome: 'success', handoff: answer.kind === 'ok' ? 'done' : 'unknown' });
  }
  return 'watch';
}

/**
 * Resumes a stop, or the stop half of a restart, whose game has not been seen to end (ADR 0002 section 9). An
 * undelivered one is delivered, but for the inactivity countdown's, which is cancelled.
 * @param deps - What resuming works with.
 * @param stopping - The stop.
 * @param evidence - What can be seen.
 * @returns What is left to do.
 */
async function resumeStop(deps: StopDeps, stopping: Stopping, evidence: Evidence): Promise<Resumed> {
  const { record, op } = stopping;
  const { unit, holder } = evidence;
  if (holder === 'unusable') return 'retry';
  // A game that has ended, or a unit on its way down, has nothing to be sent.
  if ((holder !== 'absent' && holder.exit !== undefined) || unit?.activeState === 'deactivating') return 'watch';
  if (acceptedAt(holder, op) === undefined && op.inactivity === true) {
    await clear(deps, stopping, holder);
    return 'cleared';
  }
  try {
    await requireVerified(deps, record);
  } catch (error) {
    if (error instanceof RefusedError) return 'retry';
    throw error;
  }
  return deliver(deps, stopping, evidence);
}

/**
 * Says of a forced termination with processes left that it is not known to have been delivered. It is kept
 * and never signalled again: that takes a new confirmation.
 * @param deps - What resuming works with.
 * @param record - The record.
 * @returns It is watched, so that its end is recorded.
 */
async function resumeKill(deps: StopDeps, record: StateRecord): Promise<Resumed> {
  if (record.detail !== UNKNOWN_KILL) await save(deps.store, record, marked(record, 'stopping', UNKNOWN_KILL));
  return 'watch';
}

/**
 * Resumes the operation of a server whose unit is live or has processes left. The caller holds its lock, and
 * has adopted the run or marked it.
 * @param deps - What resuming works with.
 * @param record - The record, as adopting left it.
 * @param evidence - What can be seen.
 * @returns What is left to do.
 */
export async function resumeOperation(deps: StopDeps, record: StateRecord, evidence: Evidence): Promise<Resumed> {
  const { op, run, lifecycle } = record;
  if (op === undefined || run === undefined || lifecycle === 'stale' || evidence.unit === undefined) return 'retry';
  if (op.kind === 'forceKill') return resumeKill(deps, record);
  return op.kind === 'stop' || op.kind === 'restart' ? resumeStop(deps, { record, op, run }, evidence) : 'retry';
}
