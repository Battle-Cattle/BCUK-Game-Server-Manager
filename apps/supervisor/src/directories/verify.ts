import type { StateRecord } from '@gsm/contract/launch';
import type { Logger } from '@gsm/contract/runtime';
import type { AuditSink, DirectoryRefusalRecord } from '../ipc/audit.ts';
import type { DefinitionStore } from '../store/definitions.ts';
import { claimedByOther, hasMoved, identifyDirectories, sameDirectories } from './identity.ts';

/** A registered directory that must not be used. The message is fixed text. */
export class DirectoryError extends Error {
  readonly reason: DirectoryRefusalRecord['cause'];

  /**
   * @param reason - What is wrong.
   */
  constructor(reason: DirectoryRefusalRecord['cause']) {
    super(`a registered directory is ${reason}`);
    this.name = 'DirectoryError';
    this.reason = reason;
  }
}

/** What the use-time check works with. */
export interface VerifyDeps {
  readonly store: DefinitionStore;
  readonly installRoot: string;
  readonly audit: AuditSink;
  readonly log: Logger;
}

/**
 * Why a record's directories must not be used now, if they must not.
 * @param deps - What the check works with.
 * @param record - The server's state record.
 * @returns The reason, or undefined when they are still the registered ones.
 */
async function problemWith(deps: VerifyDeps, record: StateRecord): Promise<DirectoryRefusalRecord['cause'] | undefined> {
  const now = identifyDirectories(record.registration, deps.installRoot);
  if (now === undefined || !sameDirectories(now, record.directories)) return 'changed';
  const listed = await deps.store.list().catch((error: unknown) => {
    deps.log.error({ serverId: record.serverId, err: error }, 'the stored server records cannot be listed');
  });
  if (listed === undefined) return 'claimed';
  const { records, unreadable } = listed;
  // As at registration: what an unreadable record claimed, and where that is now, cannot be known.
  if (unreadable.some((id) => id !== record.serverId)) return 'claimed';
  const others = records.filter((other) => other.serverId !== record.serverId);
  // As at registration: a moved directory could now be inside one of these, so none of them can be shown to be unclaimed.
  return others.some((other) => hasMoved(other)) || claimedByOther(now, others) ? 'claimed' : undefined;
}

/**
 * Checks again, immediately before use, that a server's directories are the ones registered: the same
 * paths, the same objects, no link on the way, claimed by no other registration,
 * and no other registration unreadable (or the records unlistable) or with a directory missing from where it was recorded. It narrows but
 * cannot close the window up to the use: the holder opens each one without following a link and works
 * through that handle (`holder/directories.ts`).
 * @param deps - What the check works with.
 * @param record - The server's state record, read under its lock.
 * @returns The verified paths, and nothing else.
 * @throws {DirectoryError} When a directory is refused; the refusal is audited.
 */
export async function verifyDirectoryIdentity(deps: VerifyDeps, record: StateRecord): Promise<{ install: string; data: string; working: string }> {
  const reason = await problemWith(deps, record);
  if (reason !== undefined) {
    deps.audit.directoryRefused({ serverId: record.serverId, cause: reason });
    throw new DirectoryError(reason);
  }
  const { install, data, working } = record.directories;
  return { install: install.path, data: data.path, working: working.path };
}
