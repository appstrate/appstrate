// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { parseTurnEnd, turnFailed } from "../src/ui/turn-end.ts";

describe("parseTurnEnd", () => {
  it("reads every field a turn_end step carries", () => {
    expect(
      parseTurnEnd({
        finish_reason: "error",
        model_id: "mdl_a",
        model_label: "Model A",
        connection_label: "Perso",
        error_category: "rate_limited",
        error_retryable: true,
        error_reason: "429",
        request_id: "req_1",
        context: { tokens: 10, window: 100, compact_at: 80, window_assumed: true },
        step_count: 3,
      }),
    ).toEqual({
      finishReason: "error",
      modelId: "mdl_a",
      modelLabel: "Model A",
      connectionLabel: "Perso",
      errorCategory: "rate_limited",
      errorRetryable: true,
      errorReason: "429",
      requestId: "req_1",
      context: { tokens: 10, window: 100, compactAt: 80, windowAssumed: true },
    });
  });

  it("reads that the tool-step budget cut the turn", () => {
    expect(parseTurnEnd({ finish_reason: "stop", tool_step_budget_reached: true })).toEqual({
      finishReason: "stop",
      toolStepBudgetReached: true,
    });
    expect(parseTurnEnd({ finish_reason: "stop", tool_step_budget_reached: false })).toEqual({
      finishReason: "stop",
    });
  });

  it("drops a field it cannot read rather than the turn", () => {
    expect(
      parseTurnEnd({
        finish_reason: "stop",
        model_id: 42,
        error_category: "not_a_category",
        context: { tokens: "many" },
      }),
    ).toEqual({ finishReason: "stop" });
    expect(parseTurnEnd(null)).toEqual({ finishReason: "stop" });
  });
});

describe("turnFailed", () => {
  it("is an error, or a deadline that was failing upstream", () => {
    expect(turnFailed(parseTurnEnd({ finish_reason: "error" }))).toBe(true);
    expect(
      turnFailed(parseTurnEnd({ finish_reason: "deadline", error_category: "rate_limited" })),
    ).toBe(true);
    expect(turnFailed(parseTurnEnd({ finish_reason: "deadline" }))).toBe(false);
    expect(turnFailed(parseTurnEnd({ finish_reason: "cancelled" }))).toBe(false);
    expect(turnFailed(null)).toBe(false);
  });
});
