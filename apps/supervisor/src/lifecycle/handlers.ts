import type { OperationName, ServerStateReport } from '@gsm/contract';
import type { Logger } from '@gsm/contract/runtime';
import { RefusedError } from '../ipc/refusal.ts';
import type { Handler } from '../ipc/router.ts';
import type { KeyedLock } from '../registration/lock.ts';
import { StoreError, type DefinitionStore } from '../store/definitions.ts';
import { evidenceOf, type EvidenceDeps } from './evidence.ts';
import { reportOf, unreadableReport } from './report.ts';

/** How many servers `listStates` looks at at once, so it does not run `systemctl` for all of them together. */
const AT_ONCE = 8;

/** How long `listStates` looks at most, however many servers there are, so it answers before the API stops waiting. */
const LIST_MS = 7000;

/** What state reporting works with. */
export interface StateDeps extends EvidenceDeps {
  readonly store: DefinitionStore;
  readonly log: Logger;
  /** The per-server lock that every writer of a server's record takes. */
  readonly serverLock: KeyedLock;
  /** Only tests shorten it. */
  readonly listMs?: number;
}

/**
 * Whether an ID is registered. A record that cannot be read is one: its state is reported as `unknown`.
 * @param store - The definitions.
 * @param serverId - The server.
 * @returns False when there is no record.
 */
export async function isRegistered(store: DefinitionStore, serverId: string): Promise<boolean> {
  try {
    return (await store.read(serverId)) !== undefined;
  } catch (error) {
    if (error instanceof StoreError) return true;
    throw error;
  }
}

/** A server's state, with the registration it was read from. */
export interface Listed {
  readonly report: ServerStateReport;
  /** Absent when the record was not read. */
  readonly registrationId?: string;
}

/**
 * The report of a server that a listing ran out of time for.
 * @param serverId - The server.
 * @returns The report.
 */
function lateReport(serverId: string): Listed {
  return { report: unreadableReport(serverId, "the server's state was not read in time") };
}

/**
 * The report of one server, read under its lock so it is not taken between the steps of an operation.
 * @param deps - What reporting works with.
 * @param serverId - The server.
 * @param deadline - A listing's, after which nothing is read.
 * @returns The report, or undefined when the server is not registered.
 */
async function stateOf(deps: StateDeps, serverId: string, deadline?: AbortSignal): Promise<Listed | undefined> {
  return deps.serverLock(serverId, async () => {
    // The lock may have come only after the listing had already answered.
    if (deadline?.aborted === true) return lateReport(serverId);
    try {
      const record = await deps.store.read(serverId);
      if (record === undefined) return undefined;
      return { report: reportOf(record, await evidenceOf(deps, record)), registrationId: record.registrationId };
    } catch (error) {
      deps.log.error({ serverId, problem: error instanceof StoreError ? error.problem : undefined, err: error }, 'the state of a server cannot be read');
      return { report: unreadableReport(serverId) };
    }
  });
}

/**
 * The report of one server, or `unknown` when the listing's time runs out first. A read already
 * begun finishes on its own; none begins after the time is up.
 * @param deps - What reporting works with.
 * @param serverId - The server.
 * @param deadline - Aborts when the time is up.
 * @param late - Resolves at the same moment.
 * @returns The report, or undefined when the server is not registered.
 */
function stateWithin(deps: StateDeps, serverId: string, deadline: AbortSignal, late: Promise<void>): Promise<Listed | undefined> {
  return deadline.aborted ? Promise.resolve(lateReport(serverId)) : Promise.race([stateOf(deps, serverId, deadline), late.then(() => lateReport(serverId))]);
}

/**
 * `getState`.
 * @param deps - What reporting works with.
 * @param serverId - The server.
 * @returns The report.
 * @throws {RefusedError} `unknown-server`.
 */
async function getState(deps: StateDeps, serverId: string): Promise<ServerStateReport> {
  const listed = await stateOf(deps, serverId);
  if (listed === undefined) throw new RefusedError('unknown-server');
  return listed.report;
}

/**
 * Every registered server, those whose record cannot be read included, each with the registration its
 * state was read from.
 * @param deps - What reporting works with.
 * @returns The servers, by server ID.
 */
export async function listRegistrations(deps: StateDeps): Promise<Listed[]> {
  const deadline = AbortSignal.timeout(deps.listMs ?? LIST_MS);
  const late = new Promise<void>((resolve) => {
    deadline.addEventListener('abort', () => { resolve(); }, { once: true });
  });
  const { records, unreadable } = await deps.store.list();
  const ids = [...records.map((record) => record.serverId), ...unreadable].sort((a, b) => a.localeCompare(b));
  const servers: Listed[] = [];
  for (let next = 0; next < ids.length; next += AT_ONCE) {
    const found = await Promise.all(ids.slice(next, next + AT_ONCE).map((serverId) => stateWithin(deps, serverId, deadline, late)));
    // One removed since the listing is simply gone.
    servers.push(...found.filter((listed) => listed !== undefined));
  }
  return servers;
}

/**
 * `listStates`.
 * @param deps - What reporting works with.
 * @returns The reports, by server ID.
 */
async function listStates(deps: StateDeps): Promise<{ servers: ServerStateReport[] }> {
  return { servers: (await listRegistrations(deps)).map((listed) => listed.report) };
}

/**
 * The handlers that report servers' states. Neither writes anything.
 * @param deps - Store, systemctl client, the holders' records, logger and the per-server lock.
 * @returns The handlers, for the local interface.
 */
export function stateHandlers(deps: StateDeps): Readonly<Partial<Record<OperationName, Handler>>> {
  // The router has checked each request against its operation's schema before a handler sees it.
  return {
    getState: (request) => getState(deps, request['serverId'] as string),
    listStates: () => listStates(deps),
  };
}
