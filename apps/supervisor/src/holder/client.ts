import { request } from 'node:http';
import { PROTOCOL_VERSION, type ErrorCode } from '@gsm/contract';
import { holderRefusal, type HolderOperation } from '@gsm/contract/launch';

/** The most of an answer that is read: above the largest attestation. */
const MAX_ANSWER_BYTES = 8 * 1024 * 1024;

/**
 * What came of asking a holder. `gone` means nothing listens on the socket; `no-answer` that something may,
 * but no usable answer came, so the request may or may not have been carried out.
 */
export type HolderAnswer =
  | { readonly kind: 'ok'; readonly body: unknown }
  | { readonly kind: 'refused'; readonly code: ErrorCode }
  | { readonly kind: 'gone' }
  | { readonly kind: 'no-answer' };

/**
 * Whether a connection failed because nobody listens.
 * @param error - What the socket reported.
 * @returns True for no socket file, or one nobody listens on.
 */
export function nobodyListens(error: unknown): boolean {
  const { code } = error as NodeJS.ErrnoException;
  return code === 'ENOENT' || code === 'ECONNREFUSED';
}

/**
 * Reads an answer.
 * @param status - The HTTP status.
 * @param text - The body.
 * @returns What it says.
 */
function readAnswer(status: number | undefined, text: string): HolderAnswer {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return { kind: 'no-answer' };
  }
  if (status === 200) return { kind: 'ok', body };
  const code = holderRefusal(body);
  return code === undefined ? { kind: 'no-answer' } : { kind: 'refused', code };
}

/**
 * Sends one request of `HOLDER_OPERATIONS` to a holder. It never rejects.
 * @param path - The holder's socket.
 * @param operation - The operation.
 * @param fields - The request without its protocol version.
 * @param timeoutMs - How long to wait for the answer.
 * @returns The answer. A body of an `ok` one is not yet checked against the operation's schema.
 */
export function askHolder(path: string, operation: HolderOperation, fields: object, timeoutMs: number): Promise<HolderAnswer> {
  return new Promise((resolve) => {
    const failed = (error: unknown): void => { resolve({ kind: nobodyListens(error) ? 'gone' : 'no-answer' }); };
    const sent = request({ socketPath: path, method: 'POST', path: `/v1/${operation}`, signal: AbortSignal.timeout(timeoutMs) }, (response) => {
      const chunks: Buffer[] = [];
      let length = 0;
      response.on('data', (chunk: Buffer) => {
        length += chunk.length;
        if (length > MAX_ANSWER_BYTES) response.destroy(new Error('the answer is too large'));
        else chunks.push(chunk);
      });
      response.on('error', failed);
      response.on('end', () => { resolve(readAnswer(response.statusCode, Buffer.concat(chunks).toString('utf8'))); });
    });
    sent.on('error', failed);
    sent.end(JSON.stringify({ ...fields, protocol: PROTOCOL_VERSION }));
  });
}
