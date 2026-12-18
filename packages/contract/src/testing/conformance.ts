import Value from 'typebox/value';
import {
  AdapterDescriptorSchema,
  CAPABILITY_IDS,
  CONTRACT_VERSION,
  InformationalCountSchema,
  LaunchDefinitionSchema,
  PlayerCountResultSchema,
  exceedsDeclaration,
  isInactivityGrade,
  missingBacking,
  type AdapterContext,
  type AdapterServer,
  type GameAdapter,
} from '../index.ts';

/** One failed check: which rule and what is wrong. */
export interface ConformanceFailure {
  readonly check: string;
  readonly message: string;
}

/**
 * Descriptor shape, contract major and capability backing.
 * @param adapter - The adapter.
 * @returns The failures.
 */
function checkDescriptor(adapter: GameAdapter): ConformanceFailure[] {
  const descriptor = adapter.describe();
  if (!Value.Check(AdapterDescriptorSchema, descriptor)) return [{ check: 'descriptor', message: 'the descriptor does not match its schema' }];
  const failures: ConformanceFailure[] = [];
  if (descriptor.contractVersion.major !== CONTRACT_VERSION.major) failures.push({ check: 'contract-version', message: 'unknown contract major version' });
  for (const id of CAPABILITY_IDS) {
    const problem = descriptor.capabilities[id] === 'unsupported' ? undefined : missingBacking(adapter, id);
    if (problem && id !== 'inactivityShutdown') failures.push({ check: 'capability-backing', message: problem });
  }
  return failures;
}

/**
 * Probe rules: a non-zero cache allowance names the test that verified it, and `inactivityShutdown`
 * is declared only with an inactivity-grade probe.
 * @param adapter - The adapter.
 * @returns The failures.
 */
function checkProbe(adapter: GameAdapter): ConformanceFailure[] {
  const { probe, capabilities } = adapter.describe();
  const failures: ConformanceFailure[] = [];
  if (probe.kind !== 'none' && probe.cacheAllowanceMs > 0 && probe.verifiedBy === undefined) {
    failures.push({ check: 'probe', message: 'a non-zero cacheAllowanceMs must name the test that verified it (verifiedBy)' });
  }
  if (capabilities.inactivityShutdown !== 'unsupported' && !isInactivityGrade(probe)) {
    failures.push({ check: 'inactivity-gate', message: 'inactivityShutdown needs a probe that produces inactivity-grade counts' });
  }
  return failures;
}

/**
 * Per-server rules: reports are complete and within the declaration, launch data validates, and a
 * stop strategy of `none` never coexists with a supported inactivity shutdown.
 * @param adapter - The adapter.
 * @param server - A sample server.
 * @returns The failures.
 */
function checkServer(adapter: GameAdapter, server: AdapterServer): ConformanceFailure[] {
  const failures: ConformanceFailure[] = [];
  const report = adapter.capabilities(server);
  const descriptor = adapter.describe();
  for (const id of exceedsDeclaration(descriptor, report)) failures.push({ check: 'capability-report', message: `"${id}" is reported above its declaration` });
  for (const id of CAPABILITY_IDS) {
    if (report[id].state === 'supported') {
      const problem = missingBacking(adapter, id);
      if (problem && id !== 'inactivityShutdown') failures.push({ check: 'capability-backing', message: problem });
    }
  }
  const launch = adapter.buildLaunch(server);
  if (!Value.Check(LaunchDefinitionSchema, launch)) {
    failures.push({ check: 'launch', message: 'the launch definition does not match its schema' });
  } else if (launch.stop.kind === 'none' && report.inactivityShutdown.state === 'supported') {
    failures.push({ check: 'inactivity-gate', message: 'stop strategy none must not coexist with a supported inactivityShutdown' });
  }
  return failures;
}

/**
 * Configuration versions run 1, 2, 3 and each above 1 has an upgrade step.
 * @param adapter - The adapter.
 * @returns The failures.
 */
function checkConfigVersions(adapter: GameAdapter): ConformanceFailure[] {
  const bad = adapter.configVersions.some((entry, index) => entry.version !== index + 1 || (entry.version > 1 && !entry.upgrade));
  return bad ? [{ check: 'config-versions', message: 'configuration versions must run 1, 2, 3 and each above 1 needs an upgrade step' }] : [];
}

/**
 * Adapters can only return an informational count, which has no age and no number when unavailable.
 * @param adapter - The adapter.
 * @param ctx - A context for the call.
 * @param server - A sample server.
 * @returns The failures.
 */
async function checkCounts(adapter: GameAdapter, ctx: AdapterContext, server: AdapterServer): Promise<ConformanceFailure[]> {
  if (!adapter.getInformationalCount) return [];
  const result: unknown = await adapter.getInformationalCount(ctx, server);
  if (!Value.Check(InformationalCountSchema, result) || Value.Check(PlayerCountResultSchema, result)) {
    return [{ check: 'player-count', message: 'an adapter may return only an InformationalCount, never a PlayerCountResult' }];
  }
  return [];
}

/**
 * Runs the offline conformance checks every adapter must pass (ADR 0005 section 10). Returns the
 * failures instead of asserting, so the contract package needs no test runner. Checks that need
 * data later parts introduce (secret redaction in backup plans, the import allowlist, migration
 * fixtures, download hosts) are added by the parts that introduce that data.
 * @param adapter - The adapter under test.
 * @param ctx - A context for calls that need one.
 * @param servers - Sample servers to build launch data and capability reports from.
 * @returns Every failed check; empty when the adapter conforms.
 */
export async function runAdapterConformance(adapter: GameAdapter, ctx: AdapterContext, servers: readonly AdapterServer[]): Promise<ConformanceFailure[]> {
  const failures = [...checkDescriptor(adapter), ...checkProbe(adapter), ...checkConfigVersions(adapter)];
  for (const server of servers) {
    failures.push(...checkServer(adapter, server), ...(await checkCounts(adapter, ctx, server)));
  }
  return failures;
}
