import Type, { type Static, type TSchema } from 'typebox';
import Value from 'typebox/value';
import { ConfigError } from './config-error.ts';

/** One setting: the environment variable that carries it, its schema and an optional default. */
export interface ConfigField<S extends TSchema = TSchema> {
  readonly env: string;
  readonly schema: S;
  readonly default?: Static<S>;
  /**
   * Checks a value the schema cannot express.
   * @param value - A value that already passed the schema.
   * @returns A short reason when the value is not acceptable, otherwise nothing.
   */
  validate?(value: Static<S>): string | undefined;
}

/** A configuration description: setting name to field. */
export type ConfigSpec = Record<string, ConfigField>;

/** The validated values for a spec. */
export type ConfigValues<C extends ConfigSpec> = { [K in keyof C]: Static<C[K]['schema']> };

/** An absolute, normalised path: no `..` or `.` segments, no `//`, no NUL. */
export const AbsolutePath = Type.String({
  pattern: String.raw`^(?![\s\S]*(?:^|/)\.\.?(?:/|$))/(?:[^/\0]+/)*[^/\0]*$`,
  maxLength: 4096,
  description: 'an absolute path with no "." or ".." segments',
});

/** The longest Unix socket path the kernel accepts, in bytes (`sun_path` is 108 including the NUL). */
export const MAX_SOCKET_PATH_BYTES = 100;

/**
 * Builds the setting for a Unix socket path: absolute and normalised, and short enough in
 * UTF-8 bytes (not characters) for the kernel's limit (ADR 0002 section 7).
 * @param env - The environment variable that carries the path.
 * @param defaultPath - The path used when the variable is unset.
 * @returns The field.
 */
export function socketPathField(env: string, defaultPath: string): ConfigField<typeof AbsolutePath> {
  return {
    env,
    schema: AbsolutePath,
    default: defaultPath,
    validate: (value) =>
      Buffer.byteLength(value, 'utf8') > MAX_SOCKET_PATH_BYTES
        ? `must be at most ${String(MAX_SOCKET_PATH_BYTES)} bytes in UTF-8`
        : undefined,
  };
}

/** A group name (letters, digits, `_`, `-`, `.`, and one trailing `$` as in `machine$`) or a numeric ID, for the group that may use a local socket. */
export const SocketGroup = Type.String({ pattern: '^(?=.{1,32}$)[A-Za-z0-9_][A-Za-z0-9_.-]*\\$?$', description: 'a group name or numeric ID' });

/** A TCP port an unprivileged service may bind. */
export const Port = Type.Integer({ minimum: 1024, maximum: 65535, description: 'an integer from 1024 to 65535' });

/** The log levels the services accept. */
export const LogLevel = Type.Union(
  [Type.Literal('debug'), Type.Literal('info'), Type.Literal('warn'), Type.Literal('error')],
  { description: 'one of debug, info, warn, error' },
);

/**
 * The permitted directories for installs, backups and logs (ADR 0001 section 5; used by the
 * filesystem safety work in #34). Every path a feature touches must resolve inside one of these.
 */
export const permittedDirectories = {
  installDir: { env: 'GSM_INSTALL_DIR', schema: AbsolutePath, default: '/srv/gsm/servers' },
  backupDir: { env: 'GSM_BACKUP_DIR', schema: AbsolutePath, default: '/srv/gsm/backups' },
  logDir: { env: 'GSM_LOG_DIR', schema: AbsolutePath, default: '/srv/gsm/logs' },
} as const satisfies ConfigSpec;

/**
 * Describes why a value failed, without repeating the value.
 * @param field - The failing field.
 * @param value - The converted value that failed its schema.
 * @returns A short problem text.
 */
function describeProblem(field: ConfigField, value: unknown): string {
  const first = [...Value.Errors(field.schema, value)][0];
  const reason = first?.message ?? 'is invalid';
  const description = (field.schema as { description?: unknown }).description;
  const hint = typeof description === 'string' ? ` (${description})` : '';
  return `${field.env}: ${reason}${hint}`;
}

/**
 * Turns an environment string into the type the schema expects, strictly: an integer must be
 * written as an integer, a boolean as `true` or `false`. Anything else is left as text so the
 * schema check rejects it, instead of being truncated or guessed.
 * @param schema - The field's schema.
 * @param raw - The environment text.
 * @returns The value to check against the schema.
 */
function coerce(schema: TSchema, raw: string): unknown {
  const type = (schema as { type?: unknown }).type;
  if (type === 'integer' && /^-?\d+$/.test(raw)) return Number(raw);
  if (type === 'number' && /^-?\d+(\.\d+)?$/.test(raw)) return Number(raw);
  if (type === 'boolean' && (raw === 'true' || raw === 'false')) return raw === 'true';
  return raw;
}

/**
 * Loads one field from the environment.
 * @param field - The field to read.
 * @param env - The process environment.
 * @returns The value, or a problem text.
 */
function loadField(field: ConfigField, env: NodeJS.ProcessEnv): { value: unknown } | { problem: string } {
  const raw = env[field.env];
  const missing = raw === undefined || raw === '';
  if (missing && field.default === undefined) {
    return { problem: `${field.env}: is required but not set` };
  }
  // A default is held to the same schema and check as a supplied value, so a bad one fails loudly.
  const value = missing ? field.default : coerce(field.schema, raw);
  if (!Value.Check(field.schema, value)) {
    return { problem: describeProblem(field, value) };
  }
  const reason = field.validate?.(value);
  return reason === undefined ? { value } : { problem: `${field.env}: ${reason}` };
}

/**
 * Reads and validates a configuration from the environment, collecting every problem.
 * @param spec - The settings to read.
 * @param env - The process environment.
 * @returns The typed values.
 * @throws {ConfigError} Listing every missing, malformed or out-of-range setting, without their values.
 */
export function loadConfig<C extends ConfigSpec>(spec: C, env: NodeJS.ProcessEnv): ConfigValues<C> {
  const values: Record<string, unknown> = {};
  const problems: string[] = [];
  for (const [key, field] of Object.entries(spec)) {
    const result = loadField(field, env);
    if ('problem' in result) {
      problems.push(result.problem);
    } else {
      values[key] = result.value;
    }
  }
  if (problems.length > 0) {
    throw new ConfigError(problems);
  }
  return values as ConfigValues<C>;
}
