// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect, afterEach } from "bun:test";
import { createRunGate } from "../../../src/services/run-loop/run-gate.ts";
import {
  PLATFORM_STOPPED_RUN_ERROR,
  RUN_CAPACITY_TIMEOUT_ERROR,
  finalizeHostedRunsOnStop,
} from "../../../src/services/run-loop/platform-stop.ts";

/** A gate whose deadline writes, finalisations and aborts are recorded instead of acted on. */
function gateWith(max: number, bootBudgetMs = 60_000) {
  const held: string[] = [];
  const finalized: Array<[string, string]> = [];
  const aborted: string[] = [];
  const gate = createRunGate({
    max: () => max,
    bootBudgetMs: () => bootBudgetMs,
    beatIntervalMs: 5,
    holdDeadline: async (runId) => {
      held.push(runId);
      return true;
    },
    finalize: async (runId, message) => {
      finalized.push([runId, message]);
    },
    abort: (runId) => aborted.push(runId),
  });
  return { gate, held, finalized, aborted };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const signal = () => new AbortController().signal;

/**
 * The signal of a run a test leaves queued. Its wait ends with the test: left alone it would run
 * into the gate's bound and reject inside a later test.
 */
const leftQueued: AbortController[] = [];
function queuedUntilTestEnds(): AbortSignal {
  const controller = new AbortController();
  leftQueued.push(controller);
  return controller.signal;
}
afterEach(() => {
  for (const controller of leftQueued.splice(0)) controller.abort(new Error("test over"));
});

describe("run gate", () => {
  it("grants up to the ceiling, then queues", async () => {
    const { gate } = gateWith(2);
    await gate.acquire("run_a", signal());
    await gate.acquire("run_b", signal());
    let granted = false;
    void gate.acquire("run_c", queuedUntilTestEnds()).then(
      () => (granted = true),
      () => {},
    );
    await flush();

    expect(granted).toBe(false);
    expect(gate.stats()).toMatchObject({ active: 2, waiting: 1, max: 2 });
    expect(gate.queuedRuns()).toEqual(["run_c"]);
  });

  it("hands a released slot to the oldest waiter", async () => {
    const { gate } = gateWith(1);
    const first = await gate.acquire("run_a", signal());
    const order: string[] = [];
    const b = gate.acquire("run_b", signal()).then((slot) => {
      order.push("run_b");
      return slot;
    });
    const c = gate.acquire("run_c", signal()).then((slot) => {
      order.push("run_c");
      return slot;
    });
    await flush();
    expect(gate.queuedRuns()).toEqual(["run_b", "run_c"]);

    first.release();
    const slotB = await b;
    expect(order).toEqual(["run_b"]);
    expect(gate.queuedRuns()).toEqual(["run_c"]);

    slotB.release();
    (await c).release();
    expect(order).toEqual(["run_b", "run_c"]);
    expect(gate.stats()).toMatchObject({ active: 0, waiting: 0, highWaterMark: 1 });
  });

  it("holds a queued run's deadline at every beat, then once more at the grant, and stops", async () => {
    const { gate, held } = gateWith(1);
    const first = await gate.acquire("run_a", signal());
    expect(held).toEqual(["run_a"]);

    const b = gate.acquire("run_b", signal());
    const heldB = () => held.filter((id) => id === "run_b").length;
    for (let i = 0; i < 100 && heldB() < 2; i++) await wait(5);
    const whileQueued = heldB();
    expect(whileQueued).toBeGreaterThan(1);

    first.release();
    await b;
    const atGrant = heldB();
    expect(atGrant).toBe(whileQueued + 1);
    await wait(30);
    expect(heldB()).toBe(atGrant);
  });

  it("takes an aborted run out of the queue with the signal's reason", async () => {
    const { gate } = gateWith(1);
    const held = await gate.acquire("run_a", signal());
    const controller = new AbortController();
    const queued = gate.acquire("run_b", controller.signal);
    let nextGranted = false;
    void gate.acquire("run_c", queuedUntilTestEnds()).then(
      () => (nextGranted = true),
      () => {},
    );
    await flush();

    const reason = new Error("cancelled");
    controller.abort(reason);
    await expect(queued).rejects.toBe(reason);
    await flush();
    expect(gate.queuedRuns()).toEqual(["run_c"]);

    held.release();
    await wait(5);
    expect(nextGranted).toBe(true);
    expect(gate.stats()).toMatchObject({ active: 1, waiting: 0 });
  });

  it("refuses an already-aborted signal without queueing it", async () => {
    const { gate } = gateWith(1);
    await gate.acquire("run_a", signal());
    const controller = new AbortController();
    controller.abort(new Error("gone"));
    await expect(gate.acquire("run_b", controller.signal)).rejects.toThrow("gone");
    expect(gate.queuedRuns()).toEqual([]);
  });

  it("follows the ceiling read on each acquisition", async () => {
    let max = 1;
    const gate = createRunGate({
      max: () => max,
      bootBudgetMs: () => 60_000,
      holdDeadline: async () => true,
    });
    await gate.acquire("run_a", signal());
    max = 2;
    await gate.acquire("run_b", signal());
    expect(gate.stats()).toMatchObject({ active: 2, waiting: 0, max: 2 });
  });
});

describe("run gate — closed at shutdown", () => {
  it("grants nothing to a run already queued, even when a slot frees", async () => {
    const { gate } = gateWith(1);
    const running = await gate.acquire("run_a", signal());
    let granted = false;
    void gate.acquire("run_b", queuedUntilTestEnds()).then(
      () => (granted = true),
      () => {},
    );
    await flush();

    gate.close();
    running.release();
    await wait(20);

    expect(granted).toBe(false);
    expect(gate.queuedRuns()).toEqual(["run_b"]);
    expect(gate.stats().active).toBe(0);
  });

  it("grants nothing to a new run, even with a free slot", async () => {
    const { gate } = gateWith(2);
    gate.close();
    let granted = false;
    void gate.acquire("run_new", queuedUntilTestEnds()).then(
      () => (granted = true),
      () => {},
    );
    await wait(20);

    expect(granted).toBe(false);
    expect(gate.queuedRuns()).toEqual(["run_new"]);
    expect(gate.stats().active).toBe(0);
  });

  it("the platform stop finalises the runs it holds, and aborting them ends their wait", async () => {
    const { gate } = gateWith(1);
    const running = await gate.acquire("run_a", signal());
    const controllers = new Map([
      ["run_b", new AbortController()],
      ["run_c", new AbortController()],
    ]);
    const waits = [...controllers].map(([runId, c]) =>
      gate.acquire(runId, c.signal).then(
        () => "granted",
        () => "aborted",
      ),
    );
    await flush();
    gate.close();
    running.release();

    const finalized: string[] = [];
    await finalizeHostedRunsOnStop({
      hostedRuns: () => [],
      queuedRuns: () => gate.seal(),
      finalize: async (runId) => {
        finalized.push(runId);
      },
      abort: (runId) => controllers.get(runId)?.abort(new Error("platform stopping")),
      stopSandbox: async () => {},
      shutdownBackend: async () => {},
    });

    expect(finalized.sort()).toEqual(["run_b", "run_c"]);
    expect(await Promise.all(waits)).toEqual(["aborted", "aborted"]);
    expect(gate.queuedRuns()).toEqual([]);
  });
});

describe("run gate — bounded wait", () => {
  it("fails a run still queued at the bound, out of the queue, never granted", async () => {
    const { gate, finalized, aborted } = gateWith(1, 40);
    const running = await gate.acquire("run_a", signal());
    let granted = false;
    const queued = gate.acquire("run_b", signal()).then(() => (granted = true));

    await expect(queued).rejects.toThrow(RUN_CAPACITY_TIMEOUT_ERROR);
    expect(finalized).toEqual([["run_b", RUN_CAPACITY_TIMEOUT_ERROR]]);
    expect(aborted).toEqual(["run_b"]);
    expect(gate.queuedRuns()).toEqual([]);

    running.release();
    await wait(10);
    expect(granted).toBe(false);
    expect(gate.stats()).toMatchObject({ active: 0, waiting: 0 });
  });

  it("leaves a run granted before the bound alone", async () => {
    const { gate, finalized, aborted } = gateWith(1, 60);
    const running = await gate.acquire("run_a", signal());
    const queued = gate.acquire("run_b", signal());
    await wait(20);
    running.release();
    const slot = await queued;

    await wait(80);
    expect(finalized).toEqual([]);
    expect(aborted).toEqual([]);
    expect(gate.stats()).toMatchObject({ active: 1, waiting: 0 });
    slot.release();
  });

  it("still bounds a run held by a closed gate", async () => {
    const { gate, finalized } = gateWith(1, 40);
    const running = await gate.acquire("run_a", signal());
    const queued = gate.acquire("run_b", signal());
    await flush();
    gate.close();
    running.release();

    await expect(queued).rejects.toThrow(RUN_CAPACITY_TIMEOUT_ERROR);
    expect(finalized).toEqual([["run_b", RUN_CAPACITY_TIMEOUT_ERROR]]);
  });
});

describe("run gate — sealed by the platform stop", () => {
  it("hands over the runs it holds, then finalises a later run at once instead of queueing it", async () => {
    const { gate, finalized, aborted } = gateWith(2);
    const running = await gate.acquire("run_a", signal());
    await gate.acquire("run_b", signal());
    void gate.acquire("run_c", signal()).catch(() => {});
    await flush();
    gate.close();

    expect(gate.seal()).toEqual(["run_c"]);
    running.release();
    await expect(gate.acquire("run_late", signal())).rejects.toThrow(PLATFORM_STOPPED_RUN_ERROR);
    expect(finalized).toEqual([["run_late", PLATFORM_STOPPED_RUN_ERROR]]);
    expect(aborted).toEqual(["run_late"]);
    expect(gate.queuedRuns()).toEqual(["run_c"]);
  });

  it("rejects with the run's own reason when its signal is aborted by the cut", async () => {
    const controller = new AbortController();
    const reason = new Error("platform stopping");
    const gate = createRunGate({
      max: () => 1,
      bootBudgetMs: () => 60_000,
      holdDeadline: async () => true,
      finalize: async () => {},
      abort: () => controller.abort(reason),
    });
    gate.seal();
    await expect(gate.acquire("run_late", controller.signal)).rejects.toBe(reason);
  });
});
