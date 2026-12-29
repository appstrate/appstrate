// SPDX-License-Identifier: Apache-2.0

/**
 * How every realtime stream of the dashboard and the chat stays open ({@link followSseStream}):
 * reconnect on a transient failure with a jittered exponential backoff, give up on a refusal the
 * server would repeat. `fetch` + `ReadableStream`, never `EventSource`: an `EventSource` refused at
 * a reconnection (a `429` past the per-principal stream cap, a `503` while the server drains)
 * closes for good and shows neither the status nor its `Retry-After`, and Safari reconnects one on
 * its own schedule.
 *
 * A stream that ends (a run's transcript, once the run is over) says so with a last frame named
 * `end` ({@link SSE_END_EVENT}): the follow stops there, without reconnecting.
 *
 * A stream closes with the page it serves (`pagehide`) and reopens if the page comes back
 * (`pageshow`). The browser may keep a left page whole for Back (the back/forward cache), open
 * streams included: over HTTP/1.1 they use up the six connections it allows per host, and the pages
 * loaded next wait for one.
 *
 * A connection can die without a word, and the read on it never fails: one silent for too long is
 * given up and reopened. A timer watches for that, but it stands still while the tab is frozen, so
 * the clock is read too when the reader returns or the network comes back. A stream waiting to
 * retry does so then. A tab in the background keeps its streams.
 */

import { parseSseFrames, type SseFrame } from "@appstrate/core/sse";

/** The name of a stream's last frame: what it streams is complete, nothing follows. */
export const SSE_END_EVENT = "end";

const BASE_DELAY_MS = 1000;
const MAX_DELAY_MS = 30_000;
/** Silence past which a connection is taken for dead: the server pings each one every 30 s. */
const SILENT_MS = 75_000;
/** What tells of a return. Chrome can fail to send `visibilitychange` after `resume` (crbug 547062449). */
const RETURN_EVENTS = ["visibilitychange", "resume", "online"] as const;

/** Waits `ms`, or less when one of `signals` aborts; leaves no listener behind either way. */
export function sleepUnlessAborted(ms: number, ...signals: AbortSignal[]): Promise<void> {
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      for (const signal of signals) signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    for (const signal of signals) signal.addEventListener("abort", done);
  });
}

/** A refusal's `Retry-After` in milliseconds (delay-seconds form), or `null` without a usable one. */
export function retryAfterMs(res: Response): number | null {
  const value = res.headers.get("Retry-After")?.trim();
  return value && /^\d+$/.test(value) ? Number(value) * 1000 : null;
}

/**
 * A stream's backoff: each `wait()` doubles the delay up to 30 s, jittered so reconnections after
 * a redeploy do not stampede; `reset()` once a frame arrives (a 200 closed at once must not retry
 * at 1 req/s forever). `atLeast(ms)` makes the next wait no shorter than what the server asked
 * for: the SSE `retry:` it sends on open (jittered by the server), or a refusal's `Retry-After`.
 * `hurry()` cuts the wait in progress down to that floor, and starts the doubling over.
 */
export function streamBackoff(signal: AbortSignal, random: () => number = Math.random) {
  let attempt = 0;
  let floorMs = 0;
  let hurried = new AbortController();
  return {
    async wait(): Promise<void> {
      const delay = Math.min(BASE_DELAY_MS * 2 ** attempt, MAX_DELAY_MS) * (0.5 + random() * 0.5);
      attempt++;
      const floor = floorMs;
      floorMs = 0;
      hurried = new AbortController();
      if (floor > 0) await sleepUnlessAborted(floor, signal);
      if (delay <= floor || signal.aborted || hurried.signal.aborted) return;
      await sleepUnlessAborted(delay - floor, signal, hurried.signal);
    },
    hurry(): void {
      attempt = 0;
      hurried.abort();
    },
    reset(): void {
      attempt = 0;
    },
    atLeast(ms: number): void {
      floorMs = ms;
    },
  };
}

/** Resolves when the left page is shown again, or when `signal` aborts. */
function untilPageShown(signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    const done = () => {
      globalThis.removeEventListener("pageshow", done);
      signal.removeEventListener("abort", done);
      resolve();
    };
    globalThis.addEventListener("pageshow", done);
    signal.addEventListener("abort", done);
    if (signal.aborted) done();
  });
}

/** What a caller of {@link followSseStream} does with the stream. */
export interface SseStreamHandlers {
  /** A response was accepted. `reconnected`: an earlier one was, or a connection was given up meanwhile, and frames may have been missed since. */
  onOpen?(reconnected: boolean): void;
  onFrame(frame: SseFrame): void;
  /** An accepted response ended or failed. */
  onClose?(): void;
  /** Every response that was not accepted, retryable or not, before it is retried or given up on. */
  onRejected?(res: Response): unknown;
  /** A refusal the server would repeat: no attempt follows. */
  onRefused?(res: Response): void;
  /** Before each wait between two attempts, and before an attempt that follows no wait (the page came back, a dead connection was given up). */
  onRetry?(): void;
}

/**
 * Follow the SSE stream at `url` until `signal` aborts, the server refuses it (a 4xx other than
 * 429, or a 2xx that is not `text/event-stream`) or it sends its `end` frame (handed to `onFrame`). Between attempts it waits {@link streamBackoff},
 * at least the stream's last `retry:` or the refusal's `Retry-After`. Resolves when it stops.
 */
export async function followSseStream(
  url: string | (() => string),
  signal: AbortSignal,
  handlers: SseStreamHandlers,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const backoff = streamBackoff(signal);
  let mayHaveMissed = false;
  // What a connection lives under: aborted with `signal`, when the page is left, when it is dead.
  let visit = new AbortController();
  const endVisit = () => visit.abort();
  let left = false;
  const onPageHide = () => {
    left = true;
    endVisit();
  };
  const onPageShow = () => {
    left = false;
  };
  /** When the connection in progress last gave a sign of life; `null` between two. */
  let heardAt: number | null = null;
  let silence: ReturnType<typeof setTimeout> | undefined;
  const heard = () => {
    heardAt = Date.now();
    clearTimeout(silence);
    silence = setTimeout(endVisit, SILENT_MS);
  };
  const onReturn = ({ type }: Event) => {
    // Typed here: this file is also compiled without the DOM's types.
    const { document } = globalThis as { document?: { visibilityState: string } };
    if (type !== "online" && document?.visibilityState === "hidden") return;
    if (heardAt !== null && Date.now() - heardAt > SILENT_MS) endVisit();
    backoff.hurry();
  };

  const connectOnce = async () => {
    heard();
    const res = await fetchImpl(typeof url === "string" ? url : url(), {
      credentials: "include",
      headers: { Accept: "text/event-stream" },
      // Through its HTTP cache, Chrome sends a stream reopened on Back twice, and holds both for 5 s.
      cache: "no-store",
      signal: visit.signal,
    });
    const isEventStream = res.headers.get("Content-Type")?.startsWith("text/event-stream");
    if (!res.ok || !res.body || !isEventStream) {
      await handlers.onRejected?.(res);
      // A 4xx other than 429 answers the request itself: the stream reopens when its inputs
      // change, not on a timer.
      if (res.ok ? !isEventStream : res.status !== 429 && res.status < 500) {
        handlers.onRefused?.(res);
        return "refused" as const;
      }
      backoff.atLeast(retryAfterMs(res) ?? 0);
      throw new Error(`stream unavailable (${res.status})`);
    }

    handlers.onOpen?.(mayHaveMissed);
    mayHaveMissed = true;
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        heard();
        const { frames, buffer } = parseSseFrames(decoder.decode(value, { stream: true }), buf);
        buf = buffer;
        // Only once a frame arrives: a 200 closed at once must not retry at 1 req/s forever.
        if (frames.length > 0) backoff.reset();
        for (const frame of frames) {
          if (frame.retry !== undefined) backoff.atLeast(frame.retry);
          handlers.onFrame(frame);
          if (frame.event === SSE_END_EVENT) {
            await reader.cancel().catch(() => {});
            return "complete" as const;
          }
        }
      }
    } finally {
      handlers.onClose?.();
    }
    return "ended" as const;
  };

  signal.addEventListener("abort", endVisit);
  globalThis.addEventListener("pagehide", onPageHide);
  globalThis.addEventListener("pageshow", onPageShow);
  // Capturing: `resume` is dispatched on `document` and does not bubble.
  for (const type of RETURN_EVENTS) globalThis.addEventListener(type, onReturn, true);
  try {
    // A throw is retried like an ended stream.
    while (!signal.aborted) {
      const outcome = await connectOnce().catch(() => "failed" as const);
      clearTimeout(silence);
      heardAt = null;
      if (signal.aborted || outcome === "refused" || outcome === "complete") return;
      if (!visit.signal.aborted) {
        handlers.onRetry?.();
        await backoff.wait();
      }
      if (left) await untilPageShown(signal);
      if (visit.signal.aborted && !signal.aborted) {
        visit = new AbortController();
        mayHaveMissed = true;
        handlers.onRetry?.();
      }
    }
  } finally {
    signal.removeEventListener("abort", endVisit);
    globalThis.removeEventListener("pagehide", onPageHide);
    globalThis.removeEventListener("pageshow", onPageShow);
    for (const type of RETURN_EVENTS) globalThis.removeEventListener(type, onReturn, true);
  }
}
