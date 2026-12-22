import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';

/** Separators that delimit path components here: both on Windows, only `/` on POSIX (where `\` is a name character). */
const PARENT_SEPARATORS = sep === '\\' ? /[\\/]/ : '/';

/**
 * Canonicalises a directory with the operating system's own resolution, so symlinks, `.`/`..` after
 * a link and permissions are settled by the kernel rather than reconstructed from text. The path
 * must be absolute, free of `..` and NUL, and name an existing directory; anything the system cannot
 * resolve (a dangling link, a missing or unreadable entry, a file) is refused.
 * @param path - The path as supplied.
 * @returns The canonical absolute path, or `undefined` when it is not an existing, resolvable directory.
 */
export function canonicalDirectory(path: string): string | undefined {
  if (path.includes('\0') || !isAbsolute(path) || path.split(PARENT_SEPARATORS).includes('..')) return undefined;
  try {
    const resolved = realpathSync.native(path);
    return statSync(resolved).isDirectory() ? resolved : undefined;
  } catch {
    return undefined;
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
