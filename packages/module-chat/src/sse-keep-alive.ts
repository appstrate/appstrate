// SPDX-License-Identifier: Apache-2.0

/**
 * Keep-alive for a chat turn's SSE response.
 *
 * A turn can stay silent for minutes: a `run_and_wait` holds its tool call until
 * the run ends, a reasoning model thinks before its first token. Every hop
 * between the browser and this process times SILENCE, not duration — Bun closes
 * a connection idle for `idleTimeout` (255 s, `apps/api/src/index.ts`), a CDN
 * or a load balancer sooner (one to two minutes is common) — so a silent turn
 * loses its stream while the generation carries on server-side.
 *
 * The fix is the one the HTML standard gives for this (§9.2.7, "authors can
 * include a comment line … every 15 seconds or so"): an SSE comment, which
 * every parser drops (`eventsource-parser`, behind the AI SDK client, included)
 * and every hop counts as traffic.
 *
 * Applied to the bytes a CLIENT reads — the connected one and a resumed one —
 * never to the recorded ones: a replay must not carry the silences of the turn
 * it replays.
 */

/** Period of silence after which a comment is written. */
const SSE_KEEP_ALIVE_INTERVAL_MS = 15_000;

const KEEP_ALIVE_FRAME = new TextEncoder().encode(": keep-alive\n\n");

const LF = 0x0a;

interface SseKeepAliveOptions {
  /** Tests only; production takes {@link SSE_KEEP_ALIVE_INTERVAL_MS}. */
  intervalMs?: number;
}

/**
 * Pass `source` through unchanged, writing a comment frame whenever it has been
 * silent for the interval.
 *
 * A comment is only ever written BETWEEN frames: the chunks of a resumed stream
 * are store batches, cut wherever the batch window fell, and a comment inside a
 * frame would become part of its `data:` payload. A stream paused mid-frame is
 * therefore left alone until the frame completes.
 *
 * A reader that is not draining gets one comment at most: more would only pile
 * up in the queue of a connection that is not being read.
 */
export function withSseKeepAlive(
  source: ReadableStream<Uint8Array>,
  options: SseKeepAliveOptions = {},
): ReadableStream<Uint8Array> {
  const intervalMs = options.intervalMs ?? SSE_KEEP_ALIVE_INTERVAL_MS;
  const reader = source.getReader();

  let timer: ReturnType<typeof setTimeout> | undefined;
  // The two last bytes forwarded: a frame ends on a blank line. Seeded as a
  // frame boundary — nothing has been written, so a comment may open the body.
  let tail: [number, number] = [LF, LF];

  const disarm = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };

  const arm = (controller: ReadableStreamDefaultController<Uint8Array>): void => {
    disarm();
    timer = setTimeout(() => {
      timer = undefined;
      const betweenFrames = tail[0] === LF && tail[1] === LF;
      const draining = (controller.desiredSize ?? 0) > 0;
      try {
        if (betweenFrames && draining) controller.enqueue(KEEP_ALIVE_FRAME);
        arm(controller);
      } catch {
        // Closed or cancelled between arming and firing: nothing left to keep alive.
      }
    }, intervalMs);
    // The timer must never be what keeps the process (or a test run) alive.
    (timer as { unref?: () => void }).unref?.();
  };

  return new ReadableStream<Uint8Array>({
    start(controller) {
      arm(controller);
    },
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          disarm();
          controller.close();
          return;
        }
        if (value.byteLength >= 2)
          tail = [value[value.byteLength - 2]!, value[value.byteLength - 1]!];
        else if (value.byteLength === 1) tail = [tail[1], value[0]!];
        controller.enqueue(value);
        arm(controller);
      } catch (err) {
        disarm();
        controller.error(err);
      }
    },
    async cancel(reason) {
      disarm();
      await reader.cancel(reason);
    },
  });
}
