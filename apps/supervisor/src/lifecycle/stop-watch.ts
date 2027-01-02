import { setTimeout as sleep } from 'node:timers/promises';
import type { ServerStateReport } from '@gsm/contract';
import type { OperationRecord, StateRecord } from '@gsm/contract/launch';
import { askHolder } from '../holder/client.ts';
import { holderSocketPath } from '../holder/socket-path.ts';
import { RefusedError } from '../ipc/refusal.ts';
import { evidenceOf } from './evidence.ts';
import { auditSettled } from './exit-audit.ts';
import { stopPastDeadline, type Evidence } from './report.ts';
import { marked, save, type Attempt } from './settle.ts';
import { launch, prepare, type StartDeps } from './start.ts';
import { requireVerified, STOP_MS } from './verified.ts';
import { audit, auditTimeout, missedDeadline, nothingLeft, type StopBody } from './stop-audit.ts';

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

/**
 * The state of a server with nothing of it left, once a stop is done with it.
 * @param deps - What stopping works with.
 * @param record - The record, read under the lock still held.
 */
export async function saveStopped(deps: StopDeps, record: StateRecord): Promise<void> {
  await save(deps.store, record, { lifecycle: 'stopped', desired: 'stopped' });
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

/**
 * Records a missed deadline of a stop that no watch is on yet. The caller holds the server's lock.
 * @param deps - What stopping works with.
 * @param record - The record.
 * @param evidence - What can be seen.
 */
export async function noteDeadline(deps: StopDeps, record: StateRecord, evidence: Evidence): Promise<void> {
  if (record.op === undefined) return;
  auditTimeout(deps, record, evidence);
  await overdue(deps, record, record.op, evidence);
}

/**
 * Launches the start half of a restart. A start systemd refused is the restart's failure too.
 * @param deps - What stopping works with.
 * @param request - The restart.
 * @param attempt - What {@link prepare} wrote.
 * @returns The state of the server.
 * @throws {RefusedError} As {@link launch}.
 */
export async function launchAgain(deps: StopDeps, request: StopBody, attempt: Attempt): Promise<ServerStateReport> {
  return launch(deps, request, attempt, (outcome) => {
    if (outcome === 'failed') audit(deps, 'restart', request, { outcome: 'failure' });
  });
}

/** What one look at a stop leaves to do. */
type Looked = 'done' | 'waiting' | 'overdue' | { readonly start: Attempt; readonly request: StopBody };

/** What one watch carries from one look to the next. */
interface Watch {
  readonly attemptId: string;
  /** The restart being watched, until its outcome is recorded. */
  restart?: StopBody | undefined;
  /** The start half was refused and recorded as that; only the state is left to store. */
  refused?: boolean;
  /** An earlier supervisor's stop: one the holder takes back is sent again. */
  readonly resumed: boolean;
}

/**
 * The state of a restart whose start half was refused.
 * @param deps - What stopping works with.
 * @param record - The record, read under the lock still held.
 */
async function saveRefused(deps: StopDeps, record: StateRecord): Promise<void> {
  await save(deps.store, record, { lifecycle: 'failed', desired: 'running', detail: 'the server was stopped but could not be started again' });
}

/**
 * The start half of a restart whose game has ended, checked as any start is. The caller holds the server's lock.
 * @param deps - What stopping works with.
 * @param record - The record.
 * @param op - The restart.
 * @param watch - The watch of the restart.
 * @returns The start to launch, or `done` when it must not be started.
 */
async function startAgain(deps: StopDeps, record: StateRecord, op: OperationRecord, watch: Watch): Promise<Looked> {
  const request = { serverId: record.serverId, actor: op.actor };
  try {
    return { start: await prepare(deps, request, { replaces: op.attemptId }), request };
  } catch (error) {
    // Anything else is tried again. A restart no longer on record by then is recorded as failed by that look.
    if (!(error instanceof RefusedError)) throw error;
    audit(deps, 'restart', request, { outcome: 'failure' });
    watch.restart = undefined;
    // Kept, so that a look after a failed read or write stores the refusal without starting again.
    watch.refused = true;
    // Left-over processes marked it `stale`: that mark, the run and the operation stay for reconciliation.
    // A read that fails is not guessed at: nothing is saved, and the next look reads again.
    if ((await deps.store.read(record.serverId))?.lifecycle !== 'stale') await saveRefused(deps, record);
    return 'done';
  }
}

/**
 * Whether the holder no longer shows that it accepted this stop, while its game runs: its write to the game
 * failed after it had acknowledged it.
 * @param evidence - What can be seen.
 * @param op - The operation.
 * @returns True for a stop or restart to be sent again.
 */
function takenBack(evidence: Evidence, op: OperationRecord): boolean {
  const { holder, unit } = evidence;
  if ((op.kind !== 'stop' && op.kind !== 'restart') || typeof holder === 'string' || holder.exit !== undefined) return false;
  return unit?.activeState === 'active' && holder.stopAccepted?.attemptId !== op.attemptId;
}

/**
 * Sends a resumed stop the holder took back again, under its own `attemptId` and once the run is verified. Its
 * deadline stays, so a game that never takes it still times out. The caller holds the server's lock.
 * @param deps - What stopping works with.
 * @param record - The record.
 * @param evidence - What can be seen.
 * @param watch - The watch.
 */
async function resend(deps: StopDeps, record: StateRecord, evidence: Evidence, watch: Watch): Promise<void> {
  const { op } = record;
  if (!watch.resumed || op === undefined || !takenBack(evidence, op)) return;
  const run = await requireVerified(deps, record);
  const request = { startId: run.startId, attemptId: op.attemptId, actor: op.actor };
  await askHolder(holderSocketPath(deps.consoleDir, record.serverId), 'stop', request, STOP_MS);
}

/**
 * Looks at a stop once and stores what that settles. It is done only when the game has ended: an
 * acknowledged stop proves no delivery. The caller holds the server's lock.
 * @param deps - What stopping works with.
 * @param serverId - The server.
 * @param watch - The stop being watched.
 * @returns What is left to do; `done` also when the record has moved on to another operation, or is `stale`,
 *   which is not touched until it is reconciled. A restart given up that way is recorded as failed.
 */
async function look(deps: StopDeps, serverId: string, watch: Watch): Promise<Looked> {
  const record = await deps.store.read(serverId);
  const op = record?.op;
  if (record === undefined || op?.attemptId !== watch.attemptId || record.lifecycle === 'stale') {
    if (watch.restart !== undefined) audit(deps, 'restart', watch.restart, { outcome: 'failure' });
    return 'done';
  }
  if (watch.refused === true) {
    await saveRefused(deps, record);
    return 'done';
  }
  const evidence = await evidenceOf(deps, record);
  auditTimeout(deps, record, evidence);
  if (!nothingLeft(evidence)) return stillThere(deps, record, evidence, watch);
  if (op.kind === 'restart') return startAgain(deps, record, op, watch);
  // One an earlier supervisor began ends as reconciliation would record it, whichever of the two sees it first.
  if (watch.resumed) auditSettled(deps, record, evidence.holder, { state: 'stopped', cause: 'stop' });
  await saveStopped(deps, record);
  return 'done';
}

/**
 * What a look at a stop leaves to do while something of the server is left. The caller holds the server's lock.
 * @param deps - What stopping works with.
 * @param record - The record, with its operation.
 * @param evidence - What can be seen.
 * @param watch - The watch.
 * @returns `done` for the countdown's stop the holder took back: it is cancelled, not sent again, so the watch
 *   ends and the monitor takes it off the record.
 */
async function stillThere(deps: StopDeps, record: StateRecord, evidence: Evidence, watch: Watch): Promise<Looked> {
  const { op } = record;
  if (op === undefined) return 'done';
  if (watch.resumed && op.inactivity === true && takenBack(evidence, op)) return 'done';
  await resend(deps, record, evidence, watch);
  await overdue(deps, record, op, evidence);
  return stopPastDeadline(record) ? 'overdue' : 'waiting';
}

/**
 * Watches a stop until the game has ended or another operation has taken its place, past its deadline too,
 * without holding the server's lock between looks. A restart then starts the server.
 * @param deps - What stopping works with.
 * @param serverId - The server.
 * @param attemptId - The stop.
 * @param restart - The request, when it is a restart: known before the first look, which another operation
 *   may get ahead of.
 * @param resumed - Whether an earlier supervisor began it.
 */
export async function follow(deps: StopDeps, serverId: string, attemptId: string, restart?: StopBody, resumed = false): Promise<void> {
  deps.watching.add(attemptId);
  try {
    await followToEnd(deps, serverId, { attemptId, restart, resumed });
  } finally {
    deps.watching.delete(attemptId);
  }
}

/**
 * {@link follow}, once the stop is marked as watched.
 * @param deps - What stopping works with.
 * @param serverId - The server.
 * @param watch - The stop.
 */
async function followToEnd(deps: StopDeps, serverId: string, watch: Watch): Promise<void> {
  while (deps.signal?.aborted !== true) {
    let looked: Looked = 'waiting';
    try {
      looked = await deps.serverLock(serverId, () => look(deps, serverId, watch));
    } catch (error) {
      deps.log.error({ serverId, err: error }, 'a stop cannot be looked at');
    }
    if (looked === 'done') return;
    if (typeof looked !== 'string') {
      await launchAgain(deps, looked.request, looked.start);
      return;
    }
    const wait = deps.pollStopMs ?? (looked === 'overdue' ? OVERDUE_POLL_MS : POLL_MS);
    await sleep(wait, undefined, { ref: false, signal: deps.signal }).catch(() => undefined);
  }
}
