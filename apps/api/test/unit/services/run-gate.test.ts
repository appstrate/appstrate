// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect, afterEach } from "bun:test";
import { createRunGate, createRunSeat } from "../../../src/services/run-loop/run-gate.ts";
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

  it("still bounds a run held by a closed gate, which the stop, not capacity, ended", async () => {
    const { gate, finalized } = gateWith(1, 40);
    const running = await gate.acquire("run_a", signal());
    const queued = gate.acquire("run_b", signal());
    await flush();
    gate.close();
    running.release();

    await expect(queued).rejects.toThrow(PLATFORM_STOPPED_RUN_ERROR);
    expect(finalized).toEqual([["run_b", PLATFORM_STOPPED_RUN_ERROR]]);
  });
});

describe("run gate — no queued deadline lands after the run leaves the queue", () => {
  /**
   * A gate whose first queued write for `run_b` stays open until `release()`; every write is
   * logged when it lands, as the store would see it, beside the finalisations.
   */
  function gateWithHeldBeat(bootBudgetMs: number) {
    const landed: Array<{ runId: string; deadlineAt: number } | { finalized: string }> = [];
    let release: (() => void) | undefined;
    const gate = createRunGate({
      max: () => 1,
      bootBudgetMs: () => bootBudgetMs,
      beatIntervalMs: 1,
      holdDeadline: (runId, deadlineAt) => {
        const land = () => landed.push({ runId, deadlineAt: deadlineAt.getTime() });
        if (runId !== "run_b" || release) {
          land();
          return Promise.resolve(true);
        }
        return new Promise<boolean>((resolve) => {
          release = () => {
            land();
            resolve(true);
          };
        });
      },
      finalize: async (runId) => {
        landed.push({ finalized: runId });
      },
      abort: () => {},
    });
    const beatHeld = async () => {
      for (let i = 0; i < 200 && !release; i++) await wait(1);
      expect(release).toBeDefined();
    };
    return { gate, landed, beatHeld, release: () => release!() };
  }

  it("the grant's write lands after a beat write in flight when the slot frees", async () => {
    const budgetMs = 60_000;
    const { gate, landed, beatHeld, release } = gateWithHeldBeat(budgetMs);
    const running = await gate.acquire("run_a", signal());
    const queued = gate.acquire("run_b", signal());
    await beatHeld();

    running.release();
    for (let i = 0; i < 5; i++) await flush();
    release();
    (await queued).release();

    const writesB = landed.filter((w) => "runId" in w && w.runId === "run_b") as Array<{
      deadlineAt: number;
    }>;
    expect(writesB).toHaveLength(2);
    const [queuedWrite, grantWrite] = writesB;
    expect(grantWrite!.deadlineAt).toBeLessThanOrEqual(Date.now() + budgetMs);
    expect(queuedWrite!.deadlineAt).toBeGreaterThan(grantWrite!.deadlineAt);
  });

  it("the finalisation of a run cut at the bound lands after a beat write in flight", async () => {
    const { gate, landed, beatHeld, release } = gateWithHeldBeat(20);
    await gate.acquire("run_a", signal());
    const queued = gate.acquire("run_b", signal());
    const outcome = queued.then(
      () => "granted",
      (err: Error) => err.message,
    );
    await beatHeld();

    await wait(40);
    release();

    expect(await outcome).toBe(RUN_CAPACITY_TIMEOUT_ERROR);
    const ofB = landed.filter((w) => ("runId" in w ? w.runId : w.finalized) === "run_b");
    expect(ofB.map((w) => ("finalized" in w ? "finalized" : "held"))).toEqual([
      "held",
      "finalized",
    ]);
  });

  it("a run cut at the bound stays named to the platform stop until its cut finalises it", async () => {
    const { gate, beatHeld, release } = gateWithHeldBeat(20);
    await gate.acquire("run_a", signal());
    const queued = gate.acquire("run_b", signal()).catch(() => {});
    await beatHeld();

    await wait(40);
    expect(gate.seal()).toEqual(["run_b"]);
    release();
    await queued;
    expect(gate.queuedRuns()).toEqual([]);
  });

  it("a run granted is no longer named to the platform stop while its grant writes", async () => {
    const { gate, beatHeld, release } = gateWithHeldBeat(60_000);
    const running = await gate.acquire("run_a", signal());
    const queued = gate.acquire("run_b", signal());
    await beatHeld();

    running.release();
    for (let i = 0; i < 5; i++) await flush();
    expect(gate.seal()).toEqual([]);
    release();
    (await queued).release();
  });
});

describe("run gate — a grant that throws", () => {
  /** A gate whose grant write for `run_b` throws before returning a promise. */
  function gateWithFailingGrant() {
    const budgetMs = 60_000;
    return createRunGate({
      max: () => 1,
      bootBudgetMs: () => budgetMs,
      beatIntervalMs: 5,
      holdDeadline: (runId, deadlineAt) => {
        if (runId === "run_b" && deadlineAt.getTime() <= Date.now() + budgetMs) {
          throw new Error("grant write failed");
        }
        return Promise.resolve(true);
      },
      finalize: async () => {},
      abort: () => {},
    });
  }

  it("releases the slot of a queued run", async () => {
    const gate = gateWithFailingGrant();
    const running = await gate.acquire("run_a", signal());
    const queued = gate.acquire("run_b", signal());
    await flush();

    running.release();
    await expect(queued).rejects.toThrow("grant write failed");
    expect(gate.stats()).toMatchObject({ active: 0, waiting: 0 });
    (await gate.acquire("run_c", signal())).release();
  });

  it("releases the slot of a run granted at once", async () => {
    const gate = gateWithFailingGrant();
    await expect(gate.acquire("run_b", signal())).rejects.toThrow("grant write failed");
    expect(gate.stats()).toMatchObject({ active: 0, waiting: 0 });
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

describe("run gate — a run waiting on the runs it launched", () => {
  it("gives its slot to the queue while it waits, and takes one back ahead of the queue", async () => {
    const { gate } = gateWith(1);
    const parentSignal = signal();
    const seat = createRunSeat(gate, await gate.acquire("run_parent", parentSignal), parentSignal);
    const child = gate.acquire("run_child", signal());
    let queuedGranted = false;
    void gate.acquire("run_queued", queuedUntilTestEnds()).then(
      () => (queuedGranted = true),
      () => {},
    );
    await flush();
    expect(gate.queuedRuns()).toEqual(["run_child", "run_queued"]);

    // The wait gives the slot to the oldest queued run, the child, and ends once it holds it.
    let childSlot: { release(): void } | undefined;
    const waiting = seat.whileWaiting(async () => {
      childSlot = await child;
      return "ended";
    }, signal());
    for (let i = 0; i < 50 && !childSlot; i++) await wait(5);
    expect(gate.queuedRuns()).toEqual(["run_queued"]);
    await flush();
    // The child ends: its slot goes to the parent, queued ahead of the run waiting longer.
    childSlot!.release();
    expect(await waiting).toBe("ended");
    expect(queuedGranted).toBe(false);
    expect(gate.stats()).toMatchObject({ active: 1, waiting: 1 });

    seat.release();
    for (let i = 0; i < 50 && !queuedGranted; i++) await wait(5);
    expect(queuedGranted).toBe(true);
  });

  it("gives the slot back once for concurrent waits, and takes it back when the last ends", async () => {
    const { gate } = gateWith(1);
    const parentSignal = signal();
    const seat = createRunSeat(gate, await gate.acquire("run_parent", parentSignal), parentSignal);
    let endFirst!: () => void;
    let endSecond!: () => void;
    const first = seat.whileWaiting(
      () => new Promise<void>((resolve) => (endFirst = resolve)),
      signal(),
    );
    const second = seat.whileWaiting(
      () => new Promise<void>((resolve) => (endSecond = resolve)),
      signal(),
    );
    await flush();
    expect(gate.stats()).toMatchObject({ active: 0 });

    endFirst();
    await first;
    expect(gate.stats()).toMatchObject({ active: 0 });
    endSecond();
    await second;
    expect(gate.stats()).toMatchObject({ active: 1 });
    seat.release();
    expect(gate.stats()).toMatchObject({ active: 0 });
  });

  it("a wait starting while the slot is being taken back keeps it given back", async () => {
    const { gate } = gateWith(1);
    const parentSignal = signal();
    const seat = createRunSeat(gate, await gate.acquire("run_parent", parentSignal), parentSignal);
    const otherGrant = gate.acquire("run_other", signal());
    // The first wait gives the slot to `other`, then queues its take-back behind it.
    const first = seat.whileWaiting(async () => {
      await otherGrant;
    }, signal());
    const other = await otherGrant;
    await flush();
    expect(gate.stats()).toMatchObject({ active: 1, waiting: 1 });
    let endSecond!: () => void;
    const second = seat.whileWaiting(
      () => new Promise<void>((resolve) => (endSecond = resolve)),
      signal(),
    );
    await first;
    expect(gate.stats()).toMatchObject({ active: 1, waiting: 0 });
    other.release();
    await flush();
    expect(gate.stats()).toMatchObject({ active: 0, waiting: 0 });
    endSecond();
    await second;
    expect(gate.stats()).toMatchObject({ active: 1 });
    seat.release();
  });

  it("takes no slot back once the run stops, and none once released", async () => {
    const { gate } = gateWith(1);
    const controller = new AbortController();
    const seat = createRunSeat(
      gate,
      await gate.acquire("run_parent", controller.signal),
      controller.signal,
    );
    const otherGrant = gate.acquire("run_other", signal());
    const waiting = seat.whileWaiting(async () => {
      await otherGrant;
      return "done";
    }, signal());
    const other = await otherGrant;
    await flush();
    expect(gate.stats()).toMatchObject({ active: 1, waiting: 1 });
    controller.abort(new Error("cancelled"));
    expect(await waiting).toBe("done");
    other.release();
    await flush();
    expect(gate.stats()).toMatchObject({ active: 0, waiting: 0 });
    seat.release();
    expect(gate.stats()).toMatchObject({ active: 0 });
  });

  it("a wait stopped on its own signal ends at once behind a full gate, and takes no slot", async () => {
    const { gate } = gateWith(1);
    const parentSignal = signal();
    const seat = createRunSeat(gate, await gate.acquire("run_parent", parentSignal), parentSignal);
    const otherGrant = gate.acquire("run_other", signal());
    const stop = new AbortController();
    // Stopped while the take-back is queued, then while the work itself runs.
    const queued = seat.whileWaiting(async () => {
      await otherGrant;
    }, stop.signal);
    const other = await otherGrant;
    await flush();
    expect(gate.stats()).toMatchObject({ active: 1, waiting: 1 });
    stop.abort(new Error("run timeout"));
    await queued;
    expect(gate.stats()).toMatchObject({ active: 1, waiting: 0 });
    await seat.whileWaiting(async () => {}, stop.signal);
    expect(gate.stats()).toMatchObject({ active: 1, waiting: 0 });

    // The seat still counts: a live wait takes a slot back, released once.
    other.release();
    await seat.whileWaiting(async () => {}, signal());
    expect(gate.stats()).toMatchObject({ active: 1, waiting: 0 });
    seat.release();
    seat.release();
    expect(gate.stats()).toMatchObject({ active: 0, waiting: 0 });
  });

  it("a stopped wait leaves the slot given back to the concurrent one still waiting", async () => {
    const { gate } = gateWith(1);
    const parentSignal = signal();
    const seat = createRunSeat(gate, await gate.acquire("run_parent", parentSignal), parentSignal);
    const stop = new AbortController();
    let endSecond!: () => void;
    const first = seat.whileWaiting(
      () => new Promise<void>((resolve) => stop.signal.addEventListener("abort", () => resolve())),
      stop.signal,
    );
    const second = seat.whileWaiting(
      () => new Promise<void>((resolve) => (endSecond = resolve)),
      signal(),
    );
    stop.abort();
    await first;
    expect(gate.stats()).toMatchObject({ active: 0 });
    endSecond();
    await second;
    expect(gate.stats()).toMatchObject({ active: 1 });
    seat.release();
    expect(gate.stats()).toMatchObject({ active: 0 });
  });

  it("a gate closed for the drain still serves a waiting parent, ahead of the runs it never starts", async () => {
    const { gate } = gateWith(1);
    const parentSignal = signal();
    const seat = createRunSeat(gate, await gate.acquire("run_parent", parentSignal), parentSignal);
    const childGrant = gate.acquire("run_child", signal());
    const waiting = seat.whileWaiting(async () => {
      await childGrant;
    }, signal());
    const child = await childGrant;
    let queuedGranted = false;
    void gate.acquire("run_queued", queuedUntilTestEnds()).then(
      () => (queuedGranted = true),
      () => {},
    );
    await flush();
    gate.close();
    child.release();
    await waiting;
    expect(gate.stats()).toMatchObject({ active: 1 });
    seat.release();
    await flush();
    expect(queuedGranted).toBe(false);
  });

  it("a sealed gate gives no slot back: the run waits for its stop", async () => {
    const { gate } = gateWith(1);
    gate.seal();
    const controller = new AbortController();
    const reacquired = gate.reacquire(controller.signal);
    await flush();
    expect(gate.stats()).toMatchObject({ active: 0 });
    controller.abort(new Error("platform stopping"));
    await expect(reacquired).rejects.toThrow("platform stopping");
  });

  it("a slot that frees for a waiting parent once the gate is sealed goes back to the gate", async () => {
    const { gate } = gateWith(1);
    const other = await gate.acquire("run_other", signal());
    const controller = new AbortController();
    const reacquired = gate.reacquire(controller.signal);
    await flush();
    expect(gate.stats()).toMatchObject({ active: 1, waiting: 1 });
    gate.seal();
    other.release();
    await flush();
    expect(gate.stats()).toMatchObject({ active: 0, waiting: 0 });
    controller.abort(new Error("platform stopping"));
    await expect(reacquired).rejects.toThrow("platform stopping");
  });
});
