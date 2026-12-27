import { join } from 'node:path';
import { AbsolutePath, ConfigError, MAX_SOCKET_PATH_BYTES } from '@gsm/contract/runtime';

/** Where the holders' sockets are; the holder, its stop helper and the supervisor read the same setting. */
export const consoleSpec = {
  /** The unit can write here, and its setgid bit gives each socket the supervisor's group (ADR 0002 section 10). */
  consoleDir: { env: 'GSM_CONSOLE_DIR', schema: AbsolutePath, default: '/run/gsm-console' },
} as const;

/**
 * A server's holder socket, `<console dir>/<id>.sock`.
 * @param consoleDir - The directory of the sockets.
 * @param serverId - A valid server ID.
 * @returns The path.
 * @throws {ConfigError} When it is too long for a Unix socket.
 */
export function holderSocketPath(consoleDir: string, serverId: string): string {
  const path = join(consoleDir, `${serverId}.sock`);
  if (Buffer.byteLength(path, 'utf8') > MAX_SOCKET_PATH_BYTES) throw new ConfigError(['GSM_CONSOLE_DIR is too long for a holder socket path']);
  return path;
}
