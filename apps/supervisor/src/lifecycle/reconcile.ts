import { uptime } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import type { OperationRecord, StateRecord } from '@gsm/contract/launch';
import { readBootId } from '../identity/proc.ts';
import { RefusedError } from '../ipc/refusal.ts';
import { evidenceOf } from './evidence.ts';
import type { HolderRead } from './holder-record.ts';
import { SETTLED, UNSETTLED, type Found, type FollowUp, type Pass, type ReconcileDeps } from './pass.ts';
import { reconcileEnded } from './reconcile-ended.ts';
import { reconcileLive } from './reconcile-live.ts';
import { ENDED, startedSince } from './settle.ts';
import { keepStartLine } from './start-audit.ts';
import { nothingLeft } from './stop-audit.ts';

export type { ReconcileDeps } from './pass.ts';

/** How long until a record left unsettled is looked at again, at first and at most. */
const RETRY_MS = 5000;
const RETRY_MAX_MS = 60_000;

/**
 * Whether there is anything a supervisor that was away may have missed.
 * @param record - The record.
 * @returns False for a server recorded as over, with no operation and no run.
 */
function unsettled(record: StateRecord): boolean {
  const { op, run, lifecycle } = record;
  return op !== undefined || run !== undefined || (lifecycle !== 'stopped' && lifecycle !== 'failed');
}

/**
 * Whether what a record holds is from before this boot. The run, the holder's record and a start name their
 * boot; an operation with none is judged by when it was asked for.
 * @param deps - What reconciliation works with.
 * @param record - The record.
 * @param holder - The holder's record.
 * @returns Undefined when this boot's ID cannot be read and one was recorded.
 */
async function beforeThisBoot(deps: ReconcileDeps, record: StateRecord, holder: HolderRead): Promise<boolean | undefined> {
  const then = record.run?.bootId ?? (typeof holder === 'string' ? undefined : holder.bootId) ?? record.op?.bootId;
  if (then !== undefined) {
    const now = await readBootId(deps.roots?.proc).catch(() => undefined);
    return now === undefined ? undefined : now !== then;
  }
  const bootedAt = deps.bootedAt ?? Date.now() - uptime() * 1000;
  return record.op !== undefined && Date.parse(record.op.requestedAt) < bootedAt;
}

/**
 * Whether there is evidence that the unit of a start was launched. The holder's record is none: the game user,
 * which all games share, writes it.
 * @param found - The record and what is seen.
 * @param op - Its start.
 * @returns False when nothing shows that it was.
 */
function launched(found: Found, op: OperationRecord): boolean {
  const { record, evidence } = found;
  const live = evidence.unit !== undefined && !ENDED.has(evidence.unit.activeState);
  return record.run !== undefined || live || startedSince(evidence, op);
}

/**
 * Writes the audit line of a start the supervisor stopped before recording, before its operation can be
 * dropped or replaced. The line is the start's own, so one already written is not repeated.
 * @param deps - What reconciliation works with.
 * @param found - The record and what is seen.
 * @throws {Error} When the line cannot be written: the record must then stay as it is.
 */
function auditStart(deps: ReconcileDeps, found: Found): void {
  const { op } = found.record;
  if (op?.kind !== 'start' || !launched(found, op)) return;
  if (!keepStartLine(deps, found.record)) throw new Error('the line of a start cannot be written');
}

/**
 * Settles, adopts or resumes one server's record. The caller holds its lock.
 * @param deps - What reconciliation works with.
 * @param record - The record.
 * @returns What is left to do.
 */
async function reconcile(deps: ReconcileDeps, record: StateRecord): Promise<Pass> {
  if (!unsettled(record)) return SETTLED;
  // A start being watched is left to its watch until that ends.
  if (record.op?.kind === 'start' && deps.watching?.has(record.op.startId ?? '') === true) return UNSETTLED;
  const evidence = await evidenceOf(deps, record);
  if (evidence.unit === undefined) return UNSETTLED;
  const found: Found = { record, evidence, rebooted: await beforeThisBoot(deps, record, evidence.holder) };
  auditStart(deps, found);
  return nothingLeft(evidence) ? reconcileEnded(deps, found) : reconcileLive(deps, found);
}

/**
 * What names the operation and run a record is on. A request that acts on the server changes it, and the
 * record is then that request's to finish.
 * @param record - The record.
 * @returns The name.
 */
function subject(record: StateRecord | undefined): string {
  const { registrationId, op, run } = record ?? {};
  // A start's run is bound part of the way, under the start ID the operation already names.
  return [registrationId, op?.attemptId, run?.startId ?? op?.startId].join('/');
}

/** One look at a server, and what the record is on after it; absent while it has not been read. */
interface Looked extends Pass {
  readonly subject?: string | undefined;
}

/**
 * Looks at one server under its lock. One that fails is logged, left as it is and looked at again.
 * @param deps - What reconciliation works with.
 * @param serverId - The server.
 * @param expected - What the record was on after the last look, unless this is the first.
 * @returns What is left to do.
 */
async function pass(deps: ReconcileDeps, serverId: string, expected?: string): Promise<Looked> {
  return deps.serverLock(serverId, async () => {
    let before = expected;
    try {
      const record = await deps.store.read(serverId);
      before = subject(record);
      if (record === undefined || (expected !== undefined && before !== expected)) return { ...SETTLED, subject: before };
      const result = await reconcile(deps, record);
      return { ...result, subject: subject(await deps.store.read(serverId)) };
    } catch (error) {
      deps.log.error({ serverId, err: error }, 'the record of a server cannot be settled');
      // What the record is on after a look that failed part of the way.
      return { ...UNSETTLED, subject: await deps.store.read(serverId).then(subject, () => before) };
    }
  });
}

/**
 * Begins what a look left to do. It is not awaited: a watch lasts as long as the game takes to end.
 * @param deps - What reconciliation works with.
 * @param serverId - The server.
 * @param next - What to begin.
 */
function begin(deps: ReconcileDeps, serverId: string, next: FollowUp | undefined): void {
  next?.().catch((error: unknown) => {
    // A start systemd refused is on record and in the audit log already.
    const level = error instanceof RefusedError ? 'warn' : 'error';
    deps.log[level]({ serverId, err: error }, 'an interrupted operation cannot be carried on');
  });
}

/**
 * Looks at a server again, ever less often, until it is settled or a request has taken it over.
 * @param deps - What reconciliation works with.
 * @param serverId - The server.
 * @param first - The first look.
 */
async function lookAgain(deps: ReconcileDeps, serverId: string, first: Looked): Promise<void> {
  let looked = first;
  let wait = deps.retryMs ?? RETRY_MS;
  const stopping = (): boolean => deps.signal?.aborted === true;
  while (looked.again && !stopping()) {
    await sleep(wait, undefined, { ref: false, signal: deps.signal }).catch(() => undefined);
    if (stopping()) return;
    wait = Math.min(wait * 2, RETRY_MAX_MS);
    looked = await pass(deps, serverId, looked.subject);
    begin(deps, serverId, looked.next);
  }
}

/**
 * Settles every server's record at startup. Every lock is asked for before the first wait, so a request for
 * a server is served after its record is first looked at. What cannot be settled yet is looked at again, and
 * operations still under way are carried on, after this has returned.
 * @param deps - What reconciliation works with.
 * @param serverIds - The registered servers.
 */
export async function reconcileAll(deps: ReconcileDeps, serverIds: readonly string[]): Promise<void> {
  const withWatches = { ...deps, watching: deps.watching ?? new Set<string>() };
  await Promise.all(
    serverIds.map(async (serverId) => {
      const first = await pass(withWatches, serverId);
      begin(withWatches, serverId, first.next);
      void lookAgain(withWatches, serverId, first).catch((error: unknown) => {
        deps.log.error({ serverId, err: error }, 'the record of a server cannot be looked at again');
      });
    }),
  );
}
