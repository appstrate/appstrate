// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { RESOURCE_TEXT_MAX_BYTES } from "@appstrate/mcp-transport";
import {
  API_CALLS_IN_FLIGHT_PER_RUN,
  largeBodyStats,
  MAX_CONCURRENT_LARGE_BODIES,
  runCallGate,
  withBufferedBody,
} from "../../src/large-result/bounded-body.ts";
import { largeBodyGate } from "../../src/large-result/index.ts";

const LARGE = RESOURCE_TEXT_MAX_BYTES + 1;

/** A body that sends `size` bytes in 64 KiB chunks, then ends, or stays open when `hang`. */
function body(size: number, hang = false): ReadableStream<Uint8Array> {
  let sent = 0;
  return new ReadableStream({
    pull(controller) {
      if (sent >= size) {
        if (!hang) controller.close();
        return new Promise(() => {});
      }
      const n = Math.min(64 * 1024, size - sent);
      sent += n;
      controller.enqueue(new Uint8Array(n));
    },
  });
}

describe("withBufferedBody", () => {
  it("buffers a small body whole, holding no process-wide slot", async () => {
    const seen = await withBufferedBody(body(1000), null, undefined, (bytes) => ({
      size: bytes.byteLength,
      active: largeBodyStats().active,
    }));
    expect(seen).toEqual({ size: 1000, active: 0 });
  });

  it("holds a slot while a large body is used, from its declared length or once it is read", async () => {
    for (const declared of [LARGE, null]) {
      const seen = await withBufferedBody(body(LARGE), declared, undefined, (bytes) => ({
        size: bytes.byteLength,
        active: largeBodyStats().active,
      }));
      expect(seen).toEqual({ size: LARGE, active: 1 });
      expect(largeBodyStats().active).toBe(0);
    }
  });

  it("queues large bodies past the process-wide ceiling; an abort frees the waiter and its body", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const holders = Array.from({ length: MAX_CONCURRENT_LARGE_BODIES }, () =>
      withBufferedBody(body(LARGE), LARGE, undefined, () => held),
    );
    await Bun.sleep(0);
    expect(largeBodyStats()).toEqual({
      active: MAX_CONCURRENT_LARGE_BODIES,
      waiting: 0,
      max: MAX_CONCURRENT_LARGE_BODIES,
    });

    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull: () => new Promise(() => {}),
      cancel: () => {
        cancelled = true;
      },
    });
    const abort = new AbortController();
    const waiter = withBufferedBody(stream, LARGE, abort.signal, () => "never");
    await Bun.sleep(0);
    expect(largeBodyStats().waiting).toBe(1);
    abort.abort(new Error("run stopped"));
    await expect(waiter).rejects.toThrow("run stopped");
    expect(cancelled).toBe(true);
    expect(largeBodyStats().waiting).toBe(0);

    release();
    await Promise.all(holders);
    expect(largeBodyStats().active).toBe(0);
  });

  it("releases its slot when the run aborts mid-body, even from a source deaf to the signal", async () => {
    const abort = new AbortController();
    const reading = withBufferedBody(body(LARGE, true), null, abort.signal, () => "never");
    while (largeBodyStats().active === 0) await Bun.sleep(1);
    abort.abort(new Error("run stopped"));
    await expect(reading).rejects.toThrow("run stopped");
    expect(largeBodyStats().active).toBe(0);
  });
});

describe("withBufferedBody with a gate of its own", () => {
  it("holds a slot of the gate it is given, none of the process's", async () => {
    const gate = largeBodyGate();
    const seen = await withBufferedBody(
      body(LARGE),
      LARGE,
      undefined,
      () => ({ own: gate.stats().active, process: largeBodyStats().active }),
      { gate },
    );
    expect(seen).toEqual({ own: 1, process: 0 });
    expect(gate.stats().active).toBe(0);
  });

  it("is not held back by a full process gate", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const holders = Array.from({ length: MAX_CONCURRENT_LARGE_BODIES }, () =>
      withBufferedBody(body(LARGE), LARGE, undefined, () => held),
    );
    await Bun.sleep(0);
    expect(largeBodyStats().active).toBe(MAX_CONCURRENT_LARGE_BODIES);

    const gate = largeBodyGate();
    const size = await withBufferedBody(body(LARGE), LARGE, undefined, (b) => b.byteLength, {
      gate,
    });
    expect(size).toBe(LARGE);
    expect(largeBodyStats().waiting).toBe(0);

    release();
    await Promise.all(holders);
    expect(largeBodyStats().active).toBe(0);
  });
});

describe("runCallGate", () => {
  it("lets a run hold its ceiling of calls; the rest wait, and an abort unqueues a waiter", async () => {
    const gate = runCallGate();
    const slots = await Promise.all(
      Array.from({ length: API_CALLS_IN_FLIGHT_PER_RUN }, () => gate.acquire()),
    );
    const abort = new AbortController();
    const waiter = gate.acquire(abort.signal);
    expect(gate.stats()).toMatchObject({ active: API_CALLS_IN_FLIGHT_PER_RUN, waiting: 1 });
    abort.abort(new Error("run stopped"));
    await expect(waiter).rejects.toThrow("run stopped");
    expect(gate.stats().waiting).toBe(0);
    for (const slot of slots) slot.release();
    expect(gate.stats().active).toBe(0);
  });
});
