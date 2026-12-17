import { ConfigError, createLogger } from '@gsm/contract/runtime';
import { loadSupervisorConfig } from './config.ts';

/** The exit code for invalid configuration (`EX_CONFIG`), which systemd shows in the unit's status. */
const EXIT_CONFIG = 78;

/**
 * Starts the supervisor. For now it validates its configuration and reports ready; the local
 * interface (#22), identity (#23) and lifecycle (#24) are added by later parts.
 * @param env - The process environment.
 * @returns The process exit code.
 */
export function run(env: NodeJS.ProcessEnv): number {
  try {
    const config = loadSupervisorConfig(env);
    const log = createLogger('gsm-supervisor', config.logLevel);
    log.info({ stateDir: config.stateDir, socketPath: config.socketPath }, 'configuration valid');
    return 0;
  } catch (error) {
    if (error instanceof ConfigError) {
      createLogger('gsm-supervisor', 'info').fatal({ problems: error.problems }, 'invalid configuration');
      return EXIT_CONFIG;
    }
    throw error;
  }
}

if (import.meta.main) {
  process.exitCode = run(process.env);
}
