import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, link, mkdir, open, readdir, rename, rmdir, stat, unlink, type FileHandle } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

/** The largest stored file that is read: far above what a request body of 64 KiB can produce. */
export const MAX_FILE_BYTES = 1024 * 1024;

/** The set-group-ID mode bit, which `node:fs` has no constant for. */
const SET_GROUP_ID = 0o2000;

/** A file that is absent, one that cannot be a record, or its text. */
export type ReadResult = { readonly kind: 'absent' } | { readonly kind: 'unusable' } | { readonly kind: 'text'; readonly text: string };

/**
 * The system error code of a failure.
 * @param error - What was thrown.
 * @returns The code, if it has one.
 */
function codeOf(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}

/**
 * Makes the entries of a directory durable, so a rename or removal survives a power cut.
 * @param dir - The directory.
 */
export async function syncDirectory(dir: string): Promise<void> {
  const handle = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * Creates a directory with exactly the mode asked for, whatever the umask is. It is prepared under
 * another name and renamed into place, so an interruption never leaves it with the wrong mode.
 * @param dir - The directory, which did not exist.
 * @param mode - Its mode.
 */
async function createDirectory(dir: string, mode: number): Promise<void> {
  const temporary = `${dir}.${randomUUID()}.tmp`;
  await mkdir(temporary, { mode });
  try {
    // A set-group-ID bit inherited from the parent is kept.
    await chmod(temporary, mode | ((await stat(temporary)).mode & SET_GROUP_ID));
    await rename(temporary, dir);
  } catch (error) {
    await rmdir(temporary).catch(() => undefined);
    // Another call created it first and has already put a file in it.
    if (codeOf(error) !== 'ENOTEMPTY' && codeOf(error) !== 'EEXIST') throw error;
  }
}

/**
 * Creates a directory under an existing one if it is missing. An existing one keeps its owner and mode,
 * which the installation sets.
 * @param dir - The directory.
 * @param mode - The mode of a new one.
 */
export async function ensureDirectory(dir: string, mode: number): Promise<void> {
  try {
    await stat(dir);
  } catch (error) {
    if (codeOf(error) !== 'ENOENT') throw error;
    await createDirectory(dir, mode);
  }
  // Synced even when it existed: an earlier run may have stopped between the two steps.
  await syncDirectory(dirname(dir));
}

/**
 * Removes the temporary files an interrupted write of this file left behind (a kill or a power cut).
 * The caller is the only writer of the file.
 * @param path - The file.
 */
async function removeLeftovers(path: string): Promise<void> {
  const dir = dirname(path);
  const prefix = `${basename(path)}.`;
  const left = (await readdir(dir)).filter((name) => name.startsWith(prefix) && name.endsWith('.tmp'));
  await Promise.all(left.map((name) => unlink(join(dir, name))));
}

/**
 * Writes and syncs a temporary file beside the target, has it put in place, and syncs the directory.
 * @param path - The file.
 * @param text - The new contents.
 * @param mode - The file's mode, whatever the process's umask is.
 * @param publish - Puts the temporary file in place as the target.
 */
async function publishFile(path: string, text: string, mode: number, publish: (temporary: string) => Promise<void>): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  const handle = await open(temporary, 'wx', mode);
  try {
    try {
      await handle.writeFile(text);
      await handle.chmod(mode);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await publish(temporary);
  } catch (error) {
    // Best effort: a leftover temporary file is never read, and the first failure is the one to report.
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
  await syncDirectory(dirname(path));
}

/**
 * Replaces a file so that a reader, or a restart after a power cut, finds the old contents or the new
 * ones whole: a temporary file is written and synced, renamed over the target, and the directory synced.
 * @param path - The file.
 * @param text - The new contents.
 * @param mode - The file's mode, whatever the process's umask is.
 * @param renamed - Called once the new contents are in place, before the directory sync that can still fail.
 */
export async function writeFileAtomically(path: string, text: string, mode: number, renamed?: () => void): Promise<void> {
  // Only here: the caller of a replacement is the file's one writer, which a caller of a create may not be.
  await removeLeftovers(path);
  await publishFile(path, text, mode, async (temporary) => {
    await rename(temporary, path);
    renamed?.();
  });
}

/**
 * Creates a file that must not exist yet, whole or not at all: the temporary file is linked to the
 * target's name, which fails rather than replace what is there. Another writer may be at work on the
 * path, so no temporary file but this call's own is touched.
 * @param path - The file.
 * @param text - Its contents.
 * @param mode - The file's mode, whatever the process's umask is.
 * @throws {Error} With code `EEXIST` when there is already something at the path.
 */
export async function createFileAtomically(path: string, text: string, mode: number): Promise<void> {
  await publishFile(path, text, mode, async (temporary) => {
    await link(temporary, path);
    // The file is in place; a temporary name that stays behind is never read.
    await unlink(temporary).catch(() => undefined);
  });
}

/**
 * Removes a file, if it is there, and makes the removal durable.
 * @param path - The file.
 * @param removed - Called once a file that was there is gone, before the directory sync that can still fail.
 */
export async function removeFile(path: string, removed?: () => void): Promise<void> {
  await removeLeftovers(path);
  try {
    await unlink(path);
    removed?.();
  } catch (error) {
    if (codeOf(error) !== 'ENOENT') throw error;
  }
  // Synced even when it was already gone: an earlier removal may not have been made durable.
  await syncDirectory(dirname(path));
}

/**
 * Reads at most one byte over the limit from an open file.
 * @param handle - The open file.
 * @returns The bytes read.
 */
async function readBounded(handle: FileHandle): Promise<Buffer> {
  const buffer = Buffer.alloc(MAX_FILE_BYTES + 1);
  let length = 0;
  let read = 1;
  while (read > 0 && length < buffer.length) {
    ({ bytesRead: read } = await handle.read(buffer, length, buffer.length - length, null));
    length += read;
  }
  return buffer.subarray(0, length);
}

/**
 * Reads a stored file through one handle. A symbolic link is not followed and a FIFO does not block.
 * @param path - The file.
 * @returns Its text, that it is absent, or that it cannot be a record (a link, not a regular file, or too large).
 * @throws {Error} When the file cannot be read for another reason.
 */
export async function readStoredFile(path: string): Promise<ReadResult> {
  let handle: FileHandle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (codeOf(error) === 'ENOENT') return { kind: 'absent' };
    // A symbolic link, or a socket.
    if (codeOf(error) === 'ELOOP' || codeOf(error) === 'ENXIO') return { kind: 'unusable' };
    throw error;
  }
  try {
    if (!(await handle.stat()).isFile()) return { kind: 'unusable' };
    const bytes = await readBounded(handle);
    return bytes.length > MAX_FILE_BYTES ? { kind: 'unusable' } : { kind: 'text', text: bytes.toString('utf8') };
  } finally {
    await handle.close();
  }
}
