// SPDX-License-Identifier: Apache-2.0

/** When a realtime SSE stream gives up (#1556), and how long it waits before it retries. */

import { afterEach, describe, expect, it, jest, setSystemTime } from "bun:test";
import {
  followSseStream,
  retryAfterMs,
  sleepUnlessAborted,
  streamBackoff,
} from "../src/sse-reconnect";

/**
 * A `setTimeout` that records the waits `sse-reconnect` asks for and runs them at once. A timer
 * another file of the same test process sets meanwhile keeps its own delay and stays out of
 * `delays`, as does the 75 s watch on a connection's silence.
 */
function recordingSetTimeout(delays: number[], real: typeof setTimeout): typeof setTimeout {
  return ((fn: () => void, ms?: number, ...args: unknown[]) => {
    if (ms === 75_000 || !new Error().stack?.includes("sse-reconnect.ts")) {
      return real(fn, ms, ...args);
    }
    delays.push(ms ?? 0);
    return real(fn, 0);
  }) as typeof setTimeout;
}

/** Bun's `typeof fetch` carries `preconnect`. */
function stubFetch(answer: (...args: Parameters<typeof fetch>) => Promise<Response>): typeof fetch {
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
    // The last wait is the server's 500 ms, then what the backoff adds to them.
    expect(delays).toEqual([3700, 2000, 500, 3500]);
  });

  it("cuts a wait down to what the server asked for, then starts the doubling over", async () => {
    const backoff = streamBackoff(new AbortController().signal, () => 1);
    const timed = async (wait: Promise<void>) => {
      const started = performance.now();
      await wait;
      return performance.now() - started;
    };
    const free = timed(backoff.wait());
    backoff.hurry();
    expect(await free).toBeLessThan(500);

    backoff.atLeast(50);
    const asked = timed(backoff.wait());
    backoff.hurry();
    const waited = await asked;
    expect(waited).toBeGreaterThanOrEqual(45);
    expect(waited).toBeLessThan(500);

    // Hurried twice, never having waited in full: back to the first delay.
    const delays: number[] = [];
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = recordingSetTimeout(delays, realSetTimeout);
    try {
      await backoff.wait();
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
    expect(delays).toEqual([1000]);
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

  it("lets go of the connection while the browser keeps the left page, and reopens on its return", async () => {
    const controller = new AbortController();
    const connections: AbortSignal[] = [];
    const seen: string[] = [];
    // A stream that stays open until its request is aborted, as the realtime ones do.
    const openUntilAborted = stubFetch(async (_url, init) => {
      const signal = init!.signal!;
      connections.push(signal);
      expect(init!.cache).toBe("no-store");
      return new Response(
        new ReadableStream({
          start: (c) => signal.addEventListener("abort", () => c.error(signal.reason)),
        }),
        { headers: { "Content-Type": "text/event-stream" } },
      );
    });
    const settled = () => new Promise((resolve) => setTimeout(resolve, 5));
    const delays = await recordingWaits(async () => {
      const following = followSseStream(
        "/stream",
        controller.signal,
        {
          onOpen: (reconnected) => seen.push(reconnected ? "reopened" : "opened"),
          onFrame: () => {},
          onClose: () => seen.push("closed"),
          onRetry: () => seen.push("retry"),
        },
        openUntilAborted,
      );
      await settled();
      globalThis.dispatchEvent(new Event("pagehide"));
      expect(connections.map((signal) => signal.aborted)).toEqual([true]);
      await settled();
      // Nothing is asked for from a page nobody sees.
      expect(connections).toHaveLength(1);
      expect(seen).toEqual(["opened", "closed"]);

      globalThis.dispatchEvent(new Event("pageshow"));
      await settled();
      expect(connections.map((signal) => signal.aborted)).toEqual([true, false]);
      expect(seen).toEqual(["opened", "closed", "retry", "reopened"]);

      // The browser froze the page before it told of the closed connection: it does on the return.
      globalThis.dispatchEvent(new Event("pagehide"));
      globalThis.dispatchEvent(new Event("pageshow"));
      await settled();
      expect(connections.map((signal) => signal.aborted)).toEqual([true, true, false]);

      controller.abort();
      await following;
    });
    expect(connections.map((signal) => signal.aborted)).toEqual([true, true, true]);
    // The return is no failure: no backoff before it.
    expect(delays).toEqual([]);
  });

  it("says it may have missed frames when the page was left before its first opening", async () => {
    const controller = new AbortController();
    let fetches = 0;
    const opens: boolean[] = [];
    const following = followSseStream(
      "/stream",
      controller.signal,
      {
        onOpen: (reconnected) => {
          opens.push(reconnected);
          controller.abort();
        },
        onFrame: () => {},
      },
      stubFetch(async (_url, init) => {
        if (++fetches > 1) return eventStream("event: ping\ndata: {}\n\n");
        // Waits for a connection until the page is left.
        return new Promise<Response>((_, reject) => {
          init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason));
        });
      }),
    );
    globalThis.dispatchEvent(new Event("pagehide"));
    globalThis.dispatchEvent(new Event("pageshow"));
    await following;
    expect(opens).toEqual([true]);
  });

  it("opens nothing from a page left during a wait, and stops there when aborted", async () => {
    const controller = new AbortController();
    let fetches = 0;
    await recordingWaits(async () => {
      const following = followSseStream(
        "/stream",
        controller.signal,
        {
          onFrame: () => {},
          onRetry: () => globalThis.dispatchEvent(new Event("pagehide")),
        },
        stubFetch(async () => {
          // A second fetch is the failure: it ends the test instead of looping.
          if (++fetches > 1) controller.abort();
          return new Response(null, { status: 503 });
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 5));
      controller.abort();
      await following;
    });
    expect(fetches).toBe(1);
  });

  describe("when its reader returns", () => {
    afterEach(() => {
      jest.useRealTimers();
      setSystemTime();
      Reflect.deleteProperty(globalThis, "document");
    });

    /** Lets every pending read and fetch answer, under fake timers too. */
    const settled = async () => {
      for (let i = 0; i < 50; i++) await Promise.resolve();
    };
    const later = (ms: number) => setSystemTime(new Date(Date.now() + ms));
    const tell = (type: string, visibilityState: "visible" | "hidden") => {
      Object.assign(globalThis, { document: { visibilityState } });
      globalThis.dispatchEvent(new Event(type));
    };

    /** Follows a stream that sends one ping per connection, then nothing, and never fails. */
    function followSilentStream() {
      const controller = new AbortController();
      const connections: AbortSignal[] = [];
      const opens: boolean[] = [];
      let write = (_frame: string) => {};
      const following = followSseStream(
        "/stream",
        controller.signal,
        { onOpen: (reconnected) => opens.push(reconnected), onFrame: () => {} },
        stubFetch(async (_url, init) => {
          const signal = init!.signal!;
          connections.push(signal);
          const body = new ReadableStream({
            start(c) {
              write = (frame) => c.enqueue(new TextEncoder().encode(frame));
              write("event: ping\ndata: \n\n");
              signal.addEventListener("abort", () => c.error(signal.reason));
            },
          });
          return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
        }),
      );
      return {
        opens,
        ping: () => write("event: ping\ndata: \n\n"),
        dropped: () => connections.map((signal) => signal.aborted),
        stop: () => (controller.abort(), following),
      };
    }

    it("reopens a connection the server stopped pinging, with nobody returning", async () => {
      jest.useFakeTimers();
      const stream = followSilentStream();
      await settled();
      jest.advanceTimersByTime(70_000);
      stream.ping();
      await settled();
      jest.advanceTimersByTime(70_000);
      await settled();
      expect(stream.dropped()).toEqual([false]);
      jest.advanceTimersByTime(5_000);
      await settled();
      expect(stream.dropped()).toEqual([true, false]);
      // What it missed is read again.
      expect(stream.opens).toEqual([false, true]);
      await stream.stop();
      expect(jest.getTimerCount()).toBe(0);
    });

    // The clock moves without the timers: the tab was frozen.
    it.each(["visibilitychange", "resume"])("reads the clock on `%s`, once shown", async (type) => {
      const stream = followSilentStream();
      await settled();
      later(70_000);
      tell(type, "visible");
      await settled();
      expect(stream.dropped()).toEqual([false]);

      later(10_000);
      // Thawed in the background, its pings may only be waiting to be read.
      tell(type, "hidden");
      await settled();
      expect(stream.dropped()).toEqual([false]);
      tell(type, "visible");
      await settled();
      expect(stream.dropped()).toEqual([true, false]);
      expect(stream.opens).toEqual([false, true]);
      await stream.stop();
    });

    it("keeps a live connection when the network comes back, and reopens a silent one", async () => {
      const stream = followSilentStream();
      await settled();
      tell("online", "hidden");
      await settled();
      expect(stream.dropped()).toEqual([false]);
      later(80_000);
      tell("online", "hidden");
      await settled();
      expect(stream.dropped()).toEqual([true, false]);
      await stream.stop();
    });

    it("leaves no listener behind once it stops", async () => {
      const listening: string[] = [];
      const { addEventListener, removeEventListener } = globalThis;
      const key = (type: string, capture = false) => `${type}${capture ? " (capture)" : ""}`;
      globalThis.addEventListener = ((type: string, _: unknown, capture?: boolean) =>
        listening.push(key(type, capture))) as never;
      globalThis.removeEventListener = ((type: string, _: unknown, capture?: boolean) => {
        const at = listening.indexOf(key(type, capture));
        if (at >= 0) listening.splice(at, 1);
      }) as never;
      try {
        const stream = followSilentStream();
        await settled();
        // Without capture, `resume` (on `document`, not bubbling) would not be heard.
        expect(listening.sort()).toEqual([
          "online (capture)",
          "pagehide",
          "pageshow",
          "resume (capture)",
          "visibilitychange (capture)",
        ]);
        await stream.stop();
        expect(listening).toEqual([]);
      } finally {
        Object.assign(globalThis, { addEventListener, removeEventListener });
      }
    });

    it("retries at once instead of finishing its wait, and stops during one", async () => {
      jest.useFakeTimers();
      const controller = new AbortController();
      const opens: boolean[] = [];
      let fetches = 0;
      const following = followSseStream(
        "/stream",
        controller.signal,
        { onOpen: (reconnected) => opens.push(reconnected), onFrame: () => {} },
        stubFetch(async () => {
          if (++fetches !== 2) throw new TypeError("network");
          return eventStream("event: ping\ndata: {}\n\n");
        }),
      );
      await settled();
      expect(fetches).toBe(1);
      later(80_000);
      tell("visibilitychange", "visible");
      await settled();
      expect(fetches).toBe(2);
      // Nothing was open before it: nothing was missed.
      expect(opens).toEqual([false]);

      controller.abort();
      await following;
      expect(jest.getTimerCount()).toBe(0);
    });

    it("gives up an attempt that hangs", async () => {
      const controller = new AbortController();
      const attempts: AbortSignal[] = [];
      const following = followSseStream(
        "/stream",
        controller.signal,
        { onFrame: () => {} },
        stubFetch(async (_url, init) => {
          const signal = init!.signal!;
          attempts.push(signal);
          return new Promise<Response>((_, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason));
          });
        }),
      );
      later(80_000);
      tell("visibilitychange", "visible");
      await settled();
      expect(attempts.map((signal) => signal.aborted)).toEqual([true, false]);
      controller.abort();
      await following;
    });
  });
});
