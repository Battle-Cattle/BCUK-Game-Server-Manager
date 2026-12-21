import { accessSync, constants, statSync } from 'node:fs';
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
 * Whether a path is a directory this process can write and enter (a writable regular file is not one, and a directory without search permission cannot be opened into).
 * @param dir - The path.
 * @returns True when it is a writable directory.
 */
function writable(dir: string): boolean {
  try {
    accessSync(dir, constants.W_OK | constants.X_OK);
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
  /** How many servers are registered; registration arrives in a later part. */
  readonly serverCount: () => number;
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
  const stateOk = writable(sources.stateDir);
  const spoolOk = stateOk && !sources.auditFailing() && (writable(sources.auditDir) || !pathExists(sources.auditDir));
  return {
    status: stateOk && spoolOk ? 'ok' : 'degraded',
    protocol: { ...PROTOCOL_VERSION },
    uptimeSeconds: sources.uptimeSeconds(),
    servers: sources.serverCount(),
    stateDir: stateOk ? 'ok' : 'unavailable',
    spool: spoolOk ? 'ok' : 'unavailable',
  };
}

/**
 * Whether a path exists at all (any kind), so a spool path that is a file counts as unavailable.
 * @param path - The path.
 * @returns True when it exists.
 */
function pathExists(path: string): boolean {
  try {
    accessSync(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}
