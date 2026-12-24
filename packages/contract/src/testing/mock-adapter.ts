import Type from 'typebox';
import {
  CONTRACT_VERSION,
  capabilityReport,
  type AdapterDescriptor,
  type CapabilityId,
  type CapabilityReport,
  type CapabilityState,
  type GameAdapter,
  type LaunchDefinition,
  type ProbeDefinition,
} from '../index.ts';

/** How the mock adapter behaves; every field has a safe default so a test sets only what it studies. */
export interface MockAdapterOptions {
  readonly adapterId?: string;
  /** The declared maximum; defaults to a small supported set. */
  readonly declared?: Partial<Record<CapabilityId, CapabilityState['state']>>;
  /** Per-server states that lower the declaration. */
  readonly serverStates?: Partial<Record<CapabilityId, CapabilityState>>;
  readonly launch?: Partial<LaunchDefinition>;
  readonly probe?: ProbeDefinition;
  /** Makes `buildLaunch` throw, to simulate an adapter failure. */
  readonly failBuildLaunch?: boolean;
  /** Leaves out `getInformationalCount`, so only the probe backs `players.count`. */
  readonly omitInformationalCount?: boolean;
}

const DEFAULT_PROBE: ProbeDefinition = {
  kind: 'http-json',
  port: 'query',
  request: '/players',
  extractor: 'number-field',
  requestTimeoutMs: 2000,
  maxAgeMs: 5000,
  cacheAllowanceMs: 0,
};

const DEFAULT_DECLARED: Partial<Record<CapabilityId, CapabilityState['state']>> = {
  'console.read': 'supported',
  'console.send': 'supported',
  'lifecycle.gracefulStop': 'supported',
  'config.read': 'supported',
  'config.edit': 'supported',
  'players.count': 'supported',
  'players.list': 'supported',
  inactivityShutdown: 'supported',
};

/**
 * Builds a launch definition for the scripted fake game, a plain Node script the real supervisor can run.
 * @param overrides - Fields to replace.
 * @param probe - The probe definition.
 * @returns The launch definition.
 */
function defaultLaunch(overrides: Partial<LaunchDefinition>, probe: ProbeDefinition): LaunchDefinition {
  return {
    executable: 'node',
    arguments: ['fake-game.mjs'],
    workingDirectory: '.',
    environment: {},
    limits: {},
    ports: [{ name: 'query', protocol: 'tcp', purpose: 'query', exposure: 'loopback', default: 25590 }],
    readiness: { kind: 'log-line', pattern: 'ready', anchored: false, timeoutMs: 60_000 },
    stop: { kind: 'stdin-command', command: 'stop', timeoutMs: 10000 },
    expectedRestartExitCodes: [],
    preStart: { kind: 'none' },
    probe,
    ...overrides,
  };
}

/**
 * Creates the mock adapter: a scripted game with configurable capabilities and launch data, used by
 * core tests in every phase. It is `testOnly`, so the production registry refuses it (ADR 0005 section 10).
 * @param options - Behaviour to change from the defaults.
 * @returns The adapter.
 */
export function createMockAdapter(options: MockAdapterOptions = {}): GameAdapter {
  const probe = options.probe ?? DEFAULT_PROBE;
  const declared = { ...DEFAULT_DECLARED, ...options.declared };
  const descriptor: AdapterDescriptor = {
    adapterId: options.adapterId ?? 'mock',
    name: 'Mock game',
    contractVersion: CONTRACT_VERSION,
    editions: ['mock'],
    implementations: ['scripted'],
    capabilities: capabilityDeclaration(declared),
    downloadHosts: [],
    commands: [{ id: 'mock.say', label: 'Say', permission: 'console' }],
    extensions: [],
    probe,
    testOnly: true,
  };
  return {
    describe: () => descriptor,
    configVersions: [{ version: 1, schema: Type.Object({ motd: Type.String() }) }],
    capabilities(): CapabilityReport {
      const report = capabilityReport();
      for (const [id, state] of Object.entries(declared) as [CapabilityId, CapabilityState['state']][]) {
        report[id] = state === 'supported' ? { state: 'supported' } : state === 'unsupported' ? { state: 'unsupported' } : { state: 'unavailable', reason: 'not_verified' };
      }
      return { ...report, ...options.serverStates };
    },
    buildLaunch(): LaunchDefinition {
      if (options.failBuildLaunch) throw new Error('mock adapter: buildLaunch failed');
      return defaultLaunch(options.launch ?? {}, probe);
    },
    ...(options.omitInformationalCount ? {} : { getInformationalCount: () => Promise.resolve({ status: 'ok' as const, count: 0, source: 'mock' }) }),
    getPlayerList: () => Promise.resolve({ names: [], complete: false }),
  };
}

/**
 * Expands the declared states to the full descriptor record (anything not named is `unsupported`).
 * @param declared - The declared states.
 * @returns A state for every capability.
 */
function capabilityDeclaration(declared: Partial<Record<CapabilityId, CapabilityState['state']>>): AdapterDescriptor['capabilities'] {
  const full = {} as AdapterDescriptor['capabilities'];
  for (const id of Object.keys(capabilityReport()) as CapabilityId[]) full[id] = declared[id] ?? 'unsupported';
  return full;
}
