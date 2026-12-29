import type { ChildProcess } from 'node:child_process';
import { PROTOCOL_VERSION } from '@gsm/contract';
import type { ConsoleFilter, StopStrategy } from '@gsm/contract';
import { isHolderResponse, type HolderRequest, type HolderResponse } from '@gsm/contract/launch';
import type { Logger } from '@gsm/contract/runtime';
import { identifyOwnProcess } from '../identity/proc.ts';
import { RefusedError } from '../ipc/refusal.ts';
import type { StreamSource } from '../ipc/stream.ts';
import type { ConsoleFeed } from './feed.ts';
import { consoleInput, type Sent } from './input.ts';
import type { RunLog } from './record.ts';
import { createStops, running, type SpawnedGame } from './stops.ts';

type Attestation = HolderResponse<'attest'>;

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
   * @returns The attestation; without `game` when there is none that can be identified, and without
   *   `childPid` only when no game process runs.
   * @throws {RefusedError} When the holder cannot identify itself.
   */
  attest(): Attestation;
  /**
   * The supervisor's graceful stop: recorded, then delivered. A repeat of an accepted attempt does nothing.
   * @param request - A request that matches the contract.
   * @throws {RefusedError} When there is no graceful stop, it names another start, nothing can take it, or
   *   it cannot be recorded. Nothing is sent to the game then.
   */
  stop(request: HolderRequest<'stop'>): Promise<void>;
  /**
   * The stop systemd asks for, through `ExecStop` or `SIGTERM`. It is delivered once, even when it cannot
   * be recorded, and a game not yet spawned is then not started.
   * @returns `childPid` when a game process still runs.
   * @throws {RefusedError} When the strategy is `none`, for which nothing is done.
   */
  shutdown(): Promise<{ childPid?: number }>;
  /**
   * The console's output.
   * @param request - A request that matches the contract.
   * @returns The stream.
   * @throws {RefusedError} `busy` before there is a log, or with too many clients.
   */
  console(request: HolderRequest<'console'>): StreamSource;
  /**
   * A line for the game's input, through the registered filter. `written` is false while the write waits.
   * @param request - A request that matches the contract.
   * @throws {RefusedError} `refused` by the filter, `busy` when the game is not reading, `conflict` for
   *   another start or when there is no game to take it.
   */
  input(request: HolderRequest<'input'>): Promise<{ written: boolean }>;
  /** @returns True once systemd has asked for a stop. */
  stopRequested(): boolean;
}

/** The run a control is about. */
export interface RunSubject {
  readonly startId: string;
  readonly strategy: StopStrategy;
  readonly log: Logger;
  /** When the game was seen to be ready. */
  readonly readyAt?: () => string | undefined;
  /** The console's output. */
  readonly feed: ConsoleFeed;
  /** What console input is refused. */
  readonly refuseInput: ConsoleFilter['refuseInput'];
}

/** The code each way a line was not typed is answered with. */
const NOT_SENT = { refused: 'refused', closed: 'conflict', busy: 'busy' } as const satisfies Record<Exclude<Sent, 'sent' | 'pending'>, string>;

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
 * @param readyAt - When it was seen to be ready.
 * @returns The attestation.
 * @throws {RefusedError} When the holder cannot identify itself.
 */
function attestation(startId: string, child: ChildProcess | undefined, readyAt: string | undefined): Attestation {
  const own = identifyOwnProcess(process.pid);
  if (own === undefined) throw new RefusedError('internal');
  const { pid, startTicks, executable } = own;
  const answer: Attestation = {
    protocol: { ...PROTOCOL_VERSION },
    startId,
    holder: { pid, startTicks, executable },
    ...(running(child) ? { childPid: child.pid } : {}),
    ...(readyAt === undefined ? {} : { readyAt }),
  };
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
  let game: SpawnedGame | undefined;
  let systemAsked = false;
  const stops = createStops({ strategy, log, game: () => game });
  return {
    attach: (child, record) => {
      game = { child, record };
    },
    attest: () => attestation(startId, game?.child, subject.readyAt?.()),
    stop: async (request) => {
      if (strategy.kind === 'none') throw new RefusedError('refused');
      if (request.startId !== startId) throw new RefusedError('conflict');
      await stops.requested(request);
    },
    shutdown: async () => {
      systemAsked = true;
      if (strategy.kind === 'none') throw new RefusedError('refused');
      await stops.fromSystem();
      const child = game?.child;
      return running(child) ? { childPid: child.pid } : {};
    },
    stopRequested: () => systemAsked,
    console: (request) => subject.feed.stream(request.afterSeq ?? -1),
    input: async (request) => {
      if (request.startId !== startId || !running(game?.child)) throw new RefusedError('conflict');
      const sent = await consoleInput(game.child.stdin, subject.refuseInput)(request.text);
      if (sent !== 'sent' && sent !== 'pending') throw new RefusedError(NOT_SENT[sent]);
      return { written: sent === 'sent' };
    },
  };
}
