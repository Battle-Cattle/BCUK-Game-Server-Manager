import type { ServerResponse } from 'node:http';

/**
 * Streaming answers, one JSON value to a line (ADR 0001: the API turns them into SSE). Used by the
 * supervisor's interface and by the holder's socket.
 */

/** How long a client may take to read what it has been sent before it is dropped. */
const STALL_MS = 10_000;

/** Where a stream's items go. */
export interface Sink {
  /** Aborts when the client has gone or was dropped. */
  readonly signal: AbortSignal;
  /**
   * Writes one item, waiting while the client is behind.
   * @param item - What to send.
   * @returns False when the client has gone or was dropped, and nothing more should be sent.
   */
  send(item: unknown): Promise<boolean>;
}

/** Produces the items of one stream, until there are no more or the sink's signal aborts. */
export type StreamSource = (sink: Sink) => Promise<void>;

/**
 * Waits for a response to take what it holds, but not for ever.
 * @param response - The response.
 * @param signal - Aborts when the client has gone.
 * @param stallMs - How long it may take.
 */
function drained(response: ServerResponse, signal: AbortSignal, stallMs: number): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      response.off('drain', done);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(() => {
      response.destroy();
      done();
    }, stallMs);
    response.once('drain', done);
    signal.addEventListener('abort', done, { once: true });
  });
}

/**
 * Answers with a stream. A client that stops reading is dropped, so it holds nothing up.
 * @param response - The response, with nothing sent yet.
 * @param headers - Headers besides the content type.
 * @param source - What to send.
 * @param stallMs - How long the client may take to read; only tests shorten it.
 */
export async function sendStream(response: ServerResponse, headers: Readonly<Record<string, string>>, source: StreamSource, stallMs = STALL_MS): Promise<void> {
  const gone = new AbortController();
  response.once('close', () => { gone.abort(); });
  if (response.destroyed) return;
  response.writeHead(200, { ...headers, 'content-type': 'application/x-ndjson', connection: 'close' });
  response.flushHeaders();
  const sink: Sink = {
    signal: gone.signal,
    send: async (item) => {
      if (gone.signal.aborted || !response.writable) return false;
      if (!response.write(`${JSON.stringify(item)}\n`)) await drained(response, gone.signal, stallMs);
      return !response.destroyed;
    },
  };
  await source(sink);
  // Does nothing for a client that has gone.
  response.end();
}
