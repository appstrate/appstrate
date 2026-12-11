// SPDX-License-Identifier: Apache-2.0

/**
 * Unit tests for the bridge's terminal verdict — `getTerminalError()`.
 *
 * The verdict is the LAST *assistant* turn's outcome, captured from the
 * `message_end` event stream (NOT read from `session.state.messages` after
 * the fact). This makes it robust to trailing non-assistant messages —
 * toolResults, and especially compaction summaries appended after an
 * overflow error (#464) — which would otherwise mask the real terminal
 * turn. A transient error the agent recovered from (a later clean
 * assistant turn) yields undefined → success. Regression: run_fd977eb6.
 */

import { describe, it, expect } from "bun:test";
import { installSessionBridge } from "../src/pi-runner.ts";
import {
  createCaptureSink,
  createFakeSession,
  createInternalCapture,
  makeBundlePackage,
  makeContext,
  makeTestBundle,
  runAgainstStub,
  ScriptedPiRunner,
  stubGatewayModel,
  type FakeSession,
} from "./helpers.ts";
import type { ExecutionContext, RunEvent } from "@appstrate/afps-runtime/types";

const RUN_ID = "run_terminal_test";

const STUB_BUNDLE = makeTestBundle(makeBundlePackage("@test/stub", "0.0.0", "agent", {}));

/** Simulate one settled turn: append the message, then fire message_end. */
function endTurn(session: ReturnType<typeof createFakeSession>, msg: unknown): void {
  session.pushMessage(msg);
  session.emit({ type: "message_end" });
}

/** `data` of the emitted `appstrate.error` event — where the classification lands. */
function errorEventData(sink: { events: RunEvent[] }): unknown {
  return sink.events.find((e) => e.type === "appstrate.error")?.data;
}

describe("SessionBridgeHandle.getTerminalError", () => {
  it("returns undefined for a session with no turns", () => {
    const handle = installSessionBridge(createFakeSession(), createInternalCapture(), RUN_ID);
    expect(handle.getTerminalError()).toBeUndefined();
  });

  it("returns undefined when the final assistant turn stopped cleanly", () => {
    const session = createFakeSession();
    const handle = installSessionBridge(session, createInternalCapture(), RUN_ID);
    endTurn(session, {
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "done" }],
    });
    expect(handle.getTerminalError()).toBeUndefined();
  });

  it("returns a RunError when the final assistant turn ended in error", () => {
    const session = createFakeSession();
    const sink = createInternalCapture();
    const handle = installSessionBridge(session, sink, RUN_ID);
    endTurn(session, {
      role: "assistant",
      stopReason: "error",
      errorMessage: "Codex error: server_error",
      content: [],
    });
    const err = handle.getTerminalError();
    expect(err?.code).toBe("adapter_error");
    expect(err?.message).toBe("Codex error: server_error");
    // The classification rides alongside the raw text, never instead of it —
    // but on the `appstrate.error` event, the only path that reaches a reader
    // (`run_logs.data`); the finalize body keeps the debug sentence alone.
    // "Codex error: server_error" names no status and no actionable cause, so
    // the class is `unknown` — which stays retryable: a fresh attempt is the
    // only way to learn anything more about it.
    expect(errorEventData(sink)).toEqual({ error_category: "unknown", error_retryable: true });
  });

  it("classifies a dead credential as terminal, not as a transient outage", () => {
    const session = createFakeSession();
    const sink = createInternalCapture();
    const handle = installSessionBridge(session, sink, RUN_ID);
    endTurn(session, {
      role: "assistant",
      stopReason: "error",
      errorMessage: "401 Incorrect API key provided: sk-***",
      content: [],
    });
    const err = handle.getTerminalError();
    expect(err?.message).toBe("401 Incorrect API key provided: sk-***");
    expect(errorEventData(sink)).toEqual({
      error_category: "credential_unavailable",
      error_retryable: false,
    });
  });

  it("carries the structured reason a provider refusal names onto the run trail", () => {
    const session = createFakeSession();
    const sink = createInternalCapture();
    installSessionBridge(session, sink, RUN_ID);
    endTurn(session, {
      role: "assistant",
      stopReason: "error",
      errorMessage:
        '400 {"type":"error","error":{"type":"invalid_request_error","message":"Claude Code 2.1.280 does not support this model","details":{"error_code":"claude_code_version_too_old"}}}',
      content: [],
    });
    expect(errorEventData(sink)).toEqual({
      error_category: "invalid_request",
      error_retryable: false,
      error_reason: "runtime_version_too_old",
    });
  });

  it("returns a RunError on stopReason 'aborted' (provider abort, not user cancel)", () => {
    const session = createFakeSession();
    const handle = installSessionBridge(session, createInternalCapture(), RUN_ID);
    endTurn(session, {
      role: "assistant",
      stopReason: "aborted",
      errorMessage: "Request was aborted",
      content: [],
    });
    expect(handle.getTerminalError()?.message).toBe("Request was aborted");
  });

  it("returns undefined when a transient error was recovered (later clean turn)", () => {
    // The crux of run_fd977eb6: an errored turn mid-loop, then the agent
    // recovered and the FINAL assistant turn stopped cleanly → success.
    const session = createFakeSession();
    const handle = installSessionBridge(session, createInternalCapture(), RUN_ID);
    endTurn(session, {
      role: "assistant",
      stopReason: "error",
      errorMessage: "transient 5xx",
      content: [],
    });
    endTurn(session, {
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "recovered" }],
    });
    expect(handle.getTerminalError()).toBeUndefined();
  });

  it("returns failed when the final assistant turn errored after earlier success", () => {
    const session = createFakeSession();
    const handle = installSessionBridge(session, createInternalCapture(), RUN_ID);
    endTurn(session, {
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "partial" }],
    });
    endTurn(session, {
      role: "assistant",
      stopReason: "error",
      errorMessage: "final-turn failure",
      content: [],
    });
    expect(handle.getTerminalError()?.message).toMatch(/final-turn failure/);
  });

  it("is NOT masked by a trailing non-assistant message (toolResult / compaction summary)", () => {
    // The reason verdict is tracked from the stream, not read from
    // state.messages.at(-1): after an overflow-errored assistant turn, the
    // SDK appends a compactionSummary (#464). That trailing entry must not
    // flip the run back to success.
    const session = createFakeSession();
    const handle = installSessionBridge(session, createInternalCapture(), RUN_ID);
    endTurn(session, {
      role: "assistant",
      stopReason: "error",
      errorMessage: "prompt is too long (overflow)",
      content: [],
    });
    // SDK appends a compaction summary after the errored turn.
    endTurn(session, { role: "compactionSummary", content: [{ type: "text", text: "summary" }] });
    const err = handle.getTerminalError();
    expect(err?.message).toMatch(/overflow/);
  });

  it("falls back to a generic message when stopReason=error carries no errorMessage", () => {
    const session = createFakeSession();
    const handle = installSessionBridge(session, createInternalCapture(), RUN_ID);
    endTurn(session, { role: "assistant", stopReason: "error", content: [] });
    expect(handle.getTerminalError()?.message).toMatch(/ended in an error/);
  });
});

/**
 * The sticky sibling of the terminal verdict. `getTerminalError()` answers
 * "how did the FINAL turn end" and deliberately forgets a failure the agent
 * recovered from; `getLastUpstreamError()` answers "did anything upstream ever
 * fail, and what did it say" and deliberately does not. The second question is
 * the only one a run cut off by the wall-clock watchdog can still answer.
 */
describe("SessionBridgeHandle.getLastUpstreamError", () => {
  it("returns undefined for a session with no turns", () => {
    const handle = installSessionBridge(createFakeSession(), createInternalCapture(), RUN_ID);
    expect(handle.getLastUpstreamError()).toBeUndefined();
  });

  it("returns undefined when every turn stopped cleanly", () => {
    const session = createFakeSession();
    const handle = installSessionBridge(session, createInternalCapture(), RUN_ID);
    endTurn(session, {
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "done" }],
    });
    expect(handle.getLastUpstreamError()).toBeUndefined();
  });

  it("records the stop reason and message of an errored turn", () => {
    const session = createFakeSession();
    const handle = installSessionBridge(session, createInternalCapture(), RUN_ID);
    endTurn(session, {
      role: "assistant",
      stopReason: "error",
      errorMessage: "503 Service Unavailable",
      content: [],
    });
    expect(handle.getLastUpstreamError()).toEqual({
      stopReason: "error",
      message: "503 Service Unavailable",
    });
  });

  it("SURVIVES a later clean turn (the case getTerminalError cannot serve)", () => {
    // The whole reason the state exists: `lastAssistantStopReason` is
    // overwritten every turn, so the clean turn below erases the cause there.
    const session = createFakeSession();
    const handle = installSessionBridge(session, createInternalCapture(), RUN_ID);
    endTurn(session, {
      role: "assistant",
      stopReason: "error",
      errorMessage: "upstream 503",
      content: [],
    });
    endTurn(session, {
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "recovered" }],
    });
    expect(handle.getTerminalError()).toBeUndefined();
    expect(handle.getLastUpstreamError()?.message).toBe("upstream 503");
  });

  it("keeps the MOST RECENT failure when several turns errored", () => {
    const session = createFakeSession();
    const handle = installSessionBridge(session, createInternalCapture(), RUN_ID);
    endTurn(session, {
      role: "assistant",
      stopReason: "error",
      errorMessage: "first",
      content: [],
    });
    endTurn(session, {
      role: "assistant",
      stopReason: "aborted",
      errorMessage: "second",
      content: [],
    });
    expect(handle.getLastUpstreamError()).toEqual({ stopReason: "aborted", message: "second" });
  });

  it("falls back to the generic message when the errored turn carried none", () => {
    const session = createFakeSession();
    const handle = installSessionBridge(session, createInternalCapture(), RUN_ID);
    endTurn(session, { role: "assistant", stopReason: "error", content: [] });
    expect(handle.getLastUpstreamError()?.message).toMatch(/ended in an error/);
  });
});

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

/** The LAST `appstrate.error` — the bridge emits its own for each failed turn. */
function lastErrorEvent(events: RunEvent[]): (RunEvent & { data?: unknown }) | undefined {
  return events.filter((e) => e.type === "appstrate.error").at(-1);
}

describe("PiRunner.run — timeout watchdog carries the upstream cause", () => {
  it("attaches the provider failure as error.context.upstream", async () => {
    const sink = await runUntilWatchdog([
      {
        role: "assistant",
        stopReason: "error",
        errorMessage: "503 Service Unavailable from provider",
        content: [],
      },
    ]);

    expect(sink.finalized?.status).toBe("timeout");
    // The stable branch key sinks/webhooks match on must NOT have moved.
    expect(sink.finalized?.error?.code).toBe("timeout");
    expect(sink.finalized?.error?.message).toMatch(/timed out after/i);
    expect(sink.finalized?.error?.context).toEqual({
      error_category: "upstream_unavailable",
      upstream: { stop_reason: "error", message: "503 Service Unavailable from provider" },
    });
    // …and it reaches the platform: the finalize body's RunError is persisted
    // by `message` alone, so the live `appstrate.error` event is the path that
    // lands the structured cause in `run_logs.data`.
    expect(lastErrorEvent(sink.events)?.data).toEqual({
      error_category: "upstream_unavailable",
      upstream: { stop_reason: "error", message: "503 Service Unavailable from provider" },
    });
  });

  it("NEGATIVE CONTROL: no upstream error ever → no `context` key at all", async () => {
    const sink = await runUntilWatchdog([
      { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "working" }] },
    ]);

    expect(sink.finalized?.error?.code).toBe("timeout");
    // An empty `{}` would read as "we looked upstream and it was fine", which
    // is not what "we never saw a failed turn" means — the key must be absent.
    expect(Object.keys(sink.finalized!.error!)).not.toContain("context");
    expect(lastErrorEvent(sink.events)?.data).toBeUndefined();
  });

  it("still reports the cause when a CLEAN turn followed the errored one", async () => {
    // `lastAssistantStopReason` is blanked by the clean turn; the sticky
    // upstream state is what keeps the 503 attached to the timeout.
    const sink = await runUntilWatchdog([
      { role: "assistant", stopReason: "error", errorMessage: "upstream 503", content: [] },
      { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "retrying" }] },
    ]);

    expect(sink.finalized?.error?.code).toBe("timeout");
    expect(sink.finalized?.error?.context).toEqual({
      error_category: "upstream_unavailable",
      upstream: { stop_reason: "error", message: "upstream 503" },
    });
  });

  it("bounds the provider message — a huge blob never reaches a log row whole", async () => {
    const sink = await runUntilWatchdog([
      {
        role: "assistant",
        stopReason: "error",
        errorMessage: "x".repeat(5000),
        content: [],
      },
    ]);

    const upstream = (sink.finalized?.error?.context as { upstream: { message: string } }).upstream;
    expect(upstream.message).toHaveLength(2000);
  });
});

describe("PiRunner.run — timeout watchdog names the cause for a HUMAN", () => {
  // `context` is durable but nothing on screen projects an unknown `data` key,
  // so the cause has to reach `RunError.message` too — the only field that
  // lands in both the `runs.error` column and the log-viewer row.
  it("appends the provider cause after the untouched timeout sentence", async () => {
    const sink = await runUntilWatchdog([
      {
        role: "assistant",
        stopReason: "error",
        errorMessage: "503 Service Unavailable",
        content: [],
      },
    ]);

    expect(sink.finalized?.error?.message).toBe(
      "Run timed out after 0.05s — the model provider returned an error during the run: 503 Service Unavailable",
    );
    // The structured channel is untouched by the human-channel work.
    expect(sink.finalized?.error?.context).toEqual({
      error_category: "upstream_unavailable",
      upstream: { stop_reason: "error", message: "503 Service Unavailable" },
    });
  });

  it("REGRESSION GUARD: no cause ⇒ the message is byte-identical to before", async () => {
    const sink = await runUntilWatchdog([
      { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "working" }] },
    ]);

    expect(sink.finalized?.error?.message).toBe("Run timed out after 0.05s");
  });

  it("collapses a multi-line provider body to ONE bounded line", async () => {
    // The log viewer renders a row's message with `whitespace-pre-wrap`, so an
    // embedded newline would turn one row into many. Indentation is collapsed
    // too, which is what makes the tight cap enough to carry the meaning.
    const body =
      '{\n  "error": {\n    "type": "overloaded_error",\n    "message": "Overloaded"\n  }\n}';
    const sink = await runUntilWatchdog([
      { role: "assistant", stopReason: "error", errorMessage: body, content: [] },
    ]);

    const message = sink.finalized!.error!.message;
    expect(message).not.toContain("\n");
    expect(message).toBe(
      'Run timed out after 0.05s — the model provider returned an error during the run: { "error": { "type": "overloaded_error", "message": "Overloaded" } }',
    );
    // The archival copy keeps the body verbatim, newlines and all.
    const upstream = (sink.finalized?.error?.context as { upstream: { message: string } }).upstream;
    expect(upstream.message).toBe(body);
  });

  it("bounds the human copy far tighter than the archival copy", async () => {
    const sink = await runUntilWatchdog([
      { role: "assistant", stopReason: "error", errorMessage: "y".repeat(5000), content: [] },
    ]);

    // Human channel: 200 chars — a tenth of the archival budget. Asserted on
    // the provider run itself rather than the whole string, so the prose of
    // the lead-in can be reworded without a magic number to re-derive.
    const message = sink.finalized!.error!.message;
    expect(message.startsWith("Run timed out after 0.05s — ")).toBe(true);
    expect(message.match(/y+/)?.[0]).toHaveLength(200);
    expect(message.endsWith("y".repeat(200))).toBe(true);
    // Archival channel: still the full 2000.
    const upstream = (sink.finalized?.error?.context as { upstream: { message: string } }).upstream;
    expect(upstream.message).toHaveLength(2000);
  });
});

describe("SessionBridgeHandle.getLastUpstreamError — benign aborts", () => {
  /** Complete `output`, which flips the bridge's early-stop flag. */
  function completeOutput(session: FakeSession): void {
    session.emit({ type: "tool_execution_end", toolName: "output", toolCallId: "c1" });
  }

  it("does NOT latch the runner's own early-stop abort", () => {
    // After a successful `output` the runner aborts the SDK loop itself. That
    // trailing `aborted` turn is a success artefact — reporting it as an
    // upstream failure would blame a provider that never failed.
    const session = createFakeSession();
    const handle = installSessionBridge(session, createInternalCapture(), RUN_ID, {
      outputRequired: true,
    });
    completeOutput(session);
    endTurn(session, {
      role: "assistant",
      stopReason: "aborted",
      errorMessage: "The operation was aborted",
      content: [],
    });
    expect(handle.getTerminalError()).toBeUndefined();
    expect(handle.getLastUpstreamError()).toBeUndefined();
  });

  it("a benign abort does not ERASE a real failure latched earlier", () => {
    // Why the suppression is applied at latch time, not read time: the 503 is
    // the cause a watchdog firing later must still be able to report.
    const session = createFakeSession();
    const handle = installSessionBridge(session, createInternalCapture(), RUN_ID, {
      outputRequired: true,
    });
    endTurn(session, {
      role: "assistant",
      stopReason: "error",
      errorMessage: "upstream 503",
      content: [],
    });
    completeOutput(session);
    endTurn(session, { role: "assistant", stopReason: "aborted", content: [] });
    expect(handle.getLastUpstreamError()?.message).toBe("upstream 503");
  });

  it("STILL latches a provider-side abort when no `output` ran", () => {
    // The guard is gated on `outputCompleted` — an abort with no
    // `output` behind it is a genuine upstream failure, not our own stop.
    const session = createFakeSession();
    const handle = installSessionBridge(session, createInternalCapture(), RUN_ID, {
      outputRequired: true,
    });
    endTurn(session, {
      role: "assistant",
      stopReason: "aborted",
      errorMessage: "Request was aborted",
      content: [],
    });
    expect(handle.getLastUpstreamError()).toEqual({
      stopReason: "aborted",
      message: "Request was aborted",
    });
  });
});

describe("an aborted turn left by a requested stop", () => {
  const abortedTurn = {
    role: "assistant",
    stopReason: "aborted",
    errorMessage: "The operation was aborted.",
    content: [],
  };
  const errors = (sink: { events: RunEvent[] }) =>
    sink.events.filter((e) => e.type === "appstrate.error");

  it("a cancel during a tool call writes no appstrate.error and the run rejects with the cancel", async () => {
    const sink = createCaptureSink();
    const controller = new AbortController();
    const cancel = new Error("Cancelled by user");
    const runner = new ScriptedPiRunner(async (session, _ctx, signal) => {
      session.emit({ type: "tool_execution_start", toolName: "sandbox__bash", toolCallId: "t1" });
      controller.abort(cancel);
      // Pi closes the loop on the interrupted tool call with an aborted turn,
      // which reaches the bridge before `run()` rethrows the abort.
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

  it("a cancel during a model call writes no appstrate.error either", async () => {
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
    expect(errors(sink).map((e) => [e.message, e.data])).toEqual([
      ["Run timed out after 0.05s", undefined],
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
      context: { timeoutSeconds: 0.3 },
    });
    expect(requests.length).toBe(1);
    expect(errors(sink).map((e) => e.message)).toEqual(["Run timed out after 0.3s"]);
    expect(sink.finalized?.status).toBe("timeout");
    expect(sink.finalized?.error).toEqual({ code: "timeout", message: "Run timed out after 0.3s" });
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
    expect(errors(sink).map((e) => e.message)).toEqual(["503 Service Unavailable", message]);
    expect(sink.finalized?.status).toBe("timeout");
    expect(sink.finalized?.error).toMatchObject({
      code: "timeout",
      message,
      context: { upstream: { stop_reason: "error", message: "503 Service Unavailable" } },
    });
  });

  it("all three readers agree once a stop was requested", () => {
    const cancelled = new AbortController();
    cancelled.abort();
    for (const turn of [
      abortedTurn,
      { ...abortedTurn, stopReason: "error", errorMessage: "This operation was aborted" },
    ]) {
      const session = createFakeSession();
      const sink = createInternalCapture();
      const handle = installSessionBridge(session, sink, RUN_ID, {
        stopSignal: cancelled.signal,
      });
      endTurn(session, turn);
      expect(errors(sink)).toEqual([]);
      expect(handle.getTerminalError()).toBeUndefined();
      expect(handle.getLastUpstreamError()).toBeUndefined();
    }
  });

  it("an aborted turn before any stop was requested stays a provider failure", async () => {
    const live = new AbortController();
    const session = createFakeSession();
    const sink = createInternalCapture();
    const handle = installSessionBridge(session, sink, RUN_ID, { stopSignal: live.signal });
    endTurn(session, abortedTurn);
    expect(errors(sink).map((e) => e.message)).toEqual(["The operation was aborted."]);
    expect(handle.getTerminalError()).toMatchObject({
      code: "adapter_error",
      message: "The operation was aborted.",
    });
    expect(handle.getLastUpstreamError()).toEqual({
      stopReason: "aborted",
      message: "The operation was aborted.",
    });

    // And through `run()`: the loop settles on it, the run fails.
    const runSink = createCaptureSink();
    const runner = new ScriptedPiRunner(async (s) => endTurn(s, abortedTurn));
    await runner.run({
      bundle: STUB_BUNDLE,
      context: makeContext(),
      eventSink: runSink,
      signal: live.signal,
    });
    expect(errors(runSink).map((e) => e.message)).toEqual(["The operation was aborted."]);
    expect(runSink.finalized?.status).toBe("failed");
    expect(runSink.finalized?.error?.code).toBe("adapter_error");
  });

  it("a real error turn while cancelling stays an error", () => {
    const cancelled = new AbortController();
    cancelled.abort();
    const session = createFakeSession();
    const sink = createInternalCapture();
    const handle = installSessionBridge(session, sink, RUN_ID, { stopSignal: cancelled.signal });
    endTurn(session, {
      role: "assistant",
      stopReason: "error",
      errorMessage: "Codex error: server_error",
      content: [],
    });
    expect(errors(sink).map((e) => e.message)).toEqual(["Codex error: server_error"]);
    expect(handle.getTerminalError()?.message).toBe("Codex error: server_error");
    expect(handle.getLastUpstreamError()?.message).toBe("Codex error: server_error");
  });
});
