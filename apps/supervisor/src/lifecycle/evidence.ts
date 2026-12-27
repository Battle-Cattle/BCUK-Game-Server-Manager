import type { StateRecord } from '@gsm/contract/launch';
import { unitName } from '../identity/verify.ts';
import type { SystemctlClient } from '../systemd/client.ts';
import { readHolderRecord, type HolderRead } from './holder-record.ts';
import { cgroupPopulated, recordedGameAlive, type KernelRoots, type RecordedGame } from './liveness.ts';
import type { Evidence } from './report.ts';

/** What looking at a server works with. */
export interface EvidenceDeps {
  readonly systemctl: SystemctlClient;
  /** Where the holders keep their records. */
  readonly gameStateDir: string;
  readonly roots?: KernelRoots;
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
 * What can be seen of a server now. The unit is asked first, so that the holder's record of a unit found
 * ended is read when nothing more can be added to it.
 * @param deps - What looking works with.
 * @param record - The stored record.
 * @returns The evidence.
 */
export async function evidenceOf(deps: EvidenceDeps, record: StateRecord): Promise<Evidence> {
  const { serverId } = record;
  const unit = await deps.systemctl.show(unitName(serverId));
  const startId = record.op?.startId ?? record.run?.startId;
  const holder = startId === undefined ? 'absent' : await readHolderRecord(deps.gameStateDir, serverId, startId);
  const games = recordedGames(record, holder).map((game) => recordedGameAlive(game, deps.roots?.proc));
  const alive = await Promise.all([cgroupPopulated(unit?.controlGroup ?? '', deps.roots?.cgroup), ...games]);
  return { unit, holder, processes: alive.includes(true) };
}
