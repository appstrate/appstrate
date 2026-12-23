// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { runPollIntervalMs } from "../../../../src/modules/mcp/run-tasks.ts";
import { MCP_RATE_LIMIT_PER_MIN } from "../../../../src/modules/mcp/router.ts";

const LAUNCHED = "2026-01-01T00:00:00.000Z";
const at = (ms: number) => runPollIntervalMs(LAUNCHED, Date.parse(LAUNCHED) + ms);

/** When a client that reads the task at once, then as told, reads a run of `durationMs`. */
function readsUntil(durationMs: number): number[] {
  const reads = [0];
  while (reads.at(-1)! < durationMs) reads.push(reads.at(-1)! + at(reads.at(-1)!));
  return reads;
}

describe("the poll interval of a run's task", () => {
  it("leaves room beside a dozen runs launched together, in every minute", () => {
    const requests = [0, ...readsUntil(30 * 60_000)];
    for (const start of requests) {
      const inWindow = requests.filter((time) => time >= start && time < start + 60_000).length;
      expect(12 * inWindow).toBeLessThanOrEqual(MCP_RATE_LIMIT_PER_MIN * 0.8);
    }
  });

  it("reads a result soon after it exists, at any duration", () => {
    for (let durationMs = 1_000; durationMs <= 10 * 60_000; durationMs += 1_000) {
      const late = readsUntil(durationMs).at(-1)! - durationMs;
      expect(late).toBeLessThanOrEqual(Math.min(30_000, Math.max(4_000, durationMs / 2)));
    }
  });

  it("stays an interval a client takes, whatever the clocks say", () => {
    expect(at(-60_000)).toBe(4_000);
    expect(at(24 * 3_600_000)).toBe(30_000);
  });
});
