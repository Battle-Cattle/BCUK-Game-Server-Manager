import { randomUUID } from 'node:crypto';
import { open } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Actor, OperationName, Registration, ServerStateReport } from '@gsm/contract';
import { RECORD_VERSION, spawnSpec, type OperationRecord, type Policy, type StateRecord } from '@gsm/contract/launch';
import type { Logger } from '@gsm/contract/runtime';
import { DirectoryError, verifyDirectoryIdentity } from '../directories/verify.ts';
import { readBootId } from '../identity/proc.ts';
import { unitName, type IdentitySources } from '../identity/verify.ts';
import type { AuditSink, StartRecord } from '../ipc/audit.ts';
import { RefusedError } from '../ipc/refusal.ts';
import type { Handler } from '../ipc/router.ts';
import { stored } from '../ipc/stored.ts';
import type { KeyedLock } from '../registration/lock.ts';
import type { DefinitionStore } from '../store/definitions.ts';
import type { SystemctlOutcome, UnitShow } from '../systemd/client.ts';
import { answerWithin } from './answer.ts';
import { evidenceOf, type EvidenceDeps } from './evidence.ts';
import { watchReadiness } from './ready.ts';
import { reportOf, type Evidence, stopPastDeadline } from './report.ts';
import { keepStartLine, mayEndStart, owedStartKey } from './start-audit.ts';
import { bind, ENDED, endedStart, LEFT_OVER, marked, over, save, hasExit, WAIT, type Attempt, type Verdict } from './settle.ts';
import { auditTimeout } from './stop-audit.ts';

/** How long a start is watched after systemd has answered, and how often. */
const WATCH_MS = 2000;
const POLL_MS = 100;

/** What starting works with. */
export interface StartDeps extends EvidenceDeps {
  readonly store: DefinitionStore;
  readonly policy: Policy;
  /** The permitted directory for installs. */
  readonly installRoot: string;
  readonly audit: AuditSink;
  readonly log: Logger;
  /** The per-server lock that every writer of a server's record takes. */
  readonly serverLock: KeyedLock;
  /** What a run is checked against before it counts as running. */
  readonly sources: IdentitySources;
  /** Aborted when the supervisor stops, which ends the watching of starts. */
  readonly signal?: AbortSignal;
  /** Only tests shorten these. */
  readonly pollReadyMs?: number;
  readonly readyGraceMs?: number;
  readonly watchMs?: number;
  readonly answerMs?: number;
}

/** A `start` request that passed its schema, or the start half of a restart. */
export interface StartBody {
  readonly serverId: string;
  readonly actor: Actor;
  readonly applyUpdate?: true;
}

/**
 * The audit line of a start.
 * @param request - The request.
 * @param outcome - How it went.
 * @returns The record.
 */
function auditOf(request: StartBody, outcome: StartRecord['outcome']): StartRecord {
  const { serverId, actor } = request;
  return { serverId, userId: actor.userId, role: actor.role, requestId: actor.requestId, applyUpdate: request.applyUpdate === true, outcome };
}

/**
 * The record of a server, read under its lock.
 * @param deps - What starting works with.
 * @param serverId - The server.
 * @returns The record.
 * @throws {RefusedError} `unknown-server`, or `conflict` for a record that cannot be used.
 */
async function recordOf(deps: StartDeps, serverId: string): Promise<StateRecord> {
  const record = await stored(deps.log, serverId, () => deps.store.read(serverId));
  if (record === undefined) throw new RefusedError('unknown-server');
  return record;
}

/**
 * Refuses a start of a server with processes left. They mark it `stale`, unless a stop, restart or forced
 * termination is on record: that is its watcher's to finish, and the mark would end the watch.
 * @param deps - What starting works with.
 * @param record - The record, read under the lock still held.
 * @param op - The operation still on record.
 * @throws {RefusedError} `conflict`, always.
 */
async function refuseLeftOver(deps: StartDeps, record: StateRecord, op: OperationRecord | undefined): Promise<never> {
  const watched = op?.kind === 'stop' || op?.kind === 'restart' || op?.kind === 'forceKill';
  if (!watched) await save(deps.store, record, marked(record, 'stale', LEFT_OVER));
  throw new RefusedError('conflict');
}

/**
 * Refuses a start while an operation is left that could still start or stop something. A forced termination
 * with nothing left is over, though it killed the holder before an exit could be recorded (ADR 0002 section 9).
 * @param deps - What starting works with.
 * @param record - The record, read under the lock still held.
 * @param evidence - What can be seen, with the unit ended.
 * @param replaces - See {@link requireIdleUnit}.
 * @throws {RefusedError} `conflict`.
 */
async function requireNoOperation(deps: StartDeps, record: StateRecord, evidence: Evidence, replaces?: string): Promise<void> {
  const op = record.op?.attemptId === replaces ? undefined : record.op;
  if (evidence.processes) await refuseLeftOver(deps, record, op);
  if (op === undefined || op.kind === 'forceKill') return;
  const stopping = op.kind === 'stop' || op.kind === 'restart';
  // A stop or restart within its deadline keeps the server, though its game has exited.
  if ((stopping && !stopPastDeadline(record)) || !hasExit(evidence.holder)) throw new RefusedError('conflict');
}

/**
 * Refuses a start unless nothing of the server runs and no operation is left that could still start
 * something (ADR 0002 section 8). It is decided on what can be seen now, not on the stored lifecycle. An
 * operation is over only when the unit has ended with nothing left and the holder recorded the exit.
 * @param deps - What starting works with.
 * @param record - The record, read under the lock still held.
 * @param replaces - The `attemptId` of a restart whose stop is over, which this start takes the place of.
 * @throws {RefusedError} `conflict`, as {@link requireNoOperation} too.
 */
async function requireIdleUnit(deps: StartDeps, record: StateRecord, replaces?: string): Promise<void> {
  const evidence = await evidenceOf(deps, record);
  if (evidence.unit === undefined || !ENDED.has(evidence.unit.activeState)) throw new RefusedError('conflict');
  // A stop past its deadline is about to be replaced, maybe before its watcher has looked.
  auditTimeout(deps, record, evidence);
  await requireNoOperation(deps, record, evidence, replaces);
}

/**
 * Whether a file is a native (ELF) executable. Anything else runs another command line than the one
 * registered: a `#!` script its interpreter, and a text file without one the shell.
 * @param path - The executable.
 * @returns False for anything else, and for a file that cannot be read.
 */
async function isNative(path: string): Promise<boolean> {
  try {
    const handle = await open(path, 'r');
    try {
      const { buffer, bytesRead } = await handle.read(Buffer.alloc(4), 0, 4, 0);
      return bytesRead === 4 && buffer.toString('latin1') === '\u007fELF';
    } finally {
      await handle.close();
    }
  } catch {
    return false;
  }
}

/**
 * The command line a registration runs, if it is one that can be managed.
 * @param deps - What starting works with.
 * @param registration - The registration, as loaded for this start.
 * @returns The command line.
 * @throws {RefusedError} `refused` for a runtime that is not a native executable, which the run could not be verified
 * against.
 */
export async function managedCommand(deps: StartDeps, registration: Registration): Promise<readonly string[]> {
  const result = spawnSpec(registration, deps.policy);
  if (!result.ok || !(await isNative(result.spec.executable))) throw new RefusedError('refused');
  return [result.spec.executable, ...result.spec.args];
}

/**
 * Checks the registered directories immediately before the unit is invoked.
 * @param deps - What starting works with.
 * @param record - The record.
 * @throws {RefusedError} `refused` for a directory that is no longer the registered one.
 */
export async function requireDirectories(deps: StartDeps, record: StateRecord): Promise<void> {
  try {
    await verifyDirectoryIdentity(deps, record);
  } catch (error) {
    if (error instanceof DirectoryError) throw new RefusedError('refused');
    throw error;
  }
}

/**
 * When a start is asked for, on the clock its unit's start is later compared with.
 * @param deps - What starting works with.
 * @returns The fields of the operation record. The boot is left out when it cannot be read.
 */
export async function askedAt(deps: StartDeps): Promise<Pick<OperationRecord, 'requestedMonotonicUs' | 'bootId'>> {
  const bootId = await readBootId(deps.roots?.proc).catch(() => undefined);
  return { requestedMonotonicUs: String(process.hrtime.bigint() / 1000n), ...(bootId === undefined ? {} : { bootId }) };
}

/**
 * Writes what a start must leave behind before its first side effect: the `op` record, then the start
 * request the holder reads. The directories are those of the registration, never read from the paths here.
 * @param deps - What starting works with.
 * @param record - The record.
 * @param op - The operation.
 */
async function writeIntent(deps: StartDeps, record: StateRecord, op: OperationRecord & { readonly startId: string }): Promise<void> {
  const { serverId, definitionHash, directories } = record;
  try {
    await save(deps.store, record, { lifecycle: 'starting', desired: 'running', op });
    await deps.store.writeStartRequest({ schemaVersion: RECORD_VERSION, serverId, startId: op.startId, definitionHash, directories, applyUpdate: false });
  } catch (error) {
    await abandon(deps, record, op.startId);
    throw error;
  }
}

/**
 * Ends an operation whose unit was never invoked. The `op` record may be in place although its write
 * failed, so it is read again. A failure here is logged: the first one is the caller's.
 * @param deps - What starting works with.
 * @param before - The record as it was.
 * @param startId - The start.
 */
async function abandon(deps: StartDeps, before: StateRecord, startId: string): Promise<void> {
  const { serverId } = before;
  try {
    const record = await deps.store.read(serverId);
    if (record?.op?.startId === startId) await save(deps.store, record, over('failed', before.desired, 'the start could not be written'));
  } catch (error) {
    deps.log.error({ serverId, err: error }, 'the operation of a start that was not made cannot be cleared');
  }
}

/**
 * Checks a start and writes its intent. The caller holds the server's lock.
 * @param deps - What starting works with.
 * @param request - The request.
 * @param restart - Given for the start half of a restart.
 * @param restart.replaces - The `attemptId` of the restart's stop, while that is on record.
 * @returns The attempt.
 * @throws {RefusedError} `unknown-server`, `conflict` while anything of the server may run, `busy` while the
 * audit line of the last start cannot be written, or `refused` for a definition, directory or runtime that
 * must not be started.
 */
export async function prepare(deps: StartDeps, request: StartBody, restart?: { readonly replaces: string | undefined }): Promise<Attempt> {
  const { serverId, actor } = request;
  const record = await recordOf(deps, serverId);
  await requireIdleUnit(deps, record, restart?.replaces);
  // An earlier start still on record launched; the new one must not take its line with it.
  if (!keepStartLine(deps, record)) throw new RefusedError('busy');
  const loaded = await deps.store.loadForStart(serverId);
  if (!loaded.ok) throw new RefusedError('refused');
  await requireDirectories(deps, record);
  const argv = await managedCommand(deps, loaded.registration);
  const startId = randomUUID();
  const attemptId = randomUUID();
  const now = Date.now();
  const requestedAt = new Date(now).toISOString();
  await writeIntent(deps, record, {
    kind: 'start',
    attemptId,
    startId,
    actor,
    requestedAt,
    deadline: new Date(now + loaded.registration.definition.readiness.timeoutMs).toISOString(),
    phase: 'requested',
    prevDesired: record.desired,
    applyUpdate: false,
    ...(await askedAt(deps)),
    ...(restart === undefined ? {} : { restartLineId: randomUUID() }),
  });
  return { serverId, registrationId: record.registrationId, startId, attemptId, requestedAt, argv };
}

/**
 * A start that `systemctl` answered with failure: nothing of it runs, so the operation is over.
 * @param record - The record.
 * @param unit - The ended unit.
 * @param processes - Something is left in the unit.
 * @returns The verdict.
 */
function refusedBySystemd(record: StateRecord, unit: UnitShow, processes: boolean): Verdict {
  const desired = record.op?.prevDesired ?? record.desired;
  if (processes || unit.result === 'resources') return { done: true, refused: true, change: over('stale', desired, LEFT_OVER) };
  return { done: true, change: over('failed', desired, 'systemd did not start the unit') };
}

/**
 * What a look at the unit settles.
 * @param record - The record, still on this attempt.
 * @param evidence - What can be seen.
 * @param attempt - The start.
 * @param outcome - What `systemctl start` answered.
 * @returns The verdict.
 */
function verdictOf(record: StateRecord, evidence: Evidence, attempt: Attempt, outcome: SystemctlOutcome): Verdict {
  const { unit, holder, processes } = evidence;
  if (unit === undefined) return WAIT;
  if (!ENDED.has(unit.activeState)) return bind(record, unit, holder, attempt.argv);
  return outcome === 'failed' ? refusedBySystemd(record, unit, processes) : endedStart(record, evidence, outcome);
}

/**
 * Looks at the unit once and stores what that settles, if the record is still on this attempt. The caller
 * holds the server's lock.
 * @param deps - What starting works with.
 * @param attempt - The start.
 * @param outcome - What `systemctl start` answered.
 * @returns The report, whether there is more to wait for, and whether the start is refused.
 */
async function look(deps: StartDeps, attempt: Attempt, outcome: SystemctlOutcome): Promise<{ report: ServerStateReport; done: boolean; refused: boolean }> {
  const record = await recordOf(deps, attempt.serverId);
  const evidence = await evidenceOf(deps, record);
  // A forced termination names the start whose run it ends, and is not this start's to settle.
  const current = record.registrationId === attempt.registrationId && record.op?.kind === 'start' && record.op.startId === attempt.startId;
  const found = current ? verdictOf(record, evidence, attempt, outcome) : { done: true };
  const ends = found.change !== undefined && evidence.unit !== undefined && ENDED.has(evidence.unit.activeState);
  const verdict = ends && !mayEndStart(deps, record, outcome) ? WAIT : found;
  const after = verdict.change === undefined ? record : (await save(deps.store, record, verdict.change), await recordOf(deps, attempt.serverId));
  return { report: reportOf(after, evidence), done: verdict.done, refused: verdict.refused === true };
}

/**
 * Watches a start until it is settled or the time is up, without holding the server's lock between looks.
 * @param deps - What starting works with.
 * @param attempt - The start.
 * @param outcome - What `systemctl start` answered.
 * @param until - When to stop looking.
 * @returns The state of the server.
 * @throws {RefusedError} `conflict` when systemd refused the start over left-over processes.
 */
async function watch(deps: StartDeps, attempt: Attempt, outcome: SystemctlOutcome, until: number): Promise<ServerStateReport> {
  for (;;) {
    const seen = await deps.serverLock(attempt.serverId, () => look(deps, attempt, outcome));
    if (seen.refused) throw new RefusedError('conflict');
    if (seen.done || Date.now() >= until) return seen.report;
    await sleep(POLL_MS);
  }
}

/**
 * `start`. The intent is written under the server's lock; the unit is started and watched without it, so
 * the operation record is what keeps a second start out, also across a restart of the supervisor.
 * @param deps - What starting works with.
 * @param request - The request.
 * @returns The state of the server: `starting` for a start under way, `failed` for one that is over.
 * @throws {RefusedError} As {@link prepare}, and `refused` for `applyUpdate`, which the holder cannot do yet.
 */
async function start(deps: StartDeps, request: StartBody): Promise<ServerStateReport> {
  if (request.applyUpdate === true) {
    deps.audit.started(auditOf(request, 'denied'));
    throw new RefusedError('refused');
  }
  return launch(deps, request, await deps.serverLock(request.serverId, () => prepare(deps, request)));
}

/**
 * Starts the unit of a prepared start and watches it, without the server's lock.
 * @param deps - What starting works with.
 * @param request - The request.
 * @param attempt - What {@link prepare} wrote.
 * @param handed - Told what `systemctl start` answered.
 * @returns The state of the server.
 * @throws {RefusedError} `conflict` when systemd refused the start over left-over processes.
 */
export async function launch(deps: StartDeps, request: StartBody, attempt: Attempt, handed?: (outcome: SystemctlOutcome) => void): Promise<ServerStateReport> {
  const outcome = await deps.systemctl.start(unitName(attempt.serverId));
  const named = { id: attempt.attemptId, requestedAt: attempt.requestedAt };
  const written = deps.audit.started({ ...auditOf(request, outcome === 'failed' ? 'failure' : 'success'), handoff: outcome, attempt: named });
  // A later request may have found it missing and left it owed.
  if (written) deps.audit.paid(owedStartKey(attempt.attemptId));
  handed?.(outcome);
  try {
    return await watch(deps, attempt, outcome, Date.now() + (deps.watchMs ?? WATCH_MS));
  } finally {
    // Also after a look that failed: the unit was started. Not awaited, as the answer is due now.
    watchReadiness(deps, attempt, outcome).catch((error: unknown) => {
      deps.log.error({ serverId: attempt.serverId, err: error }, 'the readiness of a start cannot be watched');
    });
  }
}

/**
 * The handler for starting a server.
 * @param deps - Store, systemctl client, the holders' records, policy, audit sink, logger and the per-server lock.
 * @returns The handler, for the local interface.
 */
export function startHandlers(deps: StartDeps): Readonly<Partial<Record<OperationName, Handler>>> {
  // The router has checked the request against the operation's schema before a handler sees it.
  return {
    start: (request) => {
      const body = request as unknown as StartBody;
      const { serverId, actor, applyUpdate } = body;
      const answered = { operation: 'start' as const, serverId, requestId: actor.requestId, audited: applyUpdate === true };
      return answerWithin(deps, answered, start(deps, body));
    },
  };
}
