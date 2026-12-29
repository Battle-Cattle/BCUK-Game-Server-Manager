import type { HolderLine } from '@gsm/contract/launch';
import { RefusedError } from '../ipc/refusal.ts';
import type { Sink, StreamSource } from '../ipc/stream.ts';
import { readHistory } from './history.ts';

/** How much new output may wait for one client before it is dropped. */
const MAX_QUEUED_CHARS = 1024 * 1024;
/** The most clients of the console at once, well below the socket's connections, so a stop can still be asked. */
const MAX_CLIENTS = 4;

/** The console of one run, as its clients see it. */
export interface ConsoleFeed {
  /**
   * Says where the log is, once it is open.
   * @param directory - The server's log directory.
   */
  open(directory: string): void;
  /**
   * Passes a new line, already stored, to every client. It never waits for one.
   * @param line - The line.
   */
  publish(line: HolderLine): void;
  /** No more lines come: clients get what is queued and their streams end. */
  close(): void;
  /**
   * A stream of the lines after a number: the log's first, then new ones.
   * @param afterSeq - Lines up to this number are left out; -1 for all.
   * @returns The stream.
   * @throws {RefusedError} `busy` before the log is open, or with too many clients.
   */
  stream(afterSeq: number): StreamSource;
}

/** A client's new lines, waiting to be sent. */
interface Client {
  queue: HolderLine[];
  chars: number;
  /** Set when too much waited, so lines are missing and the stream must end. */
  dropped: boolean;
  wake: (() => void) | undefined;
}

/**
 * Takes what is queued, or waits for more.
 * @param client - The client.
 * @param ended - Whether no more will come.
 * @param signal - Aborts when the client has gone.
 * @returns The lines, or undefined when the stream is over.
 */
async function next(client: Client, ended: () => boolean, signal: AbortSignal): Promise<HolderLine[] | undefined> {
  while (client.queue.length === 0 && !client.dropped && !ended() && !signal.aborted) {
    await new Promise<void>((resolve) => {
      const wake = (): void => {
        signal.removeEventListener('abort', wake);
        resolve();
      };
      client.wake = wake;
      signal.addEventListener('abort', wake, { once: true });
    });
  }
  if (client.dropped || signal.aborted || client.queue.length === 0) return undefined;
  client.chars = 0;
  return client.queue.splice(0);
}

/**
 * Sends lines after a number.
 * @param lines - The lines, in order.
 * @param after - The last number sent.
 * @param sink - Where they go.
 * @returns The last number sent now, or undefined when the client has gone.
 */
async function sendLines(lines: Iterable<HolderLine>, after: number, sink: Sink): Promise<number | undefined> {
  let last = after;
  for (const line of lines) {
    if (line.seq <= last) continue;
    if (!(await sink.send(line))) return undefined;
    last = line.seq;
  }
  return last;
}

/**
 * The feed of one run's console.
 * @returns The feed, with no log yet.
 */
export function createConsoleFeed(): ConsoleFeed {
  const clients = new Set<Client>();
  let directory: string | undefined;
  let ended = false;
  const wakeAll = (): void => {
    for (const client of clients) client.wake?.();
  };
  const serve = async (client: Client, log: string, afterSeq: number, sink: Sink): Promise<void> => {
    // Listed before the log is read, so no line falls between the two.
    let last = await sendLines(readHistory(log, afterSeq), afterSeq, sink);
    while (last !== undefined) {
      const lines = await next(client, () => ended, sink.signal);
      if (lines === undefined) return;
      last = await sendLines(lines, last, sink);
    }
  };
  return {
    open: (log) => {
      directory = log;
    },
    publish: (line) => {
      for (const client of clients) {
        if (client.dropped) continue;
        client.queue.push(line);
        client.chars += line.text.length;
        if (client.chars > MAX_QUEUED_CHARS) {
          client.dropped = true;
          client.queue = [];
        }
      }
      wakeAll();
    },
    close: () => {
      ended = true;
      wakeAll();
    },
    stream: (afterSeq) => {
      const log = directory;
      if (log === undefined || clients.size >= MAX_CLIENTS) throw new RefusedError('busy');
      const client: Client = { queue: [], chars: 0, dropped: false, wake: undefined };
      clients.add(client);
      return async (sink) => {
        try {
          await serve(client, log, afterSeq, sink);
        } finally {
          clients.delete(client);
        }
      };
    },
  };
}
