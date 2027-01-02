import { randomUUID } from 'node:crypto';
import type { StateRecord } from '@gsm/contract/launch';
import type { SettleCause } from '../ipc/audit.ts';
import { RefusedError } from '../ipc/refusal.ts';
import { auditCrash, auditSettled } from './exit-audit.ts';
import type { HolderRead } from './holder-record.ts';
import { SETTLED, UNSETTLED, watched, type Found, type Pass, type ReconcileDeps } from './pass.ts';
import { preparePending, type Pending } from './pending.ts';
import { launch, prepare } from './start.ts';
import { restartOwed, over, save, startedSince, type Verdict } from './settle.ts';
import { auditRestartLost, auditTimeout, type StopBody } from './stop-audit.ts';
import { launchAgain } from './stop-watch.ts';

type Change = NonNullable<Verdict['change']>;

/** A new process state, and what it is recorded as. */
interface Ending {
  readonly change: Change;
  readonly cause: SettleCause | 'crash';
}

/** How many times in a row a game that asks to be restarted is started again (ADR 0002 section 9). */
const MAX_RESTARTS = 3;
/** A run this long ends the row: the next restart it asks for is the first again. */
const IN_A_ROW_MS = 10 * 60_000;

/**
 * Whether a start that was to apply an update may have been cut off during it. The holder writes its record
 * before the pre-start action, so without one the update was never begun.
 * @param record - The record.
 * @param holder - The holder's record.
 * @returns True unless the record shows that the action succeeded.
 */
function updateInterrupted(record: StateRecord, holder: HolderRead): boolean {
  if (record.op?.applyUpdate !== true || record.op.kind !== 'start' || holder === 'absent') return false;
  return holder === 'unusable' || holder.preStart !== 'succeeded';
}

/**
 * The state of a server whose stop or forced termination is complete.
 * @returns The process state.
 */
const stopped = (): Change => ({ lifecycle: 'stopped', desired: 'stopped' });

/**
 * A server whose run the host's restart ended. Whether it is started again is the startup policy's (#228).
 * @param record - The record.
 * @returns The process state.
 */
function afterReboot(record: StateRecord): Change {
  if (record.desired === 'stopped' || record.op?.kind === 'stop') return stopped();
  return over('stopped', record.desired, 'the host was restarted');
}

/**
 * How a game that ended with no operation of the manager's asking for it is recorded. Exit code 0 alone
 * proves no clean end, as a death by a real-time signal looks the same (#187), and a missing exit is never
 * taken to mean that the game runs.
 * @param holder - The holder's record.
 * @returns `stopped` only for a stop systemd asked the holder for, which names no actor.
 */
function exitedAway(holder: Exclude<HolderRead, 'unusable'>): Ending {
  const exit = holder === 'absent' ? undefined : holder.exit;
  if (holder !== 'absent' && exit !== undefined && holder.stopAccepted !== undefined && holder.stopAccepted.actor === undefined) {
    return { change: over('stopped', 'running', 'the server was stopped by the host'), cause: 'host_stop' };
  }
  const crash = (detail: string): Ending => ({ change: over('failed', 'running', detail), cause: 'crash' });
  if (exit === undefined) return crash('the server ended and there is no record of how');
  const how = 'code' in exit ? `with code ${String(exit.code)}` : `on ${exit.signal}`;
  return crash(`the game exited unexpectedly ${how}`);
}

/**
 * What the end of a unit settles for a server that is wanted running, in this boot.
 * @param found - The record and what is seen.
 * @returns The change, or undefined while something is still owed or cannot be explained.
 */
function crashed(found: Found): Ending | undefined {
  const { record, evidence } = found;
  const { holder } = evidence;
  const { op, run } = record;
  if (holder === 'unusable' || restartOwed(record, holder)) return undefined;
  // A start nothing of systemd's shows as launched is pending, or its fate cannot be told: the holder's record
  // alone neither records it nor retires it.
  if (op?.kind === 'start' && run === undefined) {
    if (!startedSince(evidence, op)) return undefined;
    if (holder === 'absent') return { change: over('failed', record.desired, 'the unit ended before the start was recorded'), cause: 'crash' };
  }
  return exitedAway(holder);
}

/**
 * Whether the end of a run is a stop: one asked for, or of a server wanted stopped.
 * @param record - The record.
 * @returns True for a stop or a forced termination, which ends as a stop does.
 */
function endsStopped(record: StateRecord): boolean {
  const kind = record.op?.kind;
  return kind === 'stop' || kind === 'forceKill' || record.desired === 'stopped';
}

/**
 * What can be settled for a server with nothing left of it (ADR 0002 section 9). A follow-up start that is
 * owed keeps its operation and what is wanted of the server.
 * @param found - The record and what is seen.
 * @returns The change, or undefined to leave the record as it is.
 */
function endedChange(found: Found): Ending | undefined {
  const { record, evidence, rebooted } = found;
  const { op } = record;
  if (updateInterrupted(record, evidence.holder)) {
    return { change: { lifecycle: 'stopped', desired: record.desired, detail: 'the update was interrupted', op }, cause: 'update_interrupted' };
  }
  if (rebooted === true) return { change: afterReboot(record), cause: 'reboot' };
  if (endsStopped(record)) return { change: stopped(), cause: 'stop' };
  // Without the boot ID an earlier boot's end would be taken for a crash.
  if (rebooted === undefined) return undefined;
  const startOwed = op?.kind === 'restart' || op?.kind === 'updateRestart';
  return startOwed ? undefined : crashed(found);
}

/**
 * Whether it cannot be told what a stop still owes: whether it missed its deadline is in the holder's
 * record, so a stop with a record that cannot be used stays as it is.
 * @param found - The record and what is seen.
 * @returns True when the record must be kept.
 */
function stopUntold(found: Found): boolean {
  return found.record.op?.kind === 'stop' && found.evidence.holder === 'unusable';
}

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
  const request: StopBody = { serverId: record.serverId, actor: record.op.actor };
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
 * Whether the holder's record shows that no game was spawned: there is none, or it names no game.
 * @param holder - The holder's record.
 * @returns False too for a record that cannot be used, which shows nothing.
 */
function neverRan(holder: HolderRead): boolean {
  return holder === 'absent' || (holder !== 'unusable' && holder.game === undefined);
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
 * Whether the game ended asking to be started again, in this boot, of a server wanted running. A start the
 * holder's record alone shows says nothing, as for a crash.
 * @param found - The record, of a server with nothing left, and what is seen.
 * @returns True when a restart is due.
 */
function restartDue(found: Found): boolean {
  const { record, evidence, rebooted } = found;
  const { op, run, desired } = record;
  if (rebooted !== false || desired !== 'running' || !restartOwed(record, evidence.holder)) return false;
  if (op === undefined) return run !== undefined;
  return op.kind === 'start' && (run !== undefined || startedSince(evidence, op)) && !updateInterrupted(record, evidence.holder);
}

/**
 * How many automatic restarts in a row led to the run that ended.
 * @param record - The record.
 * @param holder - The holder's record, with the exit.
 * @returns 0 after a run long enough to end the row.
 */
function restartsInARow(record: StateRecord, holder: HolderRead): number {
  const began = record.run?.startedAt ?? record.op?.requestedAt ?? '';
  const ended = typeof holder === 'string' ? '' : (holder.exit?.at ?? '');
  return Date.parse(ended) - Date.parse(began) >= IN_A_ROW_MS ? 0 : (record.expectedRestarts ?? 0);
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
  const count = restartsInARow(record, evidence.holder);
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
