// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * Bounds on what a run's `api_call` holds in the process that runs it. A loop the platform runs
 * in-process shares that memory with every other tenant, so the calls a run has in flight are capped per run, and a large response body
 * holds a process-wide slot while it is buffered: the worst case is a known number of large
 * bodies, not runs × parallel calls × the response cap.
 */

import { RESOURCE_TEXT_MAX_BYTES } from "@appstrate/mcp-transport";
import { createConcurrencyGate, type ConcurrencySlot } from "../concurrency-gate.ts";

/**
 * A run's `api_call`s in flight at once; the others wait their turn. Three matches the browsing
 * concurrency one model turn usefully exploits while leaving headroom under most providers' per-IP
 * rate limits.
 */
export const API_CALLS_IN_FLIGHT_PER_RUN = 3;

/** Large response bodies (over {@link RESOURCE_TEXT_MAX_BYTES}) buffered at once in this process. */
export const MAX_CONCURRENT_LARGE_BODIES = 4;

/**
 * A gate on large bodies buffered at once. The process has one, every run's; a surface that must
 * not wait behind the runs (the chat) holds its own.
 */
export function largeBodyGate(max = MAX_CONCURRENT_LARGE_BODIES) {
  return createConcurrencyGate({ mode: "queue", max: () => max });
}

const largeBodies = largeBodyGate();

/** A run's gate on its calls in flight: `acquire` queues past the ceiling, its signal unqueues. */
export function runCallGate(max = API_CALLS_IN_FLIGHT_PER_RUN) {
  return createConcurrencyGate({ mode: "queue", max: () => max });
}

/**
 * Buffers `body` whole and hands the bytes to `use`. A body over the inline cap, from its declared
 * length or once that many bytes arrived, first takes a slot of `gate` (default: the process's),
 * held until `use` returns. Rejects with the signal's reason when it aborts while waiting or
 * reading, the body cancelled: a source that ignores the signal cannot keep the slot.
 */
export async function withBufferedBody<T>(
  body: ReadableStream<Uint8Array> | null,
  declaredLength: number | null,
  signal: AbortSignal | undefined,
  use: (bytes: Uint8Array) => T | Promise<T>,
  { gate = largeBodies }: { gate?: ReturnType<typeof largeBodyGate> } = {},
): Promise<T> {
  let slot: ConcurrencySlot | null = null;
  const reader = body?.getReader();
  let onAbort: (() => void) | undefined;
  const aborted = signal
    ? new Promise<never>((_, reject) => {
        onAbort = () => reject(signal.reason);
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      })
    : undefined;
  aborted?.catch(() => {});
  try {
    if (declaredLength !== null && declaredLength > RESOURCE_TEXT_MAX_BYTES) {
      slot = await gate.acquire(signal);
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (reader) {
      const { done, value } = await (aborted
        ? Promise.race([reader.read(), aborted])
        : reader.read());
      if (done) break;
      chunks.push(value);
      size += value.byteLength;
      if (!slot && size > RESOURCE_TEXT_MAX_BYTES) slot = await gate.acquire(signal);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    chunks.length = 0;
    return await use(bytes);
  } catch (err) {
    await reader?.cancel(err).catch(() => {});
    throw err;
  } finally {
    if (onAbort) signal?.removeEventListener("abort", onAbort);
    slot?.release();
  }
}

/** The process's large-body bound's current load, for tests and sizing. */
export function largeBodyStats(): { active: number; waiting: number; max: number } {
  const { active, waiting, max } = largeBodies.stats();
  return { active, waiting, max };
}
