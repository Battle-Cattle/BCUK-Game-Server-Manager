import type { StateRecord } from '@gsm/contract/launch';
import type { SettleCause } from '../ipc/audit.ts';
import type { HolderRead } from './holder-record.ts';
import type { Found } from './pass.ts';
import type { Evidence } from './report.ts';
import { HOST_STOPPED, hostStopped, over, restartOwed, startedSince, type Verdict } from './settle.ts';

/** What the end of a server's unit means: read from the record and the evidence, and nothing is written. */

type Change = NonNullable<Verdict['change']>;

/** A new process state, and what it is recorded as. */
export interface Ending {
  readonly change: Change;
  readonly cause: SettleCause | 'crash';
}

/** How many times in a row a game that asks to be restarted is started again (ADR 0002 section 9). */
export const MAX_RESTARTS = 3;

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
  if (hostStopped(holder)) return { change: over('stopped', 'running', HOST_STOPPED), cause: 'host_stop' };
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
export function endedChange(found: Found): Ending | undefined {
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
export function stopUntold(found: Found): boolean {
  return found.record.op?.kind === 'stop' && found.evidence.holder === 'unusable';
}

/**
 * Whether the holder's record shows that no game was spawned: there is none, or it names no game.
 * @param holder - The holder's record.
 * @returns False too for a record that cannot be used, which shows nothing.
 */
export function neverRan(holder: HolderRead): boolean {
  return holder === 'absent' || (holder !== 'unusable' && holder.game === undefined);
}

/**
 * Whether the game ended asking to be started again, in this boot, of a server wanted running. A start the
 * holder's record alone shows says nothing, as for a crash.
 * @param found - The record, of a server with nothing left, and what is seen.
 * @returns True when a restart is due.
 */
export function restartDue(found: Found): boolean {
  const { record, evidence, rebooted } = found;
  const { op, run, desired } = record;
  if (rebooted !== false || desired !== 'running' || !restartOwed(record, evidence.holder)) return false;
  if (op === undefined) return run !== undefined;
  return op.kind === 'start' && (run !== undefined || startedSince(evidence, op)) && !updateInterrupted(record, evidence.holder);
}

/**
 * For how long the run that ended has lasted, on the supervisor's own evidence: never the holder's record,
 * which the game user writes. It is read up to now, which is when the end is seen.
 * @param record - The record.
 * @param evidence - What can be seen.
 * @returns Milliseconds, from when systemd says the unit was started. A unit it has forgotten is measured
 *   from when the run or start was recorded.
 */
function ranFor(record: StateRecord, evidence: Evidence): number {
  const started = evidence.unit?.lastStartedMonotonicUs;
  if (started !== undefined && started !== '0') return Number(process.hrtime.bigint() / 1000n - BigInt(started)) / 1000;
  return Date.now() - Date.parse(record.run?.startedAt ?? record.op?.requestedAt ?? '');
}

/**
 * How many automatic restarts in a row led to the run that ended.
 * @param record - The record.
 * @param evidence - What can be seen.
 * @returns 0 after a run long enough to end the row.
 */
export function restartsInARow(record: StateRecord, evidence: Evidence): number {
  return ranFor(record, evidence) >= IN_A_ROW_MS ? 0 : (record.expectedRestarts ?? 0);
}
