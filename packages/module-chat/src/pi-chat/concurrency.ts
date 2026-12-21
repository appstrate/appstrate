// SPDX-License-Identifier: Apache-2.0

/**
 * Bounded in-process concurrency for the Pi chat engine.
 *
 * Each Pi chat turn drives a `@earendil-works/pi-coding-agent` session
 * in-process inside the single `apps/api` process — which also serves runs,
 * auth, and everything else. Without a ceiling a burst of concurrent chats would
 * spin up an unbounded number of Pi sessions (each holding an upstream inference
 * connection + MCP client) and exhaust memory/CPU for the whole instance. This
 * is the shared counting gate (`createConcurrencyGate`) in its refusing mode; when saturated
 * `acquirePiChatSlot()` returns `null` so the engine can 429
 * (see {@link chatCapacityError}) and the client backs off instead of piling
 * on more sessions.
 *
 * The cap is `CHAT_PI_MAX_CONCURRENCY` (default 6); raise it only from
 * validated replica capacity.
 */

import { ApiError } from "@appstrate/core/api-errors";
import { createConcurrencyGate, type ConcurrencySlot } from "@appstrate/runner-pi";
import { getChatEnv } from "../env.ts";
import { logger } from "../logger.ts";

const DEFAULT_MAX_CONCURRENCY = 6;
const CHAT_CAPACITY_RETRY_AFTER_SECONDS = 5;

/** A reserved session slot. `release()` is idempotent (safe to call twice). */
export type PiChatSlot = ConcurrencySlot;

export const piChatMaxConcurrency = (): number =>
  getChatEnv().piMaxConcurrency ?? DEFAULT_MAX_CONCURRENCY;

const gate = createConcurrencyGate({
  mode: "refuse",
  max: piChatMaxConcurrency,
  onPeak: (peak) => logger.info("chat concurrency peak", peak),
});

/** Saturation snapshot for capacity sizing: the cap, what is held, the peak and the 429s. */
export const piChatConcurrencyStats = () => gate.stats();

/** Test seam — production has no reason to forget the high-water mark. */
export const resetPiChatConcurrencyStats = (): void => gate.resetStats();

/**
 * Try to reserve a session slot. Returns the slot when below the cap, or `null`
 * when the engine is already at capacity (caller should 429). `woken`: a turn no person waits
 * for, which leaves the last free slot to one who sends (unless the cap is that one slot).
 */
export function acquirePiChatSlot({ woken = false } = {}): PiChatSlot | null {
  const { active, max } = gate.stats();
  return woken && active > 0 && active >= max - 1 ? null : gate.tryAcquire();
}

/**
 * Wrap a stream so `onClose` runs exactly once when it terminates — used to
 * release a concurrency slot after the response body has fully drained, not
 * when the producer function returns. Fires on every terminal path: normal
 * completion, downstream cancellation (client disconnected while the
 * persistence drain also stopped), and source error — so the slot can never
 * leak. (A `TransformStream` with a `flush` hook misses the cancellation path:
 * Bun does not invoke the transformer's `cancel` callback.)
 */
export function releaseOnClose<T>(
  stream: ReadableStream<T>,
  onClose: () => void,
): ReadableStream<T> {
  let done = false;
  const fire = () => {
    if (done) return;
    done = true;
    try {
      onClose();
    } catch (err) {
      logger.warn("pi chat slot release failed", { err: String(err) });
    }
  };
  const reader = stream.getReader();
  return new ReadableStream<T>({
    async pull(controller) {
      let result: Awaited<ReturnType<typeof reader.read>>;
      try {
        result = await reader.read();
      } catch (err) {
        fire();
        controller.error(err);
        return;
      }
      if (result.done) {
        fire();
        controller.close();
        return;
      }
      controller.enqueue(result.value);
    },
    async cancel(reason) {
      fire();
      await reader.cancel(reason);
    },
  });
}

/**
 * Warn once at boot when the cap is still the built-in default.
 *
 * EVERY chat turn holds a slot for its whole duration, so this cap is the
 * ceiling on concurrent chats per API process — the (cap + 1)-th simultaneous
 * chat is refused. The default of 6 is a conservative product value, not a
 * sizing decision, and the only measurements that exist are local. An operator
 * who never saw this line would discover the ceiling from user reports.
 * Returns whether it warned, so the decision is assertable without a logger spy.
 */
export function warnIfDefaultChatConcurrency(): boolean {
  if (getChatEnv().piMaxConcurrency !== undefined) return false;
  logger.warn(
    `CHAT_PI_MAX_CONCURRENCY is unset — chat is capped at ${DEFAULT_MAX_CONCURRENCY} concurrent turns per API process. ` +
      "Set it from measured capacity before serving production chat traffic.",
  );
  return true;
}

/**
 * RFC 9457 `429` thrown (instead of a stream) when the Pi chat engine is at its
 * session cap, so the client backs off rather than the instance spinning up
 * unbounded sessions.
 */
export function chatCapacityError(): ApiError {
  // The one line an operator needs to size the cap: a refusal is only
  // actionable next to the ceiling that produced it and how often it has been
  // hit. Logged here rather than at the call site so every refusal reports it.
  logger.warn("chat at capacity — turn refused", piChatConcurrencyStats());
  return new ApiError({
    status: 429,
    code: "chat_capacity",
    title: "Too Many Requests",
    detail: "The chat service is temporarily at capacity. Retry shortly.",
    retryAfter: CHAT_CAPACITY_RETRY_AFTER_SECONDS,
  });
}
