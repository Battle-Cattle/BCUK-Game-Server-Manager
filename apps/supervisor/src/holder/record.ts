import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { parseHolderRecord, RECORD_VERSION, type HolderRecord, type StartRequest } from '@gsm/contract/launch';
import { identifyOwnProcess, readBootId } from '../identity/proc.ts';
import { createFileAtomically, ensureDirectory, MAX_FILE_BYTES, writeFileAtomically } from '../store/files.ts';

/** Readable by the supervisor's group, which the installation gives the directory (ADR 0002 section 4). */
const RECORD_MODE = 0o640;
const DIRECTORY_MODE = 0o750;
/** Room a game's identity must leave in the file for what is added after it, the exit above all. */
const LATER_FIELDS_ROOM = 4096;

/** The holder's record of its one start, kept on disk as it changes. */
export interface RunLog {
  /**
   * Replaces the record with these fields added.
   * @param change - What is now known.
   * @throws {Error} When it cannot be written, or would leave a record that cannot be read back; such a
   *   change is dropped, so it does not take what is added later with it.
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
 * The record as it is stored, checked before every write so the file can always be read back.
 * @param record - The record.
 * @param limit - The most bytes it may take.
 * @returns Its JSON.
 * @throws {RangeError} When a reader would refuse it, for its contents or its size.
 */
function storedText(record: HolderRecord, limit = MAX_FILE_BYTES): string {
  const text = JSON.stringify(record);
  if (parseHolderRecord(record.serverId, text).kind !== 'ok' || Buffer.byteLength(text) > limit) {
    throw new RangeError('the run record could not be read back');
  }
  return text;
}

/**
 * Where the record of a start is kept.
 * @param gameStateDir - The holder's state directory.
 * @param start - The start.
 * @returns The path.
 */
function recordPath(gameStateDir: string, start: StartRequest): string {
  const { serverId, startId } = start;
  return join(gameStateDir, 'runs', serverId, `${startId}.json`);
}

/**
 * Whether a start already has its record, so can be refused before anything else is changed for it.
 * {@link openRunLog} still decides: it creates the record only if there is none.
 * @param gameStateDir - The holder's state directory.
 * @param start - The start.
 * @returns Whether there is a record.
 */
export function hasRunRecord(gameStateDir: string, start: StartRequest): boolean {
  return existsSync(recordPath(gameStateDir, start));
}

/**
 * Writes the record of a start, which must be its first: `runs/<id>/<startId>.json`. A later start has
 * another `startId`, so it never overwrites an earlier one, and a unit started again for the same start
 * request finds the record there and runs nothing.
 * @param gameStateDir - The holder's state directory, which must exist.
 * @param start - The start.
 * @param runId - The unit's `InvocationID`, when systemd gave one.
 * @returns The record, to add to.
 * @throws {Error} When the record cannot be written, with code `EEXIST` when this start already has one, or
 *   when it could not be read back, for example for an over-long `runId`.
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
  const path = recordPath(gameStateDir, start);
  await createFileAtomically(path, storedText(record), RECORD_MODE);
  return {
    add: async (change) => {
      const next = { ...record, ...change };
      const text = storedText(next, change.game === undefined ? MAX_FILE_BYTES : MAX_FILE_BYTES - LATER_FIELDS_ROOM);
      // Kept even if the write fails, so the next write carries it.
      record = next;
      await writeFileAtomically(path, text, RECORD_MODE);
    },
  };
}
