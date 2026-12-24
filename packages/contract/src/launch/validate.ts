import Value from 'typebox/value';
import { probePortProblem, readinessPortProblem } from '../adapter/adapter.ts';
import type { LaunchDefinition, ProbeDefinition } from '../adapter/launch.ts';
import type { JobDefinition } from '../protocol/jobs.ts';
import { RegistrationSchema, type Registration } from '../protocol/registration.ts';
import type { Caps, Policy } from './policy.ts';

/** Why a registration is refused: fixed text, so a refusal never repeats a value from the request. */
export const REFUSALS = {
  schema: 'the registration does not match the schema',
  runtime: 'the executable is not a registered runtime',
  environment: 'an environment name is not allowed',
  limits: 'a resource limit is above its cap',
  stopTimeout: 'the stop timeout is above its cap',
  startupTimeout: 'the startup timeout is above its cap',
  duplicatePort: 'two ports have the same name',
  readinessPort: 'the readiness port is not declared',
  probePort: 'the probe port is not a declared loopback TCP management or query port',
  probeTiming: 'a probe time is above its cap',
  probeUnverified: 'a probe cache allowance or bypass request has no verification test',
  duplicateJob: 'two jobs, or two options of a job, have the same name',
  jobArguments: 'a job has more arguments than a launch may',
  noToolRegistry: 'the policy has no tool registry, so no job is allowed',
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
 * Whether every environment name is on the allowlist.
 * @param environment - The variables asked for.
 * @param policy - The policy.
 * @returns True when all are allowed.
 */
function allowedNames(environment: LaunchDefinition['environment'], policy: Policy): boolean {
  return Object.keys(environment).every((name) => policy.environment.includes(name));
}

/**
 * Whether resource limits are within their caps.
 * @param limits - The limits asked for.
 * @param caps - The caps.
 * @returns True when none is above its cap.
 */
function withinCaps(limits: LaunchDefinition['limits'], caps: Caps): boolean {
  return !above(limits.memoryMb, caps.memoryMb) && !above(limits.tasks, caps.tasks) && !above(limits.cpuWeight, caps.cpuWeight);
}

/**
 * Every environment name is on the allowlist.
 * @param definition - The launch definition.
 * @param policy - The policy.
 * @returns A refusal for any other name.
 */
const checkEnvironment: Check = (definition, policy) => (allowedNames(definition.environment, policy) ? undefined : REFUSALS.environment);

/**
 * The per-server limits are within their caps.
 * @param definition - The launch definition.
 * @param policy - The policy.
 * @returns A refusal for a limit above its cap.
 */
const checkLimits: Check = (definition, policy) => (withinCaps(definition.limits, policy.caps) ? undefined : REFUSALS.limits);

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
 * The startup timeout is within its cap, and a port-listening readiness signal names a declared port (the
 * adapter contract's own rule). A log-line pattern needs no check: it is matched as a literal and is never
 * compiled as a regular expression.
 * @param definition - The launch definition.
 * @param policy - The policy.
 * @returns A refusal for a timeout above its cap or an undeclared port.
 */
const checkReadiness: Check = (definition, policy) => {
  if (definition.readiness.timeoutMs > policy.caps.startupTimeoutMs) return REFUSALS.startupTimeout;
  return readinessPortProblem(definition) === undefined ? undefined : REFUSALS.readinessPort;
};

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

/** The most arguments one run may have, as for a launch definition. */
const MAX_ARGUMENTS = 256;

/**
 * Whether two items share a name.
 * @param items - Named items.
 * @returns True when a name is used twice.
 */
function repeats(items: readonly { readonly name: string }[]): boolean {
  return new Set(items.map((item) => item.name)).size !== items.length;
}

/**
 * The policy's rules for one job: the same environment allowlist and caps as the game, and no more
 * arguments than a launch may have, even with every option picked.
 * @param job - The job.
 * @param policy - The policy.
 * @returns The first refusal that applies.
 */
function checkJob(job: JobDefinition, policy: Policy): Refusal | undefined {
  if (repeats(job.options)) return REFUSALS.duplicateJob;
  if (!allowedNames(job.environment, policy)) return REFUSALS.environment;
  if (!withinCaps(job.limits, policy.caps)) return REFUSALS.limits;
  const every = [...job.arguments, ...job.options.flatMap((option) => option.arguments)];
  return every.length > MAX_ARGUMENTS ? REFUSALS.jobArguments : undefined;
}

/**
 * The rules for a registration's jobs. Whether their tools are registered is the supervisor's to check.
 * @param jobs - The jobs.
 * @param policy - The policy.
 * @returns The first refusal that applies.
 */
function checkJobs(jobs: readonly JobDefinition[], policy: Policy): Refusal | undefined {
  if (repeats(jobs)) return REFUSALS.duplicateJob;
  if (jobs.length > 0 && policy.tools === undefined) return REFUSALS.noToolRegistry;
  for (const job of jobs) {
    const reason = checkJob(job, policy);
    if (reason !== undefined) return reason;
  }
  return undefined;
}

/**
 * Validates a registration against the schema and the policy. The supervisor runs it before storing a
 * definition and the holder again before running one (ADR 0002 D5). Paths are checked lexically only:
 * symbolic links and directory identity are checked where the directories are opened, and a job's tool
 * where the tool registry is read.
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
  const reason = checkJobs(registration.jobs ?? [], policy);
  return reason === undefined ? { ok: true, registration } : { ok: false, reason };
}
