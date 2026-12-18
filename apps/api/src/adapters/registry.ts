import Value from 'typebox/value';
import {
  AdapterDescriptorSchema,
  CAPABILITY_IDS,
  CONTRACT_VERSION,
  CapabilityStateSchema,
  LaunchDefinitionSchema,
  UNSUPPORTED,
  exceedsDeclaration,
  launchCapabilityProblems,
  readinessPortProblem,
  isInactivityGrade,
  missingBacking,
  requireCapability,
  type AdapterDescriptor,
  type AdapterServer,
  type CapabilityId,
  type CapabilityReport,
  type GameAdapter,
  type LaunchDefinition,
} from '@gsm/contract';
import { createConfigSchemaRegistry, type ConfigSchemaRegistry } from '../db/config-schemas.ts';

/** Why the adapter registry refused something. */
export type AdapterRegistryErrorCode =
  | 'invalid_descriptor'
  | 'unsupported_contract'
  | 'duplicate_id'
  | 'test_adapter_refused'
  | 'capability_not_implemented'
  | 'not_found';

/** Raised when the adapter registry refuses an operation; the message never includes configuration values. */
export class AdapterRegistryError extends Error {
  readonly code: AdapterRegistryErrorCode;

  /**
   * @param code - A stable machine-readable reason.
   * @param message - What is wrong, without secrets.
   */
  constructor(code: AdapterRegistryErrorCode, message: string) {
    super(message);
    this.name = 'AdapterRegistryError';
    this.code = code;
  }
}

/** The registry of the games' adapters (ADR 0005 section 3). */
export interface AdapterRegistry {
  /**
   * Validates and registers an adapter.
   * @param adapter - The adapter.
   * @throws {AdapterRegistryError} For a bad descriptor, an unknown contract major, a duplicate id, a test adapter in production, or a declared capability with nothing behind it.
   */
  register(adapter: GameAdapter): void;
  /**
   * Looks an adapter up by game id.
   * @param adapterId - The game id.
   * @returns The adapter.
   * @throws {AdapterRegistryError} With `not_found`.
   */
  get(adapterId: string): GameAdapter;
  /** The registered descriptors, in id order. */
  list(): AdapterDescriptor[];
  /**
   * Every capability of a server with an explicit state; never `supported` beyond what the adapter declared and can back.
   * @param adapterId - The server's adapter.
   * @param server - The server.
   * @returns A state for every capability.
   */
  capabilities(adapterId: string, server: AdapterServer): CapabilityReport;
  /**
   * Refuses a call to a capability that is not `supported` for this server.
   * @param adapterId - The server's adapter.
   * @param server - The server.
   * @param capability - The capability about to be used.
   * @throws {CapabilityError} With `capability_unavailable` or `capability_unsupported`.
   */
  require(adapterId: string, server: AdapterServer, capability: CapabilityId): void;
  /** The adapters' versioned configuration schemas, for the server registry and stored metadata. */
  configSchemas(): ConfigSchemaRegistry;
}

/** How the registry is composed. */
export interface AdapterRegistryOptions {
  /** True only in test builds; the mock adapter is refused otherwise. */
  readonly allowTestAdapters: boolean;
}

/**
 * Refuses an adapter whose configuration versions cannot build a schema registry on their own,
 * so one faulty chain cannot make the combined registry fail for every other game.
 * @param adapter - The adapter.
 * @param adapterId - Its id, for the message.
 */
function assertUsableConfigVersions(adapter: GameAdapter, adapterId: string): void {
  try {
    createConfigSchemaRegistry({ [adapterId]: adapter.configVersions });
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'unknown error';
    throw new AdapterRegistryError('invalid_descriptor', `adapter "${adapterId}" has unusable configuration schema versions: ${reason}`);
  }
}

/**
 * Checks everything the registry can know about an adapter from its descriptor.
 * @param adapter - The adapter.
 * @param options - The registry's composition.
 * @returns The validated descriptor.
 */
function validate(adapter: GameAdapter, options: AdapterRegistryOptions): AdapterDescriptor {
  const descriptor = adapter.describe();
  if (!Value.Check(AdapterDescriptorSchema, descriptor)) throw new AdapterRegistryError('invalid_descriptor', 'the adapter descriptor does not match its schema');
  if (adapter.configVersions.length === 0) throw new AdapterRegistryError('invalid_descriptor', `adapter "${descriptor.adapterId}" has no configuration schema versions`);
  assertUsableConfigVersions(adapter, descriptor.adapterId);
  if (descriptor.contractVersion.major !== CONTRACT_VERSION.major) {
    throw new AdapterRegistryError('unsupported_contract', `adapter "${descriptor.adapterId}" uses contract major ${String(descriptor.contractVersion.major)}, which this build does not know`);
  }
  if (descriptor.testOnly && !options.allowTestAdapters) {
    throw new AdapterRegistryError('test_adapter_refused', `adapter "${descriptor.adapterId}" is for tests and is refused in this build`);
  }
  for (const id of CAPABILITY_IDS) {
    if (descriptor.capabilities[id] === 'unsupported') continue;
    const problem = id === 'inactivityShutdown' ? gateProblem(descriptor) : missingBacking(adapter, id);
    if (problem) throw new AdapterRegistryError('capability_not_implemented', `adapter "${descriptor.adapterId}" declares a capability it does not implement: ${problem}`);
  }
  // The registry keeps its own copy, so a caller holding the adapter's object cannot move the ceiling later.
  return structuredClone(descriptor);
}

/**
 * Whether the derived inactivity capability has the probe it needs (ADR 0005 section 6).
 * @param descriptor - The descriptor.
 * @returns A description of what is missing, or undefined.
 */
function gateProblem(descriptor: AdapterDescriptor): string | undefined {
  return isInactivityGrade(descriptor.probe) ? undefined : '"inactivityShutdown" needs a probe that produces inactivity-grade counts';
}

/**
 * Creates an empty adapter registry.
 * @param options - Whether test adapters are accepted.
 * @returns The registry.
 */
export function createAdapterRegistry(options: AdapterRegistryOptions): AdapterRegistry {
  const adapters = new Map<string, { adapter: GameAdapter; descriptor: AdapterDescriptor }>();
  const lookup = (adapterId: string): { adapter: GameAdapter; descriptor: AdapterDescriptor } => {
    const entry = adapters.get(adapterId);
    if (!entry) throw new AdapterRegistryError('not_found', `no adapter "${adapterId}" is registered`);
    return entry;
  };
  return {
    register(adapter) {
      const descriptor = validate(adapter, options);
      if (adapters.has(descriptor.adapterId)) throw new AdapterRegistryError('duplicate_id', `adapter "${descriptor.adapterId}" is already registered`);
      adapters.set(descriptor.adapterId, { adapter, descriptor });
    },
    get: (adapterId) => lookup(adapterId).adapter,
    list: () => [...adapters.values()].map((entry) => structuredClone(entry.descriptor)).sort((a, b) => a.adapterId.localeCompare(b.adapterId)),
    capabilities(adapterId, server) {
      const { adapter, descriptor } = lookup(adapterId);
      const reported = fill(adapter.capabilities(server), descriptor.capabilities);
      const exceeded = new Set(exceedsDeclaration(descriptor, reported));
      const report = {} as CapabilityReport;
      for (const id of CAPABILITY_IDS) {
        // A state above the declaration is lowered, never trusted.
        report[id] = exceeded.has(id) ? lowered(descriptor.capabilities[id]) : reported[id];
      }
      for (const [id] of launchProblems(adapter, server, report)) report[id] = { state: 'unavailable', reason: 'not_verified' };
      return report;
    },
    require(adapterId, server, capability) {
      requireCapability(this.capabilities(adapterId, server), capability);
    },
    configSchemas() {
      const definitions: Record<string, GameAdapter['configVersions']> = {};
      for (const [id, entry] of adapters) definitions[id] = entry.adapter.configVersions;
      return createConfigSchemaRegistry(definitions);
    },
  };
}

/** The capabilities the launch backs, which fail closed when it cannot be built. */
const LAUNCH_BACKED: readonly CapabilityId[] = ['lifecycle.gracefulStop', 'players.count', 'inactivityShutdown'];

/**
 * The capabilities this server's launch does not back; a launch that cannot be built fails them all closed.
 * @param adapter - The server's adapter.
 * @param server - The server.
 * @param report - The report so far.
 * @returns The capabilities to lower, each with why.
 */
function launchProblems(adapter: GameAdapter, server: AdapterServer, report: CapabilityReport): [CapabilityId, string][] {
  const launch = buildChecked(adapter, server);
  if (launch) return launchCapabilityProblems(adapter, report, launch);
  return LAUNCH_BACKED.filter((id) => report[id].state === 'supported').map((id): [CapabilityId, string] => [id, 'the launch could not be built or is invalid']);
}

/**
 * Builds a server's launch and validates it against its schema.
 * @param adapter - The server's adapter.
 * @param server - The server.
 * @returns The launch, or undefined when it cannot be built or does not validate.
 */
function buildChecked(adapter: GameAdapter, server: AdapterServer): LaunchDefinition | undefined {
  try {
    const launch: unknown = adapter.buildLaunch(server);
    return Value.Check(LaunchDefinitionSchema, launch) && readinessPortProblem(launch) === undefined ? launch : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The state a capability is held to when an adapter reports it above its declaration.
 * @param declared - What the descriptor declared.
 * @returns `unsupported` if never declared, otherwise `unavailable (not_verified)`.
 */
function lowered(declared: AdapterDescriptor['capabilities'][CapabilityId]): CapabilityReport[CapabilityId] {
  return declared === 'unsupported' ? UNSUPPORTED : { state: 'unavailable', reason: 'not_verified' };
}

/**
 * Fills the capabilities an adapter left out with `unsupported` and lowers a malformed state to
 * the declared ceiling, so the report never carries a value outside the contract.
 * @param reported - What the adapter returned; a value that is not an object lowers every entry.
 * @param declared - What the descriptor declared.
 * @returns A complete, well-formed report.
 */
function fill(reported: unknown, declared: AdapterDescriptor['capabilities']): CapabilityReport {
  const report = {} as CapabilityReport;
  const container = typeof reported === 'object' && reported !== null ? reported : undefined;
  for (const id of CAPABILITY_IDS) {
    const state: unknown = container ? Reflect.get(container, id) : null;
    if (state === undefined) report[id] = UNSUPPORTED;
    else report[id] = Value.Check(CapabilityStateSchema, state) ? state : lowered(declared[id]);
  }
  return report;
}
