import {
  AbsolutePath,
  LogLevel,
  Port,
  loadConfig,
  permittedDirectories,
  readBearerCredential,
  readCredential,
  socketPathField,
  type ConfigValues,
  type Secret,
} from '@gsm/contract/runtime';
import { isIP } from 'node:net';
import Type from 'typebox';

const Loopback = Type.String({ maxLength: 45, description: 'a loopback address (127.x.x.x or ::1)' });
const Origin = Type.String({ maxLength: 2048, description: 'an origin: https://host[:port], or http://localhost for development; no path, query or fragment' });
const Snowflake = Type.String({ pattern: String.raw`^\d{17,20}$`, description: 'a 17 to 20 digit identifier' });
const LOCAL_HTTP_HOSTS = new Set(['localhost', '127.0.0.1']);

/**
 * Accepts only a real IPv4 address in 127.0.0.0/8, or `::1`.
 * @param value - The configured host.
 * @returns A reason when it is not a loopback address.
 */
function checkLoopback(value: string): string | undefined {
  const ok = (isIP(value) === 4 && value.startsWith('127.')) || value === '::1';
  return ok ? undefined : 'must be a loopback address (127.x.x.x or ::1)';
}

/**
 * Accepts a bare origin: https, or http for localhost only; no credentials, path, query or fragment.
 * @param value - The configured origin.
 * @returns A reason when it is not an acceptable origin.
 */
function checkOrigin(value: string): string | undefined {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return 'must be a valid origin';
  }
  const schemeOk = url.protocol === 'https:' || (url.protocol === 'http:' && LOCAL_HTTP_HOSTS.has(url.hostname));
  return schemeOk && url.origin === value ? undefined : 'must be https://host[:port] (http only for localhost), with no path, query or fragment';
}

/** The manager API's settings (ADR 0001 D9; ADR 0003 section on the service listener). */
const apiSpec = {
  ...permittedDirectories,
  host: { env: 'GSM_API_HOST', schema: Loopback, default: '127.0.0.1', validate: checkLoopback },
  port: { env: 'GSM_API_PORT', schema: Port, default: 3100 },
  servicePort: { env: 'GSM_SERVICE_PORT', schema: Port, default: 3101 },
  managerOrigin: { env: 'GSM_MANAGER_ORIGIN', schema: Origin, validate: checkOrigin },
  guildId: { env: 'GSM_GUILD_ID', schema: Snowflake },
  dataDir: { env: 'GSM_DATA_DIR', schema: AbsolutePath, default: '/var/lib/gsm-manager' },
  supervisorSocketPath: socketPathField('GSM_SOCKET_PATH', '/run/gsm/supervisor.sock'),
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
    supervisorSecret: readBearerCredential('supervisor-secret', env),
    managerClientSecret: readCredential('manager-client-secret', env),
  };
}
