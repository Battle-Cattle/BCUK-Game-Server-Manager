import { randomUUID } from 'node:crypto';
import { RefusedError } from '../ipc/refusal.ts';
import { endedChange, MAX_RESTARTS, neverRan, restartDue, restartsInARow, stopUntold, type Ending } from './ending.ts';
import { auditCrash, auditSettled } from './exit-audit.ts';
import { SETTLED, UNSETTLED, watched, type Found, type Pass, type ReconcileDeps } from './pass.ts';
import { preparePending, type Pending } from './pending.ts';
import { launch, prepare } from './start.ts';
import { over, save, startedSince } from './settle.ts';
import { auditRestartLost, auditTimeout } from './stop-audit.ts';
import { launchAgain } from './stop-watch.ts';

/**
 * Whether the start a record holds was never made: of this boot, and still as writing it left it.
 * @param found - The record, of a server with nothing left, and what is seen.
 * @returns The record, when it is such a start.
 */
function unmade(found: Found): Pending | undefined {
  const { record, rebooted } = found;
  const { op, run, lifecycle } = record;
  // `starting` is what writing a start leaves: any other state says that something has looked at it since.
  if (rebooted !== false || run !== undefined || lifecycle !== 'starting') return undefined;
  return op?.kind === 'start' && op.startId !== undefined ? { ...record, op: { ...op, startId: op.startId } } : undefined;
}

/**
 * Whether a start never reached systemd: nothing of the unit or the holder shows it, and the unit's last start
 * can be told. A holder writes its record before it runs anything, so with none the game never ran.
 * @param found - The record, of a server with nothing left, and what is seen.
 * @returns The record of a pending start of this boot, or undefined.
 */
function pending(found: Found): Pending | undefined {
  const start = unmade(found);
  const { evidence } = found;
  if (start === undefined || evidence.holder !== 'absent') return undefined;
  return evidence.unit?.lastStartedMonotonicUs === undefined || startedSince(evidence, start.op) ? undefined : start;
}

/**
 * Starts a pending start, once its checks pass.
 * @param deps - What reconciliation works with.
 * @param record - The record.
 * @returns What is left to do.
 */
async function startPending(deps: ReconcileDeps, record: Pending): Promise<Pass> {
  const attempt = await preparePending(deps, record);
  if (attempt === undefined) return SETTLED;
  const { actor, automatic } = record.op;
  const request = { serverId: record.serverId, actor, ...(automatic === true ? { automatic } : {}) };
  const restart = record.op.restartLineId !== undefined;
  return { again: false, next: () => (restart ? launchAgain(deps, request, attempt) : launch(deps, request, attempt)) };
}

/**
 * Whether a restart whose game has ended still owes its start, and may be given it now.
 * @param found - The record and what is seen.
 * @returns True for a restart of this boot whose holder record can be read.
 */
function startOwed(found: Found): boolean {
  const { record, evidence, rebooted } = found;
  return record.op?.kind === 'restart' && rebooted === false && evidence.holder !== 'unusable';
}

/**
 * Writes the audit line of what is about to be stored.
 * @param deps - What reconciliation works with.
 * @param found - The record and what is seen.
 * @param ending - The new process state.
 * @throws {Error} When the line cannot be written.
 */
function auditEnding(deps: ReconcileDeps, found: Found, ending: Ending): void {
  const { record, evidence } = found;
  const { change, cause } = ending;
  if (cause === 'crash') auditCrash(deps, record, evidence.holder);
  else auditSettled(deps, record, evidence.holder, { state: change.lifecycle === 'stopped' ? 'stopped' : 'failed', cause });
}

/**
 * Stores what the end of a server settles.
 * @param deps - What reconciliation works with.
 * @param found - The record and what is seen.
 * @param ending - The new process state.
 * @returns What is left to do: an operation that is kept is looked at again.
 */
async function apply(deps: ReconcileDeps, found: Found, ending: Ending): Promise<Pass> {
  const { record, evidence } = found;
  const { serverId, op } = record;
  const { change } = ending;
  // The start of a restart that never ran its game.
  if (op?.kind === 'start' && record.run === undefined && neverRan(evidence.holder)) auditRestartLost(deps, record);
  if (change.lifecycle !== record.lifecycle || change.detail !== record.detail || change.op === undefined) {
    auditEnding(deps, found, ending);
    await save(deps.store, record, change);
    deps.log.info({ serverId, state: change.lifecycle, detail: change.detail }, 'the record of a server that had ended is settled');
  }
  return { again: change.op !== undefined };
}

/**
 * Starts a game again that ended asking for it, at most {@link MAX_RESTARTS} times in a row. It is a new
 * unit invocation, checked as any start is. No update is applied yet (#49).
 * @param deps - What reconciliation works with.
 * @param found - The record and what is seen.
 * @returns What is left to do.
 */
async function restartExpected(deps: ReconcileDeps, found: Found): Promise<Pass> {
  const { record, evidence } = found;
  const { serverId, op } = record;
  const count = restartsInARow(record, evidence);
  if (count >= MAX_RESTARTS) {
    const change = over('failed', 'running', 'the server asked to be restarted too many times in a row');
    return apply(deps, found, { change, cause: 'restart_limit' });
  }
  const actor = { userId: 'supervisor', role: 'supervisor', requestId: `restart-${randomUUID()}` };
  const request = { serverId, actor, automatic: true as const };
  try {
    const attempt = await prepare(deps, request, { replaces: op?.attemptId, expectedRestarts: count + 1 });
    return { again: false, next: () => launch(deps, request, attempt) };
  } catch (error) {
    // Anything but a definition that may not be started is tried again.
    if (!(error instanceof RefusedError) || error.code !== 'refused') throw error;
    return apply(deps, found, { change: over('failed', 'running', 'the server may no longer be started'), cause: 'restart_refused' });
  }
}

/**
 * Settles a server with nothing left of it.
 * @param deps - What reconciliation works with.
 * @param found - The record and what is seen.
 * @returns What is left to do.
 */
export async function reconcileEnded(deps: ReconcileDeps, found: Found): Promise<Pass> {
  const { record, evidence } = found;
  if (stopUntold(found)) return UNSETTLED;
  auditTimeout(deps, record, evidence);
  const start = pending(found);
  if (start !== undefined) return startPending(deps, start);
  if (restartDue(found)) return restartExpected(deps, found);
  const ending = endedChange(found);
  if (ending !== undefined) return apply(deps, found, ending);
  return startOwed(found) ? watched(deps, record) : UNSETTLED;
}
