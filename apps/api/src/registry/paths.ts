import { lstatSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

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
      missing.push(existing.slice(parent.length).replace(/^[\\/]+/, ''));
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
