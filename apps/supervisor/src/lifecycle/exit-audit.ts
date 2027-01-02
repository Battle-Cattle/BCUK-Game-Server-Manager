import type { StateRecord } from '@gsm/contract/launch';
import type { AuditSink, SettleCause } from '../ipc/audit.ts';
import type { HolderRead } from './holder-record.ts';
import { hostStopped, restartOwed } from './settle.ts';

/** Where the lines are written. */
interface Sinks {
  readonly audit: AuditSink;
}

/**
 * What names the run a line is about, and when it ended.
 * @param record - The record.
 * @param holder - The holder's record.
 * @returns The key and the time.
 */
function runOf(record: StateRecord, holder: HolderRead): { key: string; at: string } {
  const { run, op, stateSince } = record;
  const began = run === undefined ? { key: op?.startId ?? op?.attemptId, at: op?.requestedAt } : { key: run.startId, at: run.startedAt };
  const exit = typeof holder === 'string' ? undefined : holder.exit;
  return { key: began.key ?? stateSince, at: exit?.at ?? began.at ?? stateSince };
}

/**
 * Writes the line of a run that ended with nothing having asked it to, once. It comes before the record is
 * changed, so that a failed write does not lose it.
 * @param deps - Where it is written.
 * @param record - The record, with the run or start that ended.
 * @param holder - The holder's record.
 * @throws {Error} When the line cannot be written: the record must then stay as it is.
 */
export function auditCrash(deps: Sinks, record: StateRecord, holder: HolderRead): void {
  const exit = typeof holder === 'string' ? undefined : holder.exit;
  const how = exit === undefined ? {} : 'code' in exit ? { exitCode: exit.code } : { signal: exit.signal };
  if (!deps.audit.ended({ type: 'server.crash', serverId: record.serverId, ...runOf(record, holder), ...how })) {
    throw new Error('the line of a crash cannot be written');
  }
}

/**
 * Writes the line of a state reconciliation settled, once.
 * @param deps - Where it is written.
 * @param record - The record before it is changed.
 * @param holder - The holder's record.
 * @param settled - The state and why.
 * @param settled.state - The state it ends in.
 * @param settled.cause - Why.
 * @throws {Error} When the line cannot be written.
 */
export function auditSettled(deps: Sinks, record: StateRecord, holder: HolderRead, settled: { state: 'stopped' | 'failed'; cause: SettleCause }): void {
  const { key, at } = runOf(record, holder);
  const line = { type: 'server.state_settled', serverId: record.serverId, key: `${key}:${settled.cause}`, at, ...settled } as const;
  if (!deps.audit.ended(line)) throw new Error('the line of a settled server cannot be written');
}

/**
 * Writes the line of a run that ended with no operation asking it to: a settlement for one the host stopped,
 * and a crash otherwise.
 * @param deps - Where it is written.
 * @param record - The record, with the run or start that ended.
 * @param holder - The holder's record.
 * @throws {Error} When the line cannot be written: the record must then stay as it is.
 */
export function auditEnd(deps: Sinks, record: StateRecord, holder: HolderRead): void {
  if (hostStopped(holder)) auditSettled(deps, record, holder, { state: 'stopped', cause: 'host_stop' });
  else auditCrash(deps, record, holder);
}

/**
 * Writes the line of a run that ended by itself with no stop asked of it, before a request drops or replaces
 * it: one may come before the monitor, or the watch of its start, has looked. A stop an actor asked of the holder, or an exit that asks for
 * a restart, is neither a crash nor the host's stop.
 * @param deps - Where it is written.
 * @param record - The record, of a server with nothing left.
 * @param holder - The holder's record.
 * @throws {Error} When the line cannot be written.
 */
export function auditUnseenExit(deps: Sinks, record: StateRecord, holder: HolderRead): void {
  const { op, run, desired } = record;
  const exited = typeof holder !== 'string' && holder.exit !== undefined;
  // A start still on record has a run to report once the holder saw it end, bound or not.
  const ran = op === undefined ? run !== undefined : op.kind === 'start' && exited;
  if (!ran || desired === 'stopped' || restartOwed(record, holder)) return;
  if (typeof holder !== 'string' && holder.stopAccepted?.actor !== undefined) return;
  auditEnd(deps, record, holder);
}
