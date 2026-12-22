/** Runs tasks that share a key one after another, in the order they were asked for. */
export type KeyedLock = <T>(key: string, task: () => Promise<T>) => Promise<T>;

/**
 * Creates a lock per key. A key is forgotten once nothing is waiting for it.
 * @returns The lock.
 */
export function createKeyedLock(): KeyedLock {
  const tails = new Map<string, Promise<undefined>>();
  return async (key, task) => {
    const before = tails.get(key);
    const { promise, resolve } = Promise.withResolvers<undefined>();
    tails.set(key, promise);
    try {
      await before;
      return await task();
    } finally {
      resolve(undefined);
      if (tails.get(key) === promise) tails.delete(key);
    }
  };
}
