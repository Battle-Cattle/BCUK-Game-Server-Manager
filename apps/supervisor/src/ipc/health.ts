import { accessSync, constants, lstatSync, statSync } from 'node:fs';
import { PROTOCOL_VERSION } from '@gsm/contract';

/** The answer to `health` (the response schema of the contract). */
export interface HealthReport {
  readonly status: 'ok' | 'degraded';
  readonly protocol: { readonly major: number; readonly minor: number };
  readonly uptimeSeconds: number;
  readonly servers: number;
  readonly stateDir: 'ok' | 'unavailable';
  readonly spool: 'ok' | 'unavailable';
}

/**
 * Whether a path is a directory this process can read, write and enter: the audit writer creates
 * files in it (write, search) and opens it to flush its entries (read), for the audit directory and
 * for its parent alike. A regular file is not one.
 * @param dir - The path.
 * @returns True when it is a directory the audit writer can use.
 */
function writable(dir: string): boolean {
  try {
    accessSync(dir, constants.R_OK | constants.W_OK | constants.X_OK);
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/** What `health` reads. */
export interface HealthSources {
  readonly stateDir: string;
  readonly auditDir: string;
  /** Seconds since the server started listening. */
  readonly uptimeSeconds: () => number;
  /** How many servers are registered, or undefined when the records cannot be listed. */
  readonly serverCount: () => number | undefined;
  /** Whether the last audit append failed, which directory checks cannot show. */
  readonly auditFailing: () => boolean;
}

/**
 * Builds the `health` answer. The audit spool counts as available while it does not exist yet
 * (the first audit line creates it) as long as the state directory is writable.
 * @param sources - Where the facts come from.
 * @returns The report; `degraded` when the state directory or the spool cannot be written.
 */
export function healthReport(sources: HealthSources): HealthReport {
  const servers = sources.serverCount();
  const dirOk = writable(sources.stateDir);
  const stateOk = dirOk && servers !== undefined;
  const spoolOk = dirOk && !sources.auditFailing() && (writable(sources.auditDir) || !pathExists(sources.auditDir));
  return {
    status: stateOk && spoolOk ? 'ok' : 'degraded',
    protocol: { ...PROTOCOL_VERSION },
    uptimeSeconds: sources.uptimeSeconds(),
    servers: servers ?? 0,
    stateDir: stateOk ? 'ok' : 'unavailable',
    spool: spoolOk ? 'ok' : 'unavailable',
  };
}

/**
 * Whether a directory entry exists at the path, of any kind and without following a link, so a spool
 * path that is a file or a dangling symlink counts as unavailable: the audit writer cannot create it.
 * Any lookup error other than "not there" also counts as present.
 * @param path - The path.
 * @returns False only when nothing is at the path.
 */
function pathExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}
