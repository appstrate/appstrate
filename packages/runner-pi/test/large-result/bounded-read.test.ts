// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { RESOURCE_TEXT_MAX_BYTES } from "@appstrate/mcp-transport";
import {
  MAX_CONCURRENT_LARGE_READS,
  boundedSourceRead,
  largeSourceReadStats,
} from "../../src/large-result/bounded-read.ts";

const LARGE = RESOURCE_TEXT_MAX_BYTES + 1;

/** A read that holds its slot until `finish()`, counting how many run at once. */
function heldReads() {
  let running = 0;
  let peak = 0;
  const pending: Array<() => void> = [];
  const read = (value: number) => async () => {
    running += 1;
    peak = Math.max(peak, running);
    await new Promise<void>((resolve) => pending.push(resolve));
    running -= 1;
    return value;
  };
  const finishOne = () => pending.shift()?.();
  return { read, finishOne, peak: () => peak, started: () => pending.length };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("boundedSourceRead", () => {
  it("runs at most the ceiling of large reads at once, and completes them all", async () => {
    const held = heldReads();
    const total = MAX_CONCURRENT_LARGE_READS * 2 + 1;
    const results = Array.from({ length: total }, (_, i) => boundedSourceRead(LARGE, held.read(i)));
    await tick();
    expect(held.started()).toBe(MAX_CONCURRENT_LARGE_READS);
    expect(largeSourceReadStats()).toMatchObject({
      active: MAX_CONCURRENT_LARGE_READS,
      waiting: total - MAX_CONCURRENT_LARGE_READS,
    });
    for (let done = 0; done < total; done += 1) {
      held.finishOne();
      await tick();
    }
    expect(await Promise.all(results)).toEqual(Array.from({ length: total }, (_, i) => i));
    expect(held.peak()).toBe(MAX_CONCURRENT_LARGE_READS);
    expect(largeSourceReadStats()).toMatchObject({ active: 0, waiting: 0 });
  });

  it("does not hold a slot for a source at or under the inline cap", async () => {
    const held = heldReads();
    const large = Array.from({ length: MAX_CONCURRENT_LARGE_READS }, () =>
      boundedSourceRead(LARGE, held.read(0)),
    );
    await tick();
    expect(await boundedSourceRead(RESOURCE_TEXT_MAX_BYTES, async () => "small")).toBe("small");
    for (let i = 0; i < MAX_CONCURRENT_LARGE_READS; i += 1) held.finishOne();
    await Promise.all(large);
  });

  it("drops an aborted waiter from the queue without running its read", async () => {
    const held = heldReads();
    const large = Array.from({ length: MAX_CONCURRENT_LARGE_READS }, () =>
      boundedSourceRead(LARGE, held.read(0)),
    );
    const controller = new AbortController();
    let ran = false;
    const waiting = boundedSourceRead(
      LARGE,
      async () => {
        ran = true;
      },
      controller.signal,
    );
    await tick();
    expect(largeSourceReadStats().waiting).toBe(1);
    controller.abort(new Error("caller went away"));
    await expect(waiting).rejects.toThrow("caller went away");
    expect(largeSourceReadStats().waiting).toBe(0);

    for (let i = 0; i < MAX_CONCURRENT_LARGE_READS; i += 1) held.finishOne();
    await Promise.all(large);
    expect(ran).toBe(false);
    expect(largeSourceReadStats()).toMatchObject({ active: 0, waiting: 0 });
  });

  it("releases its slot when the read fails", async () => {
    await expect(
      boundedSourceRead(LARGE, async () => {
        throw new Error("storage down");
      }),
    ).rejects.toThrow("storage down");
    expect(largeSourceReadStats().active).toBe(0);
  });
});
