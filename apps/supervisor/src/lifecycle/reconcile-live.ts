import type { StateRecord } from '@gsm/contract/launch';
import { adopt } from './adopt.ts';
import { SETTLED, UNSETTLED, watched, type Found, type Pass, type ReconcileDeps } from './pass.ts';
import { TIMED_OUT } from './ready.ts';
import { resumeOperation } from './resume.ts';

/**
 * Whether a server with no operation is still to be looked at again: one not verified, or one that may have
 * timed out wrongly.
 * @param record - The record, as adopting left it.
 * @returns True until it is settled.
 */
export function unsure(record: StateRecord): boolean {
  const { lifecycle, detail } = record;
  return lifecycle === 'stale' || lifecycle === 'unknown' || (lifecycle === 'failed' && detail === TIMED_OUT);
}

/**
 * Adopts a server whose unit is live or has processes left, and resumes its operation.
 * @param deps - What reconciliation works with.
 * @param found - The record and what is seen.
 * @returns What is left to do.
 */
export async function reconcileLive(deps: ReconcileDeps, found: Found): Promise<Pass> {
  await adopt(deps, { ...found, rebooted: found.rebooted === true });
  const record = await deps.store.read(found.record.serverId);
  if (record === undefined) return SETTLED;
  // A unit coming or going was not verified, so it is looked at again.
  if (record.op === undefined) return { again: found.evidence.unit?.activeState !== 'active' || unsure(record) };
  // A start is settled by its watch, and looked at again in case the watch ends without doing so.
  if (record.op.kind === 'start') return UNSETTLED;
  const resumed = await resumeOperation(deps, record, found.evidence);
  if (resumed === 'cleared') return SETTLED;
  return resumed === 'watch' ? watched(deps, record) : UNSETTLED;
}
