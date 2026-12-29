import type { HolderLine } from '@gsm/contract/launch';
import { RefusedError } from '../ipc/refusal.ts';
import type { Sink, StreamSource } from '../ipc/stream.ts';
import { readHistory } from './history.ts';

/** How much new output may wait for one client before it is dropped. */
const MAX_QUEUED_CHARS = 1024 * 1024;
/** What a waiting line counts beside its text, so that empty lines are bounded too. */
const LINE_CHARS = 128;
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
 * @param client - Whose lines they are.
 * @returns The last number sent now, or undefined when the client has gone or has been dropped.
 */
async function sendLines(lines: Iterable<HolderLine> | AsyncIterable<HolderLine>, after: number, sink: Sink, client: Client): Promise<number | undefined> {
  let last = after;
  for await (const line of lines) {
    if (line.seq <= last) continue;
    // Too much may have come to wait while this one was taken.
    if (!(await sink.send(line)) || client.dropped) return undefined;
    last = line.seq;
  }
  return last;
}

/** What the feed of one run holds. */
interface Feed {
  readonly clients: Set<Client>;
  directory: string | undefined;
  ended: boolean;
}

/**
 * Wakes every client that waits for more.
 * @param feed - The feed.
 */
function wakeAll(feed: Feed): void {
  for (const client of feed.clients) client.wake?.();
}

/**
 * Queues a line for a client, or drops one that has too much waiting.
 * @param client - The client.
 * @param line - The line.
 */
function offer(client: Client, line: HolderLine): void {
  if (client.dropped) return;
  client.queue.push(line);
  client.chars += line.text.length + LINE_CHARS;
  if (client.chars <= MAX_QUEUED_CHARS) return;
  client.dropped = true;
  client.queue = [];
}

/**
 * Sends a client the log and then what is queued for it, until the stream is over. The client is listed
 * before the log is read, so no line falls between the two.
 * @param feed - The feed.
 * @param client - The client.
 * @param history - The lines of the log after the client's number.
 * @param afterSeq - That number.
 * @param sink - Where they go.
 */
async function serve(feed: Feed, client: Client, history: AsyncIterable<HolderLine>, afterSeq: number, sink: Sink): Promise<void> {
  let last = await sendLines(history, afterSeq, sink, client);
  while (last !== undefined) {
    const lines = await next(client, () => feed.ended, sink.signal);
    if (lines === undefined) return;
    last = await sendLines(lines, last, sink, client);
  }
}

/**
 * Lists a new client and gives its stream.
 * @param feed - The feed.
 * @param afterSeq - Lines up to this number are left out.
 * @returns The stream.
 * @throws {RefusedError} `busy` before the log is open, or with too many clients.
 */
function subscribe(feed: Feed, afterSeq: number): StreamSource {
  const { directory, clients } = feed;
  if (directory === undefined || clients.size >= MAX_CLIENTS) throw new RefusedError('busy');
  const client: Client = { queue: [], chars: 0, dropped: false, wake: undefined };
  clients.add(client);
  return async (sink) => {
    try {
      await serve(feed, client, readHistory(directory, afterSeq, { signal: sink.signal }), afterSeq, sink);
      // Cut off rather than ended, so it is not taken for the end of the game's output.
      if (client.dropped) throw new RefusedError('busy');
    } finally {
      clients.delete(client);
    }
  };
}

/**
 * The feed of one run's console.
 * @returns The feed, with no log yet.
 */
export function createConsoleFeed(): ConsoleFeed {
  const feed: Feed = { clients: new Set(), directory: undefined, ended: false };
  return {
    open: (directory) => {
      feed.directory = directory;
    },
    publish: (line) => {
      for (const client of feed.clients) offer(client, line);
      wakeAll(feed);
    },
    close: () => {
      feed.ended = true;
      wakeAll(feed);
    },
    stream: (afterSeq) => subscribe(feed, afterSeq),
  };
}
