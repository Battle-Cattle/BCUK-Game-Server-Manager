import type { Logger } from '@gsm/contract/runtime';
import { StoreError } from '../store/definitions.ts';
import { RefusedError } from './refusal.ts';

/**
 * Runs a store call, turning a record that must not be touched into a refusal and logging it for the
 * operator.
 * @param log - The logger.
 * @param serverId - The server.
 * @param call - The store call.
 * @returns What the call returns.
 * @throws {RefusedError} `conflict` for a corrupt or newer record, `refused` for one too large to store.
 */
export async function stored<T>(log: Logger, serverId: string, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof StoreError) {
      log.error({ serverId, problem: error.problem }, 'a stored server record cannot be used');
      throw new RefusedError('conflict');
    }
    if (error instanceof RangeError) throw new RefusedError('refused');
    throw error;
  }
}
