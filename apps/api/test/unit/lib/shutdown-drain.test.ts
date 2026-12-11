// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import { drainRuns } from "../../../src/lib/shutdown.ts";

describe("shutdown — the runs' drain", () => {
  it("closes admission first and keeps the cancel subscriber up through the wait and the finalisation", async () => {
    const steps: string[] = [];
    const step = (name: string) => async () => {
      steps.push(name);
    };
    await drainRuns({
      closeRunGate: () => steps.push("close gate"),
      stopScheduleWorker: step("stop scheduler"),
      waitForRuns: step("wait"),
      finalizeHostedRuns: step("finalise"),
      stopCancelSubscriber: step("stop cancels"),
    });
    expect(steps).toEqual(["close gate", "stop scheduler", "wait", "finalise", "stop cancels"]);
  });
});
