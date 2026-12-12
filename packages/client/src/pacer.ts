/** Every wait of the client reads this clock, so tests can replace it and run hours of backoff at once. */
export const clock = {
  now: (): number => performance.now(),
  /** Rejects with the signal's reason as soon as it aborts. */
  sleep: (ms: number, signal?: AbortSignal): Promise<void> =>
    new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      const leave = () => {
        clearTimeout(timer);
        reject(signal?.reason);
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", leave);
        resolve();
      }, ms);
      signal?.addEventListener("abort", leave, { once: true });
    }),
};
export const sleep = (ms: number, signal?: AbortSignal): Promise<void> => clock.sleep(ms, signal);

/** Thrown by `Pacer.run` when the pause a 429 set outlasts the caller's longest wait. */
export class PausedTooLong extends Error {
  override readonly name = "PausedTooLong";
  readonly pausedMs: number;
  constructor(pausedMs: number) {
    super(`paused for ${Math.ceil(pausedMs)} more ms`);
    this.pausedMs = pausedMs;
  }
}

/** Spaces request starts at least `1000 / requestsPerSecond` ms apart, caps how many run at once, and holds them all after a 429. */
export class Pacer {
  readonly #interval: number;
  readonly #maxInFlight: number;
  #inFlight = 0;
  #waiting: Array<() => void> = [];
  #nextStart = 0;
  #pausedUntil = 0;
  #streak = 0;

  constructor(requestsPerSecond: number, maxInFlight: number) {
    if (!(requestsPerSecond > 0) || !(maxInFlight >= 1)) throw new RangeError("requestsPerSecond and maxInFlight must be positive");
    this.#interval = 1000 / requestsPerSecond;
    this.#maxInFlight = Math.floor(maxInFlight);
  }

  /** How long the current pause still holds every request, in ms. */
  get pausedFor(): number {
    return Math.max(0, this.#pausedUntil - clock.now());
  }

  /**
   * Records a 429 and holds every request for the server's wait, doubled for each 429 in a row and capped at `maxMs`.
   * A server wait above `maxMs` is held whole. Answers to requests already in flight during a pause do not lengthen the streak.
   */
  rateLimited(serverMs: number, maxMs: number): number {
    if (this.pausedFor === 0) this.#streak++;
    const waitMs = serverMs > maxMs ? serverMs : Math.min(serverMs * 2 ** Math.min(this.#streak - 1, 30), maxMs);
    this.#pausedUntil = Math.max(this.#pausedUntil, clock.now() + waitMs);
    return waitMs;
  }

  /** A successful answer ends the streak of 429s. */
  succeeded(): void {
    this.#streak = 0;
  }

  /**
   * Runs `task` in its turn, or throws `PausedTooLong` once a pause would hold it longer than `maxPauseMs`.
   * A `signal` that aborts during the wait ends it there, with its reason.
   */
  async run<T>(task: () => Promise<T>, maxPauseMs = Number.POSITIVE_INFINITY, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    if (this.#inFlight < this.#maxInFlight) this.#inFlight++;
    else await this.#turn(signal);
    try {
      await this.#slot(maxPauseMs, signal);
      return await task();
    } finally {
      const next = this.#waiting.shift();
      if (next) next();
      else this.#inFlight--;
    }
  }

  /** Waits for a request in flight to leave its place, or leaves the queue once `signal` aborts. */
  #turn(signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const start = () => {
        signal?.removeEventListener("abort", leave);
        resolve();
      };
      const leave = () => {
        this.#waiting.splice(this.#waiting.indexOf(start), 1);
        reject(signal?.reason);
      };
      this.#waiting.push(start);
      signal?.addEventListener("abort", leave, { once: true });
    });
  }

  async #slot(maxPauseMs: number, signal?: AbortSignal): Promise<void> {
    for (;;) {
      if (this.pausedFor > maxPauseMs) throw new PausedTooLong(this.pausedFor);
      const start = Math.max(clock.now(), this.#nextStart, this.#pausedUntil);
      this.#nextStart = start + this.#interval;
      const wait = start - clock.now();
      if (wait > 0) await clock.sleep(wait, signal);
      // A 429 seen by another request while this one slept moves the pause: take a later slot.
      if (clock.now() >= this.#pausedUntil) return;
    }
  }
}
