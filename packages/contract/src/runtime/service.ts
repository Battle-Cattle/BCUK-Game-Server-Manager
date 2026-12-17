import { ConfigError } from './config-error.ts';
import { createLogger } from './logger.ts';

/** The exit code for invalid configuration (`EX_CONFIG`), which systemd shows in the unit's status. */
export const EXIT_CONFIG = 78;

/**
 * Starts a service far enough to prove its configuration is valid: loads it, builds the logger
 * and reports ready. Real servers are added by later parts; this keeps startup identical for
 * every app.
 * @param name - The service name used in log lines.
 * @param load - Loads and validates the configuration; throws `ConfigError` when it is invalid.
 * @param summary - Picks the non-secret values to log once the configuration is valid.
 * @returns The process exit code: 0 when ready, `EXIT_CONFIG` on invalid configuration.
 */
export function startService<C extends { readonly logLevel: string }>(
  name: string,
  load: () => C,
  summary: (config: C) => Record<string, unknown>,
): number {
  try {
    const config = load();
    createLogger(name, config.logLevel).info(summary(config), 'configuration valid');
    return 0;
  } catch (error) {
    if (error instanceof ConfigError) {
      createLogger(name, 'info').fatal({ problems: error.problems }, 'invalid configuration');
      return EXIT_CONFIG;
    }
    throw error;
  }
}
