import type { RunRecord, StateRecord } from '@gsm/contract/launch';
import type { Evidence } from './report.ts';
import { checkReady, readyInTime, TIMED_OUT, watchReadiness, type Ready, type ReadyDeps } from './ready.ts';
import { save } from './settle.ts';

/** Why a run differs from the one recorded, when the unit was restarted with no operation of the manager's. */
export const RESTARTED = 'the server was restarted while the supervisor was away';

/** What is seen of a live unit's game, and the command it must be running. */
export interface Seen {
  readonly holder: Evidence['holder'];
  readonly argv: readonly string[];
}

/**
 * Watches a start on for readiness, as the supervisor that made it would have. It takes the server's lock
 * for each look, so it is not awaited. What `systemctl start` answered is not known any more.
 * @param deps - What adopting works with.
 * @param record - The record, with its start.
 * @param argv - The registered command line.
 */
export function resume(deps: ReadyDeps, record: StateRecord, argv: readonly string[]): void {
  const { op, serverId, registrationId } = record;
  if (op?.startId === undefined || deps.watching?.has(op.startId) === true) return;
  const { startId } = op;
  deps.watching?.add(startId);
  const attempt = { serverId, registrationId, startId: op.startId, attemptId: op.attemptId, requestedAt: op.requestedAt, argv, resumed: true as const };
  watchReadiness(deps, attempt, 'unknown')
    .catch((error: unknown) => {
      deps.log.error({ serverId, err: error }, 'the readiness of a start cannot be watched');
    })
    .finally(() => deps.watching?.delete(startId));
}

/**
 * Whether the holder saw the game ready in time. A run with no deadline only has to have been seen ready.
 * @param run - The run.
 * @param holder - What the holder recorded.
 * @returns True when it did.
 */
export function wasReady(run: RunRecord, holder: Evidence['holder']): holder is Ready {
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
 * @param seen - The holder's record and the registered command.
 */
async function restore(deps: ReadyDeps, record: StateRecord, seen: Seen): Promise<void> {
  const { run, desired, op } = record;
  if (run === undefined) return;
  // What `stale` said no longer holds; the note of a restart does.
  const note = record.detail === RESTARTED ? { detail: RESTARTED } : {};
  if (op !== undefined) {
    const lifecycle = op.kind === 'start' ? ('starting' as const) : ('stopping' as const);
    await save(deps.store, record, { lifecycle, desired, run, op, ...note });
    if (op.kind === 'start') resume(deps, { ...record, lifecycle }, seen.argv);
    return;
  }
  await restoreIdle(deps, { ...record, run }, seen, note);
}

/**
 * {@link restore} for a run with no operation.
 * @param deps - What adopting works with.
 * @param record - The record, with its run.
 * @param seen - The holder's record and the registered command.
 * @param note - What to keep saying of a run that goes on.
 * @param note.detail - The note of a restart, where there is one.
 */
async function restoreIdle(deps: ReadyDeps, record: StateRecord & { run: RunRecord }, seen: Seen, note: { detail?: string }): Promise<void> {
  const { run, desired } = record;
  const { holder, argv } = seen;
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
 * @param seen - The holder's record and the registered command.
 */
export async function settle(deps: ReadyDeps, record: StateRecord, seen: Seen): Promise<void> {
  const { run, lifecycle, detail } = record;
  const { holder, argv } = seen;
  if (lifecycle === 'failed' && detail === TIMED_OUT && readyInTime(run?.readyBy, holder)) {
    const { change } = await checkReady(deps, record, holder, argv);
    if (change !== undefined) await save(deps.store, record, change);
    return;
  }
  if (lifecycle === 'stale' || lifecycle === 'unknown') await restore(deps, record, seen);
}
