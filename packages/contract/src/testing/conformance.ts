import Value from 'typebox/value';
import {
  AdapterDescriptorSchema,
  CAPABILITY_IDS,
  CONTRACT_VERSION,
  CapabilityStateSchema,
  InformationalCountSchema,
  LaunchDefinitionSchema,
  PlayerCountResultSchema,
  exceedsDeclaration,
  launchCapabilityProblems,
  probePortProblem,
  readinessPortProblem,
  isInactivityGrade,
  type CapabilityReport,
  type LaunchDefinition,
  type ProbeDefinition,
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
 * @returns The failures, and whether the descriptor is usable by the later checks.
 */
function checkDescriptor(adapter: GameAdapter): { failures: ConformanceFailure[]; valid: boolean } {
  const descriptor: unknown = adapter.describe();
  if (!Value.Check(AdapterDescriptorSchema, descriptor)) return { failures: [{ check: 'descriptor', message: 'the descriptor does not match its schema' }], valid: false };
  const failures: ConformanceFailure[] = [];
  if (descriptor.contractVersion.major !== CONTRACT_VERSION.major) failures.push({ check: 'contract-version', message: 'unknown contract major version' });
  for (const id of CAPABILITY_IDS) {
    const problem = descriptor.capabilities[id] === 'unsupported' ? undefined : missingBacking(adapter, id);
    if (problem && id !== 'inactivityShutdown') failures.push({ check: 'capability-backing', message: problem });
  }
  return { failures, valid: true };
}

/**
 * Whether a probe's cache allowance is allowed: a non-zero one names the test that verified it.
 * @param probe - A descriptor or launch probe.
 * @returns True when allowed.
 */
function allowanceVerified(probe: ProbeDefinition): boolean {
  return probe.kind === 'none' || probe.cacheAllowanceMs === 0 || probe.verifiedBy !== undefined;
}

/**
 * Probe rules: a non-zero cache allowance names the test that verified it, and `inactivityShutdown`
 * is declared only with an inactivity-grade probe.
 * @param adapter - The adapter, with a valid descriptor.
 * @returns The failures.
 */
function checkProbe(adapter: GameAdapter): ConformanceFailure[] {
  const { probe, capabilities } = adapter.describe();
  const failures: ConformanceFailure[] = [];
  if (!allowanceVerified(probe)) failures.push({ check: 'probe', message: 'a non-zero cacheAllowanceMs must name the test that verified it (verifiedBy)' });
  if (capabilities.inactivityShutdown !== 'unsupported' && !isInactivityGrade(probe)) {
    failures.push({ check: 'inactivity-gate', message: 'inactivityShutdown needs a probe that produces inactivity-grade counts' });
  }
  return failures;
}

/**
 * The probe a launch carries must name one of its own loopback TCP management or query ports, with
 * a verified cache allowance; port names must be unique.
 * @param launch - The launch definition.
 * @returns The failures.
 */
function checkLaunchProbe(launch: LaunchDefinition): ConformanceFailure[] {
  const failures: ConformanceFailure[] = [];
  const names = launch.ports.map((candidate) => candidate.name);
  if (new Set(names).size !== names.length) failures.push({ check: 'launch', message: 'port names must be unique within a launch' });
  const readinessProblem = readinessPortProblem(launch);
  if (readinessProblem) failures.push({ check: 'launch', message: readinessProblem });
  const { probe } = launch;
  if (probe.kind === 'none') return failures;
  const portProblem = probePortProblem(launch);
  if (portProblem) failures.push({ check: 'probe', message: portProblem });
  if (!allowanceVerified(probe)) failures.push({ check: 'probe', message: 'a launch probe with a non-zero cacheAllowanceMs must name the test that verified it (verifiedBy)' });
  return failures;
}

/**
 * Whether a value has the shape of a capability report: an object with a valid state per capability.
 * @param report - What `capabilities()` returned.
 * @returns The capabilities with no valid state; every one when the report is not an object.
 */
function malformedStates(report: unknown): readonly string[] {
  if (typeof report !== 'object' || report === null) return CAPABILITY_IDS;
  const states = report as Record<string, unknown>;
  return CAPABILITY_IDS.filter((id) => !Value.Check(CapabilityStateSchema, states[id]));
}

/**
 * Type guard: whether a value is a complete capability report.
 * @param report - What `capabilities()` returned.
 * @returns True when every capability has a valid state.
 */
function isCapabilityReport(report: unknown): report is CapabilityReport {
  return malformedStates(report).length === 0;
}

/**
 * Per-server rules that need the launch: a supported graceful stop, count or inactivity shutdown
 * must be backed by it.
 * @param adapter - The adapter.
 * @param report - The server's valid report.
 * @param launch - The server's valid launch.
 * @returns The failures.
 */
function checkLaunchBacking(adapter: GameAdapter, report: CapabilityReport, launch: LaunchDefinition): ConformanceFailure[] {
  const problems = launchCapabilityProblems(adapter, report, launch);
  return problems.map(([id, problem]) => ({ check: id === 'inactivityShutdown' ? 'inactivity-gate' : 'capability-report', message: `${id}: ${problem}` }));
}

/**
 * Builds a sample launch.
 * @param adapter - The adapter.
 * @param server - A sample server.
 * @returns The launch, or a failure when it throws or does not match its schema.
 */
function sampleLaunch(adapter: GameAdapter, server: AdapterServer): { launch: LaunchDefinition } | { failure: ConformanceFailure } {
  try {
    const launch: unknown = adapter.buildLaunch(server);
    if (Value.Check(LaunchDefinitionSchema, launch)) return { launch };
    return { failure: { check: 'launch', message: 'the launch definition does not match its schema' } };
  } catch {
    return { failure: { check: 'launch', message: 'buildLaunch threw for a sample server' } };
  }
}

/**
 * Per-server rules: reports are well formed and within the declaration, launch data validates,
 * and what the report claims is backed by the launch.
 * @param adapter - The adapter, with a valid descriptor.
 * @param server - A sample server.
 * @param report - What `capabilities()` returned for it.
 * @returns The failures.
 */
function checkServer(adapter: GameAdapter, server: AdapterServer, report: unknown): ConformanceFailure[] {
  if (!isCapabilityReport(report)) return [{ check: 'capability-report', message: `malformed or missing states for: ${malformedStates(report).join(', ')}` }];
  const valid = report;
  const failures: ConformanceFailure[] = [];
  for (const id of exceedsDeclaration(adapter.describe(), valid)) failures.push({ check: 'capability-report', message: `"${id}" is reported above its declaration` });
  for (const id of CAPABILITY_IDS) {
    const problem = valid[id].state === 'supported' && id !== 'inactivityShutdown' ? missingBacking(adapter, id) : undefined;
    if (problem) failures.push({ check: 'capability-backing', message: problem });
  }
  const sample = sampleLaunch(adapter, server);
  if ('failure' in sample) return [...failures, sample.failure];
  return [...failures, ...checkLaunchBacking(adapter, valid, sample.launch), ...checkLaunchProbe(sample.launch)];
}

/**
 * Configuration versions run 1, 2, 3 and each above 1 has an upgrade step.
 * @param adapter - The adapter.
 * @returns The failures.
 */
function checkConfigVersions(adapter: GameAdapter): ConformanceFailure[] {
  const bad = adapter.configVersions.length === 0 || adapter.configVersions.some((entry, index) => entry.version - 1 !== index || (entry.version > 1 && !entry.upgrade));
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
 * Runs a check that calls adapter code, turning a throw into a failure so the runner still returns its list.
 * @param check - The check name a throw is reported under.
 * @param run - The check.
 * @param failures - Where a throw is recorded.
 * @returns The check's result, or undefined when it threw.
 */
function attempt<T>(check: string, run: () => T, failures: ConformanceFailure[]): T | undefined {
  try {
    return run();
  } catch (error) {
    failures.push({ check, message: `the adapter threw: ${String(error)}` });
    return undefined;
  }
}

/**
 * The async form of {@link attempt}: a throw or rejection becomes a failure.
 * @param check - The check name a failure is reported under.
 * @param run - The check.
 * @param failures - Where a failure is recorded.
 * @returns The check's result, or undefined when it failed.
 */
async function attemptAsync<T>(check: string, run: () => Promise<T>, failures: ConformanceFailure[]): Promise<T | undefined> {
  try {
    return await run();
  } catch (error) {
    failures.push({ check, message: `the adapter threw: ${String(error)}` });
    return undefined;
  }
}

/**
 * The per-server checks with each adapter call guarded: a throw from `capabilities` is reported
 * under `capability-report`, and a later throw from `describe` under `descriptor`.
 * @param adapter - The adapter, with a valid descriptor.
 * @param server - A sample server.
 * @param failures - Where a throw is recorded.
 * @returns The failures of the checks that ran.
 */
function checkServerGuarded(adapter: GameAdapter, server: AdapterServer, failures: ConformanceFailure[]): ConformanceFailure[] {
  const read = attempt('capability-report', () => ({ report: adapter.capabilities(server) }), failures);
  if (!read) return [];
  return attempt('descriptor', () => checkServer(adapter, server, read.report), failures) ?? [];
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
  const failures: ConformanceFailure[] = [];
  const descriptor = attempt('descriptor', () => checkDescriptor(adapter), failures);
  failures.push(...(descriptor?.failures ?? []), ...checkConfigVersions(adapter));
  const usable = descriptor?.valid === true;
  if (usable) failures.push(...(attempt('descriptor', () => checkProbe(adapter), failures) ?? []));
  for (const server of servers) {
    if (usable) failures.push(...checkServerGuarded(adapter, server, failures));
    failures.push(...((await attemptAsync('player-count', () => checkCounts(adapter, ctx, server), failures)) ?? []));
  }
  return failures;
}
