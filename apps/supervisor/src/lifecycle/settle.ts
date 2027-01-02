import type { ServerState } from '@gsm/contract';
import type { OperationRecord, RunRecord, StateRecord } from '@gsm/contract/launch';
import { unitName } from '../identity/verify.ts';
import type { DefinitionStore } from '../store/definitions.ts';
import type { SystemctlOutcome, UnitShow } from '../systemd/client.ts';
import type { HolderRead } from './holder-record.ts';
import type { Evidence } from './report.ts';

/** A unit in one of these has ended. */
export const ENDED: ReadonlySet<UnitShow['activeState']> = new Set<UnitShow['activeState']>(['inactive', 'failed']);

/** A start whose intent is written and whose unit is about to be started. */
export interface Attempt {
  readonly serverId: string;
  readonly registrationId: string;
  readonly startId: string;
  /** Names the start's audit line, with when it was asked for. */
  readonly attemptId: string;
  readonly requestedAt: string;
  /** The command line the holder must have run. */
  readonly argv: readonly string[];
}

/** What a look at a started unit changes, and whether there is more to wait for. */
export interface Verdict {
  readonly change?: Parameters<DefinitionStore['setProcessState']>[2];
  readonly done: boolean;
  /** The start is refused: the unit holds processes of an earlier run. */
  readonly refused?: true;
}

export const WAIT: Verdict = { done: false };
export const LEFT_OVER = 'processes of the last run are still there';

/**
 * Stores what is now known of a server's process.
 * @param store - Where records are kept.
 * @param record - The record the change was decided from, under the lock still held.
 * @param change - The new process state.
 */
export async function save(store: DefinitionStore, record: StateRecord, change: NonNullable<Verdict['change']>): Promise<void> {
  await store.setProcessState(record.serverId, record.registrationId, change);
}

/**
 * A process state with another lifecycle, keeping the run and, unless it is over, the operation.
 * @param record - The record.
 * @param lifecycle - The new state.
 * @param detail - Why.
 * @returns The process state.
 */
export function marked(record: StateRecord, lifecycle: ServerState, detail: string): NonNullable<Verdict['change']> {
  const { desired, run, op } = record;
  return { lifecycle, desired, detail, ...(run === undefined ? {} : { run }), ...(op === undefined ? {} : { op }) };
}

/**
 * Whether the game ended to be started again: a declared expected-restart code, with no stop accepted, of the
 * bound run's own invocation. A host that gives the holder no invocation ID leaves only the start ID to go by.
 * @param record - The record.
 * @param holder - The holder's record.
 * @returns True when a restart is owed.
 */
export function restartOwed(record: StateRecord, holder: HolderRead): boolean {
  if (typeof holder === 'string' || holder.exit === undefined || holder.stopAccepted !== undefined || !('code' in holder.exit)) return false;
  if (record.run !== undefined && holder.runId !== undefined && holder.runId !== record.run.runId) return false;
  return record.registration.definition.expectedRestartExitCodes.includes(holder.exit.code);
}

/**
 * Whether the game ended after systemd asked the holder to stop it, which is a stop that names no actor.
 * @param holder - The holder's record.
 * @returns True when it did.
 */
export function hostStopped(holder: HolderRead): boolean {
  return hasExit(holder) && typeof holder !== 'string' && holder.stopAccepted !== undefined && holder.stopAccepted.actor === undefined;
}

/** What is said of a server systemd stopped. */
export const HOST_STOPPED = 'the server was stopped by the host';

/**
 * A process state for a start that is over: no operation and no run.
 * @param lifecycle - The state it ends in.
 * @param desired - What is wanted of the server from now.
 * @param detail - Why.
 * @returns The process state.
 */
export function over(lifecycle: ServerState, desired: StateRecord['desired'], detail: string): NonNullable<Verdict['change']> {
  return { lifecycle, desired, detail };
}

/**
 * Whether the holder has recorded how the game ended.
 * @param holder - The holder's record.
 * @returns True when it has.
 */
export function hasExit(holder: HolderRead): boolean {
  return typeof holder !== 'string' && holder.exit !== undefined;
}

/**
 * When the game of a live unit was launched. It is not when the run is bound, which an absent supervisor
 * does late, and it is kept on the record as systemd may forget the unit once it has ended.
 * @param unit - The live unit.
 * @param op - The operation, whose time of asking is used when systemd does not say.
 * @returns The time systemd says it was started, or else when it was asked for.
 */
function launchedAt(unit: UnitShow, op: StateRecord['op']): string {
  const started = unit.lastStartedMonotonicUs;
  if (started === undefined || started === '0') return op?.requestedAt ?? new Date().toISOString();
  const ago = Number(process.hrtime.bigint() / 1000n - BigInt(started)) / 1000;
  return new Date(Date.now() - Math.max(ago, 0)).toISOString();
}

/**
 * The run the holder's record shows for this start.
 * @param record - The record.
 * @param unit - The live unit.
 * @param holder - The holder's record of this start.
 * @returns The run and the command it runs, or undefined while the record does not yet say.
 */
function runFrom(record: StateRecord, unit: UnitShow, holder: HolderRead): { run: RunRecord; argv: readonly string[] } | undefined {
  if (typeof holder === 'string' || holder.game === undefined || holder.exit !== undefined) return undefined;
  const runId = holder.runId ?? unit.invocationId;
  if (runId === '' || (unit.invocationId !== '' && runId !== unit.invocationId)) return undefined;
  const { argv, ...game } = holder.game;
  const run: RunRecord = {
    unit: unitName(record.serverId),
    runId,
    startId: holder.startId,
    bootId: holder.bootId,
    holder: holder.holder,
    game,
    workingDirectory: record.directories.working,
    definitionHash: record.definitionHash,
    startedAt: launchedAt(unit, record.op),
    ...(record.op?.deadline === undefined ? {} : { readyBy: record.op.deadline }),
    supervisorUid: process.getuid?.() ?? 0,
  };
  return { run, argv };
}

/**
 * Binds the run record to a live unit. A good start stays `starting`, with its operation, until it is
 * ready. A game that runs another command line than the registered one is recorded, so that nothing
 * is started beside it, but is `stale`: it is not managed.
 * @param record - The record.
 * @param unit - The live unit.
 * @param holder - The holder's record.
 * @param argv - The registered command line.
 * @returns The verdict.
 */
export function bind(record: StateRecord, unit: UnitShow, holder: HolderRead, argv: readonly string[]): Verdict {
  const found = runFrom(record, unit, holder);
  const { op } = record;
  if (found === undefined || op === undefined) return WAIT;
  const { run } = found;
  const same = found.argv.length === argv.length && argv.every((arg, index) => found.argv[index] === arg);
  const lifecycle = same ? 'starting' : 'stale';
  const detail = same ? {} : { detail: 'the running command is not the registered one' };
  return { done: true, change: { lifecycle, desired: 'running', run, op: { ...op, phase: 'started', runId: run.runId }, ...detail } };
}

/**
 * Whether the unit has started since a start was asked for. Both times are `CLOCK_MONOTONIC` of one boot, so
 * neither a stepped clock nor a start in the same second is mistaken for this one.
 * @param evidence - What can be seen.
 * @param op - The operation.
 * @returns False also when either time cannot be told.
 */
export function startedSince(evidence: Evidence, op: OperationRecord | undefined): boolean {
  const at = evidence.unit?.lastStartedMonotonicUs;
  const asked = op?.requestedMonotonicUs;
  return at !== undefined && asked !== undefined && BigInt(at) > BigInt(asked);
}

/**
 * The state of a start whose game has exited.
 * @param record - The record.
 * @param holder - The holder's record, with the exit.
 * @returns `stopped` for a stop the host asked for, and `failed` otherwise.
 */
function exitedStart(record: StateRecord, holder: HolderRead): NonNullable<Verdict['change']> {
  if (hostStopped(holder)) return over('stopped', record.desired, HOST_STOPPED);
  return over('failed', record.desired, 'the game has exited');
}

/**
 * A unit that systemd started, or may have, and that has ended.
 * @param record - The record.
 * @param evidence - What can be seen.
 * @param outcome - What `systemctl start` answered.
 * @returns The verdict: over only when the holder recorded the exit, or systemd said or shows that it started
 * the unit and the holder left no record. Anything else is left to reconciliation (#25).
 */
export function endedStart(record: StateRecord, evidence: Evidence, outcome: SystemctlOutcome): Verdict {
  const { holder, processes } = evidence;
  if (processes) return WAIT;
  // A restart is owed: the start is what the monitor finds the exit by.
  if (restartOwed(record, holder)) return { done: true };
  if (hasExit(holder)) return { done: true, change: exitedStart(record, holder) };
  const launched = outcome === 'done' || (outcome === 'unknown' && startedSince(evidence, record.op));
  if (holder !== 'absent' || !launched) return WAIT;
  return { done: true, change: over('failed', record.desired, 'the unit ended before the start was recorded') };
}
