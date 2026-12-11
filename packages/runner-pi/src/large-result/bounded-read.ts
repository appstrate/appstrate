// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * One process-wide bound on chunked reads of large sources. A source over the inline cap is
 * loaded and decoded whole (up to `MAX_SOURCE_BYTES`) before a range or pattern is taken from
 * it, so concurrent reads multiply that memory; past the ceiling a read waits its turn.
 */

import { RESOURCE_TEXT_MAX_BYTES } from "@appstrate/mcp-transport";
import { createConcurrencyGate } from "../concurrency-gate.ts";

/** Large sources loaded at once in this process. */
export const MAX_CONCURRENT_LARGE_READS = 4;

const gate = createConcurrencyGate({ mode: "queue", max: () => MAX_CONCURRENT_LARGE_READS });

/**
 * Runs `read` (the load, decode and chunk of a source of `size` bytes) under the process-wide
 * bound when `size` is over the inline cap, directly otherwise. Rejects with the signal's reason
 * when it aborts while waiting.
 */
export async function boundedSourceRead<T>(
  size: number,
  read: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (size <= RESOURCE_TEXT_MAX_BYTES) return read();
  const slot = await gate.acquire(signal);
  try {
    return await read();
  } finally {
    slot.release();
  }
}

/** The bound's current load, for tests and sizing. */
export function largeSourceReadStats(): { active: number; waiting: number; max: number } {
  const { active, waiting, max } = gate.stats();
  return { active, waiting, max };
}
