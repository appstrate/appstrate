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
 */

import { parseSseFrames, type SseFrame } from "@appstrate/core/sse";

/** The name of a stream's last frame: what it streams is complete, nothing follows. */
export const SSE_END_EVENT = "end";

const BASE_DELAY_MS = 1000;
const MAX_DELAY_MS = 30_000;

/** Waits `ms`, or less when `signal` aborts; leaves no listener behind either way. */
export function sleepUnlessAborted(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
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
 */
export function streamBackoff(signal: AbortSignal, random: () => number = Math.random) {
  let attempt = 0;
  let floorMs = 0;
  return {
    wait(): Promise<void> {
      const delay = Math.min(BASE_DELAY_MS * 2 ** attempt, MAX_DELAY_MS) * (0.5 + random() * 0.5);
      attempt++;
      const wait = Math.max(delay, floorMs);
      floorMs = 0;
      return sleepUnlessAborted(wait, signal);
    },
    reset(): void {
      attempt = 0;
    },
    atLeast(ms: number): void {
      floorMs = ms;
    },
  };
}

/** What a caller of {@link followSseStream} does with the stream. */
export interface SseStreamHandlers {
  /** A response was accepted. `reconnected`: an earlier one was, and frames may have been missed since. */
  onOpen?(reconnected: boolean): void;
  onFrame(frame: SseFrame): void;
  /** An accepted response ended or failed. */
  onClose?(): void;
  /** Every response that was not accepted, retryable or not, before it is retried or given up on. */
  onRejected?(res: Response): unknown;
  /** A refusal the server would repeat: no attempt follows. */
  onRefused?(res: Response): void;
  /** Before each wait between two attempts. */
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
  let everOpened = false;

  const connectOnce = async () => {
    const res = await fetchImpl(typeof url === "string" ? url : url(), {
      credentials: "include",
      headers: { Accept: "text/event-stream" },
      signal,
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

    handlers.onOpen?.(everOpened);
    everOpened = true;
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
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

  // A throw is retried like an ended stream.
  while (!signal.aborted) {
    const outcome = await connectOnce().catch(() => "failed" as const);
    if (signal.aborted || outcome === "refused" || outcome === "complete") return;
    handlers.onRetry?.();
    await backoff.wait();
  }
}
