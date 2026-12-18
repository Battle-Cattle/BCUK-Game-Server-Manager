import Type, { type Static, type TSchema } from 'typebox';
import { CAPABILITY_IDS, UNSUPPORTED, type CapabilityId, type CapabilityReport, type CapabilityState } from './capabilities.ts';
import type { InformationalCount } from './player-count.ts';
import { ProbeDefinitionSchema, isInactivityGrade, type LaunchDefinition } from './launch.ts';

/** The adapter contract version. The API refuses an adapter whose major it does not know; minors are additive (ADR 0005 section 11). */
export const CONTRACT_VERSION = { major: 1, minor: 0 } as const;

/** A registered console command: an id and an argument-free label; free text is never an adapter's to send (ADR 0005 section 3). */
export const RegisteredCommandSchema = Type.Object(
  {
    id: Type.String({ pattern: '^[a-z][a-z0-9._-]{0,63}$' }),
    label: Type.String({ minLength: 1 }),
    permission: Type.Union([Type.Literal('console'), Type.Literal('configure')]),
  },
  { additionalProperties: false },
);

/** An extension descriptor: a game-specific feature rendered generically, never per-game UI code (ADR 0005 section 4). */
export const ExtensionDescriptorSchema = Type.Object(
  {
    id: Type.String({ pattern: '^[a-z][a-z0-9._-]{0,63}$' }),
    label: Type.String({ minLength: 1 }),
    permission: Type.Union([Type.Literal('view'), Type.Literal('console'), Type.Literal('operate'), Type.Literal('configure'), Type.Literal('administer')]),
    kind: Type.Union([Type.Literal('form'), Type.Literal('action')]),
  },
  { additionalProperties: false },
);

const CapabilityDeclaration = Type.Union([
  Type.Literal('supported'),
  Type.Literal('unavailable'),
  Type.Literal('unsupported'),
]);

/** The static description of an adapter: no I/O, data only (ADR 0005 section 3). */
export const AdapterDescriptorSchema = Type.Object(
  {
    adapterId: Type.String({ pattern: '^[a-z][a-z0-9-]{0,63}$' }),
    name: Type.String({ minLength: 1 }),
    contractVersion: Type.Object({ major: Type.Integer({ minimum: 1 }), minor: Type.Integer({ minimum: 0 }) }, { additionalProperties: false }),
    /** Allowed `edition` values, for example `java`. */
    editions: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
    /** Allowed `implementation` values (distributions), for example `vanilla`. */
    implementations: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
    /** The most the adapter ever offers; a server's own report may only lower a capability from here. */
    capabilities: Type.Record(Type.Enum(CAPABILITY_IDS), CapabilityDeclaration),
    /** Exact hosts the adapter may download from. */
    downloadHosts: Type.Array(Type.String({ pattern: '^[a-z0-9.-]+$' })),
    commands: Type.Array(RegisteredCommandSchema),
    extensions: Type.Array(ExtensionDescriptorSchema),
    /** The probe the adapter declares for inactivity-grade counts, or `none`. */
    probe: ProbeDefinitionSchema,
    /** True for the mock adapter; the production registry refuses it. */
    testOnly: Type.Boolean(),
  },
  { additionalProperties: false },
);
export type AdapterDescriptor = Static<typeof AdapterDescriptorSchema>;

/** One version of an adapter's configuration schema and the step that upgrades the version before it (ADR 0005 section 8). */
export interface AdapterConfigVersion {
  readonly version: number;
  readonly schema: TSchema;
  readonly upgrade?: (previous: unknown) => unknown;
}

/** The read-only view of a server record an adapter receives. */
export interface AdapterServer {
  readonly id: string;
  readonly edition: string;
  readonly implementation: string;
  readonly installDir: string;
  readonly gameData: unknown;
}

/** An ordered list of declared steps, run by the API's workflow framework (#35). */
export interface Workflow {
  readonly steps: readonly { readonly id: string; readonly kind: string }[];
}

/** What a backup copies and how consistent it is (ADR 0005 section 9). */
export interface BackupPlan {
  readonly level: 'consistent' | 'world-consistent' | 'unverified';
  readonly mode: 'stopped' | 'live';
  readonly include: readonly string[];
  readonly exclude: readonly string[];
  readonly release: { readonly actionId: string };
}

/**
 * The narrow context an adapter method receives instead of ambient access. The file API and the
 * download client arrive with #34 and #35; no channel can spawn a process, open a socket or run a shell.
 */
export interface AdapterContext {
  readonly clock: { now(): Date };
  readonly console: { sendRegistered(commandId: string, args: readonly string[]): Promise<void> };
  readonly inactivity: { hold(reason: string, ttlMs: number): Promise<void> };
  readonly backup: { armRelease(releaseActionId: string): Promise<void> };
}

/**
 * One adapter per game and edition, loaded only by the API. Lifecycle (start, stop, restart) is
 * the supervisor's and is not here. A method is present only for a capability the adapter backs;
 * a capability is never reported `supported` without its method (ADR 0005 sections 3 and 4).
 */
export interface GameAdapter {
  describe(): AdapterDescriptor;
  /** Versioned configuration schemas, oldest first; the core never inspects the data beyond annotations. */
  readonly configVersions: readonly AdapterConfigVersion[];
  /**
   * Per-server capability states; may only lower the descriptor's declaration.
   * @param server - The server.
   * @returns A state for every capability.
   */
  capabilities(server: AdapterServer): CapabilityReport;
  /**
   * Pure: builds the launch data from the server record and its configuration.
   * @param server - The server.
   * @returns The launch definition.
   */
  buildLaunch(server: AdapterServer): LaunchDefinition;
  validateConfig?(config: unknown): unknown;
  detect?(ctx: AdapterContext, path: string): Promise<{ readonly recognised: boolean }>;
  install?(ctx: AdapterContext, server: AdapterServer): Promise<Workflow>;
  checkUpdate?(ctx: AdapterContext, server: AdapterServer): Promise<{ readonly available: boolean }>;
  update?(ctx: AdapterContext, server: AdapterServer): Promise<Workflow>;
  getStatusDetail?(ctx: AdapterContext, server: AdapterServer): Promise<unknown>;
  getPlayerList?(ctx: AdapterContext, server: AdapterServer): Promise<{ readonly names: readonly string[]; readonly complete: boolean }>;
  getInformationalCount?(ctx: AdapterContext, server: AdapterServer): Promise<InformationalCount>;
  getVersion?(ctx: AdapterContext, server: AdapterServer): Promise<string>;
  listWorlds?(ctx: AdapterContext, server: AdapterServer): Promise<readonly string[]>;
  prepareBackup?(ctx: AdapterContext, server: AdapterServer, mode: 'stopped' | 'live', releaseActionId: string): Promise<BackupPlan>;
}

/** What backs a capability: methods (any one), or a descriptor feature. `none` means the supervisor or an API route provides it. */
type Backing = readonly ['none'] | readonly ['method', ...(keyof GameAdapter)[]] | readonly ['commands'] | readonly ['config'];

/** The capability-to-method map of ADR 0005 section 3; the registry and the conformance suite both read it. */
export const CAPABILITY_BACKING: Readonly<Record<CapabilityId, Backing>> = {
  'console.read': ['none'],
  'console.send': ['none'],
  'lifecycle.gracefulStop': ['none'],
  install: ['method', 'install'],
  import: ['method', 'detect'],
  'version.detect': ['method', 'getVersion'],
  'update.check': ['method', 'checkUpdate'],
  'update.manual': ['method', 'update'],
  'config.read': ['config'],
  'config.edit': ['config'],
  // Backed per server by a method or a launch probe on a usable port (launchCapabilityProblems), not by the descriptor.
  'players.count': ['none'],
  'players.list': ['method', 'getPlayerList'],
  'players.manage': ['commands'],
  worlds: ['method', 'listWorlds'],
  plugins: ['none'],
  mods: ['none'],
  'backup.stopped': ['method', 'prepareBackup'],
  'backup.live': ['method', 'prepareBackup'],
  inactivityShutdown: ['none'],
};

/** Capabilities with no method in the first release: no adapter may declare them until a contract version adds one. */
export const RESERVED_CAPABILITIES: readonly CapabilityId[] = ['plugins', 'mods'];

/** The kinds of backing a capability can need. */
type BackingKind = Backing[0];

/**
 * Whether the adapter provides one kind of backing.
 * @param adapter - The adapter.
 * @param kind - The kind of backing.
 * @param methods - The methods that count for `method`.
 * @returns True when the backing is present.
 */
function isBacked(adapter: GameAdapter, kind: BackingKind, methods: readonly (keyof GameAdapter)[]): boolean {
  const hasMethod = methods.some((name) => typeof adapter[name] === 'function');
  const table: Record<BackingKind, boolean> = {
    none: true,
    method: hasMethod,
    commands: adapter.describe().commands.length > 0,
    config: adapter.configVersions.length > 0,
  };
  return table[kind];
}

/**
 * Describes what a `supported` capability is missing, if anything.
 * @param adapter - The adapter.
 * @param capability - The capability it declares.
 * @returns A description of the missing backing, or undefined when it is backed.
 */
export function missingBacking(adapter: GameAdapter, capability: CapabilityId): string | undefined {
  if (RESERVED_CAPABILITIES.includes(capability)) return `"${capability}" is reserved and has no method in this contract version`;
  const [kind, ...methods] = CAPABILITY_BACKING[capability];
  return isBacked(adapter, kind, methods as (keyof GameAdapter)[]) ? undefined : `"${capability}" has no backing (${kind}: ${methods.join(' or ')})`;
}

/**
 * Limits a server's report to the descriptor's declaration: a capability the descriptor does not
 * declare `supported` is never reported `supported`, and an `unsupported` one stays so.
 * @param descriptor - The adapter's descriptor.
 * @param report - The adapter's per-server report.
 * @returns The ids whose reported state exceeds the declaration.
 */
export function exceedsDeclaration(descriptor: AdapterDescriptor, report: CapabilityReport): CapabilityId[] {
  const rank = (state: CapabilityState['state']): number => (state === 'supported' ? 2 : state === 'unavailable' ? 1 : 0);
  return CAPABILITY_IDS.filter((id) => rank(report[id].state) > rank(descriptor.capabilities[id]));
}

/**
 * Whether a `port-listening` readiness names a port the launch declares.
 * @param launch - The launch definition.
 * @returns What is wrong, or undefined when readiness needs no port or its port is declared.
 */
export function readinessPortProblem(launch: LaunchDefinition): string | undefined {
  const { readiness } = launch;
  if (readiness.kind !== 'port-listening') return undefined;
  const declared = launch.ports.some((candidate) => candidate.name === readiness.port);
  return declared ? undefined : 'a port-listening readiness must name a port declared by the launch';
}

/** The port purposes a probe may use: the supervisor reaches them on loopback only. */
const PROBE_PURPOSES: readonly string[] = ['management', 'query'];

/**
 * Whether a launch's probe resolves to a usable port: exactly one port of that name, TCP, on
 * loopback, for management or query.
 * @param launch - The launch definition.
 * @returns What is wrong, or undefined when there is no probe or its port is usable.
 */
export function probePortProblem(launch: LaunchDefinition): string | undefined {
  const { probe } = launch;
  if (probe.kind === 'none') return undefined;
  const matches = launch.ports.filter((candidate) => candidate.name === probe.port);
  const [port] = matches;
  const problem = 'the probe must name exactly one loopback TCP management or query port declared by the launch';
  if (matches.length !== 1 || port === undefined) return problem;
  const usable = port.protocol === 'tcp' && port.exposure === 'loopback' && PROBE_PURPOSES.includes(port.purpose);
  return usable ? undefined : problem;
}

/**
 * Checks a server's report against the launch it would run (ADR 0005 sections 4 and 6): a
 * supported graceful stop needs a stop strategy other than `none`, a supported count needs a
 * method or a launch probe, and a supported inactivity shutdown needs its whole gate.
 * @param adapter - The adapter.
 * @param report - The server's capability report.
 * @param launch - The server's launch definition.
 * @returns The capabilities that must not be `supported`, each with why, in a fixed order.
 */
export function launchCapabilityProblems(adapter: GameAdapter, report: CapabilityReport, launch: LaunchDefinition): [CapabilityId, string][] {
  const problems = new Map<CapabilityId, string>();
  if (report['lifecycle.gracefulStop'].state === 'supported' && launch.stop.kind === 'none') {
    problems.set('lifecycle.gracefulStop', 'a supported graceful stop needs a stop strategy other than none');
  }
  const countBacked = typeof adapter.getInformationalCount === 'function' || (launch.probe.kind !== 'none' && probePortProblem(launch) === undefined);
  if (report['players.count'].state === 'supported' && !countBacked) problems.set('players.count', 'a supported count needs a method or a probe on a usable launch port');
  const effective = problems.has('players.count') ? { ...report, 'players.count': UNSUPPORTED } : report;
  const gate = report.inactivityShutdown.state === 'supported' ? inactivityGateProblem(effective, launch) : undefined;
  if (gate) problems.set('inactivityShutdown', gate);
  return [...problems];
}

/**
 * The per-server prerequisites of `inactivityShutdown` (ADR 0005 section 6): the count is
 * supported for this server, the stop strategy is not `none`, and the launch carries an
 * inactivity-grade probe.
 * @param report - The server's capability report.
 * @param launch - The server's launch definition.
 * @returns What is missing, or undefined when the gate holds.
 */
export function inactivityGateProblem(report: CapabilityReport, launch: LaunchDefinition): string | undefined {
  if (report['players.count'].state !== 'supported') return 'players.count must be supported for this server';
  if (launch.stop.kind === 'none') return 'the stop strategy must not be none';
  if (!isInactivityGrade(launch.probe)) return 'the launch probe must be inactivity-grade';
  return probePortProblem(launch);
}
