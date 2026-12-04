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
  mergeTurnMetadata,
  readAppstrateToolPartMetadata,
  resumeFromMessage,
  turnLimitReached,
  turnMetadataFromMessage,
} from "../src/chat-turn-metadata.ts";

describe("chat turn metadata", () => {
  it("merges appstrate turn metadata without dropping existing message metadata", () => {
    const metadata = mergeTurnMetadata(
      { usage: { input_tokens: 10 }, costUsd: 0.01 },
      {
        finishReason: "stop",
        stepCount: 16,
        maxSteps: 16,
        maxStepsReached: true,
        lastToolName: "describe",
      },
    );

    expect(metadata).toEqual({
      usage: { input_tokens: 10 },
      costUsd: 0.01,
      appstrate: {
        turn: {
          finishReason: "stop",
          stepCount: 16,
          maxSteps: 16,
          maxStepsReached: true,
          lastToolName: "describe",
        },
      },
    });
  });

  it("decodes a row still carrying the retired `engine` stamp", () => {
    // Threads persisted before the chat unified on one engine carry an `engine`
    // key the decoder no longer looks at. This is what let the field be dropped
    // without rewriting or deleting a single row: an unread extra key rides
    // along harmlessly. Forged as the STORED shape — `mergeTurnMetadata` cannot
    // express it any more, which is the point.
    const turn = {
      finishReason: "stop" as const,
      stepCount: 1,
      maxSteps: 16,
      maxStepsReached: false,
    };
    for (const engine of ["ai-sdk", "subscription", "pi"]) {
      const decoded = turnMetadataFromMessage({
        metadata: { appstrate: { turn: { engine, ...turn } } },
      });
      expect(decoded).toMatchObject({ finishReason: "stop", stepCount: 1 });
    }
    // And a row written today, with no stamp at all, decodes the same way.
    expect(turnMetadataFromMessage({ metadata: mergeTurnMetadata(undefined, turn) })).toMatchObject(
      { finishReason: "stop", stepCount: 1 },
    );
  });

  it("detects a reached tool-step budget as a turn limit", () => {
    const message = {
      role: "assistant",
      parts: [],
      metadata: mergeTurnMetadata(
        { source: "test" },
        {
          finishReason: "stop",
          stepCount: 16,
          maxSteps: 16,
          toolStepBudget: 15,
          toolStepBudgetReached: true,
          maxStepsReached: true,
        },
      ),
    };

    expect(turnLimitReached(message)).toBe(true);
    expect(turnMetadataFromMessage(message)?.toolStepBudget).toBe(15);
    expect(message.metadata.source).toBe("test");
  });

  it("answers from `maxStepsReached` alone — the retired second arm is gone", () => {
    // `turnLimitReached` used to read `maxStepsReached || toolStepBudgetReached`
    // for rows written before the chat unified on one engine. The divergent
    // pair below is the ONLY shape that arm could ever speak for (a turn
    // carrying `toolStepBudgetReached` alone never clears the shape gate), and
    // `scripts/migration/0006-chat-turn-step-cap-fold.sql` moved those rows.
    // One form written, the same one read.
    const divergent = {
      role: "assistant",
      parts: [],
      metadata: mergeTurnMetadata(undefined, {
        finishReason: "stop",
        stepCount: 16,
        maxSteps: 16,
        toolStepBudget: 15,
        toolStepBudgetReached: true,
        maxStepsReached: false,
      }),
    };
    expect(turnLimitReached(divergent)).toBe(false);

    // And the gate itself is what makes "carries the retired field alone"
    // unreachable: no `maxStepsReached`, no decode at all.
    expect(
      turnMetadataFromMessage({
        metadata: {
          appstrate: {
            turn: {
              finishReason: "stop",
              stepCount: 16,
              maxSteps: 16,
              toolStepBudgetReached: true,
            },
          },
        },
      }),
    ).toBeNull();
  });

  it("reads assistant-ui message metadata from the top-level message", () => {
    const message = {
      role: "assistant",
      content: [],
      metadata: mergeTurnMetadata(undefined, {
        finishReason: "stop",
        stepCount: 16,
        maxSteps: 16,
        toolStepBudget: 15,
        toolStepBudgetReached: true,
        maxStepsReached: true,
      }),
    };

    expect(turnLimitReached(message)).toBe(true);
    expect(turnLimitReached(message.content)).toBe(false);
  });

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

  it("ignores malformed metadata", () => {
    expect(turnMetadataFromMessage({ metadata: { appstrate: { turn: { stepCount: 1 } } } })).toBe(
      null,
    );
    expect(turnLimitReached({ metadata: { appstrate: { turn: { stepCount: 1 } } } })).toBe(false);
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

describe("a call's kind stamp", () => {
  it("reads each variant, and drops one that is malformed", () => {
    const kind = (callKind: unknown) =>
      readAppstrateToolPartMetadata({ appstrate: { callKind, durationMs: 1 } });
    expect(kind({ kind: "connect", packageId: "@a/b" })?.callKind).toEqual({
      kind: "connect",
      packageId: "@a/b",
    });
    expect(kind({ kind: "run_launch" })?.callKind).toEqual({ kind: "run_launch" });
    expect(kind({ kind: "package_created", packageType: "skill" })?.callKind).toEqual({
      kind: "package_created",
      packageType: "skill",
    });
    expect(kind({ kind: "connect" })?.callKind).toBeUndefined();
    expect(kind({ kind: "launch_run" })?.callKind).toBeUndefined();
    expect(kind({ kind: "connect" })?.durationMs).toBe(1);
  });
});

describe("a message's resume", () => {
  it("is read off a user message's typed metadata only", () => {
    const resume = { packageId: "@a/b", name: "B" };
    expect(resumeFromMessage({ role: "user", metadata: { appstrate: { resume } } })).toEqual(
      resume,
    );
    expect(
      resumeFromMessage({ role: "assistant", metadata: { appstrate: { resume } } }),
    ).toBeNull();
    expect(
      resumeFromMessage({ role: "user", metadata: { appstrate: { resume: { x: 1 } } } }),
    ).toBeNull();
    expect(resumeFromMessage({ role: "user", parts: [] })).toBeNull();
  });
});
