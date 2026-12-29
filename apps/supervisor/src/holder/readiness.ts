import type { ChildProcess } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import type { LaunchDefinition } from '@gsm/contract';
import type { Logger } from '@gsm/contract/runtime';
import { identifyOwnProcess, type OwnProcess } from '../identity/proc.ts';
import type { Scan } from './lines.ts';
import { listensOn } from './listening.ts';
import type { RunLog } from './record.ts';
import { plain, plainPieces } from './redact.ts';
import { running } from './stops.ts';

/** What a definition says of readiness. */
export type ReadinessSubject = Pick<LaunchDefinition, 'readiness' | 'ports'>;

/** How often a port is looked for, and how soon a failed write or identification is tried again. */
const POLL_MS = 500;

/** How much of a line's plain text is kept to find the signal in: well above the longest pattern a definition may have. */
const WINDOW = 8192;

/** Watches one game for its readiness signal and records it. */
export interface Readiness {
  /**
   * @returns What takes one stream of the game's output, however long its lines, before redaction, so that
   *   a redacted line can still be the signal.
   */
  readonly scanner: () => Scan;
  /**
   * Gives the watch the game that was spawned.
   * @param child - The game.
   * @param record - The record of its start.
   */
  attach(child: ChildProcess, record: RunLog): void;
  /** @returns When the game was seen to be ready, once that is on record. */
  readonly readyAt: () => string | undefined;
  /** Ends the watch, after the game has ended. */
  close(): Promise<void>;
}

/** The watch's state. */
interface Watch {
  readonly subject: ReadinessSubject;
  readonly log: Logger;
  readonly ended: AbortController;
  /** Settles when the signal is seen, with that time. */
  readonly seen: PromiseWithResolvers<string>;
  readyAt?: string;
}

/**
 * Waits a while, or until the watch ends.
 * @param watch - The watch.
 */
async function pause(watch: Watch): Promise<void> {
  await sleep(POLL_MS, undefined, { signal: watch.ended.signal, ref: false }).catch(() => undefined);
}

/**
 * Waits for the signal.
 * @param watch - The watch.
 * @param child - The game.
 * @returns When it was seen, or undefined when there is none to see any more.
 */
async function signalled(watch: Watch, child: ChildProcess): Promise<string | undefined> {
  const { readiness, ports } = watch.subject;
  if (readiness.kind === 'log-line') {
    return watch.seen.promise;
  }
  // Validation has established that the name is a declared port's.
  const port = ports.find((each) => each.name === readiness.port);
  while (port !== undefined && !watch.ended.signal.aborted && running(child)) {
    if (listensOn(child.pid, port.protocol, port.default)) return new Date().toISOString();
    await pause(watch);
  }
  return undefined;
}

/**
 * Records the ready game, or that it cannot be recorded.
 * @param watch - The watch.
 * @param record - The record.
 * @param found - The game, or undefined for one the record cannot carry.
 * @param at - When it was seen to be ready.
 * @returns What is left to do.
 */
async function store(watch: Watch, record: RunLog, found: OwnProcess | undefined, at: string): Promise<'stored' | 'unrecordable' | 'failed'> {
  try {
    await record.add(found === undefined ? { unrecordable: true } : { game: found, readyAt: at });
    if (found !== undefined) watch.readyAt = at;
    return 'stored';
  } catch (error) {
    watch.log.error({ err: error }, found === undefined ? 'the run cannot be marked unrecordable' : 'the ready game cannot be recorded');
    // The record refuses what a reader could not read back; trying that again is no use.
    return found !== undefined && error instanceof RangeError ? 'unrecordable' : 'failed';
  }
}

/**
 * Records that the game is ready, after recording its identity again: a launcher may have `exec`ed the game
 * since it was spawned (ADR 0002 section 5). Tried until it is on record or the game has ended. An identity
 * the record cannot carry is marked, so the run is not managed.
 * @param watch - The watch.
 * @param child - The game.
 * @param record - The record.
 * @param at - When the signal was seen.
 */
async function recordReady(watch: Watch, child: ChildProcess, record: RunLog, at: string): Promise<void> {
  let unrecordable = false;
  while (!watch.ended.signal.aborted && running(child)) {
    // In the same turn as the check above, so the PID is still the child's own.
    const game = unrecordable ? undefined : identifyOwnProcess(child.pid);
    if (unrecordable || game !== undefined) {
      const stored = await store(watch, record, game, at);
      if (stored === 'stored') return;
      if (stored === 'unrecordable') {
        unrecordable = true;
        continue;
      }
    }
    await pause(watch);
  }
}

/**
 * Looks for a log line's pattern in one stream, keeping only a bounded part of the line's plain text: its
 * start for an anchored pattern, otherwise what a match could still begin in.
 * @param pattern - The pattern as plain text, not empty.
 * @param anchored - Whether the line must start with it.
 * @param found - Called when it is there.
 * @returns What takes the stream's output.
 */
function lineScanner(pattern: string, anchored: boolean, found: () => void): Scan {
  let shown = plainPieces();
  let held = '';
  return (piece, ended) => {
    held += shown(piece);
    if (anchored ? held.startsWith(pattern) : held.includes(pattern)) found();
    held = anchored ? held.slice(0, WINDOW) : held.slice(-WINDOW);
    if (ended) {
      shown = plainPieces();
      held = '';
    }
  };
}

/**
 * Watches for the readiness signal of a definition.
 * @param subject - The signal and the ports.
 * @param log - The holder's logger.
 * @returns The watch.
 */
export function createReadiness(subject: ReadinessSubject, log: Logger): Readiness {
  const watch: Watch = { subject, log, ended: new AbortController(), seen: Promise.withResolvers<string>() };
  const { readiness } = subject;
  let work: Promise<void> = Promise.resolve();
  return {
    scanner: () => {
      if (readiness.kind !== 'log-line') return () => undefined;
      return lineScanner(plain(readiness.pattern), readiness.anchored, () => { watch.seen.resolve(new Date().toISOString()); });
    },
    attach: (child, record) => {
      const over = new Promise<undefined>((resolve) => {
        watch.ended.signal.addEventListener('abort', () => { resolve(undefined); }, { once: true });
      });
      work = Promise.race([signalled(watch, child), over])
        .then((at) => (at === undefined ? undefined : recordReady(watch, child, record, at)))
        .catch((error: unknown) => {
          log.error({ err: error }, 'readiness cannot be watched');
        });
    },
    readyAt: () => watch.readyAt,
    close: async () => {
      watch.ended.abort();
      await work;
    },
  };
}
