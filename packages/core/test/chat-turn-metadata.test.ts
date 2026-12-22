// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import {
  formatTurnBudgetNote,
  CHAT_MAX_STEPS,
  CHAT_TOOL_STEP_BUDGET,
  readAppstrateToolPartMetadata,
} from "../src/chat-turn-metadata.ts";

describe("chat turn metadata", () => {
  it("reserves exactly one step for the final, tool-less synthesis call", () => {
    expect(CHAT_MAX_STEPS).toBe(30);
    expect(CHAT_TOOL_STEP_BUDGET).toBe(29);
  });

  it("states the time and steps left, durations compact", () => {
    const note = (remainingMs: number) => formatTurnBudgetNote({ remainingMs, stepsUsed: 7 });
    expect(note(0)).toContain("] 0s left in this turn, step 7/30.");
    expect(note(-5_000)).toContain("] 0s left");
    expect(note(22_400)).toContain("] 22s left");
    expect(note(60_000)).toContain("] 1m00s left");
    expect(note(4 * 60_000 + 12_000)).toContain("] 4m12s left");
  });
});

describe("readAppstrateToolPartMetadata", () => {
  it("reads the call and result stamps", () => {
    expect(
      readAppstrateToolPartMetadata({
        appstrate: {
          lookup: true,
          spaceId: "spc_a",
          durationMs: 12,
          actedSpaceIds: ["spc_a", "spc_b"],
          presentation: { call: "operation", method: "GET", tag: "Zebra" },
        },
      }),
    ).toMatchObject({
      lookup: true,
      spaceId: "spc_a",
      durationMs: 12,
      actedSpaceIds: ["spc_a", "spc_b"],
      presentation: { call: "operation", method: "GET", tag: "Zebra" },
    });
  });

  it("is undefined without an appstrate object", () => {
    expect(readAppstrateToolPartMetadata(undefined)).toBeUndefined();
    expect(readAppstrateToolPartMetadata("x")).toBeUndefined();
    expect(readAppstrateToolPartMetadata({})).toBeUndefined();
    expect(readAppstrateToolPartMetadata({ appstrate: [] })).toBeUndefined();
  });

  it("drops a malformed field and keeps the rest", () => {
    const read = readAppstrateToolPartMetadata({
      appstrate: { presentation: { title: "no call" }, durationMs: 5, spaceId: "", lookup: false },
    });
    expect(read?.presentation).toBeUndefined();
    expect(read?.spaceId).toBeUndefined();
    expect(read?.lookup).toBeUndefined();
    expect(read?.durationMs).toBe(5);
  });
});
