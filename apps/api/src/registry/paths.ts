import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

/**
 * Whether anything (a symlink included) is at the path, without following links.
 * @param path - The path to look at.
 * @returns True when an entry exists.
 */
function exists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Canonicalises a path: it must be absolute with no `..` segment and no NUL byte, and the deepest
 * part that exists is resolved through symlinks, so a link cannot make two directories look
 * different (or one look inside another's tree) after the fact.
 * @param path - The path as supplied.
 * @returns The canonical absolute path, or `undefined` when it is not acceptable (including one through a symlink that does not resolve).
 */
export function canonicalPath(path: string): string | undefined {
  if (path.includes('\0') || !isAbsolute(path) || path.split(/[\\/]/).includes('..')) return undefined;
  const target = resolve(path);
  const missing: string[] = [];
  let existing = target;
  for (;;) {
    try {
      return join(realpathSync(existing), ...missing.reverse());
    } catch {
      if (exists(existing)) return undefined; // a dangling symlink (or unreadable entry) cannot be resolved
      const parent = dirname(existing);
      if (parent === existing) return target;
      missing.push(basename(existing));
      existing = parent;
    }
  }
}

/**
 * Whether two canonical paths are the same or one contains the other.
 * @param a - A canonical path.
 * @param b - Another canonical path.
 * @returns True when they overlap.
 */
export function pathsOverlap(a: string, b: string): boolean {
  const inside = (outer: string, inner: string): boolean => {
    const rel = relative(outer, inner);
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
  };
  return inside(a, b) || inside(b, a);
}

/**
 * For a stored path that no longer resolves because a symlink on the way dangles, the path it would
 * have once the link's target exists (one step), so an overlap through the link is still seen.
 * @param path - A canonical path as stored.
 * @returns The path through the first symlink found on the way, or `undefined` when there is none.
 */
export function danglingAlias(path: string): string | undefined {
  let ancestor = path;
  for (;;) {
    try {
      return join(resolve(dirname(ancestor), readlinkSync(ancestor)), relative(ancestor, path));
    } catch {
      // not a symlink (or absent): look one level up
    }
    const parent = dirname(ancestor);
    if (parent === ancestor) return undefined;
    ancestor = parent;
  }
}
