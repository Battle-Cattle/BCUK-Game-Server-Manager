import {
  AbsolutePath,
  LogLevel,
  Port,
  loadConfig,
  permittedDirectories,
  readCredential,
  type ConfigValues,
  type Secret,
} from '@gsm/contract/runtime';
import Type from 'typebox';

const Loopback = Type.String({
  pattern: String.raw`^(127(\.\d{1,3}){3}|::1)$`,
  description: 'a loopback address (127.x.x.x or ::1)',
});
const Origin = Type.String({
  pattern: String.raw`^(https://[^/\s]+|http://(localhost|127\.0\.0\.1)(:\d+)?)$`,
  description: 'an origin: https://host, or http://localhost for development; no path',
});
const Snowflake = Type.String({ pattern: String.raw`^\d{17,20}$`, description: 'a 17 to 20 digit identifier' });

/** The manager API's settings (ADR 0001 D9; ADR 0003 section on the service listener). */
const apiSpec = {
  ...permittedDirectories,
  host: { env: 'GSM_API_HOST', schema: Loopback, default: '127.0.0.1' },
  port: { env: 'GSM_API_PORT', schema: Port, default: 3100 },
  servicePort: { env: 'GSM_SERVICE_PORT', schema: Port, default: 3101 },
  managerOrigin: { env: 'GSM_MANAGER_ORIGIN', schema: Origin },
  guildId: { env: 'GSM_GUILD_ID', schema: Snowflake },
  dataDir: { env: 'GSM_DATA_DIR', schema: AbsolutePath, default: '/var/lib/gsm-manager' },
  supervisorSocketPath: { env: 'GSM_SOCKET_PATH', schema: AbsolutePath, default: '/run/gsm/supervisor.sock' },
  logLevel: { env: 'GSM_LOG_LEVEL', schema: LogLevel, default: 'info' },
} as const;

/** The API's validated configuration. */
export type ApiConfig = ConfigValues<typeof apiSpec> & {
  /** The bearer secret for the supervisor's local socket. */
  readonly supervisorSecret: Secret;
  /** The manager's client secret for the bot's identity provider (Phase 6). */
  readonly managerClientSecret: Secret;
};

/**
 * Loads the API's configuration and its credentials.
 * @param env - The process environment.
 * @returns The validated configuration.
 * @throws {ConfigError} When a setting or credential is missing or invalid.
 */
export function loadApiConfig(env: NodeJS.ProcessEnv): ApiConfig {
  const values = loadConfig(apiSpec, env);
  return {
    ...values,
    supervisorSecret: readCredential('supervisor-secret', env),
    managerClientSecret: readCredential('manager-client-secret', env),
  };
}
