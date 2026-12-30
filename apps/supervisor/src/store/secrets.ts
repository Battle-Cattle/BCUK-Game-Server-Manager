import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { SERVER_ID_PATTERN } from '@gsm/contract';
import { Secret } from '@gsm/contract/runtime';
import { ensureDirectory, readStoredFile, removeFile, syncDirectory, writeFileAtomically } from './files.ts';

/** A server's secrets, keyed by the name its probe's `secretId` uses. */
export type Secrets = ReadonlyMap<string, Secret>;

/**
 * The secrets of registered servers, one file each at `secrets/<id>` under the state directory, readable
 * by the supervisor alone (ADR 0005 choice 1). Calls for one server must not overlap: the caller holds
 * that server's lock.
 */
export interface SecretStore {
  /**
   * @param serverId - The server.
   * @returns Its secrets; none when there is no file or it cannot be used, since the manager can send them again.
   * @throws {Error} When the file cannot be read for another reason.
   */
  read(serverId: string): Promise<Secrets>;
  /**
   * @param serverId - The server.
   * @returns Which file holds its secrets now: every write makes another. Nothing of its contents.
   */
  version(serverId: string): Promise<string>;
  /**
   * Makes an earlier write or removal durable, as its flush may have failed.
   * @param serverId - The server.
   */
  confirm(serverId: string): Promise<void>;
  /**
   * Replaces a server's secrets.
   * @param serverId - The server.
   * @param secrets - All of its secrets.
   * @param written - Called once the new file is in place, even if the call then fails.
   */
  write(serverId: string, secrets: Secrets, written?: () => void): Promise<void>;
  /**
   * @param serverId - The server.
   * @param removed - Called once a file that was there is gone, even if the call then fails.
   */
  remove(serverId: string, removed?: () => void): Promise<void>;
}

const SERVER_ID = new RegExp(SERVER_ID_PATTERN, 'u');

/**
 * The secrets in a file's text.
 * @param text - The file's contents.
 * @returns The secrets, or none when the text is not an object of strings.
 */
function parseSecrets(text: string): Secrets {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // The parser's message can quote the text, so it is dropped here.
    return new Map();
  }
  const entries = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? Object.entries(parsed) : [];
  if (!entries.every((entry): entry is [string, string] => typeof entry[1] === 'string')) return new Map();
  return new Map(entries.map(([name, value]) => [name, new Secret(value)]));
}

/**
 * Creates the secret store under the supervisor's state directory.
 * @param stateDir - The state directory, which must exist.
 * @returns The store.
 */
export function createSecretStore(stateDir: string): SecretStore {
  const dir = join(stateDir, 'secrets');
  const fileIn = (serverId: string): string => {
    if (!SERVER_ID.test(serverId)) throw new RangeError('not a server ID');
    return join(dir, serverId);
  };
  return {
    async read(serverId) {
      const file = await readStoredFile(fileIn(serverId));
      return file.kind === 'text' ? parseSecrets(file.text) : new Map();
    },
    async version(serverId) {
      try {
        const { ino, mtimeNs } = await stat(fileIn(serverId), { bigint: true });
        return `${String(ino)}:${String(mtimeNs)}`;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'absent';
        throw error;
      }
    },
    async confirm(serverId) {
      // The file itself is flushed before it takes its name, so only the name can be unsaved.
      fileIn(serverId);
      await ensureDirectory(dir, 0o700);
      await syncDirectory(dir);
    },
    async write(serverId, secrets, written) {
      const path = fileIn(serverId);
      await ensureDirectory(dir, 0o700);
      const plain = Object.fromEntries([...secrets].map(([name, secret]) => [name, secret.reveal()]));
      await writeFileAtomically(path, JSON.stringify(plain), 0o600, written);
    },
    async remove(serverId, removed) {
      const path = fileIn(serverId);
      await ensureDirectory(dir, 0o700);
      await removeFile(path, removed);
    },
  };
}
