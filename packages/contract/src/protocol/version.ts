import { OPERATIONS, OPERATION_NAMES, type OperationName } from './operations.ts';
import type { ProtocolVersion } from './common.ts';

/** The request header that carries the client's `major.minor`. */
export const PROTOCOL_HEADER = 'x-gsm-protocol';

/** The major this contract speaks (the same as `PROTOCOL_VERSION.major`, kept here so the module has no cycle). */
const CONTRACT_MAJOR = 1;

/**
 * Render a version for the header.
 * @param version - The version to send.
 * @returns `major.minor`.
 */
export function formatProtocol(version: ProtocolVersion): string {
  return `${version.major.toString()}.${version.minor.toString()}`;
}

/**
 * Read a header value.
 * @param value - The raw header value.
 * @returns The version, or undefined when it is not `major.minor`.
 */
export function parseProtocol(value: string | undefined): ProtocolVersion | undefined {
  const match = value === undefined ? null : /^(\d{1,4})\.(\d{1,4})$/u.exec(value);
  if (match?.[1] === undefined || match[2] === undefined) return undefined;
  const major = Number(match[1]);
  return major >= 1 ? { major, minor: Number(match[2]) } : undefined;
}

/** The first minor that has each optional field added after 1.0. Empty at 1.0; a field added later is listed here. */
export type FieldMinors = Partial<Record<OperationName, Readonly<Record<string, number>>>>;
export const FIELD_MINORS: FieldMinors = {};

/**
 * Whether a supervisor that reports `supervisor` has an operation, so a client does not send one it lacks.
 * Additive compatibility holds within one major only, so a different major has none.
 * @param name - The operation.
 * @param supervisor - The version the supervisor reported in `health`.
 * @returns True when the operation can be sent.
 */
export function isOperationAvailable(name: OperationName, supervisor: ProtocolVersion): boolean {
  return supervisor.major === CONTRACT_MAJOR && OPERATIONS[name].sinceMinor <= supervisor.minor;
}

/**
 * The operations a supervisor of this version declares.
 * @param supervisor - The reported version.
 * @returns The operation names the client may send.
 */
export function availableOperations(supervisor: ProtocolVersion): readonly OperationName[] {
  return OPERATION_NAMES.filter((name) => isOperationAvailable(name, supervisor));
}

/**
 * Drop the fields a supervisor of an older minor does not declare, so its strict schema accepts the
 * request. Every field added within a major has a safe default when omitted (ADR 0002 section 7).
 * @param name - The operation.
 * @param request - The request as the newest client built it.
 * @param supervisor - The reported version.
 * @param minors - Which minor added which field (defaults to the contract's own table).
 * @returns A copy without the newer fields.
 */
export function stripNewerFields(name: OperationName, request: Readonly<Record<string, unknown>>, supervisor: ProtocolVersion, minors: FieldMinors = FIELD_MINORS): Record<string, unknown> {
  const added = minors[name] ?? {};
  return Object.fromEntries(Object.entries(request).filter(([field]) => (Object.hasOwn(added, field) ? (added[field] ?? 0) : 0) <= supervisor.minor));
}

