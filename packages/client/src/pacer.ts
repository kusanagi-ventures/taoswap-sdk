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

interface Waiting {
  maxPauseMs: number;
  signal: AbortSignal | undefined;
  start: () => void;
  refuse: (reason: unknown) => void;
}

/** Spaces request starts by `1000 / requestsPerSecond` ms, caps how many run at once, and holds them all after a 429. */
export class Pacer {
  readonly #interval: number;
  readonly #maxInFlight: number;
  #inFlight = 0;
  /** The requests still to start, the first one next: one that leaves has taken nothing from the others. */
  readonly #waiting: Waiting[] = [];
  /** Ends the sleep until the next start, while there is one. */
  #alarm: AbortController | undefined;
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
    // A success can end the streak within a pause: the next 429 starts one.
    if (this.pausedFor === 0 || this.#streak === 0) this.#streak++;
    const waitMs = serverMs > maxMs ? serverMs : Math.min(serverMs * 2 ** Math.min(this.#streak - 1, 30), maxMs);
    this.#pausedUntil = Math.max(this.#pausedUntil, clock.now() + waitMs);
    this.#startNext();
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
    await this.#turn(maxPauseMs, signal);
    try {
      return await task();
    } finally {
      this.#inFlight--;
      this.#startNext();
    }
  }

  #turn(maxPauseMs: number, signal: AbortSignal | undefined): Promise<void> {
    return new Promise((resolve, reject) => {
      const leave = () => {
        this.#waiting.splice(this.#waiting.indexOf(request), 1);
        reject(signal?.reason);
        // Starts nobody: one abort often takes the whole queue, request after request.
        this.#restIfEmpty();
      };
      const settled = () => signal?.removeEventListener("abort", leave);
      const request: Waiting = {
        maxPauseMs,
        signal,
        start: () => {
          settled();
          resolve();
        },
        refuse: (reason) => {
          settled();
          reject(reason);
        },
      };
      this.#waiting.push(request);
      signal?.addEventListener("abort", leave, { once: true });
      this.#startNext();
    });
  }

  /**
   * Starts the requests whose time has come, and sleeps until the next one's. A start counts from now, but on a wake from when it was
   * due: a hidden tab's timers fire a second late or more, and one start at each would never empty the queue.
   */
  #startNext(woken = false): void {
    while (this.#inFlight < this.#maxInFlight) {
      const request = this.#waiting[0];
      if (request === undefined) break;
      const aborted = request.signal?.aborted === true;
      const refused = aborted || this.pausedFor > request.maxPauseMs;
      const now = clock.now();
      const due = Math.max(this.#nextStart, this.#pausedUntil);
      if (!refused && due > now) {
        this.#wakeIn(due - now);
        return;
      }
      this.#waiting.shift();
      if (refused) request.refuse(aborted ? request.signal?.reason : new PausedTooLong(this.pausedFor));
      else {
        this.#inFlight++;
        this.#nextStart = (woken ? due : now) + this.#interval;
        request.start();
      }
    }
    this.#restIfEmpty();
  }

  /** Ends the sleep once nobody waits for it, as it would keep the process alive. */
  #restIfEmpty(): void {
    if (this.#waiting.length > 0) return;
    this.#alarm?.abort();
    this.#alarm = undefined;
  }

  /** One sleep at a time: the next start only moves later, and whoever wakes looks again. */
  #wakeIn(ms: number): void {
    if (this.#alarm) return;
    const alarm = new AbortController();
    this.#alarm = alarm;
    clock.sleep(ms, alarm.signal).then(
      () => {
        if (this.#alarm === alarm) this.#alarm = undefined;
        this.#startNext(true);
      },
      () => undefined,
    );
  }
}
