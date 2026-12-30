import { changeEvent, type ChangeRecord } from '../ipc/audit.ts';
import type { OwedChange, OwedLine } from '../store/owed.ts';
import { committed, confirm, retire, type ChangeLedgerDeps, type Ledger } from './ledger.ts';
import type { KeyedLock } from './lock.ts';
import { recover, recoverAll } from './recovery.ts';

/** What, beside the state record, can show that a change took effect. */
interface Traces {
  /** The secrets file is to hold something else. */
  readonly secrets: boolean;
  /** A registration that cannot be started is to be saved again, unchanged. */
  readonly repairs: boolean;
  /** The same startable definition is saved again: nothing else is to change. */
  readonly unchanged?: boolean;
}

/** A change that is about to be made. */
interface PendingChange {
  /** Stored with a registration as it is committed, and the ID of its audit line. */
  readonly id: string;
  /**
   * The change took effect: writes its line, or leaves it owed. False when the outcome could be neither
   * written nor kept, so that a success must not be answered: a recovery would report a failure.
   * `applied` is false when neither definition file was written: only other files changed, and a planned
   * repair was not made.
   */
  done(outcome: ChangeRecord['outcome'], applied?: boolean): Promise<boolean>;
  /** The change did not take effect: nothing is owed. */
  cancel(): void;
}

/**
 * The audit line of each registration change, kept from before the change until it is written, so that
 * one is written however the supervisor stops in between. Calls for one server must not overlap: the
 * caller holds that server's lock.
 */
export interface ChangeLedger {
  /**
   * Records that a change is about to be made.
   * @param record - The change, without its outcome.
   * @param registrationId - The registration it stores or removes.
   * @param traces - What, beside the state record, can show that it took effect.
   * @returns The change, to be settled.
   * @throws {Error} When it cannot be recorded; nothing may then be changed.
   */
  begin(record: Omit<ChangeRecord, 'outcome'>, registrationId: string, traces: Traces): Promise<PendingChange>;
  /**
   * Writes what a server is owed, after a stop of the supervisor or a failed write. It must run before
   * the server's next change, which would hide whether the last one took effect.
   * @param serverId - The server.
   * @throws {Error} When it cannot be told whether a change took effect.
   */
  recover(serverId: string): Promise<void>;
  /**
   * {@link ChangeLedger.recover} for every server that is owed a line, each under its lock. A server that
   * cannot be recovered is logged and stays owed.
   * @param serverLock - The per-server lock.
   */
  recoverAll(serverLock: KeyedLock): Promise<void>;
}

/**
 * {@link retire} after a change. A failure is logged, never thrown: the change stands, and the next
 * recovery removes the entry before anything else is changed.
 * @param deps - What the ledger works with.
 * @param serverId - The server.
 * @param key - The entry.
 */
function settled(deps: Ledger, serverId: string, key: string): void {
  try {
    retire(deps, serverId, key);
  } catch (error) {
    deps.audit.owing(key);
    deps.log.error({ serverId, err: error }, 'a written audit line is still marked as owed');
  }
}

/**
 * Replaces an entry. A failure is logged: the entry as first written stays.
 * @param deps - What the ledger works with.
 * @param key - The entry.
 * @param line - What it is to hold.
 * @returns False when the entry is as it was.
 */
function rewrite(deps: ChangeLedgerDeps, key: string, line: OwedLine): boolean {
  try {
    deps.owed.put(key, line);
    return true;
  } catch (error) {
    deps.log.error({ serverId: line.serverId, err: error }, 'an owed audit line cannot be kept');
    return false;
  }
}

/**
 * Whether a change that has just been made is shown by the state record.
 * @param deps - What the ledger works with.
 * @param serverId - The server.
 * @param change - The change.
 * @param key - Its ID.
 * @returns `files` when only other files show it. A record that cannot be read is taken to show it, so
 *   that its loss would still be noticed.
 */
async function effectOf(deps: ChangeLedgerDeps, serverId: string, change: OwedChange, key: string): Promise<'state' | 'files'> {
  try {
    return committed(await deps.store.read(serverId), change, key) ? 'state' : 'files';
  } catch {
    return 'state';
  }
}

/**
 * Settles a change that took effect.
 * @param deps - What the ledger works with.
 * @param key - The change.
 * @param line - Its entry, with the outcome.
 * @param change - The change, with its effect when the caller already knows it.
 * @returns As {@link PendingChange.done}.
 */
async function finish(deps: Ledger, key: string, line: OwedLine, change: OwedChange): Promise<boolean> {
  const { serverId, event } = line;
  const failed = event.outcome === 'failure';
  const effect = failed ? (change.effect ?? (await effectOf(deps, serverId, change, key))) : 'state';
  const seen: OwedLine = { serverId, event, change: { ...change, effect } };
  // Kept before the line is written: a restart must know what the line was about. Without that no line is
  // written yet, and recovery decides from the entry as it was first kept.
  if (failed && !rewrite(deps, key, seen)) {
    deps.audit.owing(key);
    return false;
  }
  if (!deps.audit.write(event)) {
    deps.audit.owing(key);
    // A success is durable already, so only its line is left to deliver, which holds no change up.
    return failed || rewrite(deps, key, { serverId, event });
  }
  if (failed) {
    try {
      await confirm(deps, serverId, change, key);
    } catch (error) {
      // The entry stays, so that a restart can say whether the change survived.
      rewrite(deps, key, { ...seen, change: { ...change, ...seen.change, written: true } });
      deps.audit.owing(key);
      deps.log.warn({ serverId, err: error }, 'a recorded change is not known to be durable');
      return true;
    }
  }
  settled(deps, serverId, key);
  return true;
}

/**
 * A change whose planned repair was not made.
 * @param change - The change.
 * @returns It without the repair.
 */
function withoutRepair(change: OwedChange): OwedChange {
  const rest: OwedChange & { repairs?: true } = { ...change };
  delete rest.repairs;
  return rest;
}

/**
 * {@link ChangeLedger.begin}.
 * @param deps - What the ledger works with.
 * @param record - The change, without its outcome.
 * @param registrationId - The registration.
 * @param traces - What, beside the state record, can show that it took effect.
 * @returns The change, to be settled.
 */
async function begin(deps: Ledger, record: Omit<ChangeRecord, 'outcome'>, registrationId: string, traces: Traces): Promise<PendingChange> {
  const { serverId, type } = record;
  // The outcome a recovery reports: the call did not succeed.
  const event = changeEvent({ ...record, outcome: 'failure' });
  const key = event.id;
  const change: OwedChange = {
    type,
    registrationId,
    ...(traces.secrets ? { secretsBefore: await deps.secrets.version(serverId) } : {}),
    ...(traces.repairs ? { repairs: true as const } : {}),
    ...(traces.unchanged === true ? { unchanged: true as const } : {}),
  };
  deps.owed.put(key, { serverId, event, change });
  return {
    id: key,
    done: (outcome, applied) => {
      const line = { serverId, event: { ...event, outcome } };
      return finish(deps, key, line, applied === false ? { ...withoutRepair(change), effect: 'files' } : change);
    },
    cancel: () => { settled(deps, serverId, key); },
  };
}

/**
 * Creates the ledger.
 * @param given - What it works with.
 * @returns The ledger.
 */
export function createChangeLedger(given: ChangeLedgerDeps): ChangeLedger {
  const deps: Ledger = { ...given, unretired: new Map() };
  return {
    begin: (record, registrationId, traces) => begin(deps, record, registrationId, traces),
    recover: (serverId) => recover(deps, serverId),
    recoverAll: (serverLock) => recoverAll(deps, serverLock),
  };
}
