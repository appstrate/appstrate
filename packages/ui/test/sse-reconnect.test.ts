// SPDX-License-Identifier: Apache-2.0

/** When a realtime SSE stream gives up (#1556), and how long it waits before it retries. */

import { describe, it, expect } from "bun:test";
import {
  followSseStream,
  retryAfterMs,
  sleepUnlessAborted,
  streamBackoff,
} from "../src/sse-reconnect";

/**
 * A `setTimeout` that records the waits `sse-reconnect` asks for and runs them at once. A timer
 * another file of the same test process sets meanwhile keeps its own delay and stays out of
 * `delays`.
 */
function recordingSetTimeout(delays: number[], real: typeof setTimeout): typeof setTimeout {
  return ((fn: () => void, ms?: number, ...args: unknown[]) => {
    if (!new Error().stack?.includes("sse-reconnect.ts")) return real(fn, ms, ...args);
    delays.push(ms ?? 0);
    return real(fn, 0);
  }) as typeof setTimeout;
}

/** Bun's `typeof fetch` carries `preconnect`. */
function stubFetch(answer: () => Promise<Response>): typeof fetch {
  return Object.assign(answer, { preconnect: fetch.preconnect });
}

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
    globalThis.setTimeout = recordingSetTimeout(delays, realSetTimeout);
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

  it("waits at least what the server asked for, once", async () => {
    const delays: number[] = [];
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = recordingSetTimeout(delays, realSetTimeout);
    try {
      const backoff = streamBackoff(new AbortController().signal, () => 1);
      backoff.atLeast(3700); // the stream's `retry:`
      await backoff.wait();
      await backoff.wait(); // the floor applied once: back to the doubling
      backoff.atLeast(500); // shorter than the backoff: the backoff wins
      await backoff.wait();
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
    expect(delays).toEqual([3700, 2000, 4000]);
  });
});

describe("retryAfterMs", () => {
  const answer = (value?: string) =>
    new Response(null, { status: 429, headers: value ? { "Retry-After": value } : {} });

  it("reads delay-seconds, and nothing else", () => {
    expect(retryAfterMs(answer("30"))).toBe(30_000);
    expect(retryAfterMs(answer())).toBeNull();
    expect(retryAfterMs(answer("Wed, 21 Oct 2026 07:28:00 GMT"))).toBeNull();
  });
});

describe("followSseStream", () => {
  const eventStream = (body: string, headers: Record<string, string> = {}) =>
    new Response(body, { headers: { "Content-Type": "text/event-stream", ...headers } });

  /** Runs `follow` with every wait recorded and resolved at once. */
  async function recordingWaits(follow: () => Promise<void>): Promise<number[]> {
    const delays: number[] = [];
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = recordingSetTimeout(delays, realSetTimeout);
    try {
      await follow();
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
    return delays;
  }

  it("gives up on a refusal the server would repeat, and on a 2xx that is no event stream", async () => {
    for (const answer of [
      ...[400, 401, 403, 404].map(
        (status) =>
          new Response("{}", { status, headers: { "Content-Type": "application/problem+json" } }),
      ),
      new Response("<html>", { headers: { "Content-Type": "text/html" } }),
    ]) {
      let fetches = 0;
      const seen: string[] = [];
      await followSseStream(
        "/stream",
        new AbortController().signal,
        {
          onFrame: () => seen.push("frame"),
          onRejected: () => seen.push("rejected"),
          onRefused: () => seen.push("refused"),
          onRetry: () => seen.push("retry"),
        },
        stubFetch(async () => (fetches++, answer)),
      );
      expect([fetches, seen]).toEqual([1, ["rejected", "refused"]]);
    }
  });

  it("retries a 429 no sooner than its Retry-After, then reopens and says it may have missed frames", async () => {
    const controller = new AbortController();
    const answers = [
      new Response(null, { status: 429, headers: { "Retry-After": "30" } }),
      eventStream("retry: 2500\nevent: ping\ndata: {}\n\n"),
      eventStream('event: run_update\ndata: {"id":1}\n\n'),
    ];
    const opens: boolean[] = [];
    const frames: string[] = [];
    const delays = await recordingWaits(() =>
      followSseStream(
        "/stream",
        controller.signal,
        {
          onOpen: (reconnected) => opens.push(reconnected),
          onFrame: ({ event }) => frames.push(event),
          onClose: () => {
            if (opens.length === 2) controller.abort();
          },
        },
        stubFetch(async () => answers.shift()!),
      ),
    );
    expect(opens).toEqual([false, true]);
    expect(frames).toEqual(["ping", "run_update"]);
    // The 429's Retry-After, then the stream's own `retry:` (each above the backoff's 1 s and 2 s).
    expect(delays).toEqual([30_000, 2500]);
  });

  it("stops at the `end` frame: delivered, nothing after it, no reconnection", async () => {
    const controller = new AbortController();
    let fetches = 0;
    const frames: string[] = [];
    let closes = 0;
    await recordingWaits(() =>
      followSseStream(
        "/stream",
        controller.signal,
        { onFrame: ({ event }) => frames.push(event), onClose: () => closes++ },
        stubFetch(async () => {
          // A second fetch would be a reconnection: it ends the test instead of hanging it.
          if (++fetches > 1) controller.abort();
          return eventStream(
            "event: entry\ndata: {}\n\nevent: end\ndata: \n\nevent: entry\ndata: {}\n\n",
          );
        }),
      ),
    );
    expect(fetches).toBe(1);
    expect(frames).toEqual(["entry", "end"]);
    expect(closes).toBe(1);
    expect(controller.signal.aborted).toBe(false);
  });

  it("retries a server failure and a dropped connection", async () => {
    const controller = new AbortController();
    let fetches = 0;
    await recordingWaits(() =>
      followSseStream(
        "/stream",
        controller.signal,
        { onFrame: () => {} },
        stubFetch(async () => {
          if (++fetches === 3) controller.abort();
          if (fetches === 1) throw new TypeError("network");
          return new Response(null, { status: 503 });
        }),
      ),
    );
    expect(fetches).toBe(3);
  });
});
