import { lstatSync, realpathSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';
import type { Registration } from '@gsm/contract';
import type { StateRecord } from '@gsm/contract/launch';
import { canonicalDirectory, pathsOverlap } from '@gsm/contract/runtime';

/** The install, data and working directories of one server, each with the object its path named. */
export type DirectorySet = StateRecord['directories'];

type DirectoryIdentity = DirectorySet['install'];

/**
 * The directory a path names, without following a link in the last component.
 * @param path - The path.
 * @returns Its identity, or undefined when the path is not a directory that can be read.
 */
function identityAt(path: string): DirectoryIdentity | undefined {
  try {
    const stats = lstatSync(path, { bigint: true });
    return stats.isDirectory() ? { path, device: String(stats.dev), inode: String(stats.ino) } : undefined;
  } catch {
    return undefined;
  }
}

/** What Node puts in a string for a file name byte that is not UTF-8. */
const UNDECODABLE = '\uFFFD';

/**
 * The directory a path names when it is already canonical, so no component of it is a link.
 * @param path - The path.
 * @returns Its identity, or undefined when it is missing, not a directory or reached through a link.
 */
function identify(path: string): DirectoryIdentity | undefined {
  // With an undecodable name, a link can resolve to text equal to the path, so canonicality cannot be shown.
  return !path.includes(UNDECODABLE) && canonicalDirectory(path) === path ? identityAt(path) : undefined;
}

/**
 * Resolves a registration's three directories with the operating system. Each must be canonical, and the
 * install and data roots must lie below the permitted install root.
 * @param registration - A registration that passed `validateRegistration`.
 * @param installRoot - The permitted directory for installs.
 * @returns The directories, or undefined when one of them is refused.
 */
export function identifyDirectories(registration: Registration, installRoot: string): DirectorySet | undefined {
  const root = canonicalDirectory(installRoot);
  const { install: installPath, data: dataPath } = registration.directories;
  if (root === undefined) return undefined;
  const below = root.endsWith(sep) ? root : `${root}${sep}`;
  if (![installPath, dataPath].every((path) => path.startsWith(below))) return undefined;
  const install = identify(installPath);
  const data = identify(dataPath);
  // The definition's path is relative with no `..`, so a canonical result is inside the install root.
  const working = identify(resolve(installPath, registration.definition.workingDirectory));
  return install && data && working ? { install, data, working } : undefined;
}

/**
 * Whether two identities are the same file system object, whatever their paths.
 * @param a - An identity.
 * @param b - Another.
 * @returns True when device and inode match.
 */
function sameObject(a: DirectoryIdentity, b: DirectoryIdentity): boolean {
  return a.device === b.device && a.inode === b.inode;
}

/**
 * Whether two records name the same path and the same object.
 * @param a - A record.
 * @param b - Another.
 * @returns True when both match.
 */
export function sameDirectory(a: DirectorySet['working'], b: DirectorySet['working']): boolean {
  return a.path === b.path && sameObject(a, b);
}

/**
 * Whether two sets name the same paths and the same objects.
 * @param a - A set.
 * @param b - Another.
 * @returns True when all three match.
 */
export function sameDirectories(a: DirectorySet, b: DirectorySet): boolean {
  return (['install', 'data', 'working'] as const).every((name) => sameDirectory(a[name], b[name]));
}

/**
 * Where a registered path leads now.
 * @param path - A recorded path.
 * @returns The directory it resolves to, or undefined when it resolves to none.
 */
function resolvedNow(path: string): DirectoryIdentity | undefined {
  try {
    return identityAt(realpathSync.native(path));
  } catch {
    return undefined;
  }
}

/**
 * A directory and every directory it lies in, as objects.
 * @param path - A canonical path.
 * @returns Their identities.
 */
function lineage(path: string): DirectoryIdentity[] {
  const parent = dirname(path);
  const own = identityAt(path);
  return [...(own === undefined ? [] : [own]), ...(parent === path ? [] : lineage(parent))];
}

/**
 * Whether a path, or where it leads now, is the same as, inside or around a server's directory.
 * @param own - The server's directory.
 * @param path - Another registration's recorded path.
 * @returns True when they overlap.
 */
function pathClaims(own: DirectoryIdentity, path: string): boolean {
  if (pathsOverlap(own.path, path)) return true;
  const now = resolvedNow(path);
  return now !== undefined && (pathsOverlap(own.path, now.path) || sameObject(own, now));
}

/**
 * Whether another registration claims a server's install or data directory: by its recorded path or
 * where that path leads now, or because the server's directory is, or is inside, the one registered
 * there, wherever it has been moved. The working directory is inside the install root, so it needs no
 * check of its own.
 * @param mine - The server's directories.
 * @param others - The other registrations.
 * @returns True when one of them claims a directory.
 */
export function claimedByOther(mine: DirectorySet, others: readonly StateRecord[]): boolean {
  const theirs = others.flatMap(({ directories }) => [directories.install, directories.data]);
  return [mine.install, mine.data].some((own) => {
    const objects = lineage(own.path);
    return theirs.some((recorded) => pathClaims(own, recorded.path) || objects.some((object) => sameObject(object, recorded)));
  });
}

/**
 * Whether a registration's install or data directory is no longer at its recorded path. It may have been
 * moved anywhere, including inside a directory another server asks for, which no check of that
 * directory's own path or parents would show.
 * @param record - A registration.
 * @returns True when a directory is missing from its path or another object is there.
 */
export function hasMoved(record: StateRecord): boolean {
  const { install, data } = record.directories;
  return [install, data].some((recorded) => {
    const there = identityAt(recorded.path);
    return there === undefined || !sameObject(there, recorded);
  });
}
