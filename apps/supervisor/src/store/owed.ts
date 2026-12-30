import { closeSync, constants, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { SERVER_ID_PATTERN, type ActivityEvent } from '@gsm/contract';

/** A registration change an audit line is owed for, until it is known whether it took effect. */
export interface OwedChange {
  readonly type: 'server.register' | 'server.remove';
  readonly registrationId: string;
  /** What the secrets file was before, when the change was to alter the secrets. */
  readonly secretsBefore?: string;
  /** The registration could not be started, and the same definition was saved again to repair it. */
  readonly repairs?: true;
  /** The same startable definition is saved again: an interrupted call changed nothing. */
  readonly unchanged?: true;
  /** Set once the change is known to have taken effect: whether the state record showed it, or only other files. */
  readonly effect?: 'state' | 'files';
  /** Set once the line is in the spool, while the change is not yet known to be durable. */
  readonly written?: true;
}

/** An audit line that is still owed. Without `change`, the event happened and only has to be written. */
export interface OwedLine {
  readonly serverId: string;
  readonly event: ActivityEvent;
  readonly change?: OwedChange;
}

/**
 * The audit lines the supervisor still owes, one file each at `owed/<server>.<key>.json` under the state
 * directory. It is synchronous, as the audit file itself is, so an audit write that fails can be kept by
 * whoever was writing it.
 */
export interface OwedStore {
  /** Writes or replaces an entry, durably. */
  put(key: string, line: OwedLine): void;
  /** Removes an entry, durably; one that is not there is removed already. */
  drop(serverId: string, key: string): void;
  /** Every entry, or one server's, and the files that cannot be read as one. */
  list(serverId?: string): { readonly lines: { readonly key: string; readonly line: OwedLine }[]; readonly unreadable: string[] };
}

const NAME = new RegExp(`^(${SERVER_ID_PATTERN.slice(1, -1)})\\.([0-9a-f-]{36})\\.json$`, 'u');

/**
 * Makes the entries of a directory durable.
 * @param dir - The directory.
 */
function syncDirectory(dir: string): void {
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Removes what a failed replacement left, as far as that can be done: its failure is the one to report.
 * @param temporary - The temporary file.
 */
function discard(temporary: string): void {
  try {
    rmSync(temporary, { force: true });
  } catch {
    // Left behind; listing passes over it.
  }
}

/**
 * Replaces a file so that a restart finds the old contents or the new ones whole.
 * @param path - The file.
 * @param text - The new contents.
 */
function replace(path: string, text: string): void {
  const temporary = `${path}.tmp`;
  try {
    const fd = openSync(temporary, 'w', 0o600);
    try {
      writeFileSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, path);
  } catch (error) {
    discard(temporary);
    throw error;
  }
  syncDirectory(dirname(path));
}

/**
 * Reads one entry.
 * @param path - The file.
 * @param serverId - The server the file is named for.
 * @returns The entry, or undefined when the file cannot be used.
 */
function parse(path: string, serverId: string): OwedLine | undefined {
  try {
    const line = JSON.parse(readFileSync(path, 'utf8')) as OwedLine;
    return line.serverId === serverId && typeof line.event.id === 'string' ? line : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The names in the directory.
 * @param dir - The directory, which may not exist yet.
 * @returns The names of the entries.
 */
function names(dir: string): string[] {
  try {
    return readdirSync(dir).filter((name) => name.endsWith('.json'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

/**
 * {@link OwedStore.put}.
 * @param dir - The directory of the entries.
 * @param stateDir - The state directory it is in.
 * @param key - The entry.
 * @param line - What is owed.
 */
function put(dir: string, stateDir: string, key: string, line: OwedLine): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  syncDirectory(stateDir);
  replace(join(dir, `${line.serverId}.${key}.json`), JSON.stringify(line));
}

/**
 * {@link OwedStore.drop}.
 * @param dir - The directory of the entries.
 * @param serverId - The server.
 * @param key - The entry.
 */
function drop(dir: string, serverId: string, key: string): void {
  rmSync(join(dir, `${serverId}.${key}.json`), { force: true });
  try {
    syncDirectory(dir);
  } catch (error) {
    // No directory: nothing was ever owed.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

/**
 * {@link OwedStore.list}.
 * @param dir - The directory of the entries.
 * @param serverId - One server's entries only.
 * @returns The entries, and the files that cannot be read as one.
 */
function list(dir: string, serverId?: string): ReturnType<OwedStore['list']> {
  const owned = names(dir).map((name) => ({ name, parts: NAME.exec(name) }));
  const wanted = owned.filter(({ parts }) => serverId === undefined || parts?.[1] === serverId);
  const read = wanted.map(({ name, parts }) => {
    const [, owner, key] = parts ?? [];
    return { name, key, line: owner === undefined ? undefined : parse(join(dir, name), owner) };
  });
  return {
    lines: read.flatMap(({ key, line }) => (key === undefined || line === undefined ? [] : [{ key, line }])),
    unreadable: read.filter(({ line }) => line === undefined).map(({ name }) => name),
  };
}

/**
 * Creates the store under the supervisor's state directory.
 * @param stateDir - The state directory, which must exist.
 * @returns The store.
 */
export function createOwedStore(stateDir: string): OwedStore {
  const dir = join(stateDir, 'owed');
  return {
    put: (key, line) => { put(dir, stateDir, key, line); },
    drop: (serverId, key) => { drop(dir, serverId, key); },
    list: (serverId) => list(dir, serverId),
  };
}
