import type { OperationName, ServerStateReport } from '@gsm/contract';
import type { StateRecord } from '@gsm/contract/launch';
import type { Logger } from '@gsm/contract/runtime';
import { unitName } from '../identity/verify.ts';
import { RefusedError } from '../ipc/refusal.ts';
import type { Handler } from '../ipc/router.ts';
import type { KeyedLock } from '../registration/lock.ts';
import { StoreError, type DefinitionStore } from '../store/definitions.ts';
import type { SystemctlClient } from '../systemd/client.ts';
import { readHolderRecord, type HolderRead } from './holder-record.ts';
import { cgroupPopulated, recordedGameAlive, type KernelRoots, type RecordedGame } from './liveness.ts';
import { reportOf, unreadableReport, type Evidence } from './report.ts';

/** How many servers `listStates` looks at at once, so it does not run `systemctl` for all of them together. */
const AT_ONCE = 8;

/** How long `listStates` looks at most, however many servers there are, so it answers before the API stops waiting. */
const LIST_MS = 7000;

/** What state reporting works with. */
export interface StateDeps {
  readonly store: DefinitionStore;
  readonly systemctl: SystemctlClient;
  /** Where the holders keep their records. */
  readonly gameStateDir: string;
  readonly log: Logger;
  /** The per-server lock that every writer of a server's record takes. */
  readonly serverLock: KeyedLock;
  readonly roots?: KernelRoots;
  /** Only tests shorten it. */
  readonly listMs?: number;
}

/**
 * The games a server's records name, which may still be running.
 * @param record - The stored record.
 * @param holder - The holder's record.
 * @returns Each recorded game.
 */
function recordedGames(record: StateRecord, holder: HolderRead): RecordedGame[] {
  const games: RecordedGame[] = [];
  if (record.run !== undefined) games.push({ bootId: record.run.bootId, ...record.run.game });
  if (typeof holder !== 'string' && holder.game !== undefined) games.push({ bootId: holder.bootId, ...holder.game });
  return games;
}

/**
 * What can be seen of a server now.
 * @param deps - What reporting works with.
 * @param record - The stored record.
 * @returns The evidence.
 */
async function evidenceOf(deps: StateDeps, record: StateRecord): Promise<Evidence> {
  const { serverId } = record;
  const startId = record.op?.startId ?? record.run?.startId;
  const holder = startId === undefined ? 'absent' : await readHolderRecord(deps.gameStateDir, serverId, startId);
  const unit = await deps.systemctl.show(unitName(serverId));
  const games = recordedGames(record, holder).map((game) => recordedGameAlive(game, deps.roots?.proc));
  const alive = await Promise.all([cgroupPopulated(unit?.controlGroup ?? '', deps.roots?.cgroup), ...games]);
  return { unit, holder, processes: alive.includes(true) };
}

/**
 * The report of a server that a listing ran out of time for.
 * @param serverId - The server.
 * @returns The report.
 */
function lateReport(serverId: string): ServerStateReport {
  return unreadableReport(serverId, "the server's state was not read in time");
}

/**
 * The report of one server, read under its lock so it is not taken between the steps of an operation.
 * @param deps - What reporting works with.
 * @param serverId - The server.
 * @param deadline - A listing's, after which nothing is read.
 * @returns The report, or undefined when the server is not registered.
 */
async function stateOf(deps: StateDeps, serverId: string, deadline?: AbortSignal): Promise<ServerStateReport | undefined> {
  return deps.serverLock(serverId, async () => {
    // The lock may have come only after the listing had already answered.
    if (deadline?.aborted === true) return lateReport(serverId);
    try {
      const record = await deps.store.read(serverId);
      return record === undefined ? undefined : reportOf(record, await evidenceOf(deps, record));
    } catch (error) {
      deps.log.error({ serverId, problem: error instanceof StoreError ? error.problem : undefined, err: error }, 'the state of a server cannot be read');
      return unreadableReport(serverId);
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
function stateWithin(deps: StateDeps, serverId: string, deadline: AbortSignal, late: Promise<void>): Promise<ServerStateReport | undefined> {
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
  const report = await stateOf(deps, serverId);
  if (report === undefined) throw new RefusedError('unknown-server');
  return report;
}

/**
 * `listStates`: every registered server, those whose record cannot be read included.
 * @param deps - What reporting works with.
 * @returns The reports, by server ID.
 */
async function listStates(deps: StateDeps): Promise<{ servers: ServerStateReport[] }> {
  const deadline = AbortSignal.timeout(deps.listMs ?? LIST_MS);
  const late = new Promise<void>((resolve) => {
    deadline.addEventListener('abort', () => { resolve(); }, { once: true });
  });
  const { records, unreadable } = await deps.store.list();
  const ids = [...records.map((record) => record.serverId), ...unreadable].sort((a, b) => a.localeCompare(b));
  const servers: ServerStateReport[] = [];
  for (let next = 0; next < ids.length; next += AT_ONCE) {
    const found = await Promise.all(ids.slice(next, next + AT_ONCE).map((serverId) => stateWithin(deps, serverId, deadline, late)));
    // One removed since the listing is simply gone.
    servers.push(...found.filter((report) => report !== undefined));
  }
  return { servers };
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
