// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import {
  formatTurnBudgetNote,
  CHAT_MAX_STEPS,
  CHAT_MIN_RUN_BUDGET_MS,
  CHAT_TOOL_STEP_BUDGET,
  CHAT_TURN_DEADLINE_MS,
  CHAT_TURN_SAFETY_MARGIN_MS,
  computeTurnRunBudget,
  formatBudgetDuration,
  readAppstrateToolPartMetadata,
} from "../src/chat-turn-metadata.ts";

describe("chat turn metadata", () => {
  it("reserves exactly one step for the final, tool-less synthesis call", () => {
    expect(CHAT_MAX_STEPS).toBe(30);
    expect(CHAT_TOOL_STEP_BUDGET).toBe(29);
  });

  it("keeps a child call's budget strictly inside the turn that hosts it", () => {
    // The defect: RUN_AND_WAIT_MAX_MS (30 min) was three times the turn ceiling.
    expect(CHAT_TURN_DEADLINE_MS).toBe(10 * 60_000);
    const now = 1_800_000_000_000;
    const budget = computeTurnRunBudget(now + CHAT_TURN_DEADLINE_MS, now);
    expect(budget.maxMs).toBeLessThan(CHAT_TURN_DEADLINE_MS);
    expect(budget.maxMs).toBe(CHAT_TURN_DEADLINE_MS - CHAT_TURN_SAFETY_MARGIN_MS);
    // A launch is refused once the derived budget drops under the floor.
    expect(computeTurnRunBudget(now + CHAT_MIN_RUN_BUDGET_MS, now).launchable).toBe(false);
  });

  it("formats budget durations compactly", () => {
    expect(formatBudgetDuration(0)).toBe("0s");
    expect(formatBudgetDuration(-5_000)).toBe("0s");
    expect(formatBudgetDuration(22_400)).toBe("22s");
    expect(formatBudgetDuration(60_000)).toBe("1m00s");
    expect(formatBudgetDuration(4 * 60_000 + 12_000)).toBe("4m12s");
  });
});

describe("budget note ↔ gate consistency", () => {
  // The note tells the model when a launch is possible; the gate decides. If
  // they quote different numbers the model arbitrates on the wrong one, which
  // is worse than showing no number at all.
  it("advertises a threshold at which the gate actually launches", () => {
    const threshold = CHAT_MIN_RUN_BUDGET_MS + CHAT_TURN_SAFETY_MARGIN_MS;
    expect(computeTurnRunBudget(threshold, 0).launchable).toBe(true);
    expect(computeTurnRunBudget(threshold - 1, 0).launchable).toBe(false);

    const note = formatTurnBudgetNote({ remainingMs: threshold, stepsUsed: 1 });
    expect(note).toContain(formatBudgetDuration(threshold));
    // The bare floor must NOT be advertised as the launch threshold: at
    // 1m30s remaining the gate refuses, because the safety margin comes first.
    expect(computeTurnRunBudget(CHAT_MIN_RUN_BUDGET_MS, 0).launchable).toBe(false);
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
