import { createHash } from 'node:crypto';
import type { Registration } from '../protocol/registration.ts';

/**
 * JSON with every object's keys in one fixed order, so equal data always gives equal text. Array order
 * is kept, and an absent or undefined property is left out.
 * @param value - JSON data.
 * @returns The canonical text.
 */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => canonical(item)).join(',')}]`;
  if (typeof value !== 'object' || value === null) return JSON.stringify(value);
  const members = Object.entries(value)
    .filter(([, member]) => member !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([key, member]) => `${JSON.stringify(key)}:${canonical(member)}`);
  return `{${members.join(',')}}`;
}

/**
 * The launch-definition hash (ADR 0002): SHA-256 over the whole registration (launch definition, console
 * filter, directory roots and jobs), so a change to any of them is a different definition.
 * @param registration - A validated registration.
 * @returns 64 lower-case hex characters.
 */
export function definitionHash(registration: Registration): string {
  return createHash('sha256').update(canonical(registration)).digest('hex');
}
