// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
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

  it("resolves at once with no write in flight", async () => {
    const pump = startRunHeartbeat("run_any", { intervalMs: 60_000, record: async () => true });
    await pump.stop();
  });
});
