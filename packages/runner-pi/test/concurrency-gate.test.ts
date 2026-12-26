// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { createConcurrencyGate } from "../src/concurrency-gate.ts";

describe("createConcurrencyGate — tryAcquire", () => {
  it("refuses at the cap, counts each refusal, and frees on release", () => {
    const gate = createConcurrencyGate({ max: () => 1 });
    const held = gate.tryAcquire();
    expect(held).not.toBeNull();
    expect(gate.tryAcquire()).toBeNull();
    expect(gate.stats()).toEqual({ active: 1, highWaterMark: 1, waiting: 0, rejected: 1, max: 1 });
    held!.release();
    held!.release();
    expect(gate.tryAcquire()).not.toBeNull();
    expect(gate.tryAcquire()).toBeNull();
  });

  it("budgets are separate between instances", () => {
    const a = createConcurrencyGate({ max: () => 1 });
    const b = createConcurrencyGate({ max: () => 1 });
    expect(a.tryAcquire()).not.toBeNull();
    expect(b.tryAcquire()).not.toBeNull();
    expect(a.tryAcquire()).toBeNull();
  });

  it("leaves slots to others, unless nothing is held", () => {
    const three = createConcurrencyGate({ max: () => 3 });
    const polite = () => three.tryAcquire({ leaveFree: 1 });
    expect([polite(), polite()]).not.toContain(null);
    expect(polite()).toBeNull();
    expect(three.stats().rejected).toBe(0);
    expect(three.tryAcquire()).not.toBeNull();
    const one = createConcurrencyGate({ max: () => 1 });
    expect(one.tryAcquire({ leaveFree: 1 })).not.toBeNull();
    expect(one.tryAcquire({ leaveFree: 1 })).toBeNull();
  });

  it("reports each new peak, once", () => {
    const peaks: number[] = [];
    const gate = createConcurrencyGate({
      max: () => 3,
      onPeak: ({ highWaterMark }) => peaks.push(highWaterMark),
    });
    const first = gate.tryAcquire()!;
    first.release();
    gate.tryAcquire();
    gate.tryAcquire();
    expect(peaks).toEqual([1, 2]);
  });
});

describe("createConcurrencyGate — acquire", () => {
  it("grants at once below the cap", async () => {
    const gate = createConcurrencyGate({ max: () => 2 });
    await gate.acquire();
    await gate.acquire();
    expect(gate.stats()).toEqual({ active: 2, highWaterMark: 2, waiting: 0, rejected: 0, max: 2 });
  });

  it("makes a caller wait for a release, and serves waiters in arrival order", async () => {
    const gate = createConcurrencyGate({ max: () => 1 });
    const held = await gate.acquire();
    const order: string[] = [];
    const first = gate.acquire().then((slot) => (order.push("first"), slot));
    const second = gate.acquire().then((slot) => (order.push("second"), slot));
    expect(gate.stats()).toMatchObject({ active: 1, waiting: 2 });

    held.release();
    const firstSlot = await first;
    expect(order).toEqual(["first"]);
    expect(gate.stats()).toMatchObject({ active: 1, waiting: 1 });

    firstSlot.release();
    await second;
    expect(order).toEqual(["first", "second"]);
  });

  it("a release hands the slot to the queue before a newcomer can take it", async () => {
    const gate = createConcurrencyGate({ max: () => 1 });
    const held = await gate.acquire();
    const queued = gate.acquire();
    held.release();
    let newcomerGranted = false;
    const newcomer = gate.acquire().then((slot) => {
      newcomerGranted = true;
      return slot;
    });
    const queuedSlot = await queued;
    expect(newcomerGranted).toBe(false);
    queuedSlot.release();
    await newcomer;
    expect(newcomerGranted).toBe(true);
  });

  it("an aborted waiter leaves the queue with the signal's reason and takes no slot", async () => {
    const gate = createConcurrencyGate({ max: () => 1 });
    const held = await gate.acquire();
    const controller = new AbortController();
    const waiting = gate.acquire(controller.signal);
    controller.abort(new Error("run cancelled"));
    await expect(waiting).rejects.toThrow("run cancelled");
    expect(gate.stats()).toMatchObject({ active: 1, waiting: 0 });

    held.release();
    expect(gate.stats()).toMatchObject({ active: 0, waiting: 0 });
  });

  it("an already aborted signal is refused without queueing", async () => {
    const gate = createConcurrencyGate({ max: () => 1 });
    await expect(gate.acquire(AbortSignal.abort(new Error("gone")))).rejects.toThrow("gone");
    expect(gate.stats()).toMatchObject({ active: 0, waiting: 0 });
  });

  it("a double release frees one slot only", async () => {
    const gate = createConcurrencyGate({ max: () => 1 });
    const held = await gate.acquire();
    const queued = gate.acquire();
    held.release();
    held.release();
    await queued;
    expect(gate.stats()).toMatchObject({ active: 1, waiting: 0 });
  });
});

describe("createConcurrencyGate — priority acquisitions", () => {
  it("a priority caller is served before every waiter that is not, in arrival order among its kind", async () => {
    const gate = createConcurrencyGate({ max: () => 1 });
    const held = await gate.acquire();
    const order: string[] = [];
    const queue = (name: string, priority: boolean) =>
      gate.acquire(undefined, { priority }).then((slot) => (order.push(name), slot));
    const plain = queue("plain", false);
    const first = queue("first priority", true);
    const second = queue("second priority", true);
    expect(gate.stats()).toMatchObject({ active: 1, waiting: 3 });

    held.release();
    (await first).release();
    (await second).release();
    await plain;
    expect(order).toEqual(["first priority", "second priority", "plain"]);
  });

  it("takes a free slot at once while only plain waiters queue", async () => {
    let max = 1;
    const gate = createConcurrencyGate({ max: () => max });
    await gate.acquire();
    void gate.acquire();
    max = 2;
    // A plain newcomer would queue behind the plain waiter; a priority one does not.
    await gate.acquire(undefined, { priority: true });
    expect(gate.stats()).toMatchObject({ active: 2, waiting: 1 });
  });

  it("never exceeds the cap", async () => {
    const gate = createConcurrencyGate({ max: () => 1 });
    await gate.acquire();
    let granted = false;
    void gate.acquire(undefined, { priority: true }).then(() => (granted = true));
    await Promise.resolve();
    expect(granted).toBe(false);
    expect(gate.stats()).toMatchObject({ active: 1, waiting: 1 });
  });
});
