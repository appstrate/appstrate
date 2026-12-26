// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { hostRun } from "../../../src/services/run-loop/hosted-run.ts";
import { hostedRunReleased } from "../../../src/services/run-tracker.ts";

/** A pump that records what is asked of it; its last write ends with `written`. */
function pump() {
  const asked: string[] = [];
  const write = Promise.withResolvers<void>();
  const start = (runId: string) => {
    asked.push(`start:${runId}`);
    return {
      stop: () => {
        asked.push("stop");
        return write.promise;
      },
    };
  };
  return { asked, start, written: write.resolve };
}

describe("a run hosted by this process", () => {
  it("beats with one pump, and is quiet once its last beat is written", async () => {
    const { asked, start, written } = pump();
    const hosted = hostRun("run_quiet", start);
    await hosted.quiet();
    hosted.beat();
    hosted.beat();
    expect(asked).toEqual(["start:run_quiet"]);

    let quiet = false;
    const quieting = hosted.quiet().then(() => (quiet = true));
    await Bun.sleep(0);
    expect(quiet).toBe(false);
    written();
    await quieting;
    hosted.release();
  });

  it("is hosted until its release, which stops its pump and waits for no write", async () => {
    const { asked, start } = pump();
    const hosted = hostRun("run_release", start);
    const released = hostedRunReleased("run_release");
    expect(released).toBeDefined();
    hosted.beat();

    hosted.release();
    hosted.release();

    await released;
    expect(asked.slice(0, 2)).toEqual(["start:run_release", "stop"]);
    expect(hostedRunReleased("run_release")).toBeUndefined();
  });
});
