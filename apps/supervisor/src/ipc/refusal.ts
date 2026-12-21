import { PROTOCOL_VERSION, type ErrorCode, type ErrorResponse } from '@gsm/contract';

/** The HTTP status for each error code (ADR 0002 section 7). */
export const STATUS: Readonly<Record<ErrorCode, number>> = {
  'bad-request': 400,
  unauthorized: 401,
  'too-large': 413,
  'rate-limited': 429,
  'unknown-server': 404,
  'unknown-operation': 404,
  conflict: 409,
  busy: 503,
  refused: 403,
  timeout: 408,
  'not-implemented': 501,
  'unsupported-version': 426,
  internal: 500,
};

/** The fixed message for each code. It never carries a request value or a secret. */
const MESSAGE: Readonly<Record<ErrorCode, string>> = {
  'bad-request': 'The request is malformed or does not match the operation.',
  unauthorized: 'The request is not authorised.',
  'too-large': 'The request is too large.',
  'rate-limited': 'Too many requests.',
  'unknown-server': 'No such server.',
  'unknown-operation': 'No such operation.',
  conflict: 'The request conflicts with the current state.',
  busy: 'The supervisor is busy; try again.',
  refused: 'The request was refused.',
  timeout: 'The request took too long.',
  'not-implemented': 'This operation is not implemented yet.',
  'unsupported-version': 'The protocol version is not supported.',
  internal: 'The supervisor failed to handle the request.',
};

/** A request the supervisor refuses; the pipeline turns it into an error body and one audit line. */
export class RefusedError extends Error {
  readonly code: ErrorCode;

  /**
   * @param code - The error code the client acts on.
   */
  constructor(code: ErrorCode) {
    super(MESSAGE[code]);
    this.code = code;
  }
}

/**
 * The error body for a code. `unsupported-version` lists the version the supervisor speaks.
 * @param code - The error code.
 * @returns The body to send.
 */
export function errorBody(code: ErrorCode): ErrorResponse {
  const error = { code, message: MESSAGE[code] };
  return { error: code === 'unsupported-version' ? { ...error, supported: { ...PROTOCOL_VERSION } } : error };
}
