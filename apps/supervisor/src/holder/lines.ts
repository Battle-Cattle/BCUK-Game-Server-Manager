import type { Readable } from 'node:stream';

/** The longest line kept, the most a `HolderLine` may hold; the rest of a longer one is dropped. */
export const MAX_LINE = 4096;

/** Takes output as it arrives: a piece of a line, and whether the line ends with it. */
export type Scan = (piece: string, ended: boolean) => void;

/**
 * Splits a stream of output into lines at each newline, keeping only the start of a long one. The rest is
 * dropped rather than passed on as another line, where redaction would no longer see what came before it.
 * @param emit - Takes each line, without its line ending.
 * @param scan - Also gets all of the output, what is dropped from a long line included.
 * @returns `push` for each chunk, and `end` for a last line with no newline.
 */
function lineSplitter(emit: (line: string) => void, scan?: Scan): { push: (chunk: string) => void; end: () => void } {
  let held = '';
  const add = (part: string): void => {
    held += part.slice(0, MAX_LINE - held.length);
  };
  const flush = (): void => {
    emit(held.endsWith('\r') ? held.slice(0, -1) : held);
    held = '';
  };
  return {
    push: (chunk) => {
      const parts = chunk.split('\n');
      const rest = parts.pop() as string;
      for (const part of parts) {
        scan?.(part, true);
        add(part);
        flush();
      }
      scan?.(rest, false);
      add(rest);
    },
    end: () => {
      if (held !== '') flush();
    },
  };
}

/**
 * Reads a stream of UTF-8 output line by line.
 * @param stream - The stream; none when the process was never started.
 * @param onLine - Takes each line; it must not throw.
 * @param scan - Takes all of the output of this stream; it must not throw.
 * @returns When the stream has closed and its last line was passed on.
 */
export function readLines(stream: Readable | null | undefined, onLine: (line: string) => void, scan?: Scan): Promise<void> {
  if (!stream) return Promise.resolve();
  const lines = lineSplitter(onLine, scan);
  stream.setEncoding('utf8');
  stream.on('data', lines.push);
  // A read error ends the stream, which closes it.
  stream.on('error', () => undefined);
  return new Promise((resolve) => {
    stream.once('close', () => {
      lines.end();
      resolve();
    });
  });
}
