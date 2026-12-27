/**
 * A queue of one: each piece of work starts when the one before it has settled.
 * @returns Runs work in its turn and answers as the work does.
 */
export function inTurns(): <T>(work: () => Promise<T>) => Promise<T> {
  let last: Promise<unknown> = Promise.resolve();
  return <T>(work: () => Promise<T>) => {
    const done = last.then(work);
    last = done.catch(() => undefined);
    return done;
  };
}
