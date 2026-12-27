import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { PROTOCOL_VERSION } from '@gsm/contract';
import type { StopStrategy } from '@gsm/contract';
import { isHolderResponse, type HolderRecord, type HolderRequest, type HolderResponse } from '@gsm/contract/launch';
import type { Logger } from '@gsm/contract/runtime';
import { identifyOwnProcess } from '../identity/proc.ts';
import { RefusedError } from '../ipc/refusal.ts';
import type { RunLog } from './record.ts';

type Attestation = HolderResponse<'attest'>;
type StopRequest = HolderRequest<'stop'>;
type Accepted = NonNullable<HolderRecord['stopAccepted']>;

/** What the holder does with the requests about its run. */
export interface RunControl {
  /**
   * Gives the control the game that was spawned and the record of its start.
   * @param child - The game.
   * @param record - The record.
   */
  attach(child: ChildProcess, record: RunLog): void;
  /**
   * What the holder says of itself and the game now, read again for every call (ADR 0002 section 5, rule 5).
   * @returns The attestation; without `game` when there is none that can be identified.
   * @throws {RefusedError} When the holder cannot identify itself.
   */
  attest(): Attestation;
  /**
   * The supervisor's graceful stop: recorded, then delivered. A repeat of an accepted attempt does nothing.
   * @param request - A request that matches the contract.
   * @throws {RefusedError} When there is no graceful stop, it names another start, nothing can take it, or
   *   it cannot be recorded. Nothing is sent to the game then.
   */
  stop(request: StopRequest): Promise<void>;
  /**
   * The stop systemd asks for, through `ExecStop` or `SIGTERM`. It is delivered once, even when it cannot
   * be recorded, and a game not yet spawned is then not started.
   * @throws {RefusedError} When the strategy is `none`, for which nothing is done.
   */
  shutdown(): Promise<void>;
  /** @returns True once systemd has asked for a stop. */
  stopRequested(): boolean;
}

/** The run a control is about. */
export interface RunSubject {
  readonly startId: string;
  readonly strategy: StopStrategy;
  readonly log: Logger;
}

/**
 * Whether a process has not been reaped, so its PID is still its own.
 * @param child - The process.
 * @returns True while it has one and has not ended.
 */
function running(child: ChildProcess | undefined): child is ChildProcess & { pid: number } {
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

/**
 * Runs the stop strategy once. The command is the registered one, so the console input filter, which is
 * for what people type, does not apply.
 * @param child - The game.
 * @param strategy - The strategy.
 * @param log - The holder's logger.
 * @returns False when nothing could be sent.
 */
function deliver(child: ChildProcess | undefined, strategy: StopStrategy, log: Logger): boolean {
  if (strategy.kind === 'none' || !reachable(child, strategy)) {
    log.warn('the stop cannot reach the game');
    return false;
  }
  log.info({ strategy: strategy.kind }, 'stopping the game');
  if (strategy.kind === 'signal') child.kill(strategy.signal);
  else child.stdin?.write(`${strategy.command}\n`);
  return true;
}

/**
 * The game as it is now.
 * @param child - The spawned process, if any.
 * @returns Its identity, or undefined when it has ended or cannot be read.
 */
function identifyGame(child: ChildProcess | undefined): Attestation['game'] {
  // Read in the same turn as the check, so the child is not reaped and the PID is still its own.
  return running(child) ? identifyOwnProcess(child.pid) : undefined;
}

/**
 * The holder's answer about itself and its game. A game whose command line the contract cannot carry is
 * left out, which is never permission to signal it.
 * @param startId - The start.
 * @param child - The game.
 * @returns The attestation.
 * @throws {RefusedError} When the holder cannot identify itself.
 */
function attestation(startId: string, child: ChildProcess | undefined): Attestation {
  const own = identifyOwnProcess(process.pid);
  if (own === undefined) throw new RefusedError('internal');
  const { pid, startTicks, executable } = own;
  const answer: Attestation = { protocol: { ...PROTOCOL_VERSION }, startId, holder: { pid, startTicks, executable } };
  const game = identifyGame(child);
  const whole = { ...answer, ...(game === undefined ? {} : { game }) };
  return isHolderResponse('attest', whole) ? whole : answer;
}

/**
 * Handles the requests about one run.
 * @param subject - The run.
 * @returns The control, with no game yet.
 */
export function createRunControl(subject: RunSubject): RunControl {
  const { startId, strategy, log } = subject;
  let game: { readonly child: ChildProcess; readonly record: RunLog } | undefined;
  /** The stop on record. */
  let accepted: Accepted | undefined;
  /** Every attempt sent, so a late repeat of an earlier one is not sent again. */
  const sent = new Set<string>();
  let systemAsked = false;
  let systemDelivered = false;
  // One stop at a time, so a repeated attempt is seen as one and records are written in order.
  let last: Promise<unknown> = Promise.resolve();
  const inTurn = (work: () => Promise<void>): Promise<void> => {
    const done = last.then(work);
    last = done.catch(() => undefined);
    return done;
  };

  const record = async (stopAccepted: Accepted | undefined): Promise<void> => {
    await game?.record.confirm({ stopAccepted });
    accepted = stopAccepted;
  };

  const stop = async ({ attemptId, actor }: StopRequest): Promise<void> => {
    if (sent.has(attemptId)) return;
    if (!reachable(game?.child, strategy)) throw new RefusedError('conflict');
    const previous = accepted;
    try {
      await record({ at: new Date().toISOString(), attemptId, actor });
    } catch (error) {
      log.error({ err: error }, 'the stop cannot be recorded, so it is refused');
      throw new RefusedError('internal');
    }
    if (deliver(game.child, strategy, log)) {
      sent.add(attemptId);
      return;
    }
    // The game closed its input or ended during the write: the record must not say the stop reached it.
    await record(previous).catch((error: unknown) => {
      log.error({ err: error }, 'the unsent stop stays on record');
    });
    throw new RefusedError('conflict');
  };

  const systemStop = async (): Promise<void> => {
    if (systemDelivered || !running(game?.child)) return;
    systemDelivered = true;
    // An earlier stop stays on record: its `attemptId` is what the supervisor looks for.
    if (accepted === undefined) {
      await record({ at: new Date().toISOString(), attemptId: randomUUID() }).catch((error: unknown) => {
        // The game is stopped all the same: saving it matters more than the record.
        log.error({ err: error }, 'the stop cannot be recorded');
      });
    }
    deliver(game.child, strategy, log);
  };

  return {
    attach: (child, runLog) => {
      game = { child, record: runLog };
    },
    attest: () => attestation(startId, game?.child),
    stop: async (request) => {
      if (strategy.kind === 'none') throw new RefusedError('refused');
      if (request.startId !== startId) throw new RefusedError('conflict');
      await inTurn(() => stop(request));
    },
    shutdown: async () => {
      systemAsked = true;
      if (strategy.kind === 'none') throw new RefusedError('refused');
      await inTurn(systemStop);
    },
    stopRequested: () => systemAsked,
  };
}
