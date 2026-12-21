import Value from 'typebox/value';
import { OPERATIONS, type OperationName } from './operations.ts';

/**
 * Whether a name is one of the closed operation set. Own properties only, so `constructor` or
 * `__proto__` are not operations.
 * @param name - The candidate name (for example a path segment).
 * @returns True when it names an operation.
 */
export function isOperationName(name: string): name is OperationName {
  return Object.hasOwn(OPERATIONS, name);
}

/**
 * Whether a request body matches an operation's request schema. Every schema refuses unknown fields.
 * @param name - The operation.
 * @param body - The parsed JSON body.
 * @returns True when the body is acceptable.
 */
export function isValidRequest(name: OperationName, body: unknown): boolean {
  return Value.Check(OPERATIONS[name].request, body);
}

/**
 * Whether a response body matches an operation's response schema, so a server can be tested against the contract it publishes.
 * @param name - The operation.
 * @param body - The response body.
 * @returns True when the body is what the contract says the operation returns.
 */
export function isValidResponse(name: OperationName, body: unknown): boolean {
  return Value.Check(OPERATIONS[name].response, body);
}
