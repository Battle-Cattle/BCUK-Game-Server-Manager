/** The request limits of ADR 0002 section 7. Tests pass smaller ones. */
export interface IpcLimits {
  /** The largest request body, in bytes. */
  readonly maxBodyBytes: number;
  /** The largest request line plus headers, in bytes. */
  readonly maxHeaderBytes: number;
  /** How long the headers may take to arrive. */
  readonly headersTimeoutMs: number;
  /** How long the whole request may take to arrive. */
  readonly requestTimeoutMs: number;
  /** The most connections open at once. */
  readonly maxConnections: number;
  /** The most streaming requests open at once. */
  readonly maxStreams: number;
  /** Console input per server: at most this many lines in the window. */
  readonly consoleInputMax: number;
  readonly consoleInputWindowMs: number;
  /** How often Node checks for timed-out requests. */
  readonly timeoutCheckMs: number;
}

export const DEFAULT_LIMITS: IpcLimits = {
  maxBodyBytes: 64 * 1024,
  maxHeaderBytes: 8 * 1024,
  headersTimeoutMs: 5000,
  requestTimeoutMs: 15_000,
  maxConnections: 64,
  maxStreams: 16,
  consoleInputMax: 20,
  consoleInputWindowMs: 10_000,
  timeoutCheckMs: 1000,
};

/** Counts open streams against a cap, so a client cannot hold every connection with streams. */
export class StreamLimiter {
  readonly #max: number;
  #open = 0;

  /**
   * @param max - The most streams open at once.
   */
  constructor(max: number) {
    this.#max = max;
  }

  /**
   * Takes a slot.
   * @returns A function that gives the slot back (once), or undefined when the cap is reached.
   */
  acquire(): (() => void) | undefined {
    if (this.#open >= this.#max) return undefined;
    this.#open += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#open -= 1;
    };
  }
}

/** A sliding window of recent events per key, for the console input rate. */
export class RateLimiter {
  readonly #max: number;
  readonly #windowMs: number;
  readonly #now: () => number;
  readonly #seen = new Map<string, number[]>();
  #sweptAt = 0;

  /**
   * @param max - The most events per key in the window.
   * @param windowMs - The window length.
   * @param now - The clock, replaceable in tests.
   */
  constructor(max: number, windowMs: number, now: () => number = Date.now) {
    this.#max = max;
    this.#windowMs = windowMs;
    this.#now = now;
  }

  /**
   * Records an event unless the key is over its rate.
   * @param key - What is limited (a server ID).
   * @returns True when the event is allowed.
   */
  allow(key: string): boolean {
    const now = this.#now();
    this.#sweep(now);
    const recent = (this.#seen.get(key) ?? []).filter((at) => now - at < this.#windowMs);
    if (recent.length >= this.#max) {
      this.#seen.set(key, recent);
      return false;
    }
    recent.push(now);
    this.#seen.set(key, recent);
    return true;
  }

  /**
   * Drops keys with no event in the window, at most once per window, so memory follows recent
   * activity and not every ID ever sent.
   * @param now - The current time.
   */
  #sweep(now: number): void {
    if (now - this.#sweptAt < this.#windowMs) return;
    this.#sweptAt = now;
    for (const [key, times] of this.#seen) {
      if (times.every((at) => now - at >= this.#windowMs)) this.#seen.delete(key);
    }
  }
}
