import { startService } from '@gsm/contract/runtime';
import { loadSupervisorConfig } from './config.ts';

/**
 * Starts the supervisor. For now it validates its configuration and reports ready; the local
 * interface (#22), identity (#23) and lifecycle (#24) are added by later parts.
 * @param env - The process environment.
 * @returns The process exit code.
 */
export function run(env: NodeJS.ProcessEnv): number {
  return startService(
    'gsm-supervisor',
    () => loadSupervisorConfig(env),
    (config) => ({ stateDir: config.stateDir, socketPath: config.socketPath }),
  );
}

if (import.meta.main) {
  process.exitCode = run(process.env);
}
