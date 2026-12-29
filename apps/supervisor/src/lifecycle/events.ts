import { setTimeout as sleep } from 'node:timers/promises';
import type { OperationName, ServerState, ServerStateReport } from '@gsm/contract';
import type { Logger } from '@gsm/contract/runtime';
import { RefusedError } from '../ipc/refusal.ts';
import type { Handler } from '../ipc/router.ts';
import type { Sink, StreamSource } from '../ipc/stream.ts';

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
  /** Whether a server is registered. */
  readonly registered: (serverId: string) => Promise<boolean>;
  readonly log: Logger;
  /** Only tests change them. */
  readonly pollEventsMs?: number;
  readonly kept?: number;
}

/** The changes seen, shared by every stream. */
interface Changes {
  /** Looks at the states now; calls made while a look is under way share it. */
  look(): Promise<void>;
  /**
   * What a client has not had.
   * @param seq - The last number it got, or undefined when it has none.
   * @returns The changes since, or, when they are not all kept, each server's latest.
   */
  since(seq: number | undefined): readonly StateEvent[];
}

/** What has been seen so far. */
interface Seen {
  readonly latest: Map<string, StateEvent>;
  readonly recent: StateEvent[];
  /** The number of this process's first change. */
  readonly first: number;
  next: number;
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
  if (seen.recent.length > kept) seen.recent.shift();
}

/**
 * Looks at every server's state, forgetting those that are gone.
 * @param deps - What following states works with.
 * @param seen - What has been seen.
 */
async function update(deps: EventDeps, seen: Seen): Promise<void> {
  const reports = await deps.states();
  for (const report of reports) note(seen, report, deps.kept ?? KEPT);
  const present = new Set(reports.map((report) => report.serverId));
  for (const serverId of seen.latest.keys()) if (!present.has(serverId)) seen.latest.delete(serverId);
}

/**
 * What a client has not had.
 * @param seen - What has been seen.
 * @param seq - The last number it got, or undefined when it has none.
 * @returns The changes since, or, when they are not all kept, each server's latest.
 */
function since(seen: Seen, seq: number | undefined): readonly StateEvent[] {
  const { latest, recent, first, next } = seen;
  // Every change after `seq` is still kept, and `seq` is one of this process's.
  const oldest = recent[0]?.seq ?? next;
  if (seq !== undefined && seq >= first && seq >= oldest - 1 && seq < next) return recent.filter((event) => event.seq > seq);
  return [...latest.values()].sort((a, b) => a.seq - b.seq);
}

/**
 * Keeps the latest state of each server and the recent changes. Numbers begin at the time of the start in
 * milliseconds, so those of an earlier supervisor are older than any kept and are not taken for this one's.
 * @param deps - What following states works with.
 * @returns The changes, with none seen yet.
 */
function createChanges(deps: EventDeps): Changes {
  const first = Date.now();
  const seen: Seen = { latest: new Map(), recent: [], first, next: first };
  let looking: Promise<void> | undefined;
  return {
    look: () => {
      looking ??= update(deps, seen).finally(() => { looking = undefined; });
      return looking;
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
 * @param events - What the changes hold since that number.
 * @param sink - Where they go.
 * @returns False when the client has gone.
 */
async function sendChanges(wanted: Wanted, events: readonly StateEvent[], sink: Sink): Promise<boolean> {
  for (const event of events) {
    wanted.afterSeq = event.seq;
    if (wanted.serverId !== undefined && event.serverId !== wanted.serverId) continue;
    if (!(await sink.send(event))) return false;
  }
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
    return (sink) => follow(deps, changes, { serverId, afterSeq }, sink);
  };
  // The router has checked the request against the operation's schema before a handler sees it.
  return { streamEvents: (request) => streamEvents(request['serverId'] as string | undefined, request['afterSeq'] as number | undefined) };
}
