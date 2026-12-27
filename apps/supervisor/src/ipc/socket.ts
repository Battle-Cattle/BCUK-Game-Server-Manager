import { chmodSync, chownSync, lstatSync, readFileSync, unlinkSync } from 'node:fs';
import { connect, type Server } from 'node:net';

/** The socket cannot be prepared or bound; the supervisor must not start. */
export class SocketError extends Error {}

/**
 * Reads the group database.
 * @param groupFile - The file.
 * @returns Its text.
 * @throws {SocketError} When it cannot be read.
 */
function readGroupFile(groupFile: string): string {
  try {
    return readFileSync(groupFile, 'utf8');
  } catch {
    throw new SocketError('the group file cannot be read');
  }
}

/**
 * Checks a numeric group ID, whether configured or read from the group file.
 * @param text - The decimal digits.
 * @returns The group ID.
 * @throws {SocketError} When it does not fit a GID: 0xffffffff means "no change" to chown, so it would silently keep the wrong group.
 */
function checkedGid(text: string): number {
  const id = Number(text);
  if (!Number.isSafeInteger(id) || id > 0xfffffffe) throw new SocketError('the socket group ID is out of range');
  return id;
}

/**
 * Finds a group's numeric ID: a number is used as it is, a name is looked up in the group file. Both paths apply the same range check.
 * @param group - A group name or numeric ID.
 * @param groupFile - The group database (replaceable in tests).
 * @returns The group ID.
 * @throws {SocketError} When the name is not in the file or an ID is out of range.
 */
export function resolveGroup(group: string, groupFile = '/etc/group'): number {
  if (/^\d+$/.test(group)) return checkedGid(group);
  for (const line of readGroupFile(groupFile).split('\n')) {
    const [name, , gid] = line.split(':');
    if (name === group && gid !== undefined && /^\d+$/.test(gid)) return checkedGid(gid);
  }
  throw new SocketError('the socket group does not exist');
}

/**
 * Whether something accepts connections on a socket path.
 * @param path - The socket path.
 * @returns `live` when it accepts, `stale` when the connection is refused.
 * @throws {SocketError} For any other outcome, so an unexpected state is never "cleaned up".
 */
async function probe(path: string): Promise<'live' | 'stale'> {
  return new Promise((resolve, reject) => {
    const client = connect(path);
    client.once('connect', () => {
      client.destroy();
      resolve('live');
    });
    client.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ECONNREFUSED') resolve('stale');
      else reject(new SocketError(`the socket path cannot be probed (${error.code ?? 'error'})`));
    });
  });
}

/**
 * Makes the socket path free: nothing there is fine, a socket nobody listens on (a crash left it)
 * is removed, and a live socket or anything that is not a socket stops the start.
 * @param path - The socket path.
 * @throws {SocketError} When the path is in use or is not a socket.
 */
export async function clearStaleSocket(path: string): Promise<void> {
  let isSocket: boolean;
  try {
    isSocket = lstatSync(path).isSocket();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw new SocketError('the socket path cannot be inspected');
  }
  if (!isSocket) throw new SocketError('the socket path exists and is not a socket');
  if ((await probe(path)) === 'live') throw new SocketError('another process is listening on the socket');
  try {
    unlinkSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new SocketError('the stale socket cannot be removed');
  }
}

/**
 * Binds the server to the Unix socket with mode 0660 and the configured group. It binds under a
 * `0177` umask so the socket is never reachable by others, even briefly, then sets the final mode and
 * group. No TCP listener is opened.
 * @param server - The HTTP server.
 * @param path - The socket path.
 * @param gid - The group ID that may connect, or -1 to keep the one the directory gives the socket.
 * @throws {SocketError} When the path is in use or binding fails.
 */
export async function listenOnSocket(server: Server, path: string, gid: number): Promise<void> {
  await clearStaleSocket(path);
  const previous = process.umask(0o177);
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(path, () => {
        server.off('error', reject);
        resolve();
      });
    });
    chownSync(path, -1, gid);
    chmodSync(path, 0o660);
  } catch {
    server.close();
    throw new SocketError('the socket cannot be bound with the configured group and mode');
  } finally {
    process.umask(previous);
  }
}
