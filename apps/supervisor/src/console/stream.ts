import { setTimeout as sleep } from 'node:timers/promises';
import type { OperationName } from '@gsm/contract';
import type { Caps, HolderLine } from '@gsm/contract/launch';
import type { Logger } from '@gsm/contract/runtime';
import { logDirectory, readHistory } from '../holder/history.ts';
import { holderSocketPath } from '../holder/socket-path.ts';
import { RefusedError } from '../ipc/refusal.ts';
import type { Handler } from '../ipc/router.ts';
import type { Sink, StreamSource } from '../ipc/stream.ts';
import { stored } from '../ipc/stored.ts';
import type { DefinitionStore } from '../store/definitions.ts';
import { holderLines, openHolderConsole } from './holder-stream.ts';

/** How long before a holder, or new output in the log, is looked for again. */
const POLL_MS = 1000;

/** What streaming a console works with. */
export interface ConsoleDeps {
  readonly store: DefinitionStore;
  /** Where the holders keep their logs. */
  readonly gameStateDir: string;
  /** Where the holders' sockets are. */
  readonly consoleDir: string;
  readonly log: Logger;
  /** The policy's caps of a log, which bound what is read of one whatever the game's user has put there. */
  readonly caps: Pick<Caps, 'logFiles' | 'logFileBytes'>;
  /** Only tests shorten it. */
  readonly pollConsoleMs?: number;
}

/** One client's console stream. */
interface Following {
  readonly serverId: string;
  readonly registrationId: string;
  readonly sink: Sink;
  /** The last number sent. */
  last: number;
  /** When the registration was last seen to be there, as `performance.now` counts. */
  checked: number;
}

/**
 * Whether the registration the stream was opened for is still there. Another registration of the ID is
 * another server, whose output is not this client's.
 * @param deps - What streaming works with.
 * @param following - The stream.
 * @returns False when it is gone.
 */
async function registered(deps: ConsoleDeps, following: Following): Promise<boolean> {
  following.checked = performance.now();
  return (await deps.store.read(following.serverId))?.registrationId === following.registrationId;
}

/**
 * Sends the lines the client has not had.
 * @param deps - What streaming works with.
 * @param following - The stream.
 * @param lines - Lines in order.
 * @returns False when the client has gone, or the registration has.
 */
async function forward(deps: ConsoleDeps, following: Following, lines: Iterable<HolderLine> | AsyncIterable<HolderLine>): Promise<boolean> {
  const { serverId, sink } = following;
  for await (const { seq, at, text } of lines) {
    if (seq <= following.last) continue;
    // Looked at during the lines too, which may go on for as long as the holder serves.
    if (performance.now() - following.checked >= (deps.pollConsoleMs ?? POLL_MS) && !(await registered(deps, following))) return false;
    if (!(await sink.send({ serverId, seq, at, text }))) return false;
    following.last = seq;
  }
  return true;
}

/**
 * Looks now and then whether the registration is still there while a source is read: a holder may send
 * nothing for as long as the game says nothing, or for ever, and a log may hold nothing wanted.
 * @param deps - What streaming works with.
 * @param following - The stream.
 * @param done - Aborts when the reading is over.
 * @param gone - Aborted when the registration is no longer there, or cannot be read.
 */
async function watch(deps: ConsoleDeps, following: Following, done: AbortSignal, gone: AbortController): Promise<void> {
  for (;;) {
    try {
      await sleep(deps.pollConsoleMs ?? POLL_MS, undefined, { signal: done });
    } catch {
      return;
    }
    if (!(await registered(deps, following).catch(() => false))) {
      gone.abort();
      return;
    }
  }
}

/**
 * Sends what there is of a server's console now: from its holder while it serves, which goes on until the
 * game's output ends, and otherwise from the log. A recorded exit of the game is not asked about, as the
 * holder may still be reading output then.
 * @param deps - What streaming works with.
 * @param following - The stream.
 * @returns False when the client has gone.
 */
async function pass(deps: ConsoleDeps, following: Following): Promise<boolean> {
  const { serverId, sink } = following;
  const gone = new AbortController();
  const signal = AbortSignal.any([sink.signal, gone.signal]);
  const holder = await openHolderConsole(holderSocketPath(deps.consoleDir, serverId), following.last, signal);
  if (holder === undefined) return true;
  // Looked at again before the first line: another registration may have taken the ID since the last look.
  following.checked = -Infinity;
  const { logFiles, logFileBytes } = deps.caps;
  const lines = holder === 'gone'
    // One more than are kept, for the name a rotation may leave free.
    ? readHistory(logDirectory(deps.gameStateDir, serverId), following.last, { files: logFiles + 1, fileBytes: logFileBytes, signal })
    : holderLines(holder);
  const done = new AbortController();
  const watching = watch(deps, following, done.signal, gone);
  try {
    return await forward(deps, following, lines);
  } finally {
    done.abort();
    await watching;
  }
}

/**
 * Streams a server's console until the client goes or the registration it was asked for does, across
 * starts and stops of the server. No line is sent twice.
 * @param deps - What streaming works with.
 * @param following - The stream.
 */
async function follow(deps: ConsoleDeps, following: Following): Promise<void> {
  const { sink } = following;
  while (!sink.signal.aborted) {
    if (!(await registered(deps, following))) return;
    if (!(await pass(deps, following))) return;
    await sleep(deps.pollConsoleMs ?? POLL_MS, undefined, { signal: sink.signal }).catch(() => undefined);
  }
}

/**
 * `streamConsole`.
 * @param deps - What streaming works with.
 * @param serverId - The server.
 * @param afterSeq - Lines up to this number are left out.
 * @returns The stream.
 * @throws {RefusedError} `unknown-server`, or `conflict` for a record that cannot be used.
 */
async function streamConsole(deps: ConsoleDeps, serverId: string, afterSeq = -1): Promise<StreamSource> {
  const record = await stored(deps.log, serverId, () => deps.store.read(serverId));
  if (record === undefined) throw new RefusedError('unknown-server');
  const { registrationId } = record;
  return (sink) => follow(deps, { serverId, registrationId, sink, last: afterSeq, checked: 0 });
}

/**
 * The handler for a server's console output.
 * @param deps - Store, the holders' directories and logger.
 * @returns The handler, for the local interface.
 */
export function consoleHandlers(deps: ConsoleDeps): Readonly<Partial<Record<OperationName, Handler>>> {
  // The router has checked the request against the operation's schema before a handler sees it.
  return { streamConsole: (request) => streamConsole(deps, request['serverId'] as string, request['afterSeq'] as number | undefined) };
}
