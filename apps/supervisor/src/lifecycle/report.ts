import type { ServerState, ServerStateReport } from '@gsm/contract';
import type { HolderRecord, StateRecord } from '@gsm/contract/launch';
import type { UnitShow } from '../systemd/client.ts';
import type { HolderRead } from './holder-record.ts';

/** What can be seen of a server now, beside its stored record. */
export interface Evidence {
  /** Undefined when systemd cannot be asked. */
  readonly unit: UnitShow | undefined;
  /** The holder's record of the start the stored record names. */
  readonly holder: HolderRead;
  /** A process is left in the unit's cgroup, or a recorded game may be alive. */
  readonly processes: boolean;
}

/** A state and, when it is not the stored one, why. */
interface Finding {
  readonly state: ServerState;
  readonly detail?: string;
  /** When the game ended, for a state that follows from that. */
  readonly at?: string | undefined;
}

/** A unit in one of these may have its processes running. */
const LIVE_UNIT: ReadonlySet<UnitShow['activeState']> = new Set(['active', 'reloading', 'refreshing', 'activating', 'deactivating']);
/** Stored states that claim a run is under way. */
const UNDER_WAY: ReadonlySet<ServerState> = new Set<ServerState>(['starting', 'running', 'stopping']);

/**
 * The run the stored record or the holder says the unit should be on.
 * @param record - The stored record.
 * @param holder - The holder's record.
 * @returns The `runId`, when either has one.
 */
function runOf(record: StateRecord, holder: HolderRead): string | undefined {
  return record.run?.runId ?? (typeof holder === 'string' ? undefined : holder.runId);
}

/**
 * The state the holder's record of an ended game gives: `stopped` only when a stop was accepted first.
 * @param holder - The record.
 * @param requested - The state for a stop that was asked for.
 * @returns The finding.
 */
function exited(holder: HolderRecord, requested: ServerState): Finding {
  const at = holder.exit?.at;
  return holder.stopAccepted === undefined ? { state: 'failed', detail: 'the game has exited', at } : { state: requested, at };
}

const UNUSABLE_HOLDER: Finding = { state: 'unknown', detail: "the holder's record cannot be used" };

/**
 * Why a live unit is not one the record accounts for.
 * @param record - The stored record.
 * @param unit - What systemd says.
 * @param holder - The holder's record.
 * @returns The reason, or undefined when the unit is the recorded one.
 */
function unaccounted(record: StateRecord, unit: UnitShow, holder: HolderRead): string | undefined {
  if (record.op === undefined && record.run === undefined) return 'the unit is running with no record of a start';
  const run = runOf(record, holder);
  return run === undefined || run === unit.invocationId ? undefined : 'the unit is on another run';
}

/**
 * The state of a live unit on the recorded run, whose game has not been seen to exit.
 * @param record - The stored record.
 * @param unit - What systemd says.
 * @returns The finding.
 */
function underWay(record: StateRecord, unit: UnitShow): Finding {
  if (unit.activeState === 'deactivating') return { state: 'stopping' };
  // `failed` stays, as a start that timed out leaves its game running; `stale` stays until it is looked into.
  if (UNDER_WAY.has(record.lifecycle) || record.lifecycle === 'failed' || record.lifecycle === 'stale') return { state: record.lifecycle };
  return record.op?.kind === 'start' ? { state: 'starting' } : { state: 'stale', detail: 'the unit is running although the server is recorded as not running' };
}

/**
 * A server whose unit is live.
 * @param record - The stored record.
 * @param unit - What systemd says.
 * @param holder - The holder's record.
 * @returns The finding.
 */
function liveUnit(record: StateRecord, unit: UnitShow, holder: HolderRead): Finding {
  const detail = unaccounted(record, unit, holder);
  if (detail !== undefined) return { state: 'stale', detail };
  if (holder === 'unusable') return UNUSABLE_HOLDER;
  return typeof holder !== 'string' && holder.exit !== undefined ? exited(holder, 'stopping') : underWay(record, unit);
}

/**
 * A run that is over, with its unit ended and nothing left of it.
 * @param holder - The holder's record.
 * @returns The finding.
 */
function ended(holder: HolderRead): Finding {
  if (typeof holder === 'string') return { state: 'failed', detail: 'the unit has ended and there is no record of how' };
  if (holder.exit === undefined) return { state: 'failed', detail: 'the unit ended without recording how the game ended' };
  return exited(holder, 'stopped');
}

/**
 * A server whose unit is not live and has no process left.
 * @param record - The stored record.
 * @param holder - The holder's record.
 * @returns The finding.
 */
function endedUnit(record: StateRecord, holder: HolderRead): Finding {
  // A forced termination kills the holder with the game, so it leaves no record of the exit.
  if (record.op?.kind === 'forceKill') return { state: 'stopped' };
  // With no operation and no run claimed, the holder's record decides nothing.
  if (record.op === undefined && !UNDER_WAY.has(record.lifecycle)) return { state: record.lifecycle };
  if (holder === 'unusable') return UNUSABLE_HOLDER;
  // The unit may not have been started yet, or may never be: nothing here tells the two apart (#25).
  if (holder === 'absent' && record.op?.kind === 'start') return { state: 'unknown', detail: 'the start has no record yet' };
  return ended(holder);
}

/**
 * Whether a stop of the server has passed its deadline.
 * @param record - The stored record.
 * @returns True for a `stop` or `restart` operation whose time is up.
 */
export function stopPastDeadline(record: StateRecord): boolean {
  const { op } = record;
  if (op?.kind !== 'stop' && op?.kind !== 'restart') return false;
  return Date.now() >= Date.parse(op.deadline ?? '');
}

/**
 * Whether a server's run is past being stopped gracefully: its stop missed the deadline, or a forced
 * termination is on record.
 * @param record - The stored record.
 * @returns True when a `stopping` run is flagged as timed out (ADR 0002 sections 8 and 9).
 */
export function stopOverdue(record: StateRecord): boolean {
  return record.op?.kind === 'forceKill' || stopPastDeadline(record);
}

/**
 * A server whose unit has ended with processes left. After a stop that timed out, systemd may give up on
 * the unit while the holder and game go on: that run is still being stopped (ADR 0002 section 16, G3).
 * @param record - The stored record.
 * @param holder - The holder's record.
 * @returns The finding.
 */
function leftOver(record: StateRecord, holder: HolderRead): Finding {
  // With no record to say the game has exited, the processes left may be it.
  const gone = typeof holder !== 'string' && holder.exit !== undefined;
  if (!gone && record.lifecycle === 'stopping' && stopOverdue(record)) return { state: 'stopping', detail: record.detail ?? 'the stop timed out' };
  return { state: 'stale', detail: 'processes of the last run are still there' };
}

/**
 * What the evidence says of a server.
 * @param record - The stored record.
 * @param evidence - What can be seen.
 * @returns The finding.
 */
function judge(record: StateRecord, evidence: Evidence): Finding {
  const { unit, holder, processes } = evidence;
  if (unit === undefined) return { state: 'unknown', detail: 'the unit cannot be read' };
  if (LIVE_UNIT.has(unit.activeState)) return liveUnit(record, unit, holder);
  return processes ? leftOver(record, holder) : endedUnit(record, holder);
}

/**
 * The state of a server as it can be shown now. It is a report: nothing is stored, so what it finds is
 * not acted on until an operation or reconciliation (#25) looks again.
 * @param record - The stored record.
 * @param evidence - What can be seen.
 * @returns The report.
 */
export function reportOf(record: StateRecord, evidence: Evidence): ServerStateReport {
  const found = judge(record, evidence);
  const same = found.state === record.lifecycle;
  const detail = found.detail ?? (same ? record.detail : undefined);
  const runId = runOf(record, evidence.holder);
  return {
    serverId: record.serverId,
    state: found.state,
    desired: record.desired,
    since: (same ? undefined : found.at) ?? record.stateSince,
    stopTimedOut: found.state === 'stopping' && stopOverdue(record),
    ...(runId === undefined ? {} : { runId }),
    ...(detail === undefined ? {} : { detail }),
  };
}

/**
 * The report of a server whose record cannot be used or was not read. Nothing is known of it, and
 * `desired` is the value that starts nothing.
 * @param serverId - The server.
 * @param detail - Why nothing is known.
 * @returns The report.
 */
export function unreadableReport(serverId: string, detail = "the server's record cannot be used"): ServerStateReport {
  return { serverId, state: 'unknown', desired: 'stopped', since: new Date().toISOString(), stopTimedOut: false, detail };
}
