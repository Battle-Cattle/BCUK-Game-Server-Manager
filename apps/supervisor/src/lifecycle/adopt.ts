import { spawnSpec, type Policy, type RunRecord, type StateRecord } from '@gsm/contract/launch';
import { stat } from 'node:fs/promises';
import { verifyRun } from '../identity/verify.ts';
import type { UnitShow } from '../systemd/client.ts';
import { checkReady, readyInTime, TIMED_OUT, watchReadiness, type Ready, type ReadyDeps } from './ready.ts';
import { type Evidence, stopOverdue } from './report.ts';
import { bind, ENDED, LEFT_OVER, marked, save } from './settle.ts';

/** What adopting a run works with. */
export interface AdoptDeps extends ReadyDeps {
  readonly policy: Policy;
}

/** Why a run differs from the one recorded, when the unit was restarted with no operation of the manager's. */
const RESTARTED = 'the server was restarted while the supervisor was away';

/** A record whose unit is not over, and what is seen of it. */
interface Found {
  readonly record: StateRecord;
  readonly evidence: Evidence;
  /** What it records was before the host's last boot. */
  readonly rebooted: boolean;
}

/** A live unit and the command its game must be running. */
interface Live {
  readonly unit: UnitShow;
  readonly holder: Evidence['holder'];
  readonly argv: readonly string[];
}

/**
 * Marks a server `stale`, keeping its run and operation. One already stale keeps the reason it has.
 * @param deps - What adopting works with.
 * @param record - The record.
 * @param detail - Why.
 */
async function markStale(deps: AdoptDeps, record: StateRecord, detail: string): Promise<void> {
  if (record.lifecycle === 'stale') return;
  await save(deps.store, record, marked(record, 'stale', detail));
  deps.log.warn({ serverId: record.serverId, detail }, 'a running server cannot be adopted, so nothing is sent to it');
}

/**
 * The command line the registered definition gives now.
 * @param deps - What adopting works with.
 * @param record - The record.
 * @returns Undefined when the policy no longer allows it.
 */
function commandOf(deps: AdoptDeps, record: StateRecord): readonly string[] | undefined {
  const result = spawnSpec(record.registration, deps.policy);
  return result.ok ? [result.spec.executable, ...result.spec.args] : undefined;
}

/**
 * Watches a start on for readiness, as the supervisor that made it would have. It takes the server's lock
 * for each look, so it is not awaited. What `systemctl start` answered is not known any more.
 * @param deps - What adopting works with.
 * @param record - The record, with its start.
 * @param argv - The registered command line.
 */
function resume(deps: AdoptDeps, record: StateRecord, argv: readonly string[]): void {
  const { op, serverId, registrationId } = record;
  if (op?.startId === undefined) return;
  const attempt = { serverId, registrationId, startId: op.startId, attemptId: op.attemptId, requestedAt: op.requestedAt, argv };
  watchReadiness(deps, attempt, 'unknown').catch((error: unknown) => {
    deps.log.error({ serverId, err: error }, 'the readiness of a start cannot be watched');
  });
}

/**
 * Records the run of a start that timed out, or was marked `stale`, before its holder had said what it ran.
 * @param deps - What adopting works with.
 * @param record - The record, which has a start and no run.
 * @param live - The unit and the holder's record.
 * @returns The record with its run, or undefined when there is nothing more to do with it.
 */
async function bindStart(deps: AdoptDeps, record: StateRecord, live: Live): Promise<StateRecord | undefined> {
  const { change } = bind(record, live.unit, live.holder, live.argv);
  if (change === undefined) return undefined;
  if (change.lifecycle === 'stale') {
    await save(deps.store, record, change);
    return undefined;
  }
  const bound: StateRecord = { ...record, run: change.run };
  // A start that timed out is over. One marked `stale` is still under way, and keeps its operation.
  if (bound.lifecycle !== 'stale') delete bound.op;
  const { lifecycle, desired, detail = '', run, op } = bound;
  await save(deps.store, record, { lifecycle, desired, detail, run, ...(op === undefined ? {} : { op }) });
  return bound;
}

/**
 * The record with a run to check: its own, or the one a start had not yet recorded.
 * @param deps - What adopting works with.
 * @param record - The record.
 * @param live - The unit and the holder's record.
 * @returns Undefined when there is no run to check, and nothing more to do.
 */
async function withRun(deps: AdoptDeps, record: StateRecord, live: Live): Promise<StateRecord | undefined> {
  if (record.run !== undefined) return record;
  if (record.op === undefined) {
    await markStale(deps, record, 'the unit is running with no record of a start');
    return undefined;
  }
  const unbound = record.op.kind === 'start' && (record.lifecycle === 'failed' || record.lifecycle === 'stale');
  return unbound ? bindStart(deps, record, live) : undefined;
}

/**
 * The run the unit is on, where the holder's record shows that it was restarted with no operation of the
 * manager's while the supervisor was away. It is still to be verified.
 * @param record - The record, with its run.
 * @param live - The unit and the holder's record.
 * @returns The record with the new run and a note of it, or the record as it is.
 */
function restarted(record: StateRecord, live: Live): StateRecord {
  const { run, op } = record;
  const { unit, holder } = live;
  if (op !== undefined || run === undefined || typeof holder === 'string' || holder.game === undefined) return record;
  if (holder.runId !== unit.invocationId || holder.runId === run.runId) return record;
  const { pid, startTicks, executable } = holder.game;
  const next: RunRecord = { ...run, runId: unit.invocationId, holder: holder.holder, game: { pid, startTicks, executable } };
  // The deadline was the earlier run's.
  delete next.readyBy;
  return { ...record, run: next, detail: RESTARTED };
}

/**
 * Whether the holder saw the game ready in time. A run with no deadline only has to have been seen ready.
 * @param run - The run.
 * @param holder - What the holder recorded.
 * @returns True when it did.
 */
function wasReady(run: RunRecord, holder: Evidence['holder']): holder is Ready {
  if (run.readyBy !== undefined) return readyInTime(run.readyBy, holder);
  return typeof holder !== 'string' && holder.game !== undefined && holder.readyAt !== undefined;
}

/**
 * Lifts the `stale` mark, or `unknown`, from a server whose run is now verified. A stop, restart or forced
 * termination goes on as `stopping` with its operation as it was, and a start is watched on. With no operation,
 * a game not ready by its deadline is still a start that failed, one that was is checked as a watched start is,
 * and a holder's record that cannot be read leaves the server as it is.
 * @param deps - What adopting works with.
 * @param record - The record, its run just verified.
 * @param live - The unit and the holder's record.
 */
async function restore(deps: AdoptDeps, record: StateRecord, live: Live): Promise<void> {
  const { run, desired, op } = record;
  if (run === undefined) return;
  // What `stale` said no longer holds; the note of a restart does.
  const note = record.detail === RESTARTED ? { detail: RESTARTED } : {};
  if (op !== undefined) {
    const lifecycle = op.kind === 'start' ? ('starting' as const) : ('stopping' as const);
    await save(deps.store, record, { lifecycle, desired, run, op, ...note });
    if (op.kind === 'start') resume(deps, { ...record, lifecycle }, live.argv);
    return;
  }
  await restoreIdle(deps, { ...record, run }, live, note);
}

/**
 * {@link restore} for a run with no operation.
 * @param deps - What adopting works with.
 * @param record - The record, with its run.
 * @param live - The unit and the holder's record.
 * @param note - What to keep saying of a run that goes on.
 * @param note.detail - The note of a restart, where there is one.
 */
async function restoreIdle(deps: AdoptDeps, record: StateRecord & { run: RunRecord }, live: Live, note: { detail?: string }): Promise<void> {
  const { run, desired } = record;
  const { holder, argv } = live;
  // A record that cannot be read says nothing of whether the game was ready.
  if (typeof holder === 'string') return;
  if (!wasReady(run, holder)) {
    // A restarted run has no deadline, so nothing is lost by saying of it that it was restarted.
    await save(deps.store, record, { lifecycle: 'failed', desired, detail: note.detail ?? TIMED_OUT, run });
    return;
  }
  const { change } = await checkReady(deps, record, holder, argv);
  if (change === undefined) return;
  await save(deps.store, record, change.lifecycle === 'running' ? { ...change, desired, ...note } : change);
}

/**
 * Stores what a verified run settles. A start that timed out only because the holder could not say in time
 * that the game was ready is corrected. A `stale` mark is lifted.
 * @param deps - What adopting works with.
 * @param record - The record, its run just verified.
 * @param live - The unit and the holder's record.
 */
async function settle(deps: AdoptDeps, record: StateRecord, live: Live): Promise<void> {
  const { run, lifecycle, detail } = record;
  const { holder, argv } = live;
  if (lifecycle === 'failed' && detail === TIMED_OUT && readyInTime(run?.readyBy, holder)) {
    const { change } = await checkReady(deps, record, holder, argv);
    if (change !== undefined) await save(deps.store, record, change);
    return;
  }
  if (lifecycle === 'stale' || lifecycle === 'unknown') await restore(deps, record, live);
}

/**
 * Verifies the run of a live unit (ADR 0002 section 5) and adopts it, or marks the server `stale`. A stop,
 * restart or forced termination in flight keeps its operation as it is (#226).
 * @param deps - What adopting works with.
 * @param record - The record, with its run.
 * @param live - The unit and the holder's record.
 */
async function verify(deps: AdoptDeps, record: StateRecord, live: Live): Promise<void> {
  const current = restarted(record, live);
  // The game runs as the user that owns the holders' state.
  const gameUid = (await stat(deps.gameStateDir)).uid;
  const expected = { argv: live.argv, gameUid, supervisorUid: process.getuid?.() ?? 0, stopTimedOut: stopOverdue(record) };
  const found = await verifyRun(current, deps.sources, expected);
  if (!found.ok) {
    deps.log.warn({ serverId: record.serverId, reason: found.reason }, 'the run cannot be verified');
    await markStale(deps, record, 'the run could not be verified');
    return;
  }
  if (current !== record) {
    const { lifecycle, desired, detail = '' } = current;
    await save(deps.store, record, { lifecycle, desired, detail, run: found.run });
  }
  await settle(deps, current, live);
}

/**
 * Adopts the run of a unit that is live.
 * @param deps - What adopting works with.
 * @param record - The record.
 * @param live - The unit and the holder's record.
 */
async function adoptLive(deps: AdoptDeps, record: StateRecord, live: Live): Promise<void> {
  const { unit, holder } = live;
  // A unit that is coming or going is not one to verify, unless its stop missed the deadline.
  if (unit.activeState !== 'active' && !stopOverdue(record)) return;
  if (typeof holder !== 'string' && holder.exit !== undefined) {
    // The game is gone, but a unit systemd gave up on still has processes in it.
    if (unit.activeState === 'failed') await markStale(deps, record, LEFT_OVER);
    return;
  }
  if (typeof holder !== 'string' && holder.unrecordable === true) {
    await markStale(deps, record, 'the running game cannot be identified');
    return;
  }
  const bound = await withRun(deps, record, live);
  if (bound !== undefined) await verify(deps, bound, live);
}

/**
 * What a supervisor that was away makes of a server whose unit is live or has processes left (ADR 0002
 * section 9). Nothing is started and nothing is signalled. A unit that cannot be read leaves the record as it
 * is, and the server is reported as `unknown`. The caller holds the server's lock.
 * @param deps - What adopting works with.
 * @param found - The record and what is seen.
 */
export async function adopt(deps: AdoptDeps, found: Found): Promise<void> {
  const { record, evidence, rebooted } = found;
  const { unit, holder } = evidence;
  if (unit === undefined) return;
  const argv = commandOf(deps, record);
  if (argv === undefined || rebooted) {
    await markStale(deps, record, rebooted ? 'the unit is running with no record of a start in this boot' : 'the registered command is no longer allowed');
    return;
  }
  // The watcher binds the run, waits for a pre-start action and settles what ends.
  if (record.op?.kind === 'start' && record.lifecycle === 'starting') {
    resume(deps, record, argv);
    return;
  }
  // A run still being stopped past its deadline may be on a unit systemd gave up on (ADR 0002 section 16, G3).
  if (!ENDED.has(unit.activeState) || (unit.activeState === 'failed' && stopOverdue(record))) {
    await adoptLive(deps, record, { unit, holder, argv });
    return;
  }
  await markStale(deps, record, LEFT_OVER);
}
