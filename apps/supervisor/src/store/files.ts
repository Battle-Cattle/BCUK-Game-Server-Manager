import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, rename, unlink, type FileHandle } from 'node:fs/promises';
import { dirname } from 'node:path';

/** The largest stored file that is read: far above what a request body of 64 KiB can produce. */
const MAX_FILE_BYTES = 1024 * 1024;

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
async function syncDirectory(dir: string): Promise<void> {
  const handle = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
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
    await mkdir(dir, { mode });
  } catch (error) {
    if (codeOf(error) !== 'EEXIST') throw error;
  }
  // Synced even when it existed: an earlier run may have stopped between the two steps.
  await syncDirectory(dirname(dir));
}

/**
 * Replaces a file so that a reader, or a restart after a power cut, finds the old contents or the new
 * ones whole: a temporary file is written and synced, renamed over the target, and the directory synced.
 * @param path - The file.
 * @param text - The new contents.
 * @param mode - The file's mode, whatever the process's umask is.
 */
export async function writeFileAtomically(path: string, text: string, mode: number): Promise<void> {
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
    await rename(temporary, path);
  } catch (error) {
    // Best effort: a leftover temporary file is never read, and the first failure is the one to report.
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
  await syncDirectory(dirname(path));
}

/**
 * Removes a file, if it is there, and makes the removal durable.
 * @param path - The file.
 */
export async function removeFile(path: string): Promise<void> {
  try {
    await unlink(path);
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
 * @returns Its text, that it is absent, or that it cannot be a record (a link, not a file, or too large).
 * @throws {Error} When the file cannot be read for another reason.
 */
export async function readStoredFile(path: string): Promise<ReadResult> {
  let handle: FileHandle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (codeOf(error) === 'ENOENT') return { kind: 'absent' };
    if (codeOf(error) === 'ELOOP') return { kind: 'unusable' };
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
