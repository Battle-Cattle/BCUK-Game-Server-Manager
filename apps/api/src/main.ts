import { startService } from '@gsm/contract/runtime';
import { loadApiConfig } from './config.ts';

/**
 * Starts the manager API. For now it validates its configuration and reports ready; the HTTP
 * server (#27) and database (#18) are added by later parts.
 * @param env - The process environment.
 * @returns The process exit code.
 */
export function run(env: NodeJS.ProcessEnv): number {
  return startService(
    'gsm-api',
    () => loadApiConfig(env),
    (config) => ({ host: config.host, port: config.port }),
  );
}

if (import.meta.main) {
  process.exitCode = run(process.env);
}
