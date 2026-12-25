import { constants } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import type { StartRequest } from '@gsm/contract/launch';
import { LaunchRefused } from './refused.ts';

/** Linux `O_PATH`, which Node does not export. Such a handle needs only search permission on the way. */
const O_PATH = 0o10000000;

/** A directory and nothing else: a link is not followed, and so is not a directory. */
const FLAGS = O_PATH | constants.O_DIRECTORY | constants.O_NOFOLLOW;

/** What opening answers for a path that is not the directory it was, as opposed to a fault. */
const NOT_THERE: ReadonlySet<string | undefined> = new Set(['EACCES', 'ELOOP', 'ENAMETOOLONG', 'ENOENT', 'ENOTDIR']);

type Directories = StartRequest['directories'];

/** The three directories of one launch, held open until it is over. */
export interface HeldDirectories {
  /** The working directory by its handle, for the child to change to whatever its path names by then. */
  readonly cwd: string;
  /** Closes the handles. */
  readonly close: () => Promise<void>;
}

/**
 * The path of a name below an open directory. Node has no `openat`; the kernel resolves this link to the
 * open object itself, not to the path it was opened by.
 * @param handle - An open directory.
 * @param name - One component, or `.` for the directory itself.
 * @returns The path.
 */
function below(handle: FileHandle, name: string): string {
  return `/proc/self/fd/${String(handle.fd)}/${name}`;
}

/**
 * Opens an absolute path one component at a time, so a link anywhere in it is refused.
 * @param path - An absolute path with no `.` or `..`, as a registered one is.
 * @returns The open directory.
 * @throws {Error} When a component is missing, a link or not a directory.
 */
async function openPath(path: string): Promise<FileHandle> {
  let handle = await open('/', FLAGS);
  for (const name of path.split('/').filter(Boolean)) {
    const parent = handle;
    try {
      handle = await open(below(parent, name), FLAGS);
    } finally {
      await parent.close();
    }
  }
  return handle;
}

/**
 * Opens one directory and checks that it is the object the supervisor verified.
 * @param expected - The path, device and inode of the start request.
 * @param name - Which directory it is, for the refusal.
 * @returns The open directory.
 * @throws {LaunchRefused} When the path no longer leads to that object without a link.
 * @throws {Error} When it cannot be opened for another reason.
 */
async function openVerified(expected: Directories['install'], name: string): Promise<FileHandle> {
  const refusal = new LaunchRefused(`the ${name} directory is not the one the start verified`);
  let handle: FileHandle;
  try {
    handle = await openPath(expected.path);
  } catch (error) {
    if (NOT_THERE.has((error as NodeJS.ErrnoException).code)) throw refusal;
    throw error;
  }
  let verified = false;
  try {
    const stats = await handle.stat({ bigint: true });
    verified = String(stats.dev) === expected.device && String(stats.ino) === expected.inode;
  } finally {
    if (!verified) await handle.close();
  }
  if (!verified) throw refusal;
  return handle;
}

/**
 * Opens the install, data and working directories immediately before a launch (ADR 0002 D5). What a
 * path names afterwards no longer matters to whoever works through the handle.
 * @param expected - The directories of the start request.
 * @returns The held directories; the caller closes them when the launch is over.
 * @throws {LaunchRefused} When one of them is not the verified object.
 * @throws {Error} When one cannot be opened for another reason.
 */
export async function holdDirectories(expected: Directories): Promise<HeldDirectories> {
  const held: FileHandle[] = [];
  const close = async (): Promise<void> => {
    await Promise.all(held.map((handle) => handle.close()));
  };
  try {
    for (const name of ['install', 'data', 'working'] as const) held.push(await openVerified(expected[name], name));
  } catch (error) {
    await close();
    throw error;
  }
  const working = held[2] as FileHandle;
  return { cwd: below(working, '.'), close };
}
