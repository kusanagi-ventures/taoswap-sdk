import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { clock, Pacer, PausedTooLong } from "../src/pacer.ts";

describe("Pacer", () => {
  const real = { ...clock };
  let now = 0;
  let sleeping: { until: number; wake: () => void }[] = [];
  let started: number[] = [];

  /** Moves the time, wakes whoever slept until then, and lets everything that follows run. */
  async function at(ms: number): Promise<void> {
    now = ms;
    const due = sleeping.filter(({ until }) => until <= now);
    sleeping = sleeping.filter(({ until }) => until > now);
    for (const { wake } of due) wake();
    await new Promise((resolve) => setImmediate(resolve));
  }

  const run = (pacer: Pacer, options: { maxPauseMs?: number; signal?: AbortSignal; until?: Promise<void> } = {}) =>
    pacer
      .run(
        async () => {
          started.push(now);
          await options.until;
        },
        options.maxPauseMs,
        options.signal,
      )
      .then(
        () => "done",
        (reason: unknown) => reason,
      );

  beforeEach(() => {
    now = 0;
    sleeping = [];
    started = [];
    clock.now = () => now;
    clock.sleep = (ms, signal) =>
      new Promise((resolve, reject) => {
        const sleep = { until: now + ms, wake: resolve };
        sleeping.push(sleep);
        signal?.addEventListener("abort", () => {
          sleeping = sleeping.filter((each) => each !== sleep);
          reject(signal.reason);
        });
      });
  });

  afterEach(() => {
    Object.assign(clock, real);
  });

  it("starts at once every request a late timer kept waiting, and none ahead of its time after an idle spell", async () => {
    const pacer = new Pacer(4, 10);
    for (let i = 0; i < 5; i++) void run(pacer);
    await at(0);
    assert.deepEqual(started, [0]);
    await at(800);
    assert.deepEqual(started, [0, 800, 800, 800]);
    await at(1000);
    assert.deepEqual(started.slice(4), [1000]);
    for (let i = 0; i < 3; i++) {
      await at(9000);
      void run(pacer);
    }
    for (const ms of [9249, 9250, 9499, 9500]) await at(ms);
    assert.deepEqual(started.slice(5), [9000, 9250, 9500]);
  });

  it("leaves the sleep to the others when the first in the queue goes, and ends it with the last", async () => {
    const pacer = new Pacer(4, 10);
    const [first, second] = [new AbortController(), new AbortController()];
    void run(pacer);
    const left = [run(pacer, { signal: first.signal }), run(pacer, { signal: second.signal })];
    await at(0);
    await at(100);
    first.abort("left");
    assert.equal(await left[0], "left");
    await at(250);
    assert.deepEqual(started, [0, 250]);
    const last = new AbortController();
    const gone = run(pacer, { signal: last.signal });
    assert.equal(sleeping.length, 1);
    last.abort("gone");
    assert.equal(await gone, "gone");
    assert.equal(sleeping.length, 0);
  });

  it("starts nothing as requests leave, since the next one may be leaving with them", async () => {
    const pacer = new Pacer(4, 10);
    const leaving = [new AbortController(), new AbortController()];
    void run(pacer);
    const left = leaving.map(({ signal }) => run(pacer, { signal }));
    void run(pacer);
    await at(0);
    // The timer is late: every start is due, and nobody has woken yet.
    now = 300;
    for (const [each, controller] of leaving.entries()) controller.abort(each);
    await at(300);
    assert.deepEqual(await Promise.all(left), [0, 1]);
    assert.deepEqual(started, [0, 300]);
  });

  it("refuses the whole queue at once when a 429 asks for longer than it waits, and sleeps no more", async () => {
    const pacer = new Pacer(4, 10);
    pacer.rateLimited(30_000, 60_000);
    const held = [run(pacer, { maxPauseMs: 60_000 }), run(pacer, { maxPauseMs: 60_000 })];
    await at(0);
    assert.equal(sleeping.length, 1);
    pacer.rateLimited(3_600_000, 60_000);
    for (const outcome of await Promise.all(held)) assert.ok(outcome instanceof PausedTooLong);
    assert.equal(sleeping.length, 0);
    assert.deepEqual(started, []);
  });

  it("holds for the whole wait of a 429 that follows a success within a pause, and doubles from there", () => {
    const pacer = new Pacer(4, 10);
    // Three requests out together: a 429 that asks for a second, a success, then a 429 that asks for ten.
    now = 1000;
    pacer.rateLimited(1000, 60_000);
    now = 1100;
    pacer.succeeded();
    now = 1200;
    assert.equal(pacer.rateLimited(10_000, 60_000), 10_000);
    assert.equal(now + pacer.pausedFor, 11_200);
    now = 11_200;
    assert.equal(pacer.rateLimited(10_000, 60_000), 20_000, "the second in a row");
  });

  it("passes the place of a request aborted in the meantime to the next one, without running it", async () => {
    const pacer = new Pacer(1000, 1);
    let finish: () => void = () => undefined;
    const until = new Promise<void>((resolve) => {
      finish = resolve;
    });
    void run(pacer, { until });
    // A browser marks every signal aborted before it tells the first listener.
    const aborted = run(pacer, { signal: AbortSignal.abort("too late") });
    const next = run(pacer);
    await at(0);
    await at(10);
    assert.deepEqual(started, [0]);
    finish();
    assert.equal(await aborted, "too late");
    assert.equal(await next, "done");
    assert.deepEqual(started, [0, 10]);
  });
});
