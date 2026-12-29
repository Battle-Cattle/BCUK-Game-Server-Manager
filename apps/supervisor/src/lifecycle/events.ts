import { setTimeout as sleep } from 'node:timers/promises';
import type { OperationName, ServerState, ServerStateReport } from '@gsm/contract';
import type { Logger } from '@gsm/contract/runtime';
import { RefusedError } from '../ipc/refusal.ts';
import type { Handler } from '../ipc/router.ts';
import type { Sink, StreamSource } from '../ipc/stream.ts';
import type { EventNumbers } from './epoch.ts';

/** How often states are looked at while anyone listens. */
const POLL_MS = 1000;
/** How many past changes a client that comes back can be given. */
const KEPT = 1000;

/** A change of a server's state. */
interface StateEvent {
  readonly serverId: string;
  readonly state: ServerState;
  /** True for a `stopping` server whose stop missed its deadline. */
  readonly stopTimedOut: boolean;
  readonly at: string;
  readonly seq: number;
}

/** What following states works with. */
export interface EventDeps {
  /** Every server's state now, as `listStates` answers. */
  readonly states: () => Promise<readonly ServerStateReport[]>;
  /** The registration each server has now; one whose record cannot be read is left out. */
  readonly registrations: () => Promise<ReadonlyMap<string, string>>;
  /** Whether a server is registered. */
  readonly registered: (serverId: string) => Promise<boolean>;
  readonly log: Logger;
  /** How this start numbers its changes, from `eventNumbers`. */
  readonly numbers: EventNumbers;
  /** Only tests change them. */
  readonly pollEventsMs?: number;
  readonly kept?: number;
}

/** The changes seen, shared by every stream. */
interface Changes {
  /** Looks at the states, unless that was just done; calls made while a look is under way share it. */
  look(): Promise<void>;
  /**
   * What a client has not had.
   * @param seq - The last number it got, or undefined when it has none.
   * @returns The changes since, or, when they are not all kept, each server's latest, and the number the
   *   client is up to date with once it has them.
   */
  since(seq: number | undefined): Missed;
}

/** What a client has not had. */
interface Missed {
  readonly events: readonly StateEvent[];
  readonly upTo: number;
}

/** What has been seen so far. */
interface Seen {
  readonly latest: Map<string, StateEvent>;
  readonly recent: StateEvent[];
  /** The registration each server was last seen with. */
  readonly registrations: Map<string, string>;
  /** The number of this process's first change. */
  readonly first: number;
  next: number;
  /** The newest number no longer kept for want of room. */
  dropped: number;
}

/**
 * Records a server's state when it differs from the last one seen.
 * @param seen - What has been seen.
 * @param report - The server's state now.
 * @param kept - How many changes to keep.
 */
function note(seen: Seen, report: ServerStateReport, kept: number): void {
  const { serverId, state, stopTimedOut } = report;
  const before = seen.latest.get(serverId);
  if (before?.state === state && before.stopTimedOut === stopTimedOut) return;
  // The first look at a server is no change of it, so it says since when the state holds.
  const at = before === undefined ? report.since : new Date().toISOString();
  const event: StateEvent = { serverId, state, stopTimedOut, at, seq: seen.next };
  seen.next += 1;
  seen.latest.set(serverId, event);
  seen.recent.push(event);
  if (seen.recent.length > kept) seen.dropped = seen.recent.shift()?.seq ?? seen.dropped;
}

/**
 * Forgets a server that is gone, its kept changes too, so they are not taken for those of one registered
 * under the ID later.
 * @param seen - What has been seen.
 * @param serverId - The server.
 */
function retire(seen: Seen, serverId: string): void {
  seen.latest.delete(serverId);
  seen.registrations.delete(serverId);
  seen.recent.splice(0, seen.recent.length, ...seen.recent.filter((event) => event.serverId !== serverId));
}

/**
 * Forgets what was seen of a server's earlier registration: another one of the ID is another server.
 * @param seen - What has been seen.
 * @param registrations - The registrations now.
 */
function replaced(seen: Seen, registrations: ReadonlyMap<string, string>): void {
  for (const [serverId, registrationId] of registrations) {
    const before = seen.registrations.get(serverId);
    if (before !== undefined && before !== registrationId) retire(seen, serverId);
    seen.registrations.set(serverId, registrationId);
  }
}

/**
 * Looks at every server's state, forgetting those that are gone or replaced.
 * @param deps - What following states works with.
 * @param seen - What has been seen.
 */
async function update(deps: EventDeps, seen: Seen): Promise<void> {
  // Before the states: one replaced between the two is then forgotten at the next look.
  replaced(seen, await deps.registrations());
  const reports = await deps.states();
  for (const report of reports) note(seen, report, deps.kept ?? KEPT);
  const present = new Set(reports.map((report) => report.serverId));
  for (const serverId of seen.latest.keys()) if (!present.has(serverId)) retire(seen, serverId);
}

/**
 * What a client has not had.
 * @param seen - What has been seen.
 * @param seq - The last number it got, or undefined when it has none.
 * @returns The changes since, or, when they are not all kept, each server's latest.
 */
function since(seen: Seen, seq: number | undefined): Missed {
  const { latest, recent, first, next, dropped } = seen;
  const upTo = next - 1;
  // Every change after `seq` is still kept, and `seq` is one of this process's.
  if (seq !== undefined && seq >= first && seq >= dropped && seq < next) return { events: recent.filter((event) => event.seq > seq), upTo };
  return { events: [...latest.values()].sort((a, b) => a.seq - b.seq), upTo };
}

/**
 * Keeps the latest state of each server and the recent changes, numbered from this start's own first one.
 * @param deps - What following states works with.
 * @returns The changes, with none seen yet.
 */
function createChanges(deps: EventDeps): Changes {
  const { first } = deps.numbers;
  const seen: Seen = { latest: new Map(), recent: [], registrations: new Map(), first, next: first, dropped: first - 1 };
  // A little under the poll, so a stream's own next look is not put off by a timer that fires early.
  const fresh = (deps.pollEventsMs ?? POLL_MS) * 0.9;
  let looked = -Infinity;
  let looking: Promise<void> | undefined;
  return {
    look: () => {
      if (looking === undefined && performance.now() - looked >= fresh) {
        looked = performance.now();
        looking = update(deps, seen).finally(() => { looking = undefined; });
      }
      return looking ?? Promise.resolve();
    },
    since: (seq) => since(seen, seq),
  };
}

/** What one stream asked for. */
interface Wanted {
  readonly serverId: string | undefined;
  afterSeq: number | undefined;
}

/**
 * Sends the changes a client has not had.
 * @param wanted - The server, or all, and the last number the client got, which is brought up to date.
 * @param missed - What the client has not had since that number.
 * @param sink - Where they go.
 * @returns False when the client has gone.
 */
async function sendChanges(wanted: Wanted, missed: Missed, sink: Sink): Promise<boolean> {
  const { events, upTo } = missed;
  for (const event of events) {
    if (wanted.serverId !== undefined && event.serverId !== wanted.serverId) continue;
    if (!(await sink.send(event))) return false;
  }
  wanted.afterSeq = upTo;
  return true;
}

/**
 * Sends changes as they are seen, until the client goes.
 * @param deps - What following states works with.
 * @param changes - The changes.
 * @param wanted - What the client asked for.
 * @param sink - Where they go.
 */
async function follow(deps: EventDeps, changes: Changes, wanted: Wanted, sink: Sink): Promise<void> {
  while (!sink.signal.aborted) {
    try {
      await changes.look();
      if (!(await sendChanges(wanted, changes.since(wanted.afterSeq), sink))) return;
    } catch (error) {
      deps.log.error({ err: error }, 'the states of the servers cannot be followed');
    }
    await sleep(deps.pollEventsMs ?? POLL_MS, undefined, { signal: sink.signal }).catch(() => undefined);
  }
}

/**
 * `streamEvents`: each server's state, then its changes, a stop passing its deadline included.
 * @param deps - What following states works with.
 * @returns The handler, for the local interface.
 */
export function eventHandlers(deps: EventDeps): Readonly<Partial<Record<OperationName, Handler>>> {
  const changes = createChanges(deps);
  const streamEvents = async (serverId: string | undefined, afterSeq: number | undefined): Promise<StreamSource> => {
    if (serverId !== undefined && !(await deps.registered(serverId))) throw new RefusedError('unknown-server');
    const resumeAfter = deps.numbers.resumable ? afterSeq : undefined;
    return (sink) => follow(deps, changes, { serverId, afterSeq: resumeAfter }, sink);
  };
  // The router has checked the request against the operation's schema before a handler sees it.
  return { streamEvents: (request) => streamEvents(request['serverId'] as string | undefined, request['afterSeq'] as number | undefined) };
}
