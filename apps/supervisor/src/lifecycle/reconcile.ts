import { uptime } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import type { OperationRecord, StateRecord } from '@gsm/contract/launch';
import { readBootId } from '../identity/proc.ts';
import { RefusedError } from '../ipc/refusal.ts';
import { evidenceOf } from './evidence.ts';
import type { Evidence } from './report.ts';
import type { HolderRead } from './holder-record.ts';
import { SETTLED, UNSETTLED, type Found, type FollowUp, type Pass, type ReconcileDeps } from './pass.ts';
import { reconcileEnded } from './reconcile-ended.ts';
import { reconcileLive, unsure } from './reconcile-live.ts';
import { ENDED, startedSince } from './settle.ts';
import { keepStartLine } from './start-audit.ts';
import { nothingLeft } from './stop-audit.ts';

export type { ReconcileDeps } from './pass.ts';

/** How often the servers are looked at, and how long at most until one left unsettled is looked at again. */
const MONITOR_MS = 2000;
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
 * Whether something in this supervisor is at work on a record's operation.
 * @param deps - What reconciliation works with.
 * @param record - The record.
 * @returns True for a start or stop being watched.
 */
function inHand(deps: ReconcileDeps, record: StateRecord): boolean {
  const { op } = record;
  if (op === undefined) return false;
  return deps.watching.has(op.kind === 'start' ? (op.startId ?? '') : op.attemptId);
}

/**
 * Whether a server is simply running: no operation, its unit not over, and nothing about it in doubt. It is
 * not verified again at every look.
 * @param record - The record.
 * @param evidence - What can be seen.
 * @returns True when there is nothing to do.
 */
function goingOn(record: StateRecord, evidence: Evidence): boolean {
  return record.op === undefined && !unsure(record) && evidence.unit !== undefined && !ENDED.has(evidence.unit.activeState);
}

/**
 * Settles, adopts or resumes one server's record. The caller holds its lock.
 * @param deps - What reconciliation works with.
 * @param record - The record.
 * @param adopting - Whether a live run is to be verified: at startup, and of one left unsettled.
 * @returns What is left to do.
 */
async function reconcile(deps: ReconcileDeps, record: StateRecord, adopting: boolean): Promise<Pass> {
  // What is being watched is left to its watch until that ends.
  if (!unsettled(record) || inHand(deps, record)) return SETTLED;
  const evidence = await evidenceOf(deps, record);
  if (evidence.unit === undefined) return UNSETTLED;
  if (!adopting && goingOn(record, evidence)) return SETTLED;
  const found: Found = { record, evidence, rebooted: await beforeThisBoot(deps, record, evidence.holder) };
  auditStart(deps, found);
  return nothingLeft(evidence) ? reconcileEnded(deps, found) : reconcileLive(deps, found);
}

/**
 * What names the state, operation and run a record is on. A change of it makes a server due again at once.
 * @param record - The record.
 * @returns The name.
 */
function subject(record: StateRecord | undefined): string {
  const { registrationId, lifecycle, op, run } = record ?? {};
  // A start's run is bound part of the way, under the start ID the operation already names.
  return [registrationId, lifecycle, op?.attemptId, run?.startId ?? op?.startId].join('/');
}

/** One look at a server, and what the record is on after it; absent while it has not been read. */
interface Looked extends Pass {
  readonly subject?: string | undefined;
}

/**
 * Looks at one server under its lock. One that fails is logged, left as it is and looked at again.
 * @param deps - What reconciliation works with.
 * @param serverId - The server.
 * @param adopting - See {@link reconcile}.
 * @returns What is left to do.
 */
async function pass(deps: ReconcileDeps, serverId: string, adopting: boolean): Promise<Looked> {
  return deps.serverLock(serverId, async () => {
    try {
      const record = await deps.store.read(serverId);
      if (record === undefined) return SETTLED;
      const result = await reconcile(deps, record, adopting);
      // A read that fails here must not lose what is left to do: a prepared start is marked as watched.
      return { ...result, subject: await deps.store.read(serverId).then(subject, () => undefined) };
    } catch (error) {
      deps.log.error({ serverId, err: error }, 'the record of a server cannot be settled');
      // What the record is on after a look that failed part of the way.
      return { ...UNSETTLED, subject: await deps.store.read(serverId).then(subject, () => undefined) };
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

/** When a server left unsettled is looked at again. */
interface Due {
  readonly at: number;
  readonly wait: number;
  readonly subject: string | undefined;
}

/** What the monitor keeps between its looks. */
interface Monitor {
  readonly deps: ReconcileDeps;
  readonly interval: number;
  /** The servers left unsettled, which are looked at ever less often. */
  readonly due: Map<string, Due>;
  /** The servers being looked at, so that a slow one holds up no other. */
  readonly busy: Set<string>;
}

/**
 * Looks at a server once and notes when it is next due.
 * @param monitor - What the monitor keeps.
 * @param serverId - The server.
 * @param adopting - See {@link reconcile}.
 */
async function lookAt(monitor: Monitor, serverId: string, adopting: boolean): Promise<void> {
  const { deps, due, interval } = monitor;
  const looked = await pass(deps, serverId, adopting);
  begin(deps, serverId, looked.next);
  if (!looked.again) {
    due.delete(serverId);
    return;
  }
  const before = due.get(serverId);
  const wait = before !== undefined && before.subject === looked.subject ? Math.min(before.wait * 2, RETRY_MAX_MS) : interval;
  due.set(serverId, { at: performance.now() + wait, wait, subject: looked.subject });
}

/**
 * The servers there is something to look at, those whose record cannot be read included.
 * @param deps - What reconciliation works with.
 * @returns Each with its record, where there is one.
 */
async function candidates(deps: ReconcileDeps): Promise<readonly (readonly [string, StateRecord | undefined])[]> {
  const { records, unreadable } = await deps.store.list();
  const found = records.filter(unsettled).map((record) => [record.serverId, record] as const);
  return [...found, ...unreadable.map((serverId) => [serverId, undefined] as const)];
}

/**
 * Looks at every server that is due.
 * @param monitor - What the monitor keeps.
 */
async function sweep(monitor: Monitor): Promise<void> {
  const { deps, due, busy } = monitor;
  for (const [serverId, record] of await candidates(deps)) {
    const waiting = due.get(serverId);
    const early = waiting !== undefined && performance.now() < waiting.at && (record === undefined || subject(record) === waiting.subject);
    if (early || busy.has(serverId)) continue;
    busy.add(serverId);
    void lookAt(monitor, serverId, waiting !== undefined)
      .catch((error: unknown) => {
        deps.log.error({ serverId, err: error }, 'the record of a server cannot be looked at again');
      })
      .finally(() => busy.delete(serverId));
  }
}

/**
 * Looks at the servers on a short interval for as long as the supervisor runs, which is how an exit nothing
 * was watching for is found (ADR 0002 section 9).
 * @param monitor - What the monitor keeps.
 */
async function watchServers(monitor: Monitor): Promise<void> {
  const { deps, interval } = monitor;
  const stopping = (): boolean => deps.signal?.aborted === true;
  while (!stopping()) {
    await sleep(interval, undefined, { ref: false, signal: deps.signal }).catch(() => undefined);
    if (stopping()) return;
    await sweep(monitor).catch((error: unknown) => {
      deps.log.error({ err: error }, 'the servers cannot be looked at');
    });
  }
}

/**
 * Settles every server's record at startup, and goes on watching them. Every lock is asked for before the
 * first wait, so a request for a server is served after its record is first looked at. What cannot be settled
 * yet is looked at again, and operations still under way are carried on, after this has returned.
 * @param deps - What reconciliation works with.
 * @param serverIds - The registered servers.
 */
export async function reconcileAll(deps: ReconcileDeps, serverIds: readonly string[]): Promise<void> {
  const monitor: Monitor = { deps, interval: deps.retryMs ?? MONITOR_MS, due: new Map(), busy: new Set(serverIds) };
  await Promise.all(
    serverIds.map(async (serverId) => {
      await lookAt(monitor, serverId, true);
      monitor.busy.delete(serverId);
    }),
  );
  void watchServers(monitor);
}
