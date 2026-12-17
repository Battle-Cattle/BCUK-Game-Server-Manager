import type { TSchema } from 'typebox';
import Value from 'typebox/value';

/** One version of an adapter's configuration schema, with the step that upgrades the version before it. */
export interface ConfigSchemaVersion {
  readonly version: number;
  readonly schema: TSchema;
  /** Turns data valid for `version - 1` into data for this version. Required for every version above 1. */
  readonly upgrade?: (previous: unknown) => unknown;
}

/** Stored configuration: the schema version it was written with, and the data. */
export interface VersionedConfig {
  readonly version: number;
  readonly data: unknown;
}

/** Raised when stored configuration cannot be brought to the current schema. */
export class ConfigSchemaError extends Error {
  readonly code: 'unknown_adapter' | 'newer_than_known' | 'invalid' | 'bad_definition';

  /**
   * @param code - A stable machine-readable reason.
   * @param message - What is wrong, without configuration values.
   */
  constructor(code: ConfigSchemaError['code'], message: string) {
    super(message);
    this.name = 'ConfigSchemaError';
    this.code = code;
  }
}

/** Per-adapter versioned configuration schemas, so one game's shape is never forced on another (spec 17). */
export interface ConfigSchemaRegistry {
  /**
   * The newest schema version of an adapter.
   * @param adapterId - The adapter.
   * @returns The version number.
   */
  currentVersion(adapterId: string): number;
  /**
   * Upgrades stored configuration step by step to the newest version and validates the result.
   * @param adapterId - The adapter.
   * @param stored - The stored version and data.
   * @returns The configuration at the newest version.
   */
  upgrade(adapterId: string, stored: VersionedConfig): VersionedConfig;
}

/**
 * Checks one adapter's versions run 1, 2, 3, ... and that each above 1 has an upgrade step.
 * @param adapterId - The adapter.
 * @param versions - Its versions.
 * @returns The versions in order.
 */
function checkDefinition(adapterId: string, versions: readonly ConfigSchemaVersion[]): ConfigSchemaVersion[] {
  const sorted = [...versions].sort((a, b) => a.version - b.version);
  if (sorted.length === 0) throw new ConfigSchemaError('bad_definition', `adapter "${adapterId}" has no schema versions`);
  sorted.forEach((entry, index) => {
    if (entry.version !== index + 1) throw new ConfigSchemaError('bad_definition', `adapter "${adapterId}" schema versions must run 1, 2, 3 without gaps`);
    if (entry.version > 1 && !entry.upgrade) throw new ConfigSchemaError('bad_definition', `adapter "${adapterId}" version ${String(entry.version)} needs an upgrade step`);
  });
  return sorted;
}

/**
 * Builds the registry from each adapter's schema versions.
 * @param definitions - Adapter id to its schema versions.
 * @returns The registry.
 * @throws {ConfigSchemaError} When a definition has gaps or a missing upgrade step.
 */
export function createConfigSchemaRegistry(definitions: Readonly<Record<string, readonly ConfigSchemaVersion[]>>): ConfigSchemaRegistry {
  const adapters = new Map(Object.entries(definitions).map(([id, versions]) => [id, checkDefinition(id, versions)]));
  const lookup = (adapterId: string): ConfigSchemaVersion[] => {
    const versions = adapters.get(adapterId);
    if (!versions) throw new ConfigSchemaError('unknown_adapter', `no configuration schema for adapter "${adapterId}"`);
    return versions;
  };
  return {
    currentVersion: (adapterId) => lookup(adapterId).length,
    upgrade(adapterId, stored) {
      const versions = lookup(adapterId);
      if (!Number.isInteger(stored.version) || stored.version < 1) throw new ConfigSchemaError('invalid', `stored configuration for "${adapterId}" has an invalid version`);
      if (stored.version > versions.length) {
        throw new ConfigSchemaError('newer_than_known', `stored configuration for "${adapterId}" is version ${String(stored.version)}, newer than this build knows`);
      }
      const stored_schema = versions[stored.version - 1];
      if (!stored_schema || !Value.Check(stored_schema.schema, stored.data)) {
        throw new ConfigSchemaError('invalid', `stored configuration for "${adapterId}" does not match its version ${String(stored.version)} schema`);
      }
      let data = stored.data;
      for (const next of versions.slice(stored.version)) {
        try {
          data = (next.upgrade as (previous: unknown) => unknown)(data);
        } catch {
          throw new ConfigSchemaError('invalid', `upgrade of "${adapterId}" to version ${String(next.version)} failed`);
        }
        if (!Value.Check(next.schema, data)) {
          throw new ConfigSchemaError('invalid', `upgrade of "${adapterId}" to version ${String(next.version)} produced invalid configuration`);
        }
      }
      return { version: versions.length, data };
    },
  };
}
