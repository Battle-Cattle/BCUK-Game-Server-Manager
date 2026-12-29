import { randomInt } from 'node:crypto';
import { join } from 'node:path';
import type { Logger } from '@gsm/contract/runtime';
import { readStoredFile, writeFileAtomically } from '../store/files.ts';

/** How many starts have their own numbers before they come round again. */
const EPOCHS = 2 ** 20;
/** The numbers of one start. With `EPOCHS` of them, every number is still exact. */
const PER_EPOCH = 2 ** 32;

/**
 * The first number of this start's state changes. Each start takes the next of a count kept in the state
 * directory, so a number from an earlier supervisor is never one of this one's, whatever its clock said.
 * A count that cannot be read begins again at a random place, and one that cannot be written does not stop
 * the supervisor.
 * @param stateDir - The supervisor's state directory.
 * @param log - The logger.
 * @returns The number.
 */
export async function firstEventNumber(stateDir: string, log: Pick<Logger, 'error'>): Promise<number> {
  const path = join(stateDir, 'events-epoch');
  let epoch = randomInt(1, EPOCHS);
  try {
    const read = await readStoredFile(path);
    const last = read.kind === 'text' ? Number(read.text) : Number.NaN;
    if (Number.isInteger(last) && last > 0 && last < EPOCHS) epoch = (last % (EPOCHS - 1)) + 1;
    await writeFileAtomically(path, String(epoch), 0o600);
  } catch (error) {
    log.error({ err: error }, 'the count of starts cannot be kept');
  }
  return epoch * PER_EPOCH;
}
