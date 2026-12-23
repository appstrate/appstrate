// SPDX-License-Identifier: Apache-2.0

/**
 * Unit tests for the mid-run deadline nudges (`scheduleDeadlineNudges`).
 *
 * Production shape being defended: the run budget is stated once in the turn-1
 * system prompt and the agent has no clock afterwards, so it explores at a
 * comfortable pace and the watchdog kills it at 100% with its deliverable never
 * emitted. Two steering messages re-state the remaining budget while the
 * session is still alive and can act on it.
 *
 * Timers and clock are injected — nothing here waits on real time.
 */

import { describe, it, expect } from "bun:test";
import { DEADLINE_NUDGE_FRACTIONS, scheduleDeadlineNudges } from "../src/transcript/timing.ts";
import type { TranscriptStepEntry } from "../src/transcript/driver.ts";

/** 10 minutes — checkpoints land on round numbers (450s / 540s, 150s / 60s left). */
const BUDGET_SECONDS = 600;

interface FakeTimer {
  delayMs: number;
  fire: () => void;
  cleared: boolean;
}

/** Deterministic stand-in for `setTimeout`/`clearTimeout`, in schedule order. */
function createFakeTimers(): {
  timers: FakeTimer[];
  setTimer: typeof setTimeout;
  clearTimer: typeof clearTimeout;
  clearCalls: number[];
} {
  const timers: FakeTimer[] = [];
  const clearCalls: number[] = [];
  const setTimer = ((fn: () => void, delayMs?: number) => {
    timers.push({ delayMs: delayMs ?? 0, fire: fn, cleared: false });
    return timers.length - 1;
  }) as unknown as typeof setTimeout;
  const clearTimer = ((handle: number) => {
    clearCalls.push(handle);
    const timer = timers[handle];
    if (timer) timer.cleared = true;
  }) as unknown as typeof clearTimeout;
  return { timers, setTimer, clearTimer, clearCalls };
}

interface Harness {
  steers: string[];
  events: TranscriptStepEntry[];
  /** Pi gives the model what is queued, at a turn boundary. */
  deliver: (...texts: string[]) => void;
  timers: FakeTimer[];
  clearCalls: number[];
  cancel: () => void;
}

function arm(
  overrides: {
    timeoutSeconds?: number;
    isStreaming?: boolean;
    steer?: (text: string) => Promise<void>;
    emit?: (step: TranscriptStepEntry) => void | Promise<void>;
  } = {},
): Harness {
  const { timers, setTimer, clearTimer, clearCalls } = createFakeTimers();
  const steers: string[] = [];
  const events: TranscriptStepEntry[] = [];
  let listener: (event: unknown) => void = () => {};
  const cancel = scheduleDeadlineNudges({
    timeoutSeconds: overrides.timeoutSeconds ?? BUDGET_SECONDS,
    session: {
      isStreaming: overrides.isStreaming ?? true,
      steer:
        overrides.steer ??
        (async (text: string) => {
          steers.push(text);
        }),
      subscribe: (each) => (listener = each),
    },
    emitStep:
      overrides.emit ??
      ((step: TranscriptStepEntry) => {
        events.push(step);
      }),
    setTimer,
    clearTimer,
  });
  const deliver = (...texts: string[]) => {
    for (const text of texts) {
      const message = { role: "user", content: [{ type: "text", text }] };
      listener({ type: "message_start", message });
      listener({ type: "message_end", message });
    }
  };
  return { steers, events, deliver, timers, clearCalls, cancel };
}

describe("scheduleDeadlineNudges — checkpoints", () => {
  it("uses exactly the 75% and 90% checkpoints", () => {
    expect([...DEADLINE_NUDGE_FRACTIONS]).toEqual([0.75, 0.9]);
  });

  it("arms one timer per checkpoint, at that fraction of the budget", () => {
    const h = arm();
    expect(h.timers.map((t) => t.delayMs)).toEqual([450_000, 540_000]);
  });

  it("steers with the seconds actually left at each checkpoint", async () => {
    const h = arm();
    h.timers[0]!.fire();
    h.timers[1]!.fire();
    await Promise.resolve();

    expect(h.steers).toHaveLength(2);
    expect(h.steers[0]).toContain("150 seconds remain");
    expect(h.steers[0]).toContain("600-second budget");
    expect(h.steers[1]).toContain("60 seconds remain");
    expect(h.steers[1]).toContain("600-second budget");
  });

  it("escalates from re-plan (75%) to deliver-now (90%)", () => {
    const h = arm();
    h.timers[0]!.fire();
    h.timers[1]!.fire();

    expect(h.steers[0]).toContain("Re-plan");
    expect(h.steers[1]).toContain("Stop starting new work");
    expect(h.steers[1]).toContain("deliver your result");
  });

  it("names no tool — usage prose belongs to each tool's MCP description (#368)", () => {
    const h = arm();
    h.timers[0]!.fire();
    h.timers[1]!.fire();

    for (const text of h.steers) {
      expect(text).not.toMatch(/output|publish_file|bash|report|note\b/i);
    }
  });

  it("records a `deadline` step carrying the steered text as the model is given it", () => {
    const h = arm();
    h.timers[0]!.fire();
    expect(h.events).toEqual([]);
    h.timers[1]!.fire();
    h.deliver("another message", ...h.steers);
    // Pi gives each once: a second message of the same words is not the nudge.
    h.deliver(...h.steers);

    expect(h.events).toEqual([
      {
        kind: "step",
        type: "deadline",
        level: "warn",
        data: { message: h.steers[0], fraction: 0.75, remaining_seconds: 150 },
      },
      {
        kind: "step",
        type: "deadline",
        level: "warn",
        data: { message: h.steers[1], fraction: 0.9, remaining_seconds: 60 },
      },
    ]);
  });
});

describe("scheduleDeadlineNudges — what the model never read", () => {
  it("records nothing of a nudge Pi has not delivered", () => {
    const h = arm();
    h.timers[0]!.fire();
    h.cancel();
    expect(h.steers).toHaveLength(1);
    expect(h.events).toEqual([]);
  });

  it("still records a nudge delivered once the checkpoints are stood down", () => {
    // Queued as the loop settles, it opens with the corrective `output` turn.
    const h = arm();
    h.timers[0]!.fire();
    h.cancel();
    h.deliver(...h.steers);
    expect(h.events).toHaveLength(1);
  });

  it("steers nothing into a session at rest", () => {
    const h = arm({ isStreaming: false });
    h.timers[0]!.fire();
    expect(h.steers).toEqual([]);
  });
});

describe("scheduleDeadlineNudges — no budget", () => {
  // `executeSession` passes `context.timeoutSeconds ?? 0`, so an agent with no
  // declared timeout reaches this function as 0 — same gate as `run()`'s watchdog.
  for (const timeoutSeconds of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    it(`schedules nothing for timeoutSeconds=${String(timeoutSeconds)}`, () => {
      const h = arm({ timeoutSeconds });
      expect(h.timers).toHaveLength(0);
      h.cancel(); // cancelling a no-op schedule is itself a no-op
      expect(h.clearCalls).toHaveLength(0);
    });
  }
});

describe("scheduleDeadlineNudges — cancellation", () => {
  it("clears pending timers", () => {
    const h = arm();
    h.cancel();
    expect(h.timers.every((t) => t.cleared)).toBe(true);
  });

  it("makes a timer that fires anyway a no-op", () => {
    // Defends the real risk: `clearTimeout` cannot un-schedule a callback the
    // event loop has already picked up, and the prompt may settle in that
    // window. A nudge must never reach a session that is done.
    const h = arm();
    h.timers[0]!.fire();
    h.cancel();
    h.timers[1]!.fire();

    expect(h.steers).toHaveLength(1);
  });
});

describe("scheduleDeadlineNudges — failure isolation", () => {
  it("swallows a rejecting steer", async () => {
    const h = arm({ steer: () => Promise.reject(new Error("session is gone")) });
    expect(() => h.timers[0]!.fire()).not.toThrow();
    await Promise.resolve();
  });

  it("swallows a steer that throws synchronously", () => {
    const h = arm({
      steer: () => {
        throw new Error("session is gone");
      },
    });
    expect(() => h.timers[0]!.fire()).not.toThrow();
  });

  it("swallows a step write that throws or rejects", async () => {
    for (const emit of [
      () => {
        throw new Error("sink closed");
      },
      () => Promise.reject(new Error("sink closed")),
    ]) {
      const h = arm({ emit });
      h.timers[0]!.fire();
      expect(() => h.deliver(...h.steers)).not.toThrow();
      await Promise.resolve();
    }
  });
});
