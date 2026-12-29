import { request, type IncomingMessage } from 'node:http';
import { PROTOCOL_VERSION } from '@gsm/contract';
import { parseHolderLine, type HolderLine } from '@gsm/contract/launch';

/** Reading a holder's console stream. */

/** How long a holder may take to start answering. */
const ANSWER_MS = 5000;
/** Above any whole entry. The game's user serves this socket, so what it sends is bounded. */
const MAX_LINE_CHARS = 64 * 1024;

/**
 * Asks a holder for its console.
 * @param path - The holder's socket.
 * @param afterSeq - Lines up to this number are left out; -1 for all.
 * @param signal - Aborts the stream.
 * @returns The answer while it streams, `gone` when nothing listens on the socket, or undefined when the
 *   holder does not give its console now.
 */
export function openHolderConsole(path: string, afterSeq: number, signal: AbortSignal): Promise<IncomingMessage | 'gone' | undefined> {
  return new Promise((resolve) => {
    const sent = request({ socketPath: path, method: 'POST', path: '/v1/console', signal }, (response) => {
      clearTimeout(timer);
      // An error once it streams ends the reading; without a listener it would end the process.
      response.on('error', () => undefined);
      if (response.statusCode === 200) {
        resolve(response);
        return;
      }
      response.destroy();
      resolve(undefined);
    });
    const timer = setTimeout(() => { sent.destroy(new Error('no answer')); }, ANSWER_MS);
    sent.on('error', (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      resolve(error.code === 'ENOENT' || error.code === 'ECONNREFUSED' ? 'gone' : undefined);
    });
    sent.end(JSON.stringify({ protocol: PROTOCOL_VERSION, ...(afterSeq < 0 ? {} : { afterSeq }) }));
  });
}

/**
 * The entries of whole lines of a stream.
 * @param parts - The lines.
 * @returns The entries up to the first line that is not one, and whether all were.
 */
function parsed(parts: readonly string[]): { lines: HolderLine[]; whole: boolean } {
  const lines: HolderLine[] = [];
  for (const part of parts) {
    const line = part.length > MAX_LINE_CHARS ? undefined : parseHolderLine(part);
    if (line === undefined) return { lines, whole: false };
    lines.push(line);
  }
  return { lines, whole: true };
}

/**
 * The entries of a console stream, until it ends, breaks off or sends something that is not one.
 * @param response - The streaming answer.
 * @yields Each entry.
 */
export async function* holderLines(response: IncomingMessage): AsyncGenerator<HolderLine, void> {
  let held = '';
  response.setEncoding('utf8');
  try {
    for await (const chunk of response as AsyncIterable<string>) {
      const parts = (held + chunk).split('\n');
      held = parts.pop() as string;
      const { lines, whole } = parsed(parts);
      yield* lines;
      if (!whole || held.length > MAX_LINE_CHARS) return;
    }
  } catch {
    // Cut off: whoever reads asks again from the last number they got.
  } finally {
    response.destroy();
  }
}
