import { uptime } from 'node:os';
import type { OperationRecord, StateRecord } from '@gsm/contract/launch';
import type { Logger } from '@gsm/contract/runtime';
import { readBootId } from '../identity/proc.ts';
import type { AuditSink } from '../ipc/audit.ts';
import type { KeyedLock } from '../registration/lock.ts';
import type { DefinitionStore } from '../store/definitions.ts';
import { evidenceOf, type EvidenceDeps } from './evidence.ts';
import type { HolderRead } from './holder-record.ts';
import type { Evidence } from './report.ts';
import { ENDED, over, save, type Verdict } from './settle.ts';
import { keepStartLine } from './start-audit.ts';
import { auditTimeout, auditUnjudged, nothingLeft } from './stop-audit.ts';

/** What settling the records a supervisor finds at startup works with. */
export interface ReconcileDeps extends EvidenceDeps {
  readonly store: DefinitionStore;
  readonly audit: AuditSink;
  readonly log: Logger;
  /** The per-server lock that every writer of a server's record takes. */
  readonly serverLock: KeyedLock;
  /** When this boot began, in milliseconds since the epoch; only tests set it. */
  readonly bootedAt?: number;
}

type Change = NonNullable<Verdict['change']>;

/** A record and what is seen of its server. */
interface Found {
  readonly record: StateRecord;
  readonly evidence: Evidence;
  /** What it records was before the host's last boot. */
  readonly rebooted: boolean;
}

/**
 * Whether there is anything a supervisor that was away may have missed.
 * @param record - The record.
 * @returns False for a server recorded as over, with no operation and no run.
 */
function unsettled(record: StateRecord): boolean {
  const { op, run, lifecycle } = record;
  return op !== undefined || run !== undefined || (lifecycle !== 'stopped' && lifecycle !== 'failed');
}

/**
 * Whether what a record holds is from before this boot. The run and the holder's record name their boot;
 * an operation with neither is judged by when it was asked for.
 * @param deps - What reconciliation works with.
 * @param record - The record.
 * @param holder - The holder's record.
 * @returns False when it cannot be told.
 */
async function beforeThisBoot(deps: ReconcileDeps, record: StateRecord, holder: HolderRead): Promise<boolean> {
  const then = record.run?.bootId ?? (typeof holder === 'string' ? undefined : holder.bootId);
  if (then !== undefined) {
    const now = await readBootId(deps.roots?.proc).catch(() => undefined);
    return now !== undefined && now !== then;
  }
  const bootedAt = deps.bootedAt ?? Date.now() - uptime() * 1000;
  return record.op !== undefined && Date.parse(record.op.requestedAt) < bootedAt;
}

/**
 * Whether the unit has started since an operation was asked for. systemd gives whole seconds, so a start in
 * the second of the request may be an earlier one and does not count.
 * @param evidence - What can be seen.
 * @param op - The operation.
 * @returns False also when the time of the last start cannot be read.
 */
function startedSince(evidence: Evidence, op: OperationRecord): boolean {
  const at = evidence.unit?.lastStartedAt;
  return at !== undefined && Date.parse(at) > Math.floor(Date.parse(op.requestedAt) / 1000) * 1000;
}

/**
 * Whether there is evidence that the unit of a start was launched.
 * @param found - The record and what is seen.
 * @param op - Its start.
 * @returns False when nothing shows that it was.
 */
function launched(found: Found, op: OperationRecord): boolean {
  const { record, evidence } = found;
  const live = evidence.unit !== undefined && !ENDED.has(evidence.unit.activeState);
  return record.run !== undefined || typeof evidence.holder !== 'string' || live || startedSince(evidence, op);
}

/**
 * Writes the audit line of a start the supervisor stopped before recording, before its operation can be
 * dropped or replaced. The line is the start's own, so one already written is not repeated.
 * @param deps - What reconciliation works with.
 * @param found - The record and what is seen.
 * @throws {Error} When the line cannot be written: the record must then stay as it is.
 */
function auditStart(deps: ReconcileDeps, found: Found): void {
  const { op } = found.record;
  if (op?.kind !== 'start' || !launched(found, op)) return;
  if (!keepStartLine(deps, found.record)) throw new Error('the line of a start cannot be written');
}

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
function exitedAway(holder: Exclude<HolderRead, 'unusable'>): Change {
  const exit = holder === 'absent' ? undefined : holder.exit;
  if (holder !== 'absent' && exit !== undefined && holder.stopAccepted !== undefined && holder.stopAccepted.actor === undefined) {
    return over('stopped', 'running', 'the server was stopped by the host');
  }
  if (exit === undefined) return over('failed', 'running', 'the server ended and there is no record of how');
  const how = 'code' in exit ? `with code ${String(exit.code)}` : `on ${exit.signal}`;
  return over('failed', 'running', `the game exited unexpectedly ${how}`);
}

/**
 * Whether the game ended to be started again: a declared expected-restart code, with no stop accepted.
 * @param record - The record.
 * @param holder - The holder's record.
 * @returns True when a restart is owed (#227).
 */
function restartOwed(record: StateRecord, holder: HolderRead): boolean {
  if (typeof holder === 'string' || holder.exit === undefined || holder.stopAccepted !== undefined || !('code' in holder.exit)) return false;
  return record.registration.definition.expectedRestartExitCodes.includes(holder.exit.code);
}

/**
 * What the end of a unit settles for a server that is wanted running, in this boot.
 * @param found - The record and what is seen.
 * @returns The change, or undefined while something is still owed or cannot be explained.
 */
function crashed(found: Found): Change | undefined {
  const { record, evidence } = found;
  const { holder } = evidence;
  const { op, run } = record;
  if (holder === 'unusable' || restartOwed(record, holder)) return undefined;
  // A start nothing shows as launched is pending, or its fate cannot be told (#226).
  if (op?.kind === 'start' && run === undefined && holder === 'absent') {
    return startedSince(evidence, op) ? over('failed', record.desired, 'the unit ended before the start was recorded') : undefined;
  }
  return exitedAway(holder);
}

/**
 * What can be settled for a server with nothing left of it (ADR 0002 section 9). A follow-up start that is
 * owed keeps its operation and what is wanted of the server.
 * @param found - The record and what is seen.
 * @returns The change, or undefined to leave the record as it is.
 */
function endedChange(found: Found): Change | undefined {
  const { record, evidence, rebooted } = found;
  const { op } = record;
  if (updateInterrupted(record, evidence.holder)) return { lifecycle: 'stopped', desired: record.desired, detail: 'the update was interrupted', op };
  if (rebooted) return afterReboot(record);
  // A forced termination ends as stopped, as a stop does.
  if (op?.kind === 'stop' || op?.kind === 'forceKill' || record.desired === 'stopped') return stopped();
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
 * Settles one server's record. Nothing is started and nothing is signalled. The caller holds its lock.
 * @param deps - What reconciliation works with.
 * @param serverId - The server.
 */
async function reconcile(deps: ReconcileDeps, serverId: string): Promise<void> {
  const record = await deps.store.read(serverId);
  if (record === undefined || !unsettled(record)) return;
  const evidence = await evidenceOf(deps, record);
  const found: Found = { record, evidence, rebooted: await beforeThisBoot(deps, record, evidence.holder) };
  auditStart(deps, found);
  // A live unit, or one with processes left, is adopted or marked by #225 and #226.
  if (!nothingLeft(evidence) || stopUntold(found)) return;
  auditTimeout(deps, record, evidence);
  auditUnjudged(deps, record, evidence);
  const change = endedChange(found);
  if (change === undefined) return;
  await save(deps.store, record, change);
  deps.log.info({ serverId, state: change.lifecycle, detail: change.detail }, 'the record of a server that had ended is settled');
}

/**
 * Settles every server's record at startup. Every lock is asked for before the first wait, so a request for
 * a server is served after its record is settled. One that fails is logged and left as it is.
 * @param deps - What reconciliation works with.
 * @param serverIds - The registered servers.
 */
export async function reconcileAll(deps: ReconcileDeps, serverIds: readonly string[]): Promise<void> {
  await Promise.all(
    serverIds.map((serverId) =>
      deps.serverLock(serverId, () => reconcile(deps, serverId)).catch((error: unknown) => {
        deps.log.error({ serverId, err: error }, 'the record of a server cannot be settled');
      }),
    ),
  );
}
