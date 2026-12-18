import Type, { type Static } from 'typebox';

/** The closed core capability list (ADR 0005 section 4). A new id is a contract change. */
export const CAPABILITY_IDS = [
  'console.read',
  'console.send',
  'lifecycle.gracefulStop',
  'install',
  'import',
  'version.detect',
  'update.check',
  'update.manual',
  'config.read',
  'config.edit',
  'players.count',
  'players.list',
  'players.manage',
  'worlds',
  'plugins',
  'mods',
  'backup.stopped',
  'backup.live',
  'inactivityShutdown',
] as const;
export type CapabilityId = (typeof CAPABILITY_IDS)[number];

/** Why a capability is unavailable right now (ADR 0005 section 4); closed so a client can act on it. */
export const CAPABILITY_REASONS = [
  'management_connection_down',
  'version_too_old',
  'runtime_missing',
  'supervisor_too_old',
  'not_verified',
  'stopped_only',
  'server_pauses_when_empty',
] as const;
export type CapabilityReason = (typeof CAPABILITY_REASONS)[number];

/** `supported` works now; `unavailable` is shown disabled with its reason; `unsupported` is hidden (ADR 0005 section 4). */
export const CapabilityStateSchema = Type.Union([
  Type.Object({ state: Type.Literal('supported') }, { additionalProperties: false }),
  Type.Object(
    { state: Type.Literal('unavailable'), reason: Type.Enum(CAPABILITY_REASONS) },
    { additionalProperties: false },
  ),
  Type.Object({ state: Type.Literal('unsupported') }, { additionalProperties: false }),
]);
export type CapabilityState = Static<typeof CapabilityStateSchema>;

/** Every capability with an explicit state; an absent capability is never inferred (spec 8). */
export type CapabilityReport = Record<CapabilityId, CapabilityState>;

/** The state of a capability the adapter never offers. Frozen because every default entry shares it. */
export const UNSUPPORTED: CapabilityState = Object.freeze({ state: 'unsupported' as const });

/** The stable codes a refused capability call carries (ADR 0005 section 4). */
export type CapabilityErrorCode = 'capability_unavailable' | 'capability_unsupported';

/** Raised when a capability that is not `supported` is called; the message names the capability and reason only. */
export class CapabilityError extends Error {
  readonly code: CapabilityErrorCode;
  readonly capability: CapabilityId;

  /**
   * @param capability - The capability that was called.
   * @param state - Its non-supported state.
   */
  constructor(capability: CapabilityId, state: CapabilityState) {
    super(
      state.state === 'unavailable'
        ? `capability "${capability}" is unavailable: ${state.reason}`
        : `capability "${capability}" is not supported`,
    );
    this.name = 'CapabilityError';
    this.code = state.state === 'unavailable' ? 'capability_unavailable' : 'capability_unsupported';
    this.capability = capability;
  }
}

/**
 * Builds a report in which every capability is `unsupported` except those given.
 * @param states - The states to set.
 * @returns A complete report.
 */
export function capabilityReport(states: Partial<Record<CapabilityId, CapabilityState>> = {}): CapabilityReport {
  const report = {} as CapabilityReport;
  for (const id of CAPABILITY_IDS) report[id] = states[id] ?? UNSUPPORTED;
  return report;
}

/**
 * Refuses a call to a capability that is not `supported`.
 * @param report - The server's capability report.
 * @param capability - The capability about to be used.
 * @throws {CapabilityError} With `capability_unavailable` or `capability_unsupported`.
 */
export function requireCapability(report: CapabilityReport, capability: CapabilityId): void {
  const state = report[capability];
  if (state.state !== 'supported') throw new CapabilityError(capability, state);
}
