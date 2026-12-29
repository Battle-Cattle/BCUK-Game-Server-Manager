import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Actor, ErrorCode, OperationName, ServerStateReport } from '@gsm/contract';
import { spawnSpec, type OperationRecord, type RunRecord, type StateRecord } from '@gsm/contract/launch';
import { verifyRun } from '../identity/verify.ts';
import type { StopRecord } from '../ipc/audit.ts';
import { RefusedError } from '../ipc/refusal.ts';
import type { Handler } from '../ipc/router.ts';
import { stored } from '../ipc/stored.ts';
import { askHolder, type HolderAnswer } from '../holder/client.ts';
import { holderSocketPath } from '../holder/socket-path.ts';
import { answerWithin } from './answer.ts';
import { evidenceOf } from './evidence.ts';
import { reportOf, stopPastDeadline, type Evidence } from './report.ts';
import { ENDED, marked, save, type Attempt, type Verdict } from './settle.ts';
import { launch, prepare, type StartDeps } from './start.ts';

/** How long a stop is watched before it is answered. */
const WATCH_MS = 2000;
/** How often a stop is looked at, before and after its deadline. */
const POLL_MS = 500;
const OVERDUE_POLL_MS = 5000;
/** How long the holder has to acknowledge a stop: it waits at most a second for its write. */
const STOP_MS = 5000;

/** What stopping works with. */
export interface StopDeps extends StartDeps {
  /** Where the holders' sockets are. */
  readonly consoleDir: string;
  /** Only tests shorten it. */
  readonly pollStopMs?: number;
}

/** A `gracefulStop` or `restart` request that passed its schema. */
interface StopBody {
  readonly serverId: string;
  readonly actor: Actor;
  readonly applyUpdate?: true;
}

type Kind = 'stop' | 'restart';

/** A stop's operation record, which names the run it acts on. */
type StopOperation = OperationRecord & { readonly deadline: string };

/**
 * What the request settled under the lock: a stop to watch, a server with nothing left to stop, or, for a
 * restart of such a server, the start to launch.
 */
type Begun = { readonly watch: string } | { readonly start: Attempt } | { readonly over: true };

/** What an audit line of a stop holds beyond the request. */
type StopLine = Pick<StopRecord, 'outcome' | 'handoff' | 'timedOut'>;

/**
 * One audit line for a stop or restart.
 * @param deps - What stopping works with.
 * @param kind - Which was asked.
 * @param request - The server and who asked.
 * @param line - The outcome and what is known of it.
 */
function audit(deps: StopDeps, kind: Kind, request: StopBody, line: StopLine): void {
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
async function saveStopped(deps: StopDeps, record: StateRecord): Promise<void> {
  await save(deps.store, record, { lifecycle: 'stopped', desired: 'stopped' });
}

/**
 * Whether nothing of a server is left to stop.
 * @param evidence - What can be seen.
 * @returns True for an ended unit with no process.
 */
function nothingLeft(evidence: Evidence): boolean {
  return evidence.unit !== undefined && ENDED.has(evidence.unit.activeState) && !evidence.processes;
}

/**
 * Verifies the recorded run immediately before it is signalled (ADR 0002 section 5). A mismatch, or a
 * holder that does not answer, marks the server `stale` and sends nothing.
 * @param deps - What stopping works with.
 * @param record - The record, read under the lock still held.
 * @returns The verified run.
 * @throws {RefusedError} `conflict` for a run that cannot be verified, `refused` for a definition the
 *   policy no longer allows.
 */
async function requireVerified(deps: StopDeps, record: StateRecord): Promise<RunRecord> {
  const spec = spawnSpec(record.registration, deps.policy);
  if (!spec.ok) throw new RefusedError('refused');
  // The game runs as the user that owns the holders' state.
  const gameUid = (await stat(deps.gameStateDir)).uid;
  const found = await verifyRun(record, deps.sources, {
    argv: [spec.spec.executable, ...spec.spec.args],
    gameUid,
    supervisorUid: process.getuid?.() ?? 0,
    stopTimedOut: stopPastDeadline(record),
  });
  if (found.ok) return found.run;
  deps.log.warn({ serverId: record.serverId, reason: found.reason }, 'the run cannot be verified, so nothing is sent to it');
  await save(deps.store, record, marked(record, 'stale', 'the run could not be verified'));
  throw new RefusedError('conflict');
}

/**
 * The code a stop is refused with when the holder did not take it.
 * @param answer - What the holder said.
 * @returns The holder's own for a fault or a strategy it will not run, else `conflict`.
 */
function refusalOf(answer: HolderAnswer): ErrorCode {
  return answer.kind === 'refused' && (answer.code === 'refused' || answer.code === 'internal') ? answer.code : 'conflict';
}

/**
 * Records a stop of a verified run and sends it to the holder, which alone signals the game. A holder that
 * did not take it leaves the record as it was; one that did not answer may have, so the stop stands.
 * @param deps - What stopping works with.
 * @param kind - What was asked.
 * @param request - The request.
 * @param record - The record, read under the lock still held.
 * @returns The `attemptId` of the stop.
 * @throws {RefusedError} As {@link requireVerified}, or when the holder refuses.
 */
async function send(deps: StopDeps, kind: Kind, request: StopBody, record: StateRecord): Promise<string> {
  const run = await requireVerified(deps, record);
  const { stop } = record.registration.definition;
  if (stop.kind === 'none') throw new RefusedError('refused');
  const { serverId, actor } = request;
  const now = Date.now();
  const op: StopOperation = {
    kind,
    attemptId: randomUUID(),
    runId: run.runId,
    startId: run.startId,
    actor,
    requestedAt: new Date(now).toISOString(),
    deadline: new Date(now + Math.min(stop.timeoutMs, deps.policy.caps.stopTimeoutMs)).toISOString(),
    phase: 'requested',
    prevDesired: record.desired,
    applyUpdate: false,
  };
  await save(deps.store, record, { lifecycle: 'stopping', desired: kind === 'restart' ? 'running' : 'stopped', run, op });
  const path = holderSocketPath(deps.consoleDir, serverId);
  const answer = await askHolder(path, 'stop', { startId: run.startId, attemptId: op.attemptId, actor }, STOP_MS);
  if (answer.kind === 'ok') {
    audit(deps, kind, request, { outcome: 'success', handoff: 'done' });
  } else if (answer.kind === 'no-answer') {
    audit(deps, kind, request, { outcome: 'success', handoff: 'unknown' });
  } else {
    await restore(deps, record);
    audit(deps, kind, request, { outcome: 'failure', handoff: 'failed' });
    throw new RefusedError(refusalOf(answer));
  }
  return op.attemptId;
}

/**
 * Puts a record's process state back as it was before a stop that was not sent.
 * @param deps - What stopping works with.
 * @param before - The record as it was.
 */
async function restore(deps: StopDeps, before: StateRecord): Promise<void> {
  const { lifecycle, desired, detail, run, op } = before;
  await save(deps.store, before, {
    lifecycle,
    desired,
    ...(detail === undefined ? {} : { detail }),
    ...(run === undefined ? {} : { run }),
    ...(op === undefined ? {} : { op }),
  });
}

/**
 * Refuses a stop of a server that another operation holds, or that is not to be touched.
 * @param record - The record, with something of the server still there.
 * @throws {RefusedError} `conflict` for a stop still within its deadline, a `stale` server or no recorded run.
 */
function requireStoppable(record: StateRecord): void {
  const busy = record.op !== undefined && !stopPastDeadline(record);
  if (busy || record.lifecycle === 'stale' || record.run === undefined) throw new RefusedError('conflict');
}

/**
 * A server with nothing left: a stop is done, and a restart goes on to the start.
 * @param deps - What stopping works with.
 * @param kind - What was asked.
 * @param request - The request.
 * @param record - The record, read under the lock still held.
 * @returns What there is left to do.
 */
async function alreadyStopped(deps: StopDeps, kind: Kind, request: StopBody, record: StateRecord): Promise<Begun> {
  if (kind === 'stop') await saveStopped(deps, record);
  const attempt = kind === 'restart' ? await prepare(deps, request, record.op?.attemptId) : undefined;
  audit(deps, kind, request, { outcome: 'success' });
  return attempt === undefined ? { over: true } : { start: attempt };
}

/**
 * Checks a stop or restart and begins it. The caller holds the server's lock, from reading the state
 * through verifying the run to the holder's answer.
 * @param deps - What stopping works with.
 * @param kind - What was asked.
 * @param request - The request.
 * @returns What there is left to do.
 * @throws {RefusedError} `unknown-server`; `refused` for a server with no graceful stop; `busy` while its
 *   unit cannot be read; `conflict` as {@link requireStoppable} and {@link send}.
 */
async function begin(deps: StopDeps, kind: Kind, request: StopBody): Promise<Begun> {
  const { serverId } = request;
  const record = await stored(deps.log, serverId, () => deps.store.read(serverId));
  if (record === undefined) throw new RefusedError('unknown-server');
  if (record.registration.definition.stop.kind === 'none') throw new RefusedError('refused');
  // A start, or a forced termination, is another operation's to finish: its unit may not even be running yet.
  if (record.op !== undefined && record.op.kind !== 'stop' && record.op.kind !== 'restart') throw new RefusedError('conflict');
  const evidence = await evidenceOf(deps, record);
  if (evidence.unit === undefined) throw new RefusedError('busy');
  if (nothingLeft(evidence)) return alreadyStopped(deps, kind, request, record);
  requireStoppable(record);
  return { watch: await send(deps, kind, request, record) };
}

/**
 * What the deadline settles for a stop whose game is still there: it is reported once, and nothing is killed.
 * @param deps - What stopping works with.
 * @param record - The record.
 * @param op - Its stop.
 */
async function overdue(deps: StopDeps, record: StateRecord, op: OperationRecord): Promise<void> {
  // A `stale` mark, from a retry that could not verify the run, stays.
  if (op.phase === 'timed-out' || record.lifecycle !== 'stopping' || !stopPastDeadline(record)) return;
  const change: NonNullable<Verdict['change']> = { ...marked(record, 'stopping', 'the stop timed out'), op: { ...op, phase: 'timed-out' } };
  await save(deps.store, record, change);
  const kind = op.kind === 'restart' ? 'restart' : 'stop';
  audit(deps, kind, { serverId: record.serverId, actor: op.actor }, { outcome: 'failure', timedOut: true });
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
 * @returns What is left to do; `done` also when the record has moved on to another operation.
 */
async function look(deps: StopDeps, serverId: string, attemptId: string): Promise<Looked> {
  const record = await deps.store.read(serverId);
  const op = record?.op;
  if (record === undefined || op?.attemptId !== attemptId) return 'done';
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
async function follow(deps: StopDeps, serverId: string, attemptId: string): Promise<void> {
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

/**
 * The state of a server as it is now, read under its lock.
 * @param deps - What stopping works with.
 * @param serverId - The server.
 * @returns The report.
 * @throws {RefusedError} `unknown-server`.
 */
async function reportNow(deps: StopDeps, serverId: string): Promise<ServerStateReport> {
  return deps.serverLock(serverId, async () => {
    const record = await deps.store.read(serverId);
    if (record === undefined) throw new RefusedError('unknown-server');
    return reportOf(record, await evidenceOf(deps, record));
  });
}

/**
 * `gracefulStop` and `restart`.
 * @param deps - What stopping works with.
 * @param kind - What was asked.
 * @param request - The request.
 * @returns The state of the server: `stopping` while the game has not ended.
 * @throws {RefusedError} As {@link begin}, and `refused` for `applyUpdate`, which the holder cannot do yet.
 */
async function stopOrRestart(deps: StopDeps, kind: Kind, request: StopBody): Promise<ServerStateReport> {
  if (request.applyUpdate === true) {
    audit(deps, kind, request, { outcome: 'denied' });
    throw new RefusedError('refused');
  }
  const { serverId } = request;
  const begun = await deps.serverLock(serverId, () => begin(deps, kind, request));
  if ('start' in begun) return launch(deps, request, begun.start);
  if ('watch' in begun) {
    const following = follow(deps, serverId, begun.watch).catch((error: unknown) => {
      deps.log.error({ serverId, err: error }, 'a stop could not be followed to its end');
    });
    const timer = new AbortController();
    const waited = sleep(deps.watchMs ?? WATCH_MS, undefined, { signal: timer.signal }).catch(() => undefined);
    await Promise.race([following, waited]);
    timer.abort();
  }
  return reportNow(deps, serverId);
}

/**
 * The handler of one of the two operations.
 * @param deps - What stopping works with.
 * @param operation - Which it is.
 * @param kind - The operation record it writes.
 * @returns The handler.
 */
function handler(deps: StopDeps, operation: OperationName, kind: Kind): Handler {
  // The router has checked the request against the operation's schema before a handler sees it.
  return (request) => {
    const body = request as unknown as StopBody;
    const { serverId, actor, applyUpdate } = body;
    const answered = { operation, serverId, requestId: actor.requestId, audited: applyUpdate === true };
    return answerWithin(deps, answered, stopOrRestart(deps, kind, body));
  };
}

/**
 * The handlers that stop and restart a server.
 * @param deps - What starting works with, and where the holders' sockets are.
 * @returns The handlers, for the local interface.
 */
export function stopHandlers(deps: StopDeps): Readonly<Partial<Record<OperationName, Handler>>> {
  return {
    gracefulStop: handler(deps, 'gracefulStop', 'stop'),
    restart: handler(deps, 'restart', 'restart'),
  };
}
