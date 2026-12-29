// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

import { describe, it, expect } from "bun:test";
import { finalizeThrownFailure } from "../../src/runner/finalize-thrown-failure.ts";
import type { RunEvent } from "../../src/types/index.ts";
import type { RunResult, TokenUsage } from "../../src/types/run-result.ts";

const USAGE: TokenUsage = {
  input_tokens: 10,
  output_tokens: 20,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
};

/** A capturing test harness mirroring a runner's emit/drain/sink wiring. */
function harness() {
  const emitted: RunEvent[] = [];
  let finalized: RunResult | undefined;
  let drainCount = 0;
  return {
    emitted,
    get finalized() {
      return finalized;
    },
    get drainCount() {
      return drainCount;
    },
    emit: async (event: RunEvent) => {
      emitted.push(event);
    },
    settlePending: async () => {
      drainCount += 1;
    },
    eventSink: {
      finalize: async (result: RunResult) => {
        finalized = result;
      },
    },
  };
}

describe("finalizeThrownFailure", () => {
  it("rethrows and does NOT finalize when the run was aborted", async () => {
    const h = harness();
    const controller = new AbortController();
    controller.abort();
    const err = new Error("boom");

    await expect(
      finalizeThrownFailure({
        output: { output: null },
        err,
        signal: controller.signal,
        runId: "run_1",
        now: () => 1000,
        emit: h.emit,
        settlePending: h.settlePending,
        eventSink: h.eventSink,
        usage: USAGE,
      }),
    ).rejects.toBe(err);

    expect(h.emitted).toHaveLength(0);
    expect(h.drainCount).toBe(0);
    expect(h.finalized).toBeUndefined();
  });

  it("records an error step, drains, then finalizes a failed result", async () => {
    const h = harness();
    await finalizeThrownFailure({
      output: { output: null },
      err: new Error("kaboom"),
      signal: undefined,
      runId: "run_2",
      now: () => 4242,
      emit: h.emit,
      settlePending: h.settlePending,
      eventSink: h.eventSink,
      usage: USAGE,
    });

    expect(h.emitted).toHaveLength(1);
    expect(h.emitted[0]).toEqual({
      type: "appstrate.transcript.entry",
      timestamp: 4242,
      runId: "run_2",
      entry: { kind: "step", type: "error", level: "error", data: { message: "kaboom" } },
    });
    expect(h.drainCount).toBe(1);

    expect(h.finalized?.status).toBe("failed");
    expect(h.finalized?.error).toEqual({ message: "kaboom", stack: expect.any(String) });
    expect(h.finalized?.usage).toEqual(USAGE);
  });

  it("emits and finalizes before vs after drain in the documented order", async () => {
    const order: string[] = [];
    const err = new Error("x");
    await finalizeThrownFailure({
      output: { output: null },
      err,
      signal: undefined,
      runId: "run_order",
      now: () => 1,
      emit: async () => {
        order.push("emit");
      },
      settlePending: async () => {
        order.push("drain");
      },
      eventSink: {
        finalize: async () => {
          order.push("finalize");
        },
      },
      usage: USAGE,
    });
    expect(order).toEqual(["emit", "drain", "finalize"]);
  });

  it("does not let a throwing drain mask the failure (best-effort)", async () => {
    const h = harness();
    await finalizeThrownFailure({
      output: { output: null },
      err: new Error("nope"),
      signal: undefined,
      runId: "run_3",
      now: () => 1,
      emit: h.emit,
      settlePending: async () => {
        throw new Error("drain blew up");
      },
      eventSink: h.eventSink,
      usage: USAGE,
    });
    // Drain threw, but the failure still finalized.
    expect(h.finalized?.status).toBe("failed");
  });

  it("finalizes with the run's own failure when its step is refused", async () => {
    const h = harness();
    await finalizeThrownFailure({
      output: { output: null },
      err: new Error("nope"),
      signal: undefined,
      runId: "run_4",
      now: () => 1,
      emit: async () => {
        throw new Error("not stored");
      },
      settlePending: h.settlePending,
      eventSink: h.eventSink,
      usage: USAGE,
    });
    expect(h.drainCount).toBe(1);
    expect(h.finalized).toMatchObject({ status: "failed", error: { message: "nope" } });
  });

  it("stamps cost / durationMs via the stamp hook, after the failed status", async () => {
    const h = harness();
    await finalizeThrownFailure({
      output: { output: null },
      err: new Error("e"),
      signal: undefined,
      runId: "run_5",
      now: () => 9000,
      emit: h.emit,
      settlePending: h.settlePending,
      eventSink: h.eventSink,
      usage: USAGE,
      stamp: (result) => {
        result.cost = 1.23;
        result.durationMs = 50;
      },
    });

    expect(h.finalized?.status).toBe("failed");
    expect(h.finalized?.cost).toBe(1.23);
    expect(h.finalized?.durationMs).toBe(50);
    expect(h.finalized?.usage).toEqual(USAGE);
  });

  it("stamps `terminalStatus` instead of the default failed (runner-enforced timeout)", async () => {
    const h = harness();
    await finalizeThrownFailure({
      output: { output: null },
      err: new Error("run timeout watchdog"),
      signal: undefined,
      runId: "run_timeout",
      now: () => 1,
      emit: h.emit,
      settlePending: h.settlePending,
      eventSink: h.eventSink,
      usage: USAGE,
      terminalStatus: "timeout",
      buildError: () => ({
        code: "timeout",
        message: "Run timed out after 5s",
        context: { error_category: "rate_limited" },
      }),
      stamp: (result) => {
        result.durationMs = 5000;
      },
    });

    expect(h.finalized?.status).toBe("timeout");
    expect(h.finalized?.error).toMatchObject({
      code: "timeout",
      message: "Run timed out after 5s",
    });
    expect(h.finalized?.durationMs).toBe(5000);
    expect(h.emitted[0]).toMatchObject({
      type: "appstrate.transcript.entry",
      entry: {
        type: "error",
        data: {
          message: "Run timed out after 5s",
          code: "timeout",
          error_category: "rate_limited",
        },
      },
    });
  });

  it("defaults the terminal status to failed when terminalStatus is omitted", async () => {
    const h = harness();
    await finalizeThrownFailure({
      output: { output: null },
      err: new Error("boom"),
      signal: undefined,
      runId: "run_default",
      now: () => 1,
      emit: h.emit,
      settlePending: h.settlePending,
      eventSink: h.eventSink,
      usage: USAGE,
    });
    expect(h.finalized?.status).toBe("failed");
  });

  it("stamps explicit zero usage for very early failures", async () => {
    const h = harness();
    await finalizeThrownFailure({
      output: { output: null },
      err: new Error("early"),
      signal: undefined,
      runId: "run_6",
      now: () => 1,
      emit: h.emit,
      settlePending: h.settlePending,
      eventSink: h.eventSink,
      usage: { input_tokens: 0, output_tokens: 0 },
    });
    expect(h.finalized).toBeDefined();
    expect(h.finalized?.usage).toEqual({ input_tokens: 0, output_tokens: 0 });
    expect(h.finalized?.cost).toBeUndefined();
  });
});
