// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { createStreamRecovery } from "../src/ui/stream-recovery.ts";

/** A recovery over a hand-driven clock, recording what it asks for. */
function harness(backoffMs: readonly number[] = [10, 20, 40], random = () => 1) {
  const timers: { run: () => void; ms: number }[] = [];
  const calls = { resume: 0, reconcile: 0 };
  const changes: boolean[] = [];
  const recovery = createStreamRecovery({
    backoffMs,
    random,
    setTimer: (run, ms) => {
      const timer = { run, ms };
      timers.push(timer);
      return timer;
    },
    clearTimer: (timer) => {
      const index = timers.indexOf(timer as (typeof timers)[number]);
      if (index !== -1) timers.splice(index, 1);
    },
  });
  recovery.attach({
    resume: () => void (calls.resume += 1),
    reconcile: async () => void (calls.reconcile += 1),
  });
  recovery.subscribe(() => changes.push(recovery.getSnapshot()));
  return {
    recovery,
    calls,
    changes,
    /** The waits currently scheduled. */
    pending: () => timers.map((t) => t.ms),
    /** Let the scheduled reconnect fire. */
    fire: () => timers.shift()!.run(),
    /** A turn whose stream opened, then stopped before the server ended the turn. */
    drop: () => {
      recovery.opened();
      recovery.finished({ isAbort: false });
    },
    /** The stream being read carried the turn's end. */
    end: () => {
      recovery.settled();
      recovery.finished({ isAbort: false });
    },
  };
}

describe("stream recovery", () => {
  it("reconnects after a drop, and reports the turn as running meanwhile", () => {
    const h = harness();
    expect(h.recovery.getSnapshot()).toBe(false);

    h.drop();
    expect(h.recovery.getSnapshot()).toBe(true);
    expect(h.pending()).toEqual([10]);
    expect(h.calls.resume).toBe(0);

    h.fire();
    expect(h.calls.resume).toBe(1);

    // The server replays the turn, which then ends on its own.
    h.recovery.reconnected(true);
    expect(h.recovery.getSnapshot()).toBe(true);
    h.end();
    expect(h.recovery.getSnapshot()).toBe(false);
    expect(h.calls.reconcile).toBe(0);
    // One change each way: no flicker in between.
    expect(h.changes).toEqual([true, false]);
  });

  it("shows the stored conversation when the turn ended during the cut, still running until it did", async () => {
    const h = harness();
    h.drop();
    h.fire();
    h.recovery.reconnected(false);
    expect(h.calls.reconcile).toBe(1);
    // Nothing is sent into the gap between the answer and the stored conversation.
    expect(h.recovery.getSnapshot()).toBe(true);
    await Bun.sleep(0);
    expect(h.recovery.getSnapshot()).toBe(false);
    expect(h.pending()).toEqual([]);
    expect(h.changes).toEqual([true, false]);
  });

  it("recovers a stream closed cleanly before the turn's end, whatever the browser called it", () => {
    const h = harness();
    h.recovery.opened();
    // No error at all: a hop in between ended the response.
    h.recovery.finished({ isAbort: false });
    expect(h.pending()).toEqual([10]);
  });

  it("jitters each wait between half the step and the step", () => {
    const low = harness([10, 20], () => 0);
    low.drop();
    expect(low.pending()).toEqual([5]);
    const mid = harness([10, 20], () => 0.5);
    mid.drop();
    expect(mid.pending()).toEqual([7.5]);
  });

  it("does not recover a send that never reached the server (negative control)", () => {
    const h = harness();
    // Offline when sent: no stream was ever opened.
    h.recovery.failed();
    h.recovery.finished({ isAbort: false });
    expect(h.recovery.getSnapshot()).toBe(false);
    expect(h.pending()).toEqual([]);
  });

  it("leaves the turn's own ending alone: its reply, its error, the user's stop (negative control)", () => {
    const h = harness();
    h.recovery.opened();
    h.end();
    h.recovery.opened();
    h.recovery.settled(); // an `error` chunk
    h.recovery.failed();
    h.recovery.finished({ isAbort: false });
    h.recovery.opened();
    h.recovery.finished({ isAbort: true });
    expect(h.changes).toEqual([]);
    expect(h.pending()).toEqual([]);
  });

  it("does not take a send that failed after giving up for the dropped turn", () => {
    const h = harness([10]);
    h.drop();
    h.fire();
    h.recovery.failed(); // budget spent
    // A new message, sent while still offline: its error is the truth.
    h.recovery.failed();
    h.recovery.finished({ isAbort: false });
    expect(h.recovery.getSnapshot()).toBe(false);
    h.recovery.retry();
    expect(h.pending()).toEqual([]);
  });

  it("backs off while the server stays unreachable, then gives the error back", () => {
    const h = harness([10, 20, 40]);
    h.drop();
    const waits: number[] = [];
    for (let attempt = 0; attempt < 3; attempt++) {
      waits.push(...h.pending());
      h.fire();
      // The reconnect request itself fails: `onError` alone, no `onFinish`.
      h.recovery.failed();
    }
    expect(waits).toEqual([10, 20, 40]);
    expect(h.calls.resume).toBe(3);
    // Budget spent: the transport's error shows again.
    expect(h.recovery.getSnapshot()).toBe(false);
    expect(h.pending()).toEqual([]);
  });

  it("starts over when the network comes back after giving up, and only then", () => {
    const h = harness([10]);
    h.recovery.retry(); // nothing to retry
    expect(h.pending()).toEqual([]);

    h.drop();
    h.fire();
    h.recovery.failed();
    expect(h.recovery.getSnapshot()).toBe(false);

    h.recovery.retry();
    expect(h.recovery.getSnapshot()).toBe(true);
    expect(h.pending()).toEqual([10]);
    h.fire();
    // The turn ended while offline.
    h.recovery.reconnected(false);
    expect(h.calls.reconcile).toBe(1);
  });

  it("gives a replay that drops again a whole budget", () => {
    const h = harness([10, 20]);
    h.drop();
    h.fire();
    h.recovery.failed(); // first reconnect fails
    expect(h.pending()).toEqual([20]);
    h.fire();
    h.recovery.reconnected(true); // second reaches the stream…
    h.recovery.failed();
    h.recovery.finished({ isAbort: false }); // …which drops in turn
    expect(h.pending()).toEqual([10]);
    expect(h.recovery.getSnapshot()).toBe(true);
  });

  it("stands down when the user stops or the conversation unmounts", () => {
    const h = harness();
    h.drop();
    h.recovery.cancel();
    expect(h.recovery.getSnapshot()).toBe(false);
    expect(h.pending()).toEqual([]);
    expect(h.calls.resume).toBe(0);
  });

  it("does not reconcile on the reconnect of a conversation that simply mounted idle", () => {
    const h = harness();
    // `useChat({ resume })` at mount, nothing generating.
    h.recovery.reconnected(false);
    expect(h.calls.reconcile).toBe(0);
    expect(h.changes).toEqual([]);
  });

  it("follows a turn joined at mount, and recovers it like any other", () => {
    const h = harness();
    h.recovery.reconnected(true);
    expect(h.recovery.getSnapshot()).toBe(true);
    h.recovery.finished({ isAbort: false });
    expect(h.pending()).toEqual([10]);
  });

  it("does not let a stored conversation that arrives after a stop end a later recovery", async () => {
    const h = harness();
    h.drop();
    h.fire();
    h.recovery.reconnected(false);
    h.recovery.cancel();
    h.drop(); // a new turn drops before the fetch settles
    await Bun.sleep(0);
    expect(h.recovery.getSnapshot()).toBe(true);
    expect(h.pending()).toEqual([10]);
  });
});
