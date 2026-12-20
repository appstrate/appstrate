// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect, spyOn } from "bun:test";
import { logger } from "../../../src/lib/logger.ts";
import { startRunHeartbeat } from "../../../src/services/run-heartbeat.ts";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("run heartbeat — stop", () => {
  it("resolves once the write in flight has settled, and nothing is written after", async () => {
    let calls = 0;
    let release: (() => void) | undefined;
    const pump = startRunHeartbeat("run_any", {
      intervalMs: 1,
      record: () => {
        calls++;
        return new Promise<boolean>((resolve) => (release = () => resolve(true)));
      },
    });
    for (let i = 0; i < 200 && !release; i++) await wait(1);
    expect(release).toBeDefined();

    let stopped = false;
    const stopping = pump.stop().then(() => (stopped = true));
    await wait(5);
    expect(stopped).toBe(false);

    release!();
    await stopping;
    await wait(5);
    expect(calls).toBe(1);
    await pump.stop();
  });

  it("never rejects: what a beat throws outside its write is logged", async () => {
    const warn = spyOn(logger, "warn").mockImplementation(() => {
      throw new Error("logger down");
    });
    const error = spyOn(logger, "error").mockImplementation(() => {});
    try {
      let calls = 0;
      // A closed sink takes the beat to its warning, which throws here.
      const pump = startRunHeartbeat("run_any", {
        intervalMs: 1,
        record: async () => {
          calls++;
          return false;
        },
      });
      for (let i = 0; i < 200 && calls === 0; i++) await wait(1);
      expect(calls).toBe(1);

      await pump.stop();
      expect(error).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
  });

  it("resolves at once with no write in flight", async () => {
    const pump = startRunHeartbeat("run_any", { intervalMs: 60_000, record: async () => true });
    await pump.stop();
  });
});
