import type { StateRecord } from '@gsm/contract/launch';
import { adopt } from './adopt.ts';
import { SETTLED, UNSETTLED, watched, type Found, type Pass, type ReconcileDeps } from './pass.ts';
import { TIMED_OUT } from './ready.ts';
import { resumeOperation } from './resume.ts';

/**
 * Whether a server with no stop or termination to resume is still to be looked at again: one not verified,
 * one that may have timed out wrongly, and a start nothing is watching.
 * @param deps - What reconciliation works with.
 * @param record - The record, as adopting left it.
 * @returns True until it is settled.
 */
function unsure(deps: ReconcileDeps, record: StateRecord): boolean {
  const { op, lifecycle, detail } = record;
  if (lifecycle === 'stale' || lifecycle === 'unknown' || (lifecycle === 'failed' && detail === TIMED_OUT)) return true;
  if (op === undefined) return false;
  return lifecycle !== 'starting' || deps.watching?.has(op.startId ?? '') !== true;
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
  if (record.op === undefined) return { again: found.evidence.unit?.activeState !== 'active' || unsure(deps, record) };
  if (record.op.kind === 'start') return { again: unsure(deps, record) };
  const resumed = await resumeOperation(deps, record, found.evidence);
  if (resumed === 'cleared') return SETTLED;
  return resumed === 'watch' ? watched(deps, record) : UNSETTLED;
}
