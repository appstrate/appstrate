// SPDX-License-Identifier: Apache-2.0

/** How a turn's end is classified: a deadline, an explicit stop, or its own finish. */

import { describe, it, expect } from "bun:test";
import {
  ChatTurnDeadlineError,
  isChatTurnDeadline,
  resolveTurnClosure,
  turnDeadlineNoticeText,
} from "../src/pi-chat/pi-turn-closure.ts";

const TEN_MINUTES = 10 * 60_000;

describe("turn abort causes", () => {
  it("recognises the deadline reason", () => {
    expect(isChatTurnDeadline(new ChatTurnDeadlineError(TEN_MINUTES))).toBe(true);
  });

  it("does not mistake an explicit stop for a deadline", () => {
    expect(isChatTurnDeadline(new Error("stopped by user"))).toBe(false);
    expect(isChatTurnDeadline("AbortError")).toBe(false);
    expect(isChatTurnDeadline(undefined)).toBe(false);
  });
});

describe("resolveTurnClosure", () => {
  it("reports a deadline-killed turn as finishReason:'deadline'", () => {
    const closure = resolveTurnClosure({
      aborted: true,
      abortReason: new ChatTurnDeadlineError(TEN_MINUTES),
      // What the incident produced: the last completed step was a tool call.
      finishReason: "tool-calls",
    });
    expect(closure).toEqual({ finishReason: "deadline", deadlineReached: true });
  });

  it("leaves an explicit stop untouched (distinct path)", () => {
    const closure = resolveTurnClosure({
      aborted: true,
      abortReason: new Error("stopped by user"),
      finishReason: "tool-calls",
    });
    expect(closure).toEqual({ finishReason: "tool-calls", deadlineReached: false });
  });

  it("leaves a turn that ended on its own untouched", () => {
    const closure = resolveTurnClosure({
      aborted: false,
      abortReason: undefined,
      finishReason: "stop",
    });
    expect(closure).toEqual({ finishReason: "stop", deadlineReached: false });
  });

  it("keeps a genuine engine error visible instead of claiming a deadline", () => {
    const closure = resolveTurnClosure({
      aborted: true,
      abortReason: new ChatTurnDeadlineError(TEN_MINUTES),
      finishReason: "error",
    });
    expect(closure).toEqual({ finishReason: "error", deadlineReached: false });
  });
});

describe("deadline notice", () => {
  it("states the time limit, the surviving runs, and how to resume", () => {
    const text = turnDeadlineNoticeText(TEN_MINUTES);
    expect(text).toContain("10 minutes");
    expect(text).toContain("arrière-plan");
    expect(text).toContain("message");
  });
});
