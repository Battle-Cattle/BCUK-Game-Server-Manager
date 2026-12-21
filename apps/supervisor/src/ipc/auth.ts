import { createHash, timingSafeEqual } from 'node:crypto';
import type { Secret } from '@gsm/contract/runtime';

/**
 * SHA-256 of a string, so both sides of the comparison have the same length.
 * @param text - The text to hash.
 * @returns The digest.
 */
function digest(text: string): Buffer {
  return createHash('sha256').update(text).digest();
}

/**
 * Whether an `Authorization` header carries the bearer secret. The comparison is constant time over
 * equal-length digests, so neither the secret's length nor a matching prefix is observable. Node
 * cannot read the peer's identity, so this is defence in depth with the socket's mode and group
 * (ADR 0002 sections 2 and 7).
 * @param header - The raw header value.
 * @param secret - The configured secret.
 * @returns True when the header is `Bearer <secret>`.
 */
export function bearerMatches(header: string | undefined, secret: Secret): boolean {
  const presented = /^Bearer (\S+)$/i.exec(header ?? '')?.[1];
  const equal = timingSafeEqual(digest(presented ?? ''), digest(secret.reveal()));
  return presented !== undefined && equal;
}
