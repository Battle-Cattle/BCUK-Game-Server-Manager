import { join } from 'node:path';
import { parseHolderRecord, type HolderRecord } from '@gsm/contract/launch';
import { readStoredFile } from '../store/files.ts';

/** The holder's record of one start: the record, that there is none, or that it cannot be used. */
export type HolderRead = HolderRecord | 'absent' | 'unusable';

/**
 * Reads the record of one start, `runs/<id>/<startId>.json`. Only the record of that `startId` is used:
 * another start of the same server says nothing about this one. The game user writes the file, so it is
 * read without following a link, bounded, and checked against its schema.
 * @param gameStateDir - The holder's state directory.
 * @param serverId - A valid server ID.
 * @param startId - A `startId` from the supervisor's own record.
 * @returns The record, `absent`, or `unusable` for one that cannot be read or is not this start's.
 */
export async function readHolderRecord(gameStateDir: string, serverId: string, startId: string): Promise<HolderRead> {
  try {
    const file = await readStoredFile(join(gameStateDir, 'runs', serverId, `${startId}.json`));
    if (file.kind !== 'text') return file.kind;
    const parsed = parseHolderRecord(serverId, file.text);
    return parsed.kind === 'ok' && parsed.record.startId === startId ? parsed.record : 'unusable';
  } catch {
    return 'unusable';
  }
}
