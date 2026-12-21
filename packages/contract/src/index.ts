/**
 * The supervisor's local protocol version (ADR 0002 section 7). The API sends it; the supervisor
 * refuses a client whose major version it does not know. Changes within a major are additive.
 */
export const PROTOCOL_VERSION = { major: 1, minor: 0 } as const;

export * from './adapter/adapter.ts';
export * from './adapter/capabilities.ts';
export * from './adapter/launch.ts';
export * from './adapter/player-count.ts';
export * from './activity/details.ts';
export * from './activity/events.ts';
export * from './activity/redact.ts';
export * from './protocol/index.ts';
