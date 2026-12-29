import { randomInt } from 'node:crypto';
import { join } from 'node:path';
import type { Logger } from '@gsm/contract/runtime';
import { readStoredFile, writeFileAtomically } from '../store/files.ts';

/** The counts that are kept come round again after this many starts; those above are for starts that keep none. */
const KEPT_COUNTS = 2 ** 19;
/** The numbers of one start. With twice `KEPT_COUNTS` of them, every number is still exact. */
const PER_COUNT = 2 ** 32;

/** Where this start's state changes are numbered from. */
export interface EventNumbers {
  readonly first: number;
  /** False when the count could not be kept: a later start may number the same, so no number outlives this one. */
  readonly resumable: boolean;
}

/**
 * The numbers of this start's state changes. Each start takes the next of a count kept in the state
 * directory, so a number from an earlier supervisor is never one of this one's, whatever its clock said.
 * A count that cannot be read begins again at a random place. One that cannot be kept does not stop the
 * supervisor: that start numbers from a range no kept count reaches, and takes no number back.
 * @param stateDir - The supervisor's state directory.
 * @param log - The logger.
 * @returns The numbers.
 */
export async function eventNumbers(stateDir: string, log: Pick<Logger, 'error'>): Promise<EventNumbers> {
  const path = join(stateDir, 'events-epoch');
  try {
    const read = await readStoredFile(path);
    const last = read.kind === 'text' ? Number(read.text) : Number.NaN;
    const count = Number.isInteger(last) && last > 0 && last < KEPT_COUNTS ? (last % (KEPT_COUNTS - 1)) + 1 : randomInt(1, KEPT_COUNTS);
    await writeFileAtomically(path, String(count), 0o600);
    return { first: count * PER_COUNT, resumable: true };
  } catch (error) {
    log.error({ err: error }, 'the count of starts cannot be kept');
    return { first: randomInt(KEPT_COUNTS, 2 * KEPT_COUNTS) * PER_COUNT, resumable: false };
  }
}
