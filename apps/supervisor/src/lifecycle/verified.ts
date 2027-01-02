import { stat } from 'node:fs/promises';
import { spawnSpec, type RunRecord, type StateRecord } from '@gsm/contract/launch';
import { verifyRun } from '../identity/verify.ts';
import { RefusedError } from '../ipc/refusal.ts';
import { stopOverdue } from './report.ts';
import { marked, save } from './settle.ts';
import type { StartDeps } from './start.ts';

/** How long the holder has to acknowledge a stop: it waits at most a second for its write. */
export const STOP_MS = 5000;

/**
 * Verifies the recorded run immediately before it is signalled (ADR 0002 section 5). A mismatch, or a
 * holder that does not answer, marks the server `stale` and sends nothing.
 * @param deps - What stopping works with.
 * @param record - The record, read under the lock still held.
 * @returns The verified run.
 * @throws {RefusedError} `conflict` for a run that cannot be verified, `refused` for a definition the
 *   policy no longer allows.
 */
export async function requireVerified(deps: StartDeps, record: StateRecord): Promise<RunRecord> {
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
