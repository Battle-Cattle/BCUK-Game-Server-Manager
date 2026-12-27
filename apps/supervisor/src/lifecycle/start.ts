import { randomUUID } from 'node:crypto';
import { open } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Actor, OperationName, Registration, ServerState, ServerStateReport } from '@gsm/contract';
import { RECORD_VERSION, spawnSpec, type OperationRecord, type Policy, type RunRecord, type StateRecord } from '@gsm/contract/launch';
import type { Logger } from '@gsm/contract/runtime';
import { DirectoryError, verifyDirectoryIdentity } from '../directories/verify.ts';
import { unitName } from '../identity/verify.ts';
import type { AuditSink, StartRecord } from '../ipc/audit.ts';
import { RefusedError } from '../ipc/refusal.ts';
import { STATUS } from '../ipc/refusal.ts';
import type { Handler } from '../ipc/router.ts';
import { stored } from '../ipc/stored.ts';
import type { KeyedLock } from '../registration/lock.ts';
import type { DefinitionStore } from '../store/definitions.ts';
import type { SystemctlOutcome, UnitShow } from '../systemd/client.ts';
import { evidenceOf, type EvidenceDeps } from './evidence.ts';
import type { HolderRead } from './holder-record.ts';
import { reportOf, unreadableReport, type Evidence } from './report.ts';

/** How long a start is watched after systemd has answered, and how often. */
const WATCH_MS = 2000;
const POLL_MS = 100;
/** The latest a start is answered, from when it was asked for: before the API stops waiting. */
const ANSWER_MS = 7000;

/** A unit in one of these has ended. */
const ENDED: ReadonlySet<UnitShow['activeState']> = new Set<UnitShow['activeState']>(['inactive', 'failed']);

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
  /** Only tests shorten these. */
  readonly watchMs?: number;
  readonly answerMs?: number;
}

/** A `start` request that passed its schema. */
interface StartBody {
  readonly serverId: string;
  readonly actor: Actor;
  readonly applyUpdate?: true;
}

/** A start whose intent is written and whose unit is about to be started. */
interface Attempt {
  readonly serverId: string;
  readonly registrationId: string;
  readonly startId: string;
  /** The command line the holder must have run. */
  readonly argv: readonly string[];
}

/** What a look at a started unit changes, and whether there is more to wait for. */
interface Verdict {
  readonly change?: Parameters<DefinitionStore['setProcessState']>[2];
  readonly done: boolean;
  /** The start is refused: the unit holds processes of an earlier run. */
  readonly refused?: true;
}

const WAIT: Verdict = { done: false };
const LEFT_OVER = 'processes of the last run are still there';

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
 * Stores what is now known of a server's process.
 * @param deps - What starting works with.
 * @param record - The record the change was decided from, under the lock still held.
 * @param change - The new process state.
 */
async function save(deps: StartDeps, record: StateRecord, change: NonNullable<Verdict['change']>): Promise<void> {
  await deps.store.setProcessState(record.serverId, record.registrationId, change);
}

/**
 * A process state with another lifecycle, keeping the run and, unless it is over, the operation.
 * @param record - The record.
 * @param lifecycle - The new state.
 * @param detail - Why.
 * @returns The process state.
 */
function marked(record: StateRecord, lifecycle: ServerState, detail: string): NonNullable<Verdict['change']> {
  const { desired, run, op } = record;
  return { lifecycle, desired, detail, ...(run === undefined ? {} : { run }), ...(op === undefined ? {} : { op }) };
}

/**
 * A process state for a start that is over: no operation and no run.
 * @param lifecycle - The state it ends in.
 * @param desired - What is wanted of the server from now.
 * @param detail - Why.
 * @returns The process state.
 */
function over(lifecycle: ServerState, desired: StateRecord['desired'], detail: string): NonNullable<Verdict['change']> {
  return { lifecycle, desired, detail };
}

/**
 * Whether the holder has recorded how the game ended.
 * @param holder - The holder's record.
 * @returns True when it has.
 */
function hasExit(holder: HolderRead): boolean {
  return typeof holder !== 'string' && holder.exit !== undefined;
}

/**
 * Refuses a start unless nothing of the server runs and no operation is left that could still start
 * something (ADR 0002 section 8). It is decided on what can be seen now, not on the stored lifecycle. An
 * operation is over only when the unit has ended with nothing left and the holder recorded the exit.
 * @param deps - What starting works with.
 * @param record - The record, read under the lock still held.
 * @throws {RefusedError} `conflict`. Left-over processes mark the server `stale` first.
 */
async function requireIdleUnit(deps: StartDeps, record: StateRecord): Promise<void> {
  const { unit, holder, processes } = await evidenceOf(deps, record);
  if (unit === undefined || !ENDED.has(unit.activeState)) throw new RefusedError('conflict');
  if (processes) {
    await save(deps, record, marked(record, 'stale', LEFT_OVER));
    throw new RefusedError('conflict');
  }
  if (record.op !== undefined && !hasExit(holder)) throw new RefusedError('conflict');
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
 * @throws {RefusedError} `refused` for a runtime that is not a native executable, which the run could not be verified against.
 */
async function managedCommand(deps: StartDeps, registration: Registration): Promise<readonly string[]> {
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
async function requireDirectories(deps: StartDeps, record: StateRecord): Promise<void> {
  try {
    await verifyDirectoryIdentity(deps, record);
  } catch (error) {
    if (error instanceof DirectoryError) throw new RefusedError('refused');
    throw error;
  }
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
    await save(deps, record, { lifecycle: 'starting', desired: 'running', op });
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
    if (record?.op?.startId === startId) await save(deps, record, over('failed', before.desired, 'the start could not be written'));
  } catch (error) {
    deps.log.error({ serverId, err: error }, 'the operation of a start that was not made cannot be cleared');
  }
}

/**
 * Checks a start and writes its intent. The caller holds the server's lock.
 * @param deps - What starting works with.
 * @param request - The request.
 * @returns The attempt.
 * @throws {RefusedError} `unknown-server`, `conflict` while anything of the server may run, or `refused`
 * for a definition, directory or runtime that must not be started.
 */
async function prepare(deps: StartDeps, request: StartBody): Promise<Attempt> {
  const { serverId, actor } = request;
  const record = await recordOf(deps, serverId);
  await requireIdleUnit(deps, record);
  const loaded = await deps.store.loadForStart(serverId);
  if (!loaded.ok) throw new RefusedError('refused');
  await requireDirectories(deps, record);
  const argv = await managedCommand(deps, loaded.registration);
  const startId = randomUUID();
  const now = Date.now();
  await writeIntent(deps, record, {
    kind: 'start',
    attemptId: randomUUID(),
    startId,
    actor,
    requestedAt: new Date(now).toISOString(),
    deadline: new Date(now + loaded.registration.definition.readiness.timeoutMs).toISOString(),
    phase: 'requested',
    prevDesired: record.desired,
    applyUpdate: false,
  });
  return { serverId, registrationId: record.registrationId, startId, argv };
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
    startedAt: new Date().toISOString(),
    supervisorUid: process.getuid?.() ?? 0,
  };
  return { run, argv };
}

/**
 * Binds the run record to a live unit. A good start stays `starting`, with its operation, until it is
 * ready (#178). A game that runs another command line than the registered one is recorded, so that nothing
 * is started beside it, but is `stale`: it is not managed.
 * @param record - The record.
 * @param unit - The live unit.
 * @param holder - The holder's record.
 * @param argv - The registered command line.
 * @returns The verdict.
 */
function bind(record: StateRecord, unit: UnitShow, holder: HolderRead, argv: readonly string[]): Verdict {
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
 * A unit that systemd started, or may have, and that has ended.
 * @param record - The record.
 * @param evidence - What can be seen.
 * @param outcome - What `systemctl start` answered.
 * @returns The verdict: over only when the holder recorded the exit, or systemd said it started the unit
 * and the holder left no record. Anything else is left to reconciliation (#25).
 */
function endedStart(record: StateRecord, evidence: Evidence, outcome: SystemctlOutcome): Verdict {
  const { holder, processes } = evidence;
  if (processes) return WAIT;
  if (hasExit(holder)) return { done: true, change: over('failed', record.desired, 'the game has exited') };
  if (holder !== 'absent' || outcome !== 'done') return WAIT;
  return { done: true, change: over('failed', record.desired, 'the unit ended before the start was recorded') };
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
  const current = record.registrationId === attempt.registrationId && record.op?.startId === attempt.startId;
  const verdict = current ? verdictOf(record, evidence, attempt, outcome) : { done: true };
  const after = verdict.change === undefined ? record : (await save(deps, record, verdict.change), await recordOf(deps, attempt.serverId));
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
  const attempt = await deps.serverLock(request.serverId, () => prepare(deps, request));
  const outcome = await deps.systemctl.start(unitName(attempt.serverId));
  deps.audit.started({ ...auditOf(request, outcome === 'failed' ? 'failure' : 'success'), handoff: outcome });
  return watch(deps, attempt, outcome, Date.now() + (deps.watchMs ?? WATCH_MS));
}

/**
 * A start that failed after it was answered. The interface audits a refusal it answers with, so one
 * that comes too late for that is audited here.
 * @param deps - What starting works with.
 * @param request - The request.
 * @param error - What was thrown.
 */
function lateFailure(deps: StartDeps, request: StartBody, error: unknown): void {
  const { serverId, actor } = request;
  deps.log.warn({ serverId, err: error }, 'a start failed after it was answered');
  // `refused` for an update was already audited as a start.
  if (!(error instanceof RefusedError) || request.applyUpdate === true) return;
  deps.audit.refused({ code: error.code, status: STATUS[error.code], operation: 'start', serverId, requestId: actor.requestId });
}

/**
 * `start`, answered before the API stops waiting. Preparing and starting can each wait for `systemctl`,
 * so the answer may have to be `unknown`: the start goes on, and settles the record as it would have.
 * @param deps - What starting works with.
 * @param request - The request.
 * @returns As {@link start}, or `unknown` when it has not finished in time.
 */
async function startWithin(deps: StartDeps, request: StartBody): Promise<ServerStateReport> {
  const { serverId } = request;
  const timer = new AbortController();
  const work = start(deps, request);
  const late = sleep(deps.answerMs ?? ANSWER_MS, undefined, { signal: timer.signal }).then(() => {
    work.catch((error: unknown) => { lateFailure(deps, request, error); });
    return unreadableReport(serverId, 'the start had not finished in time');
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    timer.abort();
  }
}

/**
 * The handler for starting a server.
 * @param deps - Store, systemctl client, the holders' records, policy, audit sink, logger and the per-server lock.
 * @returns The handler, for the local interface.
 */
export function startHandlers(deps: StartDeps): Readonly<Partial<Record<OperationName, Handler>>> {
  // The router has checked the request against the operation's schema before a handler sees it.
  return { start: (request) => startWithin(deps, request as unknown as StartBody) };
}
