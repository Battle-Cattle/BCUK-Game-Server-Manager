import type { StateRecord } from '@gsm/contract/launch';
import type { Logger } from '@gsm/contract/runtime';
import type { AuditSink } from '../ipc/audit.ts';
import type { DefinitionStore } from '../store/definitions.ts';
import type { OwedChange, OwedStore } from '../store/owed.ts';
import type { SecretStore } from '../store/secrets.ts';

/** What keeping the changes' audit lines works with. */
export interface ChangeLedgerDeps {
  readonly audit: AuditSink;
  readonly owed: OwedStore;
  readonly store: DefinitionStore;
  readonly secrets: SecretStore;
  readonly log: Logger;
}

/** {@link ChangeLedgerDeps}, with what the ledger itself remembers. */
export interface Ledger extends ChangeLedgerDeps {
  /** Entries that owe nothing but may not be gone from the disk, by key, with their server. */
  readonly unretired: Map<string, string>;
  /** Set while the owed lines could not all be listed, so that some may not be counted. */
  unlisted?: boolean;
}

/**
 * Removes an entry that owes nothing more.
 * @param deps - What the ledger works with.
 * @param serverId - The server.
 * @param key - The entry.
 * @throws {Error} When it cannot be removed. The server must then not be changed: what is left of the
 *   entry would be read against the new record.
 */
export function retire(deps: Ledger, serverId: string, key: string): void {
  // Remembered first: a removal whose flush fails leaves no file to find it by.
  deps.unretired.set(key, serverId);
  deps.owed.drop(serverId, key);
  deps.unretired.delete(key);
  deps.audit.paid(key);
  // The key of an entry that could not be read for a while.
  deps.audit.paid(`${serverId}.${key}.json`);
}

/**
 * Whether the stored record shows a change.
 * @param state - The server's record.
 * @param change - The change.
 * @param key - Its ID.
 * @returns True when it was committed.
 */
export function committed(state: StateRecord | undefined, change: OwedChange, key: string): boolean {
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
export async function confirm(deps: ChangeLedgerDeps, serverId: string, change: OwedChange, key: string): Promise<void> {
  if (change.secretsBefore !== undefined) await deps.secrets.confirm(serverId);
  if (change.type === 'server.register') {
    if (change.repairs === true) await deps.store.confirmLaunch(serverId);
    await deps.store.confirm(serverId, key);
  } else if ((await deps.store.read(serverId)) === undefined) await deps.store.remove(serverId);
}
