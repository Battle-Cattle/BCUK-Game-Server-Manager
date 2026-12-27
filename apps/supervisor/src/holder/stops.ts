import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { Writable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import type { StopStrategy } from '@gsm/contract';
import type { HolderRecord, HolderRequest } from '@gsm/contract/launch';
import type { Logger } from '@gsm/contract/runtime';
import { RefusedError } from '../ipc/refusal.ts';
import type { RunLog } from './record.ts';
import { inTurns } from './turns.ts';

type Accepted = NonNullable<HolderRecord['stopAccepted']>;

/** The spawned game and the record of its start. */
export interface SpawnedGame {
  readonly child: ChildProcess;
  readonly record: RunLog;
}

/** What the stops of a run work on. */
export interface StopSubject {
  readonly strategy: StopStrategy;
  /** The game, once it is spawned. */
  readonly game: () => SpawnedGame | undefined;
  readonly log: Logger;
}

/** The stops of one run, carried out one at a time. */
export interface Stops {
  /** The supervisor's stop: see `RunControl.stop`. */
  requested(request: HolderRequest<'stop'>): Promise<void>;
  /** The stop systemd asks for, delivered once. */
  fromSystem(): Promise<void>;
}

/** A stop acknowledged while its write was unfinished. */
interface Unfinished {
  /** Whether the write succeeded in the end. */
  readonly later: Promise<boolean>;
  readonly undo: () => Promise<void>;
}

/** What has been done so far. */
interface Done {
  /** The stop on record. */
  accepted: Accepted | undefined;
  /** Every attempt sent, so a late repeat of an earlier one is not sent again. */
  readonly sent: Set<string>;
  systemDelivered: boolean;
}

/**
 * Whether a process has not been reaped, so its PID is still its own.
 * @param child - The process.
 * @returns True while it has one and has not ended.
 */
export function running(child: ChildProcess | undefined): child is ChildProcess & { pid: number } {
  return child?.pid !== undefined && child.exitCode === null && child.signalCode === null;
}

/**
 * Whether the stop strategy can still reach the game.
 * @param child - The game.
 * @param strategy - The strategy.
 * @returns True when there is a game to signal, or one that still has its input open.
 */
function reachable(child: ChildProcess | undefined, strategy: StopStrategy): child is ChildProcess {
  if (!running(child)) return false;
  return strategy.kind !== 'stdin-command' || child.stdin?.writable === true;
}

/** How long a stop waits to hear of its write: a game slow to read gets the command later. */
const WRITE_MS = 1000;

/**
 * What came of sending the stop. A write still unfinished is taken as sent for now: `later` says whether it
 * failed after all.
 */
type Delivery = 'sent' | 'unsent' | { readonly later: Promise<boolean> };

/**
 * Writes to the game's input and waits to hear whether the write failed. A game that has closed its end
 * still looks writable until a write fails.
 * @param input - The game's input.
 * @param text - What to write.
 * @returns What came of it.
 */
function write(input: Writable, text: string): Promise<Delivery> {
  const written = new Promise<boolean>((resolve) => {
    input.write(text, (error) => { resolve(!error); });
  });
  return Promise.race([
    written.then((ok): Delivery => (ok ? 'sent' : 'unsent')),
    sleep<Delivery>(WRITE_MS, { later: written }, { ref: false }),
  ]);
}

/**
 * Runs the stop strategy once. The command is the registered one, so the console input filter, which is
 * for what people type, does not apply.
 * @param subject - The run's stops.
 * @returns What came of it.
 */
async function deliver(subject: StopSubject): Promise<Delivery> {
  const { strategy, game, log } = subject;
  const child = game()?.child;
  let delivery: Delivery = 'unsent';
  if (strategy.kind !== 'none' && reachable(child, strategy)) {
    log.info({ strategy: strategy.kind }, 'stopping the game');
    if (strategy.kind === 'signal') {
      child.kill(strategy.signal);
      delivery = 'sent';
    } else if (child.stdin !== null) {
      delivery = await write(child.stdin, `${strategy.command}\n`);
    }
  }
  if (delivery === 'unsent') log.warn('the stop cannot reach the game');
  return delivery;
}

/**
 * Puts a stop on record.
 * @param subject - The run's stops.
 * @param done - What has been done.
 * @param stopAccepted - The stop.
 * @throws {Error} When the record cannot be written; nothing has changed then.
 */
async function record(subject: StopSubject, done: Done, stopAccepted: Accepted): Promise<void> {
  await subject.game()?.record.confirm({ stopAccepted });
  done.accepted = stopAccepted;
}

/**
 * Takes a stop that could not be sent off the record. It is gone from what the holder writes next even
 * when this write fails, so the record's next successful write removes it from the file.
 * @param subject - The run's stops.
 * @param done - What has been done.
 * @param previous - The stop on record before it, if any.
 */
async function retract(subject: StopSubject, done: Done, previous: Accepted | undefined): Promise<void> {
  done.accepted = previous;
  await subject
    .game()
    ?.record.add({ stopAccepted: previous })
    .catch((error: unknown) => {
      subject.log.error({ err: error }, 'the unsent stop stays on record until the next write');
    });
}

/**
 * Takes back a stop whose write failed after it was acknowledged, so the record does not say it reached
 * the game and the attempt can be sent again.
 * @param subject - The run's stops.
 * @param done - What has been done.
 * @param attemptId - The attempt.
 * @param previous - The stop on record before it, if any.
 */
async function withdraw(subject: StopSubject, done: Done, attemptId: string, previous: Accepted | undefined): Promise<void> {
  subject.log.warn('the stop did not reach the game');
  done.sent.delete(attemptId);
  if (done.accepted?.attemptId === attemptId) await retract(subject, done, previous);
}

/**
 * The supervisor's stop: on record first, then sent.
 * @param subject - The run's stops.
 * @param done - What has been done.
 * @param request - The request.
 * @returns The write still unfinished, if any, and how to take the stop back should it fail.
 * @throws {RefusedError} When nothing can take it or it cannot be recorded.
 */
async function requestedStop(subject: StopSubject, done: Done, request: HolderRequest<'stop'>): Promise<Unfinished | undefined> {
  const { game, strategy, log } = subject;
  const { attemptId, actor } = request;
  if (done.sent.has(attemptId)) return undefined;
  if (!reachable(game()?.child, strategy)) throw new RefusedError('conflict');
  const previous = done.accepted;
  try {
    await record(subject, done, { at: new Date().toISOString(), attemptId, actor });
  } catch (error) {
    log.error({ err: error }, 'the stop cannot be recorded, so it is refused');
    throw new RefusedError('internal');
  }
  const delivery = await deliver(subject);
  if (delivery !== 'unsent') {
    done.sent.add(attemptId);
    return delivery === 'sent' ? undefined : { later: delivery.later, undo: () => withdraw(subject, done, attemptId, previous) };
  }
  // The game closed its input or ended: the record must not say the stop reached it.
  await retract(subject, done, previous);
  throw new RefusedError('conflict');
}

/**
 * The stop systemd asks for. It is sent even when it cannot be recorded.
 * @param subject - The run's stops.
 * @param done - What has been done.
 */
async function systemStop(subject: StopSubject, done: Done): Promise<void> {
  if (done.systemDelivered || !running(subject.game()?.child)) return;
  done.systemDelivered = true;
  // An earlier stop stays on record: its `attemptId` is what the supervisor looks for.
  if (done.accepted === undefined) {
    await record(subject, done, { at: new Date().toISOString(), attemptId: randomUUID() }).catch((error: unknown) => {
      // The game is stopped all the same: saving it matters more than the record.
      subject.log.error({ err: error }, 'the stop cannot be recorded');
    });
  }
  await deliver(subject);
}

/**
 * The stops of one run.
 * @param subject - What they work on.
 * @returns Them, carried out in turn, so a repeated attempt is seen as one and records are written in order.
 */
export function createStops(subject: StopSubject): Stops {
  const done: Done = { accepted: undefined, sent: new Set(), systemDelivered: false };
  const inTurn = inTurns();
  return {
    requested: async (request) => {
      const unfinished = await inTurn(() => requestedStop(subject, done, request));
      // Not awaited: the answer is due now, and the other stops must not wait for the game to read.
      unfinished?.later
        .then((ok) => (ok ? undefined : inTurn(unfinished.undo)))
        .catch((error: unknown) => {
          subject.log.error({ err: error }, 'the unsent stop cannot be taken back');
        });
    },
    fromSystem: () => inTurn(() => systemStop(subject, done)),
  };
}
