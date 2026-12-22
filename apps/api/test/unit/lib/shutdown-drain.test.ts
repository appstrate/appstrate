// SPDX-License-Identifier: Apache-2.0

import { afterEach, describe, it, expect } from "bun:test";
import { startPeriodicJob, stopPeriodicJobs } from "../../../src/lib/periodic-job.ts";
import { drainRuns } from "../../../src/lib/shutdown.ts";

/** Every step of the drain, recorded in the order it ran. */
function recorded() {
  const steps: string[] = [];
  const step = (name: string) => async () => {
    steps.push(name);
  };
  return {
    steps,
    step,
    overrides: {
      closeRunGate: () => void steps.push("close gate"),
      stopScheduleWorker: step("stop scheduler"),
      waitForRuns: step("wait for runs"),
      finalizeHostedRuns: step("finalise"),
      stopCancelSubscriber: step("stop cancels"),
    },
  };
}

/** A job whose pass, already in flight, does `work` once started. */
const startPass = (work: (stop: AbortSignal) => Promise<void>) =>
  startPeriodicJob({ name: "test-pass", everyMs: 60_000, runAtStart: true, run: work });

describe("shutdown — the drain", () => {
  afterEach(() => stopPeriodicJobs(0));

  it("closes admission, tells the jobs to stop, waits for runs and passes together, then finalises", async () => {
    const { steps, step, overrides } = recorded();
    await startPass(async (stop) => {
      stop.addEventListener("abort", () => steps.push("job told"));
      await Bun.sleep(60);
      steps.push("pass ended");
    });
    await drainRuns({
      ...overrides,
      waitForRuns: async () => {
        await step("wait for runs")();
        await Bun.sleep(20);
        steps.push("runs ended");
      },
    });
    expect(steps).toEqual([
      "close gate",
      "job told",
      "stop scheduler",
      "wait for runs",
      "runs ended",
      "pass ended",
      "finalise",
      "stop cancels",
    ]);
  });

  // The window is 30 s: a credential refresh cut within it loses a rotated token.
  it("waits, with no hosted run left, for a pass that takes over a third of the window", async () => {
    const { steps, overrides } = recorded();
    await startPass(async () => {
      await Bun.sleep(400);
      steps.push("pass ended");
    });
    await drainRuns({ ...overrides, windowMs: 1_000 });
    expect(steps.indexOf("pass ended")).toBeGreaterThan(-1);
    expect(steps.indexOf("pass ended")).toBeLessThan(steps.indexOf("finalise"));
  });

  it("goes on at the end of the window when a pass or a schedule fire never ends", async () => {
    const { steps, overrides } = recorded();
    await startPass(() => new Promise(() => {}));
    const startedAt = Date.now();
    await drainRuns({
      ...overrides,
      stopScheduleWorker: () => new Promise(() => {}),
      windowMs: 50,
    });
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(steps.slice(-2)).toEqual(["finalise", "stop cancels"]);
  });
});
