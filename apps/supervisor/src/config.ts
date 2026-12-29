import {
  AbsolutePath,
  LogLevel,
  SocketGroup,
  loadConfig,
  permittedDirectories,
  socketPathField,
  readBearerCredential,
  type ConfigValues,
  type Secret,
} from '@gsm/contract/runtime';
import { consoleSpec } from './holder/socket-path.ts';

/**
 * Refuses a numeric group ID that cannot be one: 0xffffffff means "no change" to chown, and larger
 * numbers do not fit a GID.
 * @param value - The configured group name or ID.
 * @returns A reason when it is out of range.
 */
function checkGroupId(value: string): string | undefined {
  return /^\d+$/.test(value) && Number(value) > 0xfffffffe ? 'is not a valid group ID' : undefined;
}

/** The settings the supervisor and the holder both read, so the two agree. */
export const sharedSpec = {
  stateDir: { env: 'GSM_STATE_DIR', schema: AbsolutePath, default: '/var/lib/gsm-supervisor' },
  /** The root-owned policy file: runtimes, allowed environment names and caps (#137). */
  policyPath: { env: 'GSM_POLICY_PATH', schema: AbsolutePath, default: '/etc/gsm/policy.json' },
  logLevel: { env: 'GSM_LOG_LEVEL', schema: LogLevel, default: 'info' },
  /** Where the holders keep their records; the supervisor reads them (ADR 0002 section 4). */
  gameStateDir: { env: 'GSM_GAME_STATE_DIR', schema: AbsolutePath, default: '/var/lib/gsm-game' },
} as const;

/** The supervisor's settings (ADR 0002 sections 6 and 7); non-secret values come from the unit. */
const supervisorSpec = {
  ...permittedDirectories,
  ...sharedSpec,
  ...consoleSpec,
  socketPath: socketPathField('GSM_SOCKET_PATH', '/run/gsm/supervisor.sock'),
  /** The group that may connect to the socket: a name from the group file or a numeric ID (ADR 0002 section 7). */
  socketGroup: {
    env: 'GSM_SOCKET_GROUP',
    schema: SocketGroup,
    default: 'gsm-ipc',
    validate: checkGroupId,
  },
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
  return { ...values, ipcSecret: readBearerCredential('supervisor-secret', env) };
}
