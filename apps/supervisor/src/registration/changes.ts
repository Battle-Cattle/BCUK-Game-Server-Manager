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

/** A change that is about to be made. */
interface PendingChange {
  /** Stored with a registration as it is committed, and the ID of its audit line. */
  readonly id: string;
  /** The change took effect: writes its line, or leaves it owed. */
  done(outcome: ChangeRecord['outcome']): Promise<void>;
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
   * @param changesSecrets - Whether it is to alter the stored secrets.
   * @returns The change, to be settled.
   * @throws {Error} When it cannot be recorded; nothing may then be changed.
   */
  begin(record: Omit<ChangeRecord, 'outcome'>, registrationId: string, changesSecrets: boolean): Promise<PendingChange>;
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
 * Removes an entry. A failure is logged, never thrown: the change stands, and the next recovery, which
 * finds the line written, removes it.
 * @param deps - What the ledger works with.
 * @param serverId - The server.
 * @param key - The entry.
 */
function settled(deps: ChangeLedgerDeps, serverId: string, key: string): void {
  deps.audit.paid(key);
  try {
    deps.owed.drop(serverId, key);
  } catch (error) {
    deps.log.error({ serverId, err: error }, 'a written audit line is still marked as owed');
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
  if (change.type === 'server.register') await deps.store.confirm(serverId, key);
  else if ((await deps.store.read(serverId)) === undefined) await deps.store.remove(serverId);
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
  const written = deps.audit.has(event);
  const inState = committed(await deps.store.read(serverId), change, key);
  if (inState) await confirm(deps, serverId, change, key);
  if (written) {
    // Reported, then lost with the power before it was durable.
    return inState ? undefined : { ...event, id: randomUUID(), occurredAt: new Date().toISOString(), outcome: 'failure', details: { ...event.details, lost: true } };
  }
  const secretsChanged = change.secretsBefore !== undefined && change.secretsBefore !== (await deps.secrets.version(serverId));
  return inState || secretsChanged ? event : undefined;
}

/**
 * Writes what one entry owes.
 * @param deps - What the ledger works with.
 * @param key - The entry's key.
 * @param line - The entry.
 */
async function pay(deps: ChangeLedgerDeps, key: string, line: OwedLine): Promise<void> {
  const { serverId, change } = line;
  const event = change === undefined ? line.event : await decide(deps, key, line, change);
  if (event === undefined) {
    settled(deps, serverId, key);
    return;
  }
  // Kept as decided before it is written, so that a stop here decides nothing again.
  if (change !== undefined) deps.owed.put(key, { serverId, event });
  if (deps.audit.has(event) || deps.audit.write(event)) settled(deps, serverId, key);
  else deps.audit.owing(key);
}

/**
 * {@link ChangeLedger.recover}.
 * @param deps - What the ledger works with.
 * @param serverId - The server.
 */
async function recover(deps: ChangeLedgerDeps, serverId: string): Promise<void> {
  const { lines, unreadable } = deps.owed.list(serverId);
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
 * Settles a change that took effect.
 * @param deps - What the ledger works with.
 * @param key - The change.
 * @param line - Its entry, with the outcome.
 * @param change - The change.
 */
async function finish(deps: ChangeLedgerDeps, key: string, line: OwedLine, change: OwedChange): Promise<void> {
  const { serverId, event } = line;
  if (!deps.audit.write(event)) {
    deps.audit.owing(key);
    try {
      deps.owed.put(key, { serverId, event });
    } catch (error) {
      deps.log.error({ serverId, err: error }, 'an owed audit line cannot be kept');
    }
    return;
  }
  if (event.outcome === 'failure') {
    try {
      await confirm(deps, serverId, change, key);
    } catch (error) {
      // The entry stays, so that a restart can say whether the change survived.
      deps.log.warn({ serverId, err: error }, 'a recorded change is not known to be durable');
      return;
    }
  }
  settled(deps, serverId, key);
}

/**
 * {@link ChangeLedger.begin}.
 * @param deps - What the ledger works with.
 * @param record - The change, without its outcome.
 * @param registrationId - The registration.
 * @param changesSecrets - Whether it is to alter the stored secrets.
 * @returns The change, to be settled.
 */
async function begin(deps: ChangeLedgerDeps, record: Omit<ChangeRecord, 'outcome'>, registrationId: string, changesSecrets: boolean): Promise<PendingChange> {
  const { serverId, type } = record;
  // The outcome a recovery reports: the call did not succeed.
  const event = changeEvent({ ...record, outcome: 'failure' });
  const key = event.id;
  const change = { type, registrationId, ...(changesSecrets ? { secretsBefore: await deps.secrets.version(serverId) } : {}) };
  deps.owed.put(key, { serverId, event, change });
  return {
    id: key,
    done: (outcome) => finish(deps, key, { serverId, event: { ...event, outcome } }, change),
    cancel: () => { settled(deps, serverId, key); },
  };
}

/**
 * Creates the ledger.
 * @param deps - What it works with.
 * @returns The ledger.
 */
export function createChangeLedger(deps: ChangeLedgerDeps): ChangeLedger {
  return {
    begin: (record, registrationId, changesSecrets) => begin(deps, record, registrationId, changesSecrets),
    recover: (serverId) => recover(deps, serverId),
    async recoverAll(serverLock) {
      const { lines, unreadable } = deps.owed.list();
      for (const name of unreadable) deps.audit.owing(name);
      for (const serverId of new Set(lines.map(({ line }) => line.serverId))) {
        await serverLock(serverId, () => recover(deps, serverId)).catch((error: unknown) => {
          deps.log.error({ serverId, err: error }, 'an owed audit line cannot be settled');
        });
      }
    },
  };
}
