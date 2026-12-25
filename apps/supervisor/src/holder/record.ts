import { join } from 'node:path';
import { RECORD_VERSION, type HolderRecord, type StartRequest } from '@gsm/contract/launch';
import { identifyOwnProcess, readBootId } from '../identity/proc.ts';
import { createFileAtomically, ensureDirectory, writeFileAtomically } from '../store/files.ts';

/** Readable by the supervisor's group, which the installation gives the directory (ADR 0002 section 4). */
const RECORD_MODE = 0o640;
const DIRECTORY_MODE = 0o750;

/** The holder's record of its one start, kept on disk as it changes. */
export interface RunLog {
  /**
   * Replaces the record with these fields added.
   * @param change - What is now known.
   */
  add(change: Partial<HolderRecord>): Promise<void>;
}

/**
 * What the holder says about itself in the record.
 * @returns Its process identity.
 * @throws {Error} When it cannot read itself.
 */
function ownIdentity(): HolderRecord['holder'] {
  const own = identifyOwnProcess(process.pid);
  if (own === undefined) throw new Error('the holder cannot identify itself');
  const { pid, startTicks, executable } = own;
  return { pid, startTicks, executable };
}

/**
 * Writes the record of a start, which must be its first: `runs/<id>/<startId>.json`. A later start has
 * another `startId`, so it never overwrites an earlier one, and a unit started again for the same start
 * request finds the record there and runs nothing.
 * @param gameStateDir - The holder's state directory, which must exist.
 * @param start - The start.
 * @param runId - The unit's `InvocationID`, when systemd gave one.
 * @returns The record, to add to.
 * @throws {Error} When the record cannot be written, with code `EEXIST` when this start already has one.
 */
export async function openRunLog(gameStateDir: string, start: StartRequest, runId: string | undefined): Promise<RunLog> {
  const { serverId, startId, definitionHash } = start;
  let record: HolderRecord = {
    schemaVersion: RECORD_VERSION,
    serverId,
    startId,
    definitionHash,
    bootId: await readBootId(),
    ...(runId === undefined ? {} : { runId }),
    holder: ownIdentity(),
    preStart: 'none',
  };
  const runs = join(gameStateDir, 'runs');
  await ensureDirectory(runs, DIRECTORY_MODE);
  await ensureDirectory(join(runs, serverId), DIRECTORY_MODE);
  const path = join(runs, serverId, `${startId}.json`);
  await createFileAtomically(path, JSON.stringify(record), RECORD_MODE);
  return {
    add: async (change) => {
      record = { ...record, ...change };
      await writeFileAtomically(path, JSON.stringify(record), RECORD_MODE);
    },
  };
}
