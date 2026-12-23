import { request as httpRequest, type IncomingMessage } from 'node:http';

/** The largest response read: far above any list the contract allows. */
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

/** Why no usable answer came back. */
export type TransportProblem = 'unreachable' | 'timeout' | 'invalid-response';

/** An HTTP answer with its parsed JSON body, or why there is none. */
export type Exchange = { readonly status: number; readonly body: unknown } | { readonly problem: TransportProblem };

/** One request to send over the supervisor's socket. */
export interface Outgoing {
  readonly socketPath: string;
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly timeoutMs: number;
}

/**
 * Reads an answer's body up to the size limit and parses it.
 * @param response - The answer.
 * @returns The status and body.
 * @throws {Error} When the body is too large, cut off or not JSON.
 */
async function read(response: IncomingMessage): Promise<Exchange> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response as AsyncIterable<Buffer>) {
    // Parsed to a number for Qlty's lint, which cannot resolve Node's `Buffer` type.
    size += Number.parseInt(String(chunk.length), 10);
    if (size > MAX_RESPONSE_BYTES) throw new Error('too large');
    chunks.push(chunk);
  }
  return { status: response.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown };
}

/**
 * `POST`s one request on a new connection, so a restarted supervisor is never reached through a dead one.
 * @param outgoing - Where and what to send, and the time allowed for the whole exchange.
 * @returns The answer, or why there is none. It never rejects.
 */
export function exchange(outgoing: Outgoing): Promise<Exchange> {
  const { socketPath, path, headers, body, timeoutMs } = outgoing;
  const signal = AbortSignal.timeout(timeoutMs);
  const failed = (problem: TransportProblem): Exchange => ({ problem: signal.aborted ? 'timeout' : problem });
  return new Promise((resolve) => {
    const request = httpRequest({ socketPath, path, method: 'POST', headers, signal, agent: false }, (response) => {
      read(response).then(resolve, () => {
        resolve(failed('invalid-response'));
      });
    });
    // Without this, a `101` answer ends the request with neither a response nor an error.
    request.on('upgrade', (_response, socket) => {
      socket.destroy();
      resolve({ problem: 'invalid-response' });
    });
    request.on('error', () => {
      resolve(failed('unreachable'));
    });
    request.end(body);
  });
}
