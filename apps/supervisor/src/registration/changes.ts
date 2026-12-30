import { randomUUID } from 'node:crypto';
import type { ActivityEvent } from '@gsm/contract';
import type { StateRecord } from '@gsm/contract/launch';
import type { Logger } from '@gsm/contract/runtime';
import { changeEvent, type AuditSink, type ChangeRecord } from '../ipc/audit.ts';
import { StoreError, type DefinitionStore } from '../store/definitions.ts';
import type { OwedChange, OwedLine, OwedStore } from '../store/owed.ts';
import type { SecretStore } from '../store/secrets.ts';
import type { KeyedLock } from './lock.ts';

/** What keeping the changes' audit lines works with. */
export interface ChangeLedgerDeps {
  readonly audit: AuditSink;
  readonly owed: OwedStore;
  readonly store: DefinitionStore;
  readonly secrets: SecretStore;
  readonly log: Logger;
}

/** {@link ChangeLedgerDeps}, with what the ledger itself remembers. */
interface Ledger extends ChangeLedgerDeps {
  /** Entries that owe nothing but may not be gone from the disk, by key, with their server. */
  readonly unretired: Map<string, string>;
}

/** The health key of a ledger whose directory cannot be listed. */
const LISTING = 'owed';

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
   */
  done(outcome: ChangeRecord['outcome']): Promise<boolean>;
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
 * Removes an entry that owes nothing more.
 * @param deps - What the ledger works with.
 * @param serverId - The server.
 * @param key - The entry.
 * @throws {Error} When it cannot be removed. The server must then not be changed: what is left of the
 *   entry would be read against the new record.
 */
function retire(deps: Ledger, serverId: string, key: string): void {
  // Remembered first: a removal whose flush fails leaves no file to find it by.
  deps.unretired.set(key, serverId);
  deps.owed.drop(serverId, key);
  deps.unretired.delete(key);
  deps.audit.paid(key);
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
 * Whether the stored record shows a change.
 * @param state - The server's record.
 * @param change - The change.
 * @param key - Its ID.
 * @returns True when it was committed.
 */
function committed(state: StateRecord | undefined, change: OwedChange, key: string): boolean {
  return change.type === 'server.register' ? state?.changeId === key : state?.registrationId !== change.registrationId;
}

/**
 * Makes a committed change durable, as it may only be visible: its directory sync may have failed, or
 * the supervisor stopped before it.
 * @param deps - What the ledger works with.
 * @param serverId - The server.
 * @param change - The change.
 * @param key - Its ID.
 */
async function confirm(deps: ChangeLedgerDeps, serverId: string, change: OwedChange, key: string): Promise<void> {
  if (change.type === 'server.register') {
    if (change.repairs === true) await deps.store.confirmLaunch(serverId);
    await deps.store.confirm(serverId, key);
  } else if ((await deps.store.read(serverId)) === undefined) await deps.store.remove(serverId);
}

/**
 * Whether a change that the state record does not show, and whose line is not written, took effect.
 * @param deps - What the ledger works with.
 * @param serverId - The server.
 * @param change - The change.
 * @returns True when it was seen to, or one of its traces is there.
 */
async function tookEffect(deps: ChangeLedgerDeps, serverId: string, change: OwedChange): Promise<boolean> {
  if (change.effect !== undefined) return true;
  if (change.secretsBefore !== undefined && change.secretsBefore !== (await deps.secrets.version(serverId))) return true;
  return change.repairs === true && (await deps.store.loadForStart(serverId)).ok;
}

/**
 * The line a change interrupted or left unconfirmed still owes, decided from what survived.
 * @param deps - What the ledger works with.
 * @param key - The change.
 * @param line - Its entry.
 * @param change - The change.
 * @returns The event to write, or undefined when none is owed.
 */
async function decide(deps: ChangeLedgerDeps, key: string, line: OwedLine, change: OwedChange): Promise<ActivityEvent | undefined> {
  const { serverId, event } = line;
  // Saving the same definition again changes nothing, unless its call was seen to.
  if (change.unchanged === true && change.effect === undefined) return undefined;
  const written = deps.audit.confirm(event);
  const inState = committed(await deps.store.read(serverId), change, key);
  if (inState || change.repairs === true) await confirm(deps, serverId, change, key);
  if (!written) return inState || (await tookEffect(deps, serverId, change)) ? event : undefined;
  // A line about other files says nothing of the state record. One about the record, then lost with the
  // power before it was durable, is corrected.
  if (inState || change.effect === 'files') return undefined;
  return { ...event, id: randomUUID(), occurredAt: new Date().toISOString(), outcome: 'failure', details: { ...event.details, lost: true } };
}

/**
 * Writes a line and retires its entry, or leaves it owed.
 * @param deps - What the ledger works with.
 * @param serverId - The server.
 * @param key - The entry's key.
 * @param event - The line.
 */
function deliver(deps: Ledger, serverId: string, key: string, event: ActivityEvent): void {
  if (deps.audit.confirm(event) || deps.audit.write(event)) retire(deps, serverId, key);
  else deps.audit.owing(key);
}

/**
 * Writes what one entry owes.
 * @param deps - What the ledger works with.
 * @param key - The entry's key.
 * @param line - The entry.
 */
async function pay(deps: Ledger, key: string, line: OwedLine): Promise<void> {
  const { serverId, change } = line;
  if (change === undefined) {
    // Its outcome is known and nothing reads it against the record, so it holds no change up.
    try {
      deliver(deps, serverId, key, line.event);
    } catch (error) {
      deps.audit.owing(key);
      deps.log.error({ serverId, err: error }, 'an owed audit line cannot be settled');
    }
    return;
  }
  const event = await decide(deps, key, line, change);
  if (event === undefined) {
    retire(deps, serverId, key);
    return;
  }
  // Kept as decided before it is written, so that a stop here decides nothing again.
  deps.owed.put(key, { serverId, event });
  deliver(deps, serverId, key, event);
}

/**
 * {@link ChangeLedger.recover}.
 * @param deps - What the ledger works with.
 * @param serverId - The server.
 */
async function recover(deps: Ledger, serverId: string): Promise<void> {
  for (const [key, owner] of deps.unretired) {
    if (owner === serverId) retire(deps, serverId, key);
  }
  const { lines, unreadable } = deps.owed.list(serverId);
  deps.audit.paid(LISTING);
  // Left as it is, like any stored file that cannot be used, and nothing is changed over it.
  if (unreadable.length > 0) {
    for (const name of unreadable) deps.audit.owing(name);
    throw new StoreError('corrupt');
  }
  for (const { key, line } of lines) {
    try {
      await pay(deps, key, line);
    } catch (error) {
      deps.audit.owing(key);
      throw error;
    }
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
 * @param change - The change.
 * @returns As {@link PendingChange.done}.
 */
async function finish(deps: Ledger, key: string, line: OwedLine, change: OwedChange): Promise<boolean> {
  const { serverId, event } = line;
  const failed = event.outcome === 'failure';
  const seen: OwedLine = { serverId, event, change: { ...change, effect: failed ? await effectOf(deps, serverId, change, key) : 'state' } };
  // Kept before the line is written: a restart must know what the line was about. Without that no line is
  // written yet, and recovery decides from the entry as it was first kept.
  if (failed && !rewrite(deps, key, seen)) {
    deps.audit.owing(key);
    return false;
  }
  if (!deps.audit.write(event)) {
    deps.audit.owing(key);
    return failed || rewrite(deps, key, seen);
  }
  if (failed) {
    try {
      await confirm(deps, serverId, change, key);
    } catch (error) {
      // The entry stays, so that a restart can say whether the change survived.
      deps.audit.owing(key);
      deps.log.warn({ serverId, err: error }, 'a recorded change is not known to be durable');
      return true;
    }
  }
  settled(deps, serverId, key);
  return true;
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
    done: (outcome) => finish(deps, key, { serverId, event: { ...event, outcome } }, change),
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
    async recoverAll(serverLock) {
      let found: ReturnType<OwedStore['list']>;
      try {
        found = deps.owed.list();
      } catch (error) {
        // The supervisor still starts. A change to any server is refused until the directory can be listed.
        deps.audit.owing(LISTING);
        deps.log.error({ err: error }, 'the owed audit lines cannot be listed');
        return;
      }
      const { lines, unreadable } = found;
      // All before the first wait, so that `health` never says less than is owed.
      for (const name of [...unreadable, ...lines.map(({ key }) => key)]) deps.audit.owing(name);
      for (const serverId of new Set(lines.map(({ line }) => line.serverId))) {
        await serverLock(serverId, () => recover(deps, serverId)).catch((error: unknown) => {
          deps.log.error({ serverId, err: error }, 'an owed audit line cannot be settled');
        });
      }
    },
  };
}
