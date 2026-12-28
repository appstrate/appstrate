// SPDX-License-Identifier: Apache-2.0

/**
 * How a run's terminal verdict reaches its finalize: the timeout watchdog naming the upstream
 * cause, and an aborted turn left by a requested stop. The verdict rule itself is the driver's
 * (`transcript-driver.test.ts`).
 */

import { describe, it, expect } from "bun:test";
import {
  createCaptureSink,
  makeBundlePackage,
  makeContext,
  makeTestBundle,
  runAgainstStub,
  ScriptedPiRunner,
  stepsOf,
  stubGatewayModel,
  type FakeSession,
} from "./helpers.ts";
import type { ExecutionContext, RunEvent } from "@appstrate/afps-runtime/types";

const STUB_BUNDLE = makeTestBundle(makeBundlePackage("@test/stub", "0.0.0", "agent", {}));

/** Simulate one settled turn. */
function endTurn(session: FakeSession, msg: Record<string, unknown>): void {
  session.endMessage(msg);
}

/**
 * Drive a scripted run whose session errors on the turns described by
 * `turns`, then hangs until the runner's wall-clock watchdog aborts it —
 * i.e. the exact production shape this feature exists for: a run whose budget
 * is consumed upstream and which is cut off before it can settle a verdict.
 */
async function runUntilWatchdog(
  turns: Array<Record<string, unknown>>,
): Promise<ReturnType<typeof createCaptureSink>> {
  const sink = createCaptureSink();
  // `0.05`s → a 50ms watchdog (the field is seconds; the runner × 1000).
  const runner = new ScriptedPiRunner(async (session: FakeSession, _ctx, signal) => {
    for (const turn of turns) endTurn(session, turn);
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
  return sink;
}

/** The LAST `error` step — the driver records its own for each failed turn. */
function lastErrorEvent(events: RunEvent[]) {
  return stepsOf(events, "error").at(-1);
}

describe("PiRunner.run — the timeout watchdog names the upstream cause", () => {
  it("appends the cause to the timeout sentence and attaches it as error.context.upstream", async () => {
    const sink = await runUntilWatchdog([
      {
        role: "assistant",
        stopReason: "error",
        errorMessage: "503 Service Unavailable",
        content: [],
      },
    ]);

    expect(sink.finalized?.status).toBe("timeout");
    // The stable branch key sinks and webhooks match on.
    expect(sink.finalized?.error?.code).toBe("timeout");
    // `context` is durable, but only `RunError.message` reaches `runs.error` and the Journal.
    expect(sink.finalized?.error?.message).toBe(
      "Run timed out after 0.05s — the model provider returned an error during the run: 503 Service Unavailable",
    );
    const upstream = {
      error_category: "upstream_unavailable",
      upstream: { stop_reason: "error", message: "503 Service Unavailable" },
    };
    expect(sink.finalized?.error?.context).toEqual(upstream);
    // The finalize body's RunError is persisted by `message` alone: the `error` step is what
    // lands the structured cause in the transcript.
    expect(lastErrorEvent(sink.events)?.data).toMatchObject(upstream);
  });

  it("no upstream error ever: the plain sentence, and no `context` key at all", async () => {
    const sink = await runUntilWatchdog([
      { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "working" }] },
    ]);

    expect(sink.finalized?.error?.code).toBe("timeout");
    expect(sink.finalized?.error?.message).toBe("Run timed out after 0.05s");
    // An empty `{}` would read as "we looked upstream and it was fine".
    expect(Object.keys(sink.finalized!.error!)).not.toContain("context");
    expect(lastErrorEvent(sink.events)?.data).toEqual({
      message: "Run timed out after 0.05s",
      code: "timeout",
    });
  });

  it("collapses a multi-line provider body to ONE line in the message, verbatim in context", async () => {
    // A step is one line of the Journal's copy and search: an embedded newline would split it.
    const body =
      '{\n  "error": {\n    "type": "overloaded_error",\n    "message": "Overloaded"\n  }\n}';
    const sink = await runUntilWatchdog([
      { role: "assistant", stopReason: "error", errorMessage: body, content: [] },
    ]);

    const message = sink.finalized!.error!.message;
    expect(message).toBe(
      'Run timed out after 0.05s — the model provider returned an error during the run: { "error": { "type": "overloaded_error", "message": "Overloaded" } }',
    );
    const upstream = (sink.finalized?.error?.context as { upstream: { message: string } }).upstream;
    expect(upstream.message).toBe(body);
  });

  it("bounds the human copy (200 chars) far tighter than the archival copy (2000)", async () => {
    const sink = await runUntilWatchdog([
      { role: "assistant", stopReason: "error", errorMessage: "y".repeat(5000), content: [] },
    ]);

    const message = sink.finalized!.error!.message;
    expect(message.startsWith("Run timed out after 0.05s — ")).toBe(true);
    expect(message.match(/y+/)?.[0]).toHaveLength(200);
    expect(message.endsWith("y".repeat(200))).toBe(true);
    const upstream = (sink.finalized?.error?.context as { upstream: { message: string } }).upstream;
    expect(upstream.message).toHaveLength(2000);
  });
});

describe("an aborted turn left by a requested stop", () => {
  const abortedTurn = {
    role: "assistant",
    stopReason: "aborted",
    errorMessage: "The operation was aborted.",
    content: [],
  };
  const errors = (sink: { events: RunEvent[] }) => stepsOf(sink.events, "error");

  it("a cancel during a tool call writes no error step and the run rejects with the cancel", async () => {
    const sink = createCaptureSink();
    const controller = new AbortController();
    const cancel = new Error("Cancelled by user");
    const runner = new ScriptedPiRunner(async (session, _ctx, signal) => {
      session.emit({ type: "tool_execution_start", toolName: "sandbox__bash", toolCallId: "t1" });
      controller.abort(cancel);
      // Pi closes the loop on the interrupted tool call with an aborted turn,
      // which reaches the driver before `run()` rethrows the abort.
      endTurn(session, abortedTurn);
      throw signal?.reason;
    });
    const err = await runner
      .run({
        bundle: STUB_BUNDLE,
        context: makeContext(),
        eventSink: sink,
        signal: controller.signal,
      })
      .catch((e: unknown) => e);
    expect(err).toBe(cancel);
    expect(errors(sink)).toEqual([]);
    expect(sink.finalizeCalls).toBe(0);
  });

  it("a cancel during a model call writes no error step either", async () => {
    const sink = createCaptureSink();
    const controller = new AbortController();
    const runner = new ScriptedPiRunner(async (session, _ctx, signal) => {
      controller.abort(new Error("Cancelled by user"));
      // The streamed request is cut: Pi ends that turn as aborted.
      endTurn(session, abortedTurn);
      throw signal?.reason;
    });
    await runner
      .run({
        bundle: STUB_BUNDLE,
        context: makeContext(),
        eventSink: sink,
        signal: controller.signal,
      })
      .catch(() => {});
    expect(errors(sink)).toEqual([]);
    expect(sink.finalizeCalls).toBe(0);
  });

  /** Waits for the watchdog, then ends the loop as Pi does: an aborted turn, then the throw. */
  const untilWatchdog =
    (before: (session: FakeSession) => void) =>
    async (session: FakeSession, _ctx: ExecutionContext, signal?: AbortSignal) => {
      before(session);
      await new Promise<void>((resolve) => {
        if (signal?.aborted) return resolve();
        signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      endTurn(session, abortedTurn);
      throw signal?.reason;
    };

  it("the watchdog's own abort leaves a plain timeout, with its status and usage", async () => {
    const sink = createCaptureSink();
    const runner = new ScriptedPiRunner(
      untilWatchdog((session) =>
        endTurn(session, {
          role: "assistant",
          stopReason: "toolUse",
          content: [],
          usage: { input: 10, output: 5 },
        }),
      ),
    );
    await runner.run({
      bundle: STUB_BUNDLE,
      context: makeContext({ timeoutSeconds: 0.05 }),
      eventSink: sink,
      signal: new AbortController().signal,
    });
    expect(errors(sink).map((e) => e.data)).toEqual([
      { message: "Run timed out after 0.05s", code: "timeout" },
    ]);
    expect(sink.finalized?.status).toBe("timeout");
    expect(sink.finalized?.error).toEqual({
      code: "timeout",
      message: "Run timed out after 0.05s",
    });
    expect(sink.finalized?.usage).toMatchObject({ input_tokens: 10, output_tokens: 5 });
  });

  it("a real session cut by the watchdog mid-request finalizes a plain timeout", async () => {
    const { requests, sink } = await runAgainstStub({
      model: stubGatewayModel("openai-completions"),
      // The provider never answers: the watchdog aborts the request in flight.
      respond: () => new Promise<Response>(() => {}),
      runner: { modelRetry: false },
      // The budget covers the session's cold start too, which a loaded machine stretches past 0.3 s.
      context: { timeoutSeconds: 2 },
    });
    expect(requests.length).toBe(1);
    expect(errors(sink).map((e) => e.data.message)).toEqual(["Run timed out after 2s"]);
    expect(sink.finalized?.status).toBe("timeout");
    expect(sink.finalized?.error).toEqual({ code: "timeout", message: "Run timed out after 2s" });
  });

  it("a real upstream error latched before the watchdog fired stays the timeout's cause", async () => {
    const sink = createCaptureSink();
    const runner = new ScriptedPiRunner(
      untilWatchdog((session) => {
        endTurn(session, {
          role: "assistant",
          stopReason: "error",
          errorMessage: "503 Service Unavailable",
          content: [],
        });
        endTurn(session, { role: "assistant", stopReason: "toolUse", content: [] });
      }),
    );
    await runner.run({
      bundle: STUB_BUNDLE,
      context: makeContext({ timeoutSeconds: 0.05 }),
      eventSink: sink,
    });
    const message =
      "Run timed out after 0.05s — the model provider returned an error during the run: 503 Service Unavailable";
    expect(errors(sink).map((e) => e.data.message)).toEqual(["503 Service Unavailable", message]);
    expect(sink.finalized?.status).toBe("timeout");
    expect(sink.finalized?.error).toMatchObject({
      code: "timeout",
      message,
      context: { upstream: { stop_reason: "error", message: "503 Service Unavailable" } },
    });
  });

  it("an aborted turn before any stop was requested fails the run", async () => {
    const live = new AbortController();
    const runSink = createCaptureSink();
    const runner = new ScriptedPiRunner(async (s) => endTurn(s, abortedTurn));
    await runner.run({
      bundle: STUB_BUNDLE,
      context: makeContext(),
      eventSink: runSink,
      signal: live.signal,
    });
    expect(errors(runSink).map((e) => e.data.message)).toEqual(["The operation was aborted."]);
    expect(runSink.finalized?.status).toBe("failed");
    expect(runSink.finalized?.error?.code).toBe("adapter_error");
  });
});
