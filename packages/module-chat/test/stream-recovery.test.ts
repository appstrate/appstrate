// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { createStreamRecovery, RECOVERY_BACKOFF_MS } from "../src/ui/stream-recovery.ts";

/** A recovery over a hand-driven clock, recording what it asks for. */
function harness(backoffMs: readonly number[] = [10, 20, 40]) {
  const timers: { run: () => void; ms: number }[] = [];
  const calls = { resume: 0, reconcile: 0 };
  const changes: boolean[] = [];
  const recovery = createStreamRecovery({
    backoffMs,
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
    reconcile: () => void (calls.reconcile += 1),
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
    /** A turn whose stream opened, then dropped. */
    drop: () => {
      recovery.opened();
      recovery.failed();
      recovery.finished({ isDisconnect: true });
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
    h.recovery.finished({ isDisconnect: false });
    expect(h.recovery.getSnapshot()).toBe(false);
    expect(h.calls.reconcile).toBe(0);
    // One change each way: no flicker in between.
    expect(h.changes).toEqual([true, false]);
  });

  it("shows the stored conversation when the turn ended during the cut", () => {
    const h = harness();
    h.drop();
    h.fire();
    h.recovery.reconnected(false);
    expect(h.recovery.getSnapshot()).toBe(false);
    expect(h.calls.reconcile).toBe(1);
    expect(h.pending()).toEqual([]);
  });

  it("does not recover a send that never reached the server (negative control)", () => {
    const h = harness();
    // Offline when sent: the SDK reports a disconnect, but no stream was ever opened.
    h.recovery.failed();
    h.recovery.finished({ isDisconnect: true });
    expect(h.recovery.getSnapshot()).toBe(false);
    expect(h.pending()).toEqual([]);
  });

  it("leaves the turn's own error alone (negative control)", () => {
    const h = harness();
    h.recovery.opened();
    h.recovery.failed();
    h.recovery.finished({ isDisconnect: false });
    expect(h.recovery.getSnapshot()).toBe(false);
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
    h.recovery.finished({ isDisconnect: true }); // …which drops in turn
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
    h.recovery.failed();
    h.recovery.finished({ isDisconnect: true });
    expect(h.pending()).toEqual([10]);
  });

  it("spends its whole budget within half a minute", () => {
    const total = RECOVERY_BACKOFF_MS.reduce((sum, ms) => sum + ms, 0);
    expect(total).toBeLessThanOrEqual(31_000);
    expect(RECOVERY_BACKOFF_MS[0]).toBeLessThanOrEqual(1_000);
  });
});
