/**
 * The supervisor's local protocol version (ADR 0002 section 7). The API sends it; the supervisor
 * refuses a client whose major version it does not know. Changes within a major are additive.
 */
export const PROTOCOL_VERSION = { major: 1, minor: 0 } as const;
