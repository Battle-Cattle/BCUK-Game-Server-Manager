import type { IncomingMessage } from 'node:http';
import { RefusedError } from './refusal.ts';

/**
 * Reads a JSON request body within a size limit. An absent body is `{}`. The declared length is
 * checked first, and the bytes are counted as they arrive, so a lying or chunked request cannot
 * exceed the limit either.
 * @param req - The request.
 * @param maxBytes - The largest body accepted.
 * @returns The parsed value.
 * @throws {RefusedError} `too-large`, `bad-request` (wrong type or invalid JSON).
 */
export async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const declared = Number(req.headers['content-length'] ?? 0);
  if (declared > maxBytes) throw new RefusedError('too-large');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const bytes = chunk as Buffer;
    const length: number = bytes.length;
    size += length;
    if (size > maxBytes) throw new RefusedError('too-large');
    chunks.push(bytes);
  }
  if (size === 0) return {};
  const type = req.headers['content-type'] ?? '';
  if (!/^application\/json\s*(?:;|$)/i.test(type)) throw new RefusedError('bad-request');
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } catch {
    throw new RefusedError('bad-request');
  }
}
