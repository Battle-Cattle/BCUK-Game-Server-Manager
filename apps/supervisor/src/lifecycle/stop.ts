import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import type { ErrorCode, OperationName, ServerStateReport } from '@gsm/contract';
import { spawnSpec, type OperationRecord, type RunRecord, type StateRecord } from '@gsm/contract/launch';
import { verifyRun } from '../identity/verify.ts';
import { RefusedError } from '../ipc/refusal.ts';
import type { Handler } from '../ipc/router.ts';
import { stored } from '../ipc/stored.ts';
import { askHolder, type HolderAnswer } from '../holder/client.ts';
import { holderSocketPath } from '../holder/socket-path.ts';
import { answerWithin } from './answer.ts';
import { evidenceOf } from './evidence.ts';
import { reportOf, stopOverdue, stopPastDeadline, unreadableReport } from './report.ts';
import { marked, save, type Attempt, type Verdict } from './settle.ts';
import { prepare } from './start.ts';
import { audit, auditTimeout, nothingLeft, type Kind, type StopBody } from './stop-audit.ts';
import { follow, launchAgain, saveStopped, type StopDeps } from './stop-watch.ts';

/** How long a stop is watched before it is answered. */
const WATCH_MS = 2000;
/** How long the holder has to acknowledge a stop: it waits at most a second for its write. */
export const STOP_MS = 5000;
/** How often a record is tried again that cannot be put back. */
const RESTORE_MS = 5000;

/** What is answered when a stop the holder refused cannot be taken off the record. */
const UNRECORDED = 'the stop was refused, but that could not be recorded, so it may still be carried out';

/** A stop's operation record, which names the run it acts on. */
type StopOperation = OperationRecord & { readonly deadline: string };

/**
 * What the request settled under the lock: a stop to watch, a server with nothing left to stop, for a
 * restart of such a server the start to launch, or a refusal that could not be recorded.
 */
type Begun = { readonly watch: string } | { readonly start: Attempt } | { readonly over: true } | { readonly unrecorded: true };

/**
 * Verifies the recorded run immediately before it is signalled (ADR 0002 section 5). A mismatch, or a
 * holder that does not answer, marks the server `stale` and sends nothing.
 * @param deps - What stopping works with.
 * @param record - The record, read under the lock still held.
 * @returns The verified run.
 * @throws {RefusedError} `conflict` for a run that cannot be verified, `refused` for a definition the
 *   policy no longer allows.
 */
export async function requireVerified(deps: StopDeps, record: StateRecord): Promise<RunRecord> {
  const spec = spawnSpec(record.registration, deps.policy);
  if (!spec.ok) throw new RefusedError('refused');
  // The game runs as the user that owns the holders' state.
  const gameUid = (await stat(deps.gameStateDir)).uid;
  const found = await verifyRun(record, deps.sources, {
    argv: [spec.spec.executable, ...spec.spec.args],
    gameUid,
    supervisorUid: process.getuid?.() ?? 0,
    stopTimedOut: stopOverdue(record),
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
 * @returns The stop to watch, or that the holder refused it and the record still holds it.
 * @throws {RefusedError} As {@link requireVerified}, or when the holder refuses.
 */
async function send(deps: StopDeps, kind: Kind, request: StopBody, record: StateRecord): Promise<Begun> {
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
  try {
    await writeStop(deps, record, { lifecycle: 'stopping', desired: kind === 'restart' ? 'running' : 'stopped', run, op });
  } catch (error) {
    audit(deps, kind, request, { outcome: 'failure' });
    throw error;
  }
  const path = holderSocketPath(deps.consoleDir, serverId);
  const answer = await askHolder(path, 'stop', { startId: run.startId, attemptId: op.attemptId, actor }, STOP_MS);
  if (answer.kind === 'ok') {
    audit(deps, kind, request, { outcome: 'success', handoff: 'done' });
  } else if (answer.kind === 'no-answer') {
    audit(deps, kind, request, { outcome: 'success', handoff: 'unknown' });
  } else {
    // A stop left on the record may be delivered by a later supervisor, so the refusal is not final then.
    const back = await restore(deps, record, op.attemptId);
    audit(deps, kind, request, { outcome: 'failure', handoff: back ? 'failed' : 'unknown' });
    if (!back) return { unrecorded: true };
    throw new RefusedError(refusalOf(answer));
  }
  return { watch: op.attemptId };
}

/**
 * Writes the stop before it is sent. A write that fails may still be in place, which would leave a stop
 * nobody sent, so the record is put back.
 * @param deps - What stopping works with.
 * @param before - The record as it was.
 * @param change - The stop.
 * @throws {Error} The write's own failure.
 */
export async function writeStop(deps: StopDeps, before: StateRecord, change: NonNullable<Verdict['change']>): Promise<void> {
  try {
    await save(deps.store, before, change);
  } catch (error) {
    await restore(deps, before, change.op?.attemptId);
    throw error;
  }
}

/**
 * Puts a record's process state back as it was before a stop that was not sent.
 * @param deps - What stopping works with.
 * @param before - The record as it was.
 * @throws {Error} When it cannot be written.
 */
async function putBack(deps: StopDeps, before: StateRecord): Promise<void> {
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
 * Tries until the stop that was not sent is off the record, or another operation has taken its place: left
 * there, it would keep the server reserved with nothing watching it.
 * @param deps - What stopping works with.
 * @param before - The record as it was.
 * @param attemptId - The stop to take off.
 */
async function keepPuttingBack(deps: StopDeps, before: StateRecord, attemptId: string): Promise<void> {
  while (deps.signal?.aborted !== true) {
    await sleep(deps.pollStopMs ?? RESTORE_MS, undefined, { ref: false, signal: deps.signal }).catch(() => undefined);
    try {
      await deps.serverLock(before.serverId, async () => {
        if ((await deps.store.read(before.serverId))?.op?.attemptId === attemptId) await putBack(deps, before);
      });
      return;
    } catch (error) {
      deps.log.error({ serverId: before.serverId, err: error }, 'a stop that was not sent cannot be taken off the record');
    }
  }
}

/**
 * {@link putBack}, tried again later when it fails: the caller has its own failure to report.
 * @param deps - What stopping works with.
 * @param before - The record as it was.
 * @param attemptId - The stop to take off.
 * @returns True when it is off the record now.
 */
async function restore(deps: StopDeps, before: StateRecord, attemptId: string | undefined): Promise<boolean> {
  try {
    await putBack(deps, before);
    return true;
  } catch (error) {
    deps.log.error({ serverId: before.serverId, err: error }, 'a stop that was not sent cannot be taken off the record');
    if (attemptId !== undefined) void keepPuttingBack(deps, before, attemptId);
    return false;
  }
}

/**
 * Refuses a stop of a server that another operation holds, or that is not to be touched, whatever is left
 * of it: a `stale` server waits for reconciliation, and a stop within its deadline is not replaced. A start,
 * or a forced termination, is another operation's to finish: its unit may not even be running yet.
 * @param record - The record.
 * @throws {RefusedError} `conflict`.
 */
function requireFree(record: StateRecord): void {
  const { op, lifecycle } = record;
  const busy = op !== undefined && !stopPastDeadline(record);
  if (busy || lifecycle === 'stale' || (op !== undefined && op.kind !== 'stop' && op.kind !== 'restart')) throw new RefusedError('conflict');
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
  let start: Attempt | undefined;
  try {
    if (kind === 'stop') await saveStopped(deps, record);
    else start = await prepare(deps, request, { replaces: record.op?.attemptId });
  } catch (error) {
    audit(deps, kind, request, { outcome: 'failure' });
    throw error;
  }
  audit(deps, kind, request, { outcome: 'success' });
  return start === undefined ? { over: true } : { start };
}

/**
 * Checks a stop or restart and begins it. The caller holds the server's lock, from reading the state
 * through verifying the run to the holder's answer.
 * @param deps - What stopping works with.
 * @param kind - What was asked.
 * @param request - The request.
 * @returns What there is left to do.
 * @throws {RefusedError} `unknown-server`; `refused` for a server with no graceful stop; `busy` while its
 *   unit cannot be read; `conflict` as {@link requireFree}, {@link send}, and for something left with no recorded run.
 */
async function begin(deps: StopDeps, kind: Kind, request: StopBody): Promise<Begun> {
  const { serverId } = request;
  const record = await stored(deps.log, serverId, () => deps.store.read(serverId));
  if (record === undefined) throw new RefusedError('unknown-server');
  if (record.registration.definition.stop.kind === 'none') throw new RefusedError('refused');
  requireFree(record);
  const evidence = await evidenceOf(deps, record);
  if (evidence.unit === undefined) throw new RefusedError('busy');
  // A stop past its deadline is about to be replaced, maybe before its watcher has looked.
  auditTimeout(deps, record, evidence);
  if (nothingLeft(evidence)) return alreadyStopped(deps, kind, request, record);
  if (record.run === undefined) throw new RefusedError('conflict');
  return send(deps, kind, request, record);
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
  if ('start' in begun) return launchAgain(deps, request, begun.start);
  if ('unrecorded' in begun) return unreadableReport(serverId, UNRECORDED);
  if ('watch' in begun) {
    const following = follow(deps, serverId, begun.watch, kind === 'restart' ? request : undefined).catch((error: unknown) => {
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
