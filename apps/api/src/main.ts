import { ConfigError, createLogger } from '@gsm/contract/runtime';
import { loadApiConfig } from './config.ts';

/** The exit code for invalid configuration (`EX_CONFIG`). */
const EXIT_CONFIG = 78;

/**
 * Starts the manager API. For now it validates its configuration and reports ready; the HTTP
 * server (#27) and database (#18) are added by later parts.
 * @param env - The process environment.
 * @returns The process exit code.
 */
export function run(env: NodeJS.ProcessEnv): number {
  try {
    const config = loadApiConfig(env);
    const log = createLogger('gsm-api', config.logLevel);
    log.info({ host: config.host, port: config.port }, 'configuration valid');
    return 0;
  } catch (error) {
    if (error instanceof ConfigError) {
      createLogger('gsm-api', 'info').fatal({ problems: error.problems }, 'invalid configuration');
      return EXIT_CONFIG;
    }
    throw error;
  }
}

if (import.meta.main) {
  process.exitCode = run(process.env);
}
