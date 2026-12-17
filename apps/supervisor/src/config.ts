import {
  AbsolutePath,
  LogLevel,
  loadConfig,
  permittedDirectories,
  readCredential,
  type ConfigValues,
  type Secret,
} from '@gsm/contract/runtime';

/** The supervisor's settings (ADR 0002 sections 6 and 7); non-secret values come from the unit. */
const supervisorSpec = {
  ...permittedDirectories,
  stateDir: { env: 'GSM_STATE_DIR', schema: AbsolutePath, default: '/var/lib/gsm-supervisor' },
  socketPath: {
    env: 'GSM_SOCKET_PATH',
    schema: { ...AbsolutePath, maxLength: 100, description: 'an absolute path of at most 100 characters' },
    default: '/run/gsm/supervisor.sock',
  },
  logLevel: { env: 'GSM_LOG_LEVEL', schema: LogLevel, default: 'info' },
} as const;

/** The supervisor's validated configuration. */
export type SupervisorConfig = ConfigValues<typeof supervisorSpec> & {
  /** The bearer secret the API sends on every request to the local socket. */
  readonly ipcSecret: Secret;
};

/**
 * Loads the supervisor's configuration and its credential.
 * @param env - The process environment.
 * @returns The validated configuration.
 * @throws {ConfigError} When a setting or the credential is missing or invalid.
 */
export function loadSupervisorConfig(env: NodeJS.ProcessEnv): SupervisorConfig {
  const values = loadConfig(supervisorSpec, env);
  return { ...values, ipcSecret: readCredential('supervisor-secret', env) };
}
