// SPDX-License-Identifier: Apache-2.0

/**
 * `stopWorkloadAndWait` is the bounded stop that runs BEFORE a run is
 * finalized (cancel route + stall watchdog). Its whole value is in the two
 * unhappy paths: a wedged runtime must not hold the finalize open, and a
 * failing stop must not turn into a rejection the caller never catches.
 *
 * Neither path is exercised anywhere else — every other sandbox backend stub in
 * the suite resolves `stopSandbox` immediately, so the `Promise.race` and the
 * `.catch` arm are both dead weight as far as the rest of the tests can tell.
 * Collapse the race to a bare `await` and the watchdog's sequential sweep
 * blocks forever on the first wedged host; drop the `.catch` and a stop
 * failure rejects out of a helper documented as never rejecting.
 */

import { describe, it, expect, afterEach, spyOn } from "bun:test";
import type { SandboxBackend } from "@appstrate/core/platform-types";
import { startFakeSandbox } from "../../helpers/fake-sandbox.ts";
import { _setSandboxBackendForTesting } from "../../../src/services/orchestrator/sandbox-backends.ts";
import { stopWorkloadAndWait } from "../../../src/services/stop-workload.ts";
import { registerHostedRun } from "../../../src/services/run-tracker.ts";
import { logger } from "../../../src/lib/logger.ts";

/** An inert sandbox backend with ONE method swapped for this test. */
function withStop(stopSandbox: SandboxBackend["stopSandbox"]): void {
  _setSandboxBackendForTesting({ ...startFakeSandbox().backend, stopSandbox });
}

describe("stopWorkloadAndWait", () => {
  afterEach(() => {
    _setSandboxBackendForTesting(undefined);
  });

  it("reports success when the workload stop acks", async () => {
    withStop(async () => {});
    expect(await stopWorkloadAndWait("run_ack", 1_000)).toBe(true);
  });

  it("gives up on a wedged runtime instead of blocking the caller forever", async () => {
    // A stop that never settles — a wedged Docker daemon / unreachable remote
    // runner. Without the timeout race this call never returns and the
    // watchdog's sequential sweep stops finalizing ANY run behind it.
    withStop(() => new Promise<void>(() => {}));
    expect(await stopWorkloadAndWait("run_wedged", 25)).toBe(false);
  });

  it("reports failure rather than rejecting when the stop throws", async () => {
    // The callers do not try/catch: a rejection here escapes into the cancel
    // route / the watchdog tick and skips the finalize entirely.
    withStop(async () => {
      throw new Error("daemon refused the stop");
    });
    expect(await stopWorkloadAndWait("run_throws", 1_000)).toBe(false);
  });

  it("asks nothing of an instance with no sandbox backend", async () => {
    _setSandboxBackendForTesting(null);
    expect(await stopWorkloadAndWait("run_no_backend", 1_000)).toBe(true);
  });

  describe("a run whose loop this process hosts", () => {
    it("acknowledges once the loop is released, never before, asking no sandbox", async () => {
      let asked = 0;
      withStop(async () => {
        asked++;
      });
      const release = registerHostedRun("run_hosted");
      let settled = false;
      const stop = stopWorkloadAndWait("run_hosted", 1_000).then((acked) => {
        settled = true;
        return acked;
      });
      await Bun.sleep(20);
      expect(settled).toBe(false);
      release();
      expect(await stop).toBe(true);
      expect(asked).toBe(0);
    });

    it("gives up at the bound on a loop never released, saying so", async () => {
      withStop(async () => {});
      const release = registerHostedRun("run_hosted_wedged");
      const warn = spyOn(logger, "warn").mockImplementation(() => {});
      try {
        expect(await stopWorkloadAndWait("run_hosted_wedged", 25)).toBe(false);
        expect(warn.mock.calls.map(([message]) => message)).toEqual([
          "stopWorkloadAndWait: hosted loop not released in time; force-finalizing",
        ]);
      } finally {
        warn.mockRestore();
        release();
      }
    });
  });
});
