/**
 * A queue of one: each piece of work starts when the one before it has settled.
 * @returns Runs work in its turn and answers as the work does.
 */
export function inTurns(): (work: () => Promise<void>) => Promise<void> {
  let last: Promise<unknown> = Promise.resolve();
  return (work) => {
    const done = last.then(work);
    last = done.catch(() => undefined);
    return done;
  };
}
