// SPDX-License-Identifier: Apache-2.0

/** When a dashboard SSE stream gives up (#1556), and how long it waits before it retries. */

import { describe, it, expect } from "bun:test";
import {
  isRetryableStreamStatus,
  reconnectUntilRefused,
  sleepUnlessAborted,
  streamBackoff,
} from "../sse-reconnect";

describe("isRetryableStreamStatus", () => {
  it("gives up on a refusal of the request itself", () => {
    for (const status of [400, 401, 403, 404]) expect(isRetryableStreamStatus(status)).toBe(false);
  });

  it("retries a rate limit and a server-side failure", () => {
    for (const status of [429, 500, 502, 503]) expect(isRetryableStreamStatus(status)).toBe(true);
  });
});

describe("reconnectUntilRefused", () => {
  it("stops at the first refusal, without backing off", async () => {
    let connects = 0;
    let backoffs = 0;
    await reconnectUntilRefused(
      async () => (++connects, "refused"),
      new AbortController().signal,
      async () => void backoffs++,
    );
    expect([connects, backoffs]).toEqual([1, 0]);
  });

  it("backs off and retries an ended stream or a failed attempt until aborted", async () => {
    const controller = new AbortController();
    let connects = 0;
    await reconnectUntilRefused(
      async () => {
        if (++connects === 3) controller.abort();
        if (connects === 1) throw new Error("503");
        return "ended";
      },
      controller.signal,
      async () => {},
    );
    expect(connects).toBe(3);
  });
});

describe("sleepUnlessAborted", () => {
  it("leaves no abort listener behind once the delay elapsed", async () => {
    const controller = new AbortController();
    let added = 0;
    let removed = 0;
    const signal = controller.signal;
    const add = signal.addEventListener.bind(signal);
    const remove = signal.removeEventListener.bind(signal);
    signal.addEventListener = ((...args: Parameters<typeof add>) => (
      added++,
      add(...args)
    )) as typeof add;
    signal.removeEventListener = ((...args: Parameters<typeof remove>) => (
      removed++,
      remove(...args)
    )) as typeof remove;
    await sleepUnlessAborted(1, signal);
    expect([added, removed]).toEqual([1, 1]);
  });

  it("ends at once when aborted", async () => {
    const controller = new AbortController();
    const started = performance.now();
    const sleeping = sleepUnlessAborted(60_000, controller.signal);
    controller.abort();
    await sleeping;
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

describe("streamBackoff", () => {
  it("doubles the delay at each wait and starts over after a reset", async () => {
    const controller = new AbortController();
    controller.abort(); // the waits resolve at once; the delays are read from the timers
    const delays: number[] = [];
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((fn: () => void, ms?: number) => {
      delays.push(ms ?? 0);
      return realSetTimeout(fn, 0);
    }) as typeof setTimeout;
    try {
      const backoff = streamBackoff(new AbortController().signal, () => 1);
      await backoff.wait();
      await backoff.wait();
      backoff.reset();
      await backoff.wait();
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
    expect(delays).toEqual([1000, 2000, 1000]);
  });
});
