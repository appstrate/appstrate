// SPDX-License-Identifier: Apache-2.0

/**
 * Unit tests for {@link PiRunner.run} — orchestration logic: event
 * forwarding, cancellation via AbortSignal, error path + finalize
 * semantics. Pi SDK is replaced by a scripted subclass so these tests
 * run in <5ms each with no network / FS / subprocess involvement.
 */

import { describe, it, expect } from "bun:test";
import {
  createCaptureSink,
  createManualMeter,
  makeBundlePackage,
  makeContext,
  makeTestBundle,
  ScriptedPiRunner,
  stepsOf,
} from "./helpers.ts";
import type { InternalSink } from "../src/pi-runner.ts";
import { emptyRunResult } from "@appstrate/afps-runtime/runner";

const STUB_BUNDLE = makeTestBundle(makeBundlePackage("@test/stub", "0.0.0", "agent", {}));

describe("PiRunner.run — event forwarding", () => {
  it("forwards the driver's entries and metrics to the caller's EventSink before finalize", async () => {
    const sink = createCaptureSink();
    const runner = new ScriptedPiRunner(async (session) => {
      session.emit({ type: "tool_execution_start", toolName: "read_file", toolCallId: "t1" });
      session.emit({ type: "tool_execution_end", toolName: "read_file", toolCallId: "t1" });
      session.emit({ type: "agent_end", messages: [] });
    });

    await runner.run({
      bundle: STUB_BUNDLE,
      context: makeContext(),
      eventSink: sink,
    });

    // Two from the driver: the tool response + the metric
    expect(sink.events).toHaveLength(2);
    expect(sink.events[0]!.type).toBe("appstrate.transcript.entry");
    expect(sink.events[1]!.type).toBe("appstrate.metric");
    expect(sink.finalizeCalls).toBe(1);
    expect(sink.finalized).not.toBeNull();
  });

  for (const last of [false, 0, null]) {
    it(`keeps the last output (${String(last)}) across a long stream and a thrown failure`, async () => {
      class OutputStreamRunner extends ScriptedPiRunner {
        protected override async executeSession(
          _context: ReturnType<typeof makeContext>,
          sink: InternalSink,
        ) {
          for (let i = 0; i < 4096; ++i) sink.recordOutput(i);
          sink.recordOutput(last);
          throw new Error("stream failed");
        }
      }
      const sink = createCaptureSink();
      await new OutputStreamRunner(async () => {}).run({
        bundle: STUB_BUNDLE,
        context: makeContext(),
        eventSink: sink,
      });
      expect(sink.finalized?.output).toBe(last);
      expect(sink.finalized?.status).toBe("failed");
    });
  }

  it("finalizes with emptyRunResult when no events were emitted", async () => {
    const sink = createCaptureSink();
    const runner = new ScriptedPiRunner(async () => {
      // No events at all
    });

    await runner.run({
      bundle: STUB_BUNDLE,
      context: makeContext(),
      eventSink: sink,
    });

    expect(sink.events).toHaveLength(0);
    expect(sink.finalizeCalls).toBe(1);
    // The driver was created but no message_end ever fired, so usage
    // and cost are attached with zero counters — this is the
    // authoritative signal the platform's `runHadZeroTokens` heuristic
    // relies on to flip the run to "failed" with the LLM-unreachable
    // message. Cost=0 also tells finalize there is nothing to write to
    // the runner ledger from the body.
    // The runner now stamps success explicitly (no terminal error); the
    // platform's `runHadZeroTokens` heuristic still flips this to "failed"
    // downstream at ingestion (finalize starts from the runner's status, then
    // the zero-token guard fires on success) — unchanged.
    expect(sink.finalized).toEqual({
      ...emptyRunResult(),
      status: "success",
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      },
      cost: 0,
    });
  });

  it("preserves order: every event.handle() resolves before finalize runs", async () => {
    const order: string[] = [];
    const sink = createCaptureSink();
    // Re-wrap handle/finalize to record call order.
    const handleOrig = sink.handle.bind(sink);
    sink.handle = async (ev) => {
      order.push(`handle:${ev.type}`);
      await handleOrig(ev);
    };
    const finalizeOrig = sink.finalize.bind(sink);
    sink.finalize = async (r) => {
      order.push("finalize");
      await finalizeOrig(r);
    };

    const runner = new ScriptedPiRunner(async (session) => {
      session.emit({ type: "tool_execution_end", toolName: "one", toolCallId: "t1" });
      session.emit({ type: "tool_execution_end", toolName: "two", toolCallId: "t2" });
    });

    await runner.run({
      bundle: STUB_BUNDLE,
      context: makeContext(),
      eventSink: sink,
    });

    // Both handle calls before finalize
    expect(order).toEqual([
      "handle:appstrate.transcript.entry",
      "handle:appstrate.transcript.entry",
      "finalize",
    ]);
  });
});

describe("PiRunner.run — terminal verdict (driver-captured)", () => {
  it("stamps status=failed + error when the final assistant turn errored", async () => {
    const sink = createCaptureSink();
    const runner = new ScriptedPiRunner(async (session) => {
      session.endMessage({
        role: "assistant",
        stopReason: "error",
        errorMessage: "Codex error: server_error",
        content: [],
      });
    });

    await runner.run({ bundle: STUB_BUNDLE, context: makeContext(), eventSink: sink });

    expect(sink.finalized?.status).toBe("failed");
    expect(sink.finalized?.error?.message).toBe("Codex error: server_error");
  });

  it("stamps status=success explicitly when a transient error was recovered", async () => {
    const sink = createCaptureSink();
    const runner = new ScriptedPiRunner(async (session) => {
      // Transient error turn…
      session.endMessage({
        role: "assistant",
        stopReason: "error",
        errorMessage: "transient 5xx",
        content: [],
      });
      // …then a clean final turn.
      session.endMessage({
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "recovered and finished" }],
      });
    });

    await runner.run({ bundle: STUB_BUNDLE, context: makeContext(), eventSink: sink });

    expect(sink.finalized?.status).toBe("success");
    expect(sink.finalized?.error).toBeUndefined();
  });
});

describe("PiRunner.run — usage in RunResult", () => {
  // Authoritative usage rides on the finalize POST so the platform's
  // zero-tokens heuristic does not race with the (fire-and-forget)
  // `appstrate.metric` event POST. Without this the finalize endpoint
  // would read a stale `runs.tokenUsage = 0` and flip the run to
  // "failed: could not reach the LLM API" even though the LLM responded.
  it("attaches the driver's usage accumulator to result.usage", async () => {
    const sink = createCaptureSink();
    const runner = new ScriptedPiRunner(async (session) => {
      session.endMessage({
        role: "assistant",
        usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0 },
        content: [{ type: "text", text: "ok" }],
      });
      session.emit({ type: "agent_end", messages: [] });
    });

    await runner.run({
      bundle: STUB_BUNDLE,
      context: makeContext(),
      eventSink: sink,
    });

    expect(sink.finalized?.usage).toEqual({
      input_tokens: 100,
      output_tokens: 50,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    });
  });

  it("attaches the driver's cost accumulator to result.cost", async () => {
    const sink = createCaptureSink();
    const runner = new ScriptedPiRunner(async (session) => {
      session.endMessage({
        role: "assistant",
        usage: { input: 100, output: 50, cost: { total: 0.0042 } },
        content: [{ type: "text", text: "ok" }],
      });
      session.emit({ type: "agent_end", messages: [] });
    });

    await runner.run({
      bundle: STUB_BUNDLE,
      context: makeContext(),
      eventSink: sink,
    });

    // Cost lands in the finalize body so the platform can synthesise
    // the runner-source ledger row even when the metric POST is aborted
    // by `process.exit(0)`.
    expect(sink.finalized?.cost).toBeCloseTo(0.0042, 5);
  });

  it("attaches usage + cost even when executeSession throws (error path)", async () => {
    // The error path branches in `run()` BEFORE the driver's verdict is
    // read. The runner must still surface whatever usage and cost
    // were accumulated up to the failure point so the platform sees
    // the LLM activity that did happen.
    const sink = createCaptureSink();
    const runner = new ScriptedPiRunner(async (session) => {
      // Simulate one assistant turn followed by a crash mid-loop.
      session.endMessage({
        role: "assistant",
        usage: {
          input: 7,
          output: 3,
          cacheRead: 0,
          cacheWrite: 0,
          cost: { total: 0.0001 },
        },
        content: [{ type: "text", text: "partial" }],
      });
      throw new Error("crash after first turn");
    });

    await runner.run({
      bundle: STUB_BUNDLE,
      context: makeContext(),
      eventSink: sink,
    });

    expect(sink.finalized?.error?.message).toBe("crash after first turn");
    expect(sink.finalized?.usage).toEqual({
      input_tokens: 7,
      output_tokens: 3,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    });
    expect(sink.finalized?.cost).toBeCloseTo(0.0001, 5);
  });
});

describe("PiRunner.run — a model request still in flight when the loop stops", () => {
  const late = { input: 40, output: 20, cacheRead: 0, cacheWrite: 0, cost: { total: 0.002 } };
  const lateUsage = {
    input_tokens: 40,
    output_tokens: 20,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
  };

  /** A runner whose loop starts one request, settled `settleAfterMs` after the loop stops. */
  function lateRequestRun(outcome: "return" | "throw", settleAfterMs: number) {
    const meter = createManualMeter();
    const runner = new ScriptedPiRunner(
      async (session) => {
        const settle = meter.start(late);
        setTimeout(settle, settleAfterMs);
        session.emit({ type: "agent_end", messages: [] });
        if (outcome === "throw") throw new Error("crash with a request in flight");
      },
      {},
      meter,
    );
    return runner;
  }

  for (const outcome of ["return", "throw"] as const) {
    it(`counts it in the finalize usage when the session ${outcome}s`, async () => {
      const sink = createCaptureSink();
      await lateRequestRun(outcome, 20).run({
        bundle: STUB_BUNDLE,
        context: makeContext(),
        eventSink: sink,
      });

      expect(sink.finalized?.status).toBe(outcome === "return" ? "success" : "failed");
      expect(sink.finalized?.usage).toEqual(lateUsage);
      expect(sink.finalized?.cost).toBeCloseTo(0.002, 5);
    });
  }

  it("finalizes after the grace when the request never settles", async () => {
    class QuickGraceRunner extends ScriptedPiRunner {
      protected override readonly requestSettleGraceMs = 30;
    }
    const meter = createManualMeter();
    const runner = new QuickGraceRunner(
      async (session) => {
        meter.start(late);
        session.emit({ type: "agent_end", messages: [] });
      },
      {},
      meter,
    );
    const sink = createCaptureSink();
    const started = Date.now();
    await runner.run({ bundle: STUB_BUNDLE, context: makeContext(), eventSink: sink });

    expect(Date.now() - started).toBeLessThan(1_000);
    expect(sink.finalized?.status).toBe("success");
    expect(sink.finalized?.usage).toMatchObject({ input_tokens: 0, output_tokens: 0 });
  });
});

describe("PiRunner.run — error path", () => {
  it("records an error step + finalizes when executeSession throws", async () => {
    const sink = createCaptureSink();
    const runner = new ScriptedPiRunner(async () => {
      throw new Error("LLM API unreachable");
    });

    await runner.run({
      bundle: STUB_BUNDLE,
      context: makeContext(),
      eventSink: sink,
    });

    expect(stepsOf(sink.events, "error").map((step) => step.data)).toEqual([
      { message: "LLM API unreachable" },
    ]);
    expect(sink.finalizeCalls).toBe(1);
    expect(sink.finalized?.error?.message).toBe("LLM API unreachable");
    // The platform infers nothing from `error`: the runner declares the status.
    expect(sink.finalized?.status).toBe("failed");
  });

  it("folds non-Error throws into a string message", async () => {
    const sink = createCaptureSink();
    const runner = new ScriptedPiRunner(async () => {
      throw "string error";
    });

    await runner.run({
      bundle: STUB_BUNDLE,
      context: makeContext(),
      eventSink: sink,
    });

    expect(sink.finalized?.error?.message).toBe("string error");
  });
});

describe("PiRunner.run — cancellation", () => {
  it("throws when signal is already aborted before run()", async () => {
    const sink = createCaptureSink();
    const controller = new AbortController();
    controller.abort(new Error("early cancel"));

    const runner = new ScriptedPiRunner(async () => {
      // Should never execute — the guard at the top of run() throws first.
      throw new Error("script should not run");
    });

    await expect(
      runner.run({
        bundle: STUB_BUNDLE,
        context: makeContext(),
        eventSink: sink,
        signal: controller.signal,
      }),
    ).rejects.toBeDefined();

    // No finalize when pre-aborted
    expect(sink.finalizeCalls).toBe(0);
  });

  it("propagates cancellation errors WITHOUT finalizing", async () => {
    const sink = createCaptureSink();
    const controller = new AbortController();

    const runner = new ScriptedPiRunner(async (_session, _ctx, signal) => {
      // Simulate: in-flight prompt, then aborted.
      controller.abort(new Error("user cancelled"));
      // The runner's executeSession would normally race the prompt against
      // the abort signal and reject; replicate that here.
      if (signal?.aborted) {
        throw signal.reason ?? new Error("cancelled");
      }
    });

    await expect(
      runner.run({
        bundle: STUB_BUNDLE,
        context: makeContext(),
        eventSink: sink,
        signal: controller.signal,
      }),
    ).rejects.toBeDefined();

    // Cancellation path: no finalize call — the caller owns post-abort cleanup.
    expect(sink.finalizeCalls).toBe(0);
  });

  it("records no error step on cancellation-path throws", async () => {
    const sink = createCaptureSink();
    const controller = new AbortController();

    const runner = new ScriptedPiRunner(async () => {
      controller.abort();
      throw new Error("cancelled");
    });

    try {
      await runner.run({
        bundle: STUB_BUNDLE,
        context: makeContext(),
        eventSink: sink,
        signal: controller.signal,
      });
    } catch {
      // expected
    }

    expect(stepsOf(sink.events, "error")).toEqual([]);
  });
});

describe("PiRunner.run — timeout watchdog", () => {
  it("fires the budget → finalizes a first-class `timeout` terminal (status + message + duration)", async () => {
    const sink = createCaptureSink();
    // The scripted session waits on the COMBINED signal executeSession is
    // handed (the watchdog drives it); on abort it throws like a cancelled
    // prompt. `0.05`s → a 50ms watchdog (the field is seconds; runner × 1000).
    const runner = new ScriptedPiRunner(async (_session, _ctx, signal) => {
      await new Promise<void>((resolve) => {
        if (signal?.aborted) return resolve();
        signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      throw signal?.reason ?? new Error("aborted");
    });

    await runner.run({
      bundle: STUB_BUNDLE,
      context: makeContext({ timeoutSeconds: 0.05 }),
      eventSink: sink,
    });

    expect(sink.finalized?.status).toBe("timeout");
    expect(sink.finalized?.error?.code).toBe("timeout");
    expect(sink.finalized?.error?.message).toMatch(/timed out after/i);
    expect(typeof sink.finalized?.durationMs).toBe("number");
    expect(sink.finalized!.durationMs!).toBeGreaterThanOrEqual(0);
  });

  it("does not fire on a fast run even with a budget set (no false positive)", async () => {
    const sink = createCaptureSink();
    const runner = new ScriptedPiRunner(async (session) => {
      session.endMessage({ stopReason: "stop" });
      session.emit({ type: "agent_end", messages: [] });
    });

    await runner.run({
      bundle: STUB_BUNDLE,
      context: makeContext({ timeoutSeconds: 100 }),
      eventSink: sink,
    });

    expect(sink.finalized?.status).toBe("success");
  });

  it("a real cancel is NOT masked as a timeout (rethrows, no finalize)", async () => {
    const sink = createCaptureSink();
    const controller = new AbortController();
    // Budget set generously so only the cancel fires.
    const runner = new ScriptedPiRunner(async (_session, _ctx, signal) => {
      controller.abort(new Error("user cancelled"));
      await Promise.resolve();
      if (signal?.aborted) throw signal.reason ?? new Error("cancelled");
    });

    await expect(
      runner.run({
        bundle: STUB_BUNDLE,
        context: makeContext({ timeoutSeconds: 100 }),
        eventSink: sink,
        signal: controller.signal,
      }),
    ).rejects.toBeDefined();

    expect(sink.finalizeCalls).toBe(0);
  });

  it("no budget set → watchdog never arms (a completed run still succeeds)", async () => {
    const sink = createCaptureSink();
    const runner = new ScriptedPiRunner(async (session) => {
      session.endMessage({ stopReason: "stop" });
      session.emit({ type: "agent_end", messages: [] });
    });

    await runner.run({
      bundle: STUB_BUNDLE,
      context: makeContext(), // no timeoutSeconds
      eventSink: sink,
    });

    expect(sink.finalized?.status).toBe("success");
  });
});
