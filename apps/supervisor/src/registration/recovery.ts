import { randomUUID } from 'node:crypto';
import type { ActivityEvent } from '@gsm/contract';
import { StoreError } from '../store/definitions.ts';
import type { OwedChange, OwedLine, OwedStore } from '../store/owed.ts';
import { committed, confirm, retire, type ChangeLedgerDeps, type Ledger } from './ledger.ts';
import type { KeyedLock } from './lock.ts';

/** The health key of a ledger whose directory cannot be listed. */
const LISTING = 'owed';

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
  return change.repairs === true && (await deps.store.isWhole(serverId));
}

/**
 * Whether the line of a change is in the spool. Once seen there it stays written, which is noted in the
 * entry, as the API may later take the file away.
 * @param deps - What the ledger works with.
 * @param key - The change.
 * @param line - Its entry.
 * @param change - The change.
 * @returns True when it was written.
 */
function wasWritten(deps: ChangeLedgerDeps, key: string, line: OwedLine, change: OwedChange): boolean {
  if (change.written === true) return true;
  if (!deps.audit.confirm(line.event)) return false;
  deps.owed.put(key, { ...line, change: { ...change, written: true } });
  return true;
}

/**
 * Whether what an already written line says took effect is still there, though the state record does
 * not show it: a line about other files says nothing of the record, unless it was a repair.
 * @param deps - What the ledger works with.
 * @param serverId - The server.
 * @param change - The change.
 * @returns False when it was lost with the power before it was durable.
 */
async function survived(deps: ChangeLedgerDeps, serverId: string, change: OwedChange): Promise<boolean> {
  if (change.effect !== 'files') return false;
  return change.repairs !== true || (await deps.store.isWhole(serverId));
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
  const written = wasWritten(deps, key, line, change);
  const inState = committed(await deps.store.read(serverId), change, key);
  if (inState || change.repairs === true || change.secretsBefore !== undefined) await confirm(deps, serverId, change, key);
  if (!written) return inState ? event : unshown(deps, serverId, change, event);
  // One that did not survive is corrected.
  if (inState || (await survived(deps, serverId, change))) return undefined;
  return lost({ ...event, id: randomUUID(), occurredAt: new Date().toISOString(), outcome: 'failure' });
}

/**
 * @param event - A line.
 * @returns It, saying that its change did not survive.
 */
function lost(event: ActivityEvent): ActivityEvent {
  return { ...event, details: { ...event.details, lost: true } };
}

/**
 * The line of a change that is not written and that the state record does not show.
 * @param deps - What the ledger works with.
 * @param serverId - The server.
 * @param change - The change.
 * @param event - The line.
 * @returns The line, marked when the record showed the change once, or undefined when none is owed.
 */
async function unshown(deps: ChangeLedgerDeps, serverId: string, change: OwedChange, event: ActivityEvent): Promise<ActivityEvent | undefined> {
  if (change.effect === 'state') return lost(event);
  return (await tookEffect(deps, serverId, change)) ? event : undefined;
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
 * Counts every owed line, after a listing at startup failed, before the listing is no longer counted.
 * @param deps - What the ledger works with.
 */
function countAll(deps: Ledger): void {
  const { lines, unreadable } = deps.owed.list();
  for (const name of [...unreadable, ...lines.map(({ key }) => key)]) deps.audit.owing(name);
  deps.unlisted = false;
  deps.audit.paid(LISTING);
}

/**
 * Writes what a server is owed (`ChangeLedger.recover`).
 * @param deps - What the ledger works with.
 * @param serverId - The server.
 */
export async function recover(deps: Ledger, serverId: string): Promise<void> {
  for (const [key, owner] of deps.unretired) {
    if (owner === serverId) retire(deps, serverId, key);
  }
  if (deps.unlisted === true) countAll(deps);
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
 * {@link recover} for every server that is owed a line, each under its lock.
 * @param deps - What the ledger works with.
 * @param serverLock - The per-server lock.
 */
export async function recoverAll(deps: Ledger, serverLock: KeyedLock): Promise<void> {
  let found: ReturnType<OwedStore['list']>;
  try {
    found = deps.owed.list();
  } catch (error) {
    // The supervisor still starts. A change to any server is refused until the directory can be listed.
    deps.unlisted = true;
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
}
