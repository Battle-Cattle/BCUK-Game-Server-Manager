import {
  ErrorResponseSchema,
  formatProtocol,
  isValidResponse,
  OPERATIONS,
  PROTOCOL_HEADER,
  PROTOCOL_VERSION,
  type ErrorCode,
  type OperationName,
} from '@gsm/contract';
import type { Secret } from '@gsm/contract/runtime';
import Value from 'typebox/value';
import { exchange, type Exchange, type TransportProblem } from './transport.ts';

/** The operations answered with one body. The streaming ones arrive with the supervisor's handlers for them. */
export type CallableOperation = Exclude<OperationName, 'streamEvents' | 'streamConsole' | 'streamJob'>;

/**
 * Why a call has no result. `unavailable` means this supervisor does not do the operation, which is not
 * a fault. `invalid-request` means the request could not be written, so nothing was sent. `refused` carries the supervisor's error code. After `unreachable`, `timeout` or
 * `invalid-response`, a request that changes something may or may not have been applied.
 */
export type CallFailure =
  | { readonly problem: 'unavailable' | 'unsupported-version' | 'invalid-request' | TransportProblem }
  | { readonly problem: 'refused'; readonly code: ErrorCode };

/** The answer to a call. */
export type CallResult = { readonly ok: true; readonly value: unknown } | ({ readonly ok: false } & CallFailure);

/**
 * The failure a supervisor's error code means.
 * @param code - The error code.
 * @returns The failure.
 */
function failureOf(code: ErrorCode): CallResult {
  if (code === 'not-implemented') return { ok: false, problem: 'unavailable' };
  if (code === 'unsupported-version') return { ok: false, problem: code };
  return { ok: false, problem: 'refused', code };
}

/**
 * Reads an exchange against the contract. It changes nothing.
 * @param name - The operation.
 * @param answer - What came back.
 * @returns The result.
 */
function read(name: CallableOperation, answer: Exchange): CallResult {
  if ('problem' in answer) return { ok: false, problem: answer.problem };
  const ok = answer.status === 200;
  // A newer minor may add response fields (ADR 0002 section 7): drop those this contract does not know.
  const body = Value.Clean(ok ? OPERATIONS[name].response : ErrorResponseSchema, answer.body);
  if (ok && isValidResponse(name, body)) return { ok, value: body };
  return !ok && Value.Check(ErrorResponseSchema, body) ? failureOf(body.error.code) : { ok: false, problem: 'invalid-response' };
}

/**
 * Reads an exchange, treating an answer that cannot be processed as one the contract does not allow.
 * @param name - The operation.
 * @param answer - What came back.
 * @returns The result.
 */
function interpret(name: CallableOperation, answer: Exchange): CallResult {
  try {
    return read(name, answer);
  } catch {
    // Cleaning a very deeply nested body overflows the stack.
    return { ok: false, problem: 'invalid-response' };
  }
}

/**
 * Prepares a request and writes it as JSON.
 * @param prepare - Makes the request to send.
 * @returns The text, or `undefined` when preparing or writing it throws.
 */
function encode(prepare: () => unknown): string | undefined {
  try {
    return JSON.stringify(prepare());
  } catch {
    return undefined;
  }
}

/** Where one request goes and how long it may take. */
interface Target {
  readonly socketPath: string;
  readonly secret: Secret;
  readonly timeoutMs: number;
}

/**
 * Sends one request once and reads the answer against the contract.
 * @param target - The socket, the bearer secret and the time allowed.
 * @param name - The operation.
 * @param prepare - Makes the request to send.
 * @returns The answer; `invalid-request` when the request cannot be written and nothing was sent.
 */
export async function send(target: Target, name: CallableOperation, prepare: () => unknown): Promise<CallResult> {
  const { socketPath, secret, timeoutMs } = target;
  const headers = {
    authorization: `Bearer ${secret.reveal()}`,
    'content-type': 'application/json',
    [PROTOCOL_HEADER]: formatProtocol(PROTOCOL_VERSION),
  };
  const body = encode(prepare);
  if (body === undefined) return { ok: false, problem: 'invalid-request' };
  // It rejects only when Node will not build the request, such as for a header it cannot hold.
  const answer = await exchange({ socketPath, path: `/v1/${name}`, headers, body, timeoutMs }).catch(() => undefined);
  return answer === undefined ? { ok: false, problem: 'invalid-request' } : interpret(name, answer);
}
