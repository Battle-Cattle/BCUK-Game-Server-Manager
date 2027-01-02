import { RECORD_VERSION, type OperationRecord, type StateRecord } from '@gsm/contract/launch';
import { RefusedError } from '../ipc/refusal.ts';
import { over, save, type Attempt } from './settle.ts';
import { askedAt, managedCommand, requireDirectories, type StartDeps } from './start.ts';
import { auditRestartLost } from './stop-audit.ts';

/** A start that never reached systemd. */
export type Pending = StateRecord & { readonly op: OperationRecord & { readonly startId: string } };

/**
 * Records a pending start that may no longer be made: both lines it owes, and then that it is over.
 * @param deps - What starting works with.
 * @param record - The record.
 */
async function refuse(deps: StartDeps, record: Pending): Promise<void> {
  const { serverId, op } = record;
  const { userId, role, requestId } = op.actor;
  const attempt = { id: op.attemptId, requestedAt: op.requestedAt };
  if (!deps.audit.started({ serverId, userId, role, requestId, applyUpdate: op.applyUpdate, outcome: 'failure', attempt, once: true, ...(op.automatic === undefined ? {} : { automatic: op.automatic }) })) {
    throw new Error('the line of a refused start cannot be written');
  }
  auditRestartLost(deps, record);
  await save(deps.store, record, over('failed', op.prevDesired, 'the server may no longer be started'));
}

/**
 * Applies the start checks of ADR 0002 section 8 to a start that was never made, and writes it again with a
 * deadline from now. The caller holds the server's lock, and has seen that nothing of the server runs.
 * @param deps - What starting works with.
 * @param record - The record, with its start.
 * @returns The start to launch, or undefined when it may no longer be made.
 * @throws {Error} When it cannot be told or written, so it is to be looked at again.
 */
export async function preparePending(deps: StartDeps, record: Pending): Promise<Attempt | undefined> {
  const { serverId, registrationId, op } = record;
  const { startId, attemptId, requestedAt } = op;
  try {
    const loaded = await deps.store.loadForStart(serverId);
    if (!loaded.ok) throw new RefusedError('refused');
    await requireDirectories(deps, record);
    const argv = await managedCommand(deps, loaded.registration);
    const deadline = new Date(Date.now() + loaded.registration.definition.readiness.timeoutMs).toISOString();
    const { definitionHash, directories } = record;
    // The request may not have been written before the supervisor stopped.
    await deps.store.writeStartRequest({ schemaVersion: RECORD_VERSION, serverId, startId, definitionHash, directories, applyUpdate: false });
    await save(deps.store, record, { lifecycle: 'starting', desired: 'running', op: { ...op, deadline, ...(await askedAt(deps)) } });
    deps.watching.add(startId);
    return { serverId, registrationId, startId, attemptId, requestedAt, argv };
  } catch (error) {
    if (!(error instanceof RefusedError)) throw error;
    await refuse(deps, record);
    return undefined;
  }
}
