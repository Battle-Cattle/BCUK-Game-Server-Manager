import Value from 'typebox/value';
import { probePortProblem, readinessPortProblem } from '../adapter/adapter.ts';
import type { LaunchDefinition, ProbeDefinition } from '../adapter/launch.ts';
import { RegistrationSchema, type Registration } from '../protocol/registration.ts';
import type { Caps, Policy } from './policy.ts';

/** Why a registration is refused: fixed text, so a refusal never repeats a value from the request. */
export const REFUSALS = {
  schema: 'the registration does not match the schema',
  runtime: 'the executable is not a registered runtime',
  environment: 'an environment name is not allowed',
  limits: 'a resource limit is above its cap',
  stopTimeout: 'the stop timeout is above its cap',
  duplicatePort: 'two ports have the same name',
  readinessPort: 'the readiness port is not declared',
  probePort: 'the probe port is not a declared loopback TCP management or query port',
  probeTiming: 'a probe time is above its cap',
  probeUnverified: 'a probe cache allowance or bypass request has no verification test',
  duplicateJob: 'two jobs, or two options of a job, have the same name',
} as const;
export type Refusal = (typeof REFUSALS)[keyof typeof REFUSALS];

export type ValidationResult = { readonly ok: true; readonly registration: Registration } | { readonly ok: false; readonly reason: Refusal };

/** One rule: the refusal it gives when a definition breaks it under a policy. */
type Check = (definition: LaunchDefinition, policy: Policy) => Refusal | undefined;

/**
 * Whether a value is present and above its cap.
 * @param value - The requested value, if any. An omitted one asks for no per-server limit.
 * @param cap - The highest value allowed.
 * @returns True when it must be refused.
 */
function above(value: number | undefined, cap: number): boolean {
  return value !== undefined && value > cap;
}

/**
 * The executable is a name in the runtimes registry. The schema already refuses a separator, `.` and `..`.
 * @param definition - The launch definition.
 * @param policy - The policy.
 * @returns A refusal for an unregistered name.
 */
const checkRuntime: Check = (definition, policy) => (Object.hasOwn(policy.runtimes, definition.executable) ? undefined : REFUSALS.runtime);

/**
 * Every environment name is on the allowlist.
 * @param definition - The launch definition.
 * @param policy - The policy.
 * @returns A refusal for any other name.
 */
const checkEnvironment: Check = (definition, policy) =>
  Object.keys(definition.environment).every((name) => policy.environment.includes(name)) ? undefined : REFUSALS.environment;

/**
 * The per-server limits are within their caps.
 * @param definition - The launch definition.
 * @param policy - The policy.
 * @returns A refusal for a limit above its cap.
 */
const checkLimits: Check = (definition, policy) => {
  const { limits } = definition;
  const { caps } = policy;
  const over = above(limits.memoryMb, caps.memoryMb) || above(limits.tasks, caps.tasks) || above(limits.cpuWeight, caps.cpuWeight);
  return over ? REFUSALS.limits : undefined;
};

/**
 * The graceful stop's timeout is within its cap.
 * @param definition - The launch definition.
 * @param policy - The policy.
 * @returns A refusal for a longer timeout.
 */
const checkStop: Check = (definition, policy) =>
  definition.stop.kind !== 'none' && definition.stop.timeoutMs > policy.caps.stopTimeoutMs ? REFUSALS.stopTimeout : undefined;

/**
 * Port names identify ports, so each is used once.
 * @param definition - The launch definition.
 * @returns A refusal for a repeated name.
 */
const checkPortNames: Check = (definition) =>
  new Set(definition.ports.map((port) => port.name)).size === definition.ports.length ? undefined : REFUSALS.duplicatePort;

/**
 * A port-listening readiness signal names a declared port (the adapter contract's own rule). A log-line
 * pattern needs no check: it is matched as a literal and is never compiled as a regular expression.
 * @param definition - The launch definition.
 * @returns A refusal for an undeclared port.
 */
const checkReadiness: Check = (definition) => (readinessPortProblem(definition) === undefined ? undefined : REFUSALS.readinessPort);

/**
 * Whether a probe's times are within their caps.
 * @param probe - A real probe.
 * @param caps - The caps.
 * @returns True when one is above its cap.
 */
function probeTooSlow(probe: Exclude<ProbeDefinition, { kind: 'none' }>, caps: Caps): boolean {
  return probe.requestTimeoutMs > caps.probeRequestTimeoutMs || probe.maxAgeMs > caps.probeMaxAgeMs || probe.cacheAllowanceMs > caps.probeCacheAllowanceMs;
}

/**
 * The probe asks a port the adapter contract allows (declared, loopback, TCP, management or query), within
 * its caps, and names the test behind any freshness claim
 * (ADR 0005 section 6).
 * @param definition - The launch definition.
 * @param policy - The policy.
 * @returns The first refusal that applies.
 */
const checkProbe: Check = (definition, policy) => {
  const { probe } = definition;
  const { caps } = policy;
  if (probe.kind === 'none') return undefined;
  if (probePortProblem(definition) !== undefined) return REFUSALS.probePort;
  if (probeTooSlow(probe, caps)) return REFUSALS.probeTiming;
  const claims = probe.cacheAllowanceMs > 0 || probe.cacheBypassRequest !== undefined;
  return claims && probe.verifiedBy === undefined ? REFUSALS.probeUnverified : undefined;
};

/** The closed list of checks beyond the schema. */
const CHECKS: readonly Check[] = [checkRuntime, checkEnvironment, checkLimits, checkStop, checkPortNames, checkReadiness, checkProbe];

/**
 * Whether two items share a name.
 * @param items - Named items.
 * @returns True when a name is used twice.
 */
function repeats(items: readonly { readonly name: string }[]): boolean {
  return new Set(items.map((item) => item.name)).size !== items.length;
}

/**
 * Validates a registration against the schema and the policy. The supervisor runs it before storing a
 * definition and the holder again before running one (ADR 0002 D5). Paths are checked lexically only:
 * symbolic links and directory identity are checked where the directories are opened. Of its jobs only
 * the names are checked (the rest is #154), so a result with jobs is not yet approved by the policy.
 * @param registration - The untrusted registration data.
 * @param policy - The policy from the root-owned file, never from the data being checked.
 * @returns The typed registration, or the first refusal.
 */
export function validateRegistration(registration: unknown, policy: Policy): ValidationResult {
  if (!Value.Check(RegistrationSchema, registration)) return { ok: false, reason: REFUSALS.schema };
  for (const check of CHECKS) {
    const reason = check(registration.definition, policy);
    if (reason !== undefined) return { ok: false, reason };
  }
  const jobs = registration.jobs ?? [];
  if (repeats(jobs) || jobs.some((job) => repeats(job.options))) return { ok: false, reason: REFUSALS.duplicateJob };
  return { ok: true, registration };
}
