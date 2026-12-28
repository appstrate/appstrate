// SPDX-License-Identifier: Apache-2.0

/**
 * The transcript driver against scripted Pi events (the shapes of the pinned Pi SDK) and against
 * Pi's real `Agent` where the event order matters.
 */

import { describe, it, expect } from "bun:test";
import {
  createTranscriptDriver,
  MAX_OUTPUT_REJECTIONS,
  type DrivableSession,
  type TranscriptDelta,
  type TranscriptDriverOptions,
  type UsageSnapshot,
} from "../src/transcript/driver.ts";
import { driveRunTranscript } from "../src/pi-runner.ts";
import { piTokenCostUsd, usageCostUsd } from "../src/pi-model.ts";
import { createModelRequestMeter } from "../src/transcript/usage.ts";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { loadPiCodingAgentSdk } from "../src/pi-sdk.ts";
import {
  createFakeSession,
  createInternalCapture,
  entriesOf,
  type FakeSession,
} from "./helpers.ts";
import {
  TRANSCRIPT_ENTRY_BYTE_LIMIT,
  transcriptEntryBodySchema,
  type TranscriptEntryBody,
} from "@appstrate/core/transcript";
import type { ModelCost } from "@appstrate/core/module";
import { boundContent } from "@appstrate/core/bounded-content";

const RUN_ID = "run_driver_test";

type Step = Extract<TranscriptEntryBody, { kind: "step" }>;

function drive(options: Omit<TranscriptDriverOptions, "onEntry"> = {}) {
  const session = createFakeSession();
  const entries: TranscriptEntryBody[] = [];
  const usages: UsageSnapshot[] = [];
  const driver = createTranscriptDriver(session, {
    onUsage: (snapshot) => {
      usages.push(snapshot);
    },
    ...options,
    onEntry: (entry) => {
      // Every entry the driver hands out is one the store accepts.
      transcriptEntryBodySchema.parse(entry);
      entries.push(entry);
    },
  });
  const steps = (type: string): Step[] =>
    entries.filter((e): e is Step => e.kind === "step" && e.type === type);
  const messages = <R extends "user" | "assistant" | "tool">(role: R) =>
    entries.filter((e) => e.kind === "message" && e.role === role) as Array<
      Extract<TranscriptEntryBody, { kind: "message"; role: R }>
    >;
  return { session, driver, entries, usages, steps, messages };
}

const USAGE = { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, cost: { total: 0.001 } };

function toolEnd(
  session: FakeSession,
  toolCallId: string,
  result: unknown,
  extra: Record<string, unknown> = {},
) {
  session.emit({ type: "tool_execution_end", toolCallId, toolName: "t", result, ...extra });
}

describe("transcript driver — assistant messages", () => {
  it("settles the parts in content order, with their signatures, redaction and effort", () => {
    const { session, messages } = drive({
      toolCallStamp: (name, args) =>
        name === "gmail__api_call"
          ? {
              presentation: {
                call: "proxied_request",
                method: String((args as { method: string }).method),
                subject: { kind: "integration", id: "@appstrate/gmail" },
              },
            }
          : { lookup: true },
    });
    session.endMessage({
      model: "claude-test",
      stopReason: "toolUse",
      usage: USAGE,
      providerThinkingLevel: "high",
      content: [
        { type: "thinking", thinking: "plan", thinkingSignature: "sig_1" },
        { type: "thinking", thinking: "", redacted: true, thinkingSignature: "opaque" },
        { type: "text", text: "Looking.", textSignature: "msg_1" },
        { type: "text", text: "" },
        {
          type: "toolCall",
          id: "call_1",
          name: "gmail__api_call",
          arguments: { method: "GET" },
          thoughtSignature: "call_sig_1",
        },
        { type: "toolCall", id: "call_2", name: "bash", arguments: { cmd: "ls" } },
      ],
    });

    const [message] = messages("assistant");
    expect(message).toEqual({
      kind: "message",
      role: "assistant",
      parts: [
        { type: "reasoning", content: "plan", signature: "sig_1" },
        { type: "reasoning", content: "", redacted: true, signature: "opaque" },
        { type: "text", content: "Looking.", signature: "msg_1" },
        {
          type: "tool_call",
          id: "call_1",
          name: "gmail__api_call",
          arguments: { method: "GET" },
          presentation: {
            call: "proxied_request",
            method: "GET",
            subject: { kind: "integration", id: "@appstrate/gmail" },
          },
          signature: "call_sig_1",
        },
        { type: "tool_call", id: "call_2", name: "bash", arguments: { cmd: "ls" }, lookup: true },
      ],
      finish_reason: "tool_call",
      model: "claude-test",
      effort: "high",
      usage: {
        input_tokens: 10,
        output_tokens: 20,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      },
    });
  });

  it("drops the signature of a call whose arguments it cuts", () => {
    const { session, messages } = drive({ toolResultByteLimit: 64 });
    session.endMessage({
      stopReason: "toolUse",
      usage: USAGE,
      content: [
        {
          type: "toolCall",
          id: "call_1",
          name: "bash",
          arguments: { cmd: "x".repeat(100) },
          thoughtSignature: "call_sig_1",
        },
      ],
    });
    const [call] = messages("assistant")[0]!.parts;
    expect(call).toMatchObject({ arguments: { __truncated: true } });
    expect(call).not.toHaveProperty("signature");
  });

  it("keeps an empty text for its signature on Gemini's wire alone", () => {
    const { session, messages } = drive();
    for (const api of ["google-generative-ai", "openai-responses"]) {
      session.endMessage({
        api,
        stopReason: "stop",
        usage: USAGE,
        content: [
          { type: "text", text: "Done." },
          { type: "text", text: "" },
          { type: "text", text: "", textSignature: "end" },
        ],
      });
    }
    expect(messages("assistant").map(({ parts }) => parts)).toEqual([
      [
        { type: "text", content: "Done." },
        { type: "text", content: "", signature: "end" },
      ],
      [{ type: "text", content: "Done." }],
    ]);
  });

  it("stamps each request's latency, from its response's start, and the window it ran against", () => {
    let now = 0;
    const { session, messages } = drive({
      now: () => now,
      contextWindow: { tokens: 200_000, assumed: true },
    });
    // A tool result framed by message_start starts no request.
    now = 100;
    session.emit({ type: "message_start", message: { role: "toolResult" } });
    now = 500;
    session.emit({ type: "message_start", message: { role: "assistant" } });
    now = 1_700;
    session.endMessage({ stopReason: "stop", usage: USAGE });
    // A message whose start was not seen states no latency: a zero would read as instant.
    session.endMessage({ stopReason: "stop" });

    const [first, second] = messages("assistant");
    expect(first).toMatchObject({
      latency_ms: 1_200,
      context_window: 200_000,
      context_window_assumed: true,
    });
    expect(second).not.toHaveProperty("latency_ms");
    expect(second).toMatchObject({ context_window: 200_000 });
  });

  it("states no window it was not given", () => {
    const { session, messages } = drive();
    session.endMessage({ stopReason: "stop" });
    expect(messages("assistant")[0]).not.toHaveProperty("context_window");
  });

  it("maps every stop reason to its finish reason", () => {
    const cases: Array<[string, string | undefined, boolean, string | undefined]> = [
      ["stop", undefined, false, "stop"],
      ["length", undefined, false, "length"],
      ["toolUse", undefined, false, "tool_call"],
      ["error", "boom", false, "error"],
      ["aborted", "Request was aborted", false, "error"],
      ["aborted", "Request was aborted", true, "cancelled"],
      ["error", "The operation was aborted.", true, "cancelled"],
      ["error", "boom", true, "error"],
      ["pending", undefined, false, undefined],
    ];
    for (const [stopReason, errorMessage, stopRequested, expected] of cases) {
      const { session, messages } = drive({ stopRequested: () => stopRequested });
      session.endMessage({
        stopReason,
        content: [{ type: "text", text: "so far" }],
        ...(errorMessage ? { errorMessage } : {}),
      });
      expect([stopReason, stopRequested, messages("assistant")[0]?.finish_reason]).toEqual([
        stopReason,
        stopRequested,
        expected,
      ]);
    }
  });

  it("records no message for a request stopped before the model wrote anything, still counting it", () => {
    let stopped = false;
    const { session, driver, entries, usages, messages } = drive({
      stopRequested: () => stopped,
    });
    session.emit({ type: "message_start", message: { role: "assistant" } });
    session.endMessage({ stopReason: "stop", content: [{ type: "text", text: "done" }] });
    stopped = true;
    // The next request Pi had started when the loop stopped (after `output`, or a cancel).
    session.emit({ type: "message_start", message: { role: "assistant" } });
    session.endMessage({
      stopReason: "aborted",
      errorMessage: "Request was aborted",
      usage: USAGE,
    });

    expect(messages("assistant").map((m) => m.finish_reason)).toEqual(["stop"]);
    expect(entries.filter((entry) => entry.kind === "step")).toEqual([]);
    expect(driver.modelCalls()).toBe(2);
    expect(driver.usage()).toMatchObject({ input_tokens: 10, output_tokens: 20 });
    expect(usages.length).toBeGreaterThan(0);
    expect(driver.terminalError()).toBeUndefined();
  });

  it("keeps a cancelled message the model had started writing", () => {
    const { session, messages } = drive({ stopRequested: () => true });
    session.endMessage({
      stopReason: "aborted",
      errorMessage: "Request was aborted",
      content: [{ type: "text", text: "Half an ans" }],
    });
    expect(messages("assistant")).toMatchObject([
      { finish_reason: "cancelled", parts: [{ type: "text", content: "Half an ans" }] },
    ]);
  });

  it("names the model the host gives in place of the id the loop requested", () => {
    const named = drive({ model: "deepseek-v4-1-flash" });
    named.session.endMessage({ stopReason: "stop", model: "47a5c2f0-preset", content: [] });
    expect(named.messages("assistant")[0]?.model).toBe("deepseek-v4-1-flash");

    const own = drive();
    own.session.endMessage({ stopReason: "stop", model: "claude-sonnet-5", content: [] });
    expect(own.messages("assistant")[0]?.model).toBe("claude-sonnet-5");
  });

  it("ignores a message that is not the assistant's (the prompt echo, a steer)", () => {
    const { session, entries } = drive();
    session.emit({ type: "message_end", message: { role: "user", content: "hi" } });
    session.emit({ type: "message_end", message: { role: "toolResult", content: [] } });
    expect(entries).toEqual([]);
  });

  it("bounds a tool call's arguments at the tool budget, and an entry over the limit", () => {
    const { session, messages } = drive({ toolResultByteLimit: 64 });
    const big = { body: "x".repeat(500) };
    const huge = "y".repeat(TRANSCRIPT_ENTRY_BYTE_LIMIT + 10);
    session.endMessage({
      stopReason: "stop",
      content: [
        { type: "toolCall", id: "c", name: "t", arguments: big },
        { type: "text", text: huge },
      ],
    });
    const parts = messages("assistant")[0]!.parts;
    expect(parts[0]).toMatchObject({ arguments: boundContent(big, 64) });
    expect((parts[1] as { content: string }).content).toContain("…(truncated,");
  });

  it("keeps a long text and long arguments whole while the entry is within the limit", () => {
    const { session, messages } = drive({ toolResultByteLimit: TRANSCRIPT_ENTRY_BYTE_LIMIT });
    const args = { body: "x".repeat(150_000) };
    const text = "y".repeat(150_000);
    session.endMessage({
      stopReason: "toolUse",
      content: [
        { type: "text", text },
        { type: "toolCall", id: "c", name: "t", arguments: args },
      ],
    });
    expect(messages("assistant")[0]!.parts).toMatchObject([{ content: text }, { arguments: args }]);
  });
});

describe("transcript driver — latency", () => {
  it("never records a negative latency when the wall clock steps back", () => {
    let now = 5_000;
    const { session, messages } = drive({ now: () => now });
    session.emit({ type: "message_start", message: { role: "assistant" } });
    now = 4_000;
    session.endMessage({ stopReason: "stop", content: [{ type: "text", text: "hi" }] });
    expect(messages("assistant")[0]!.latency_ms).toBe(0);
  });
});

describe("transcript driver — time to first token", () => {
  /** A driven session whose model requests go through a real meter, on one clock the test moves. */
  function timed() {
    const clock = { now: 1_000 };
    const requests = createModelRequestMeter(() => clock.now);
    const runtime = { streamSimple: () => createAssistantMessageEventStream() };
    requests.install(runtime as never);
    const run = drive({ now: () => clock.now, requests });
    /** Sends a request now; the returned function ends it with a message, and returns that one. */
    const send = () => {
      const stream = runtime.streamSimple();
      return async (over: Record<string, unknown> = {}) => {
        const message = { role: "assistant", content: [], stopReason: "stop", ...over };
        stream.push({ type: "done", reason: "stop", message: message as never });
        await stream.result();
        return message;
      };
    };
    const opened = () =>
      run.session.emit({ type: "message_start", message: { role: "assistant" } });
    const streamed = (type = "text_delta") =>
      run.session.emit({
        type: "message_update",
        message: { role: "assistant" },
        assistantMessageEvent: { type, contentIndex: 0, delta: "x" },
      });
    const settle = (message: object) => run.session.emit({ type: "message_end", message });
    return { ...run, clock, send, opened, streamed, settle };
  }

  it("runs from the sending of the request to its first streamed piece, not to its headers", async () => {
    const { clock, send, opened, streamed, settle, messages } = timed();
    const end = send();
    clock.now = 1_300;
    opened();
    clock.now = 1_800;
    streamed("thinking_start");
    clock.now = 2_500;
    streamed();
    clock.now = 3_000;
    settle(await end());

    expect(messages("assistant")[0]).toMatchObject({
      time_to_first_token_ms: 800,
      latency_ms: 1_700,
    });
  });

  it("is absent when the request was not seen, or streamed nothing", async () => {
    const { clock, send, opened, streamed, settle, messages } = timed();
    opened();
    streamed();
    settle({ role: "assistant", content: [], stopReason: "stop" });
    const end = send();
    clock.now = 1_500;
    const refused = await end({ stopReason: "error", errorMessage: "upstream 500" });
    opened();
    settle(refused);

    expect(messages("assistant")).toHaveLength(2);
    for (const message of messages("assistant")) {
      expect(message).not.toHaveProperty("time_to_first_token_ms");
    }
  });

  it("is the message's own: a summary or a cache warm around it changes nothing", async () => {
    const { clock, send, opened, streamed, settle, messages } = timed();
    const endFirst = send();
    clock.now = 1_200;
    opened();
    streamed();
    settle(await endFirst());

    const endSummary = send();
    clock.now = 9_000;
    await endSummary();
    const endWarm = send();
    clock.now = 10_000;
    const endSecond = send();
    clock.now = 10_100;
    // Sent after the message's request, and settled before its first token.
    await send()();
    clock.now = 10_400;
    opened();
    streamed();
    await endWarm();
    settle(await endSecond());

    expect(messages("assistant").map((m) => m.time_to_first_token_ms)).toEqual([200, 400]);
  });

  it("gives a retried message its last request's wait, never the delay before it", async () => {
    const { clock, send, opened, streamed, settle, messages } = timed();
    const endFailed = send();
    clock.now = 1_300;
    opened();
    streamed();
    clock.now = 1_700;
    settle(await endFailed({ stopReason: "error", errorMessage: "overloaded" }));
    clock.now = 17_700;
    const endRetry = send();
    clock.now = 18_300;
    opened();
    streamed();
    settle(await endRetry());

    expect(messages("assistant").map((m) => m.time_to_first_token_ms)).toEqual([300, 600]);
  });

  it("is never negative when the wall clock steps back", async () => {
    const { clock, send, opened, streamed, settle, messages } = timed();
    const end = send();
    clock.now = 500;
    opened();
    streamed();
    settle(await end());

    expect(messages("assistant")[0]!.time_to_first_token_ms).toBe(0);
  });
});

describe("transcript driver — tool responses", () => {
  it("settles each response with its duration and error flag, naming no run", () => {
    let now = 1_000;
    const { session, messages } = drive({ now: () => now });
    session.emit({ type: "tool_execution_start", toolCallId: "a", toolName: "t", args: {} });
    now = 1_250;
    toolEnd(session, "a", { content: [{ type: "text", text: '{"body":{"id":"run_abc"}}' }] });
    session.emit({ type: "tool_execution_start", toolCallId: "b", toolName: "t", args: {} });
    toolEnd(session, "b", "nope", { isError: true });

    expect(messages("tool").map((m) => m.parts[0])).toEqual([
      {
        type: "tool_call_response",
        id: "a",
        response: { content: [{ type: "text", text: '{"body":{"id":"run_abc"}}' }] },
        is_error: false,
        duration_ms: 250,
      },
      { type: "tool_call_response", id: "b", response: "nope", is_error: true, duration_ms: 0 },
    ]);
  });

  it("attributes durations per call across a parallel batch settling out of order", () => {
    let now = 0;
    const { session, messages } = drive({ now: () => now });
    session.emit({ type: "tool_execution_start", toolCallId: "slow", toolName: "t", args: {} });
    now = 10;
    session.emit({ type: "tool_execution_start", toolCallId: "fast", toolName: "t", args: {} });
    now = 30;
    toolEnd(session, "fast", "f");
    now = 100;
    toolEnd(session, "slow", "s");

    expect(messages("tool").map((m) => m.parts[0])).toMatchObject([
      { id: "fast", duration_ms: 20 },
      { id: "slow", duration_ms: 100 },
    ]);
  });

  it("omits the duration of an end with no matching start", () => {
    const { session, messages } = drive();
    toolEnd(session, "orphan", "r");
    expect(messages("tool")[0]!.parts[0]).not.toHaveProperty("duration_ms");
  });

  it("keeps a tool's own nested calls out of the transcript", () => {
    const { session, entries } = drive();
    session.emit({
      type: "tool_execution_start",
      toolCallId: "inner",
      parentToolCallId: "outer",
      toolName: "t",
      args: {},
    });
    toolEnd(session, "inner", "r", { parentToolCallId: "outer" });
    expect(entries).toEqual([]);
  });

  it("bounds a response at the tool budget", () => {
    const { session, messages } = drive({ toolResultByteLimit: 64 });
    const result = { body: "z".repeat(1_000) };
    toolEnd(session, "c", result);
    expect(messages("tool")[0]!.parts[0]).toMatchObject({ response: boundContent(result, 64) });
  });

  it("records a pointer for the bytes only the model is given, and how the platform shows it", () => {
    const { session, messages } = drive();
    const pointer = [{ type: "text", text: "[image image/png, 8 bytes, read for this turn]" }];
    const presentation = {
      call: "proxied_request",
      method: "GET",
      subject: { kind: "integration", id: "@a/b" },
    };
    toolEnd(session, "c", {
      content: [{ type: "image", mimeType: "image/png", data: "QUJDREVGR0g=" }],
      persistedContent: pointer,
      presentation,
      details: {},
    });
    expect(messages("tool")[0]!.parts[0]).toMatchObject({
      response: { content: pointer },
      presentation,
    });
  });

  it("records what the model reads of a result, without the details Pi keeps beside it", () => {
    const { session, messages } = drive();
    const content = [{ type: "text", text: "3 rows" }];
    toolEnd(session, "c", { content, details: { rows: [1, 2, 3] } });
    expect(messages("tool")[0]!.parts[0]!.response).toEqual({ content });
  });
});

describe("transcript driver — verdict", () => {
  it("fails on a final error message, with one error step however often it is reported", () => {
    const { session, driver, steps } = drive();
    const failed = {
      role: "assistant",
      content: [],
      stopReason: "error",
      errorMessage: "429 rate limit exceeded",
    };
    session.emit({ type: "message_end", message: failed });
    session.emit({ type: "turn_end", message: failed, toolResults: [] });
    session.emit({ type: "agent_end", messages: [failed] });

    expect(driver.terminalError()).toMatchObject({
      code: "adapter_error",
      message: "429 rate limit exceeded",
      context: { error_category: expect.any(String) },
    });
    expect(steps("error")).toHaveLength(1);
    expect(steps("error")[0]!.data).toMatchObject({
      message: "429 rate limit exceeded",
      error_category: expect.any(String),
      retryable: expect.any(Boolean),
    });
  });

  it("classifies the failure on its error step, the provider's reason included", () => {
    const cases = [
      {
        errorMessage: "401 Incorrect API key provided: sk-***",
        data: { error_category: "credential_unavailable", retryable: false },
      },
      {
        errorMessage:
          '400 {"type":"error","error":{"type":"invalid_request_error","message":"Claude Code 2.1.280 does not support this model","details":{"error_code":"claude_code_version_too_old"}}}',
        data: {
          error_category: "invalid_request",
          retryable: false,
          reason: "runtime_version_too_old",
        },
      },
    ];
    for (const { errorMessage, data } of cases) {
      const { session, driver, steps } = drive();
      session.endMessage({ stopReason: "error", errorMessage });
      expect(driver.terminalError()?.message).toBe(errorMessage);
      const { message: _message, ...classified } = steps("error")[0]!.data;
      expect(classified).toEqual(data);
    }
  });

  it("forgives a failure the loop recovered from, but remembers it upstream", () => {
    const { session, driver } = drive();
    session.endMessage({ stopReason: "error", errorMessage: "503 overloaded" });
    session.endMessage({ stopReason: "stop", content: [{ type: "text", text: "done" }] });

    expect(driver.terminalError()).toBeUndefined();
    expect(driver.lastUpstreamError()).toEqual({ stopReason: "error", message: "503 overloaded" });
  });

  it("is the last assistant message's: a failure after a success fails the loop", () => {
    const { session, driver } = drive();
    expect(driver.terminalError()).toBeUndefined();
    expect(driver.lastUpstreamError()).toBeUndefined();
    session.endMessage({ stopReason: "stop", content: [{ type: "text", text: "partial" }] });
    expect(driver.lastUpstreamError()).toBeUndefined();
    session.endMessage({ stopReason: "error", errorMessage: "final-turn failure" });
    expect(driver.terminalError()?.message).toBe("final-turn failure");
  });

  it("is not masked by a trailing non-assistant message (a compaction summary)", () => {
    const { session, driver } = drive();
    session.endMessage({ stopReason: "error", errorMessage: "prompt is too long (overflow)" });
    session.endMessage({ role: "compactionSummary", content: [{ type: "text", text: "summary" }] });
    expect(driver.terminalError()?.message).toBe("prompt is too long (overflow)");
  });

  it("remembers the most recent failure upstream", () => {
    const { session, driver } = drive();
    session.endMessage({ stopReason: "error", errorMessage: "first" });
    session.endMessage({ stopReason: "aborted", errorMessage: "second" });
    expect(driver.lastUpstreamError()).toEqual({ stopReason: "aborted", message: "second" });
  });

  it("reads an abort after a requested stop as cancelled, never as a failure", () => {
    let stopped = false;
    const { session, driver, steps } = drive({ stopRequested: () => stopped });
    stopped = true;
    session.endMessage({ stopReason: "aborted", errorMessage: "Request was aborted" });
    session.endMessage({ stopReason: "error", errorMessage: "This operation was aborted" });

    expect(driver.terminalError()).toBeUndefined();
    expect(driver.lastUpstreamError()).toBeUndefined();
    expect(steps("error")).toEqual([]);
  });

  it("keeps a real error message while a stop is requested", () => {
    const { session, driver, steps } = drive({ stopRequested: () => true });
    session.endMessage({ stopReason: "error", errorMessage: "Codex error: server_error" });
    expect(steps("error").map((step) => step.data.message)).toEqual(["Codex error: server_error"]);
    expect(driver.terminalError()?.message).toBe("Codex error: server_error");
    expect(driver.lastUpstreamError()?.message).toBe("Codex error: server_error");
  });

  it("keeps an unrequested abort a failure when a stop is requested after it settled", () => {
    let stopped = false;
    const { session, driver } = drive({ stopRequested: () => stopped });
    session.endMessage({ stopReason: "aborted", errorMessage: "The operation was aborted" });
    stopped = true;
    expect(driver.terminalError()?.message).toBe("The operation was aborted");
  });

  it("fails an abort nobody asked for", () => {
    const { session, driver } = drive();
    session.endMessage({ stopReason: "aborted", errorMessage: "socket hang up" });
    expect(driver.terminalError()?.message).toBe("socket hang up");
    expect(driver.lastUpstreamError()).toEqual({
      stopReason: "aborted",
      message: "socket hang up",
    });
  });

  it("fails with a generic message an error turn that carries none", () => {
    const { session, driver } = drive();
    session.endMessage({ stopReason: "error" });
    expect(driver.terminalError()?.message).toBe("The agent's final model turn ended in an error");
    expect(driver.lastUpstreamError()?.message).toBe(
      "The agent's final model turn ended in an error",
    );
  });

  it("latches the last assistant of agent_end when no message_end reported it", () => {
    const { session, driver } = drive();
    session.emit({
      type: "agent_end",
      messages: [
        { role: "user", content: "go" },
        { role: "assistant", content: [], stopReason: "error", errorMessage: "late" },
        { role: "toolResult", content: [] },
      ],
    });
    expect(driver.terminalError()?.message).toBe("late");
  });
});

describe("transcript driver — a failure outside the assistant stream (real Pi Agent)", () => {
  async function loadPinnedAgent(): Promise<
    new (options: Record<string, unknown>) => DrivableSession & {
      subscribe(cb: (event: unknown) => void): () => void;
      prompt(message: string): Promise<void>;
    }
  > {
    const codingAgent = Bun.resolveSync("@earendil-works/pi-coding-agent", import.meta.dir);
    const agentCore = Bun.resolveSync("@earendil-works/pi-agent-core", codingAgent);
    return ((await import(agentCore)) as { Agent: never }).Agent;
  }

  it("records the terminal error from the event sequence handleRunFailure emits", async () => {
    const Agent = await loadPinnedAgent();
    const agent = new Agent({
      initialState: {
        model: { api: "openai-completions", provider: "test", id: "test-model" },
        systemPrompt: "",
        tools: [],
        messages: [],
      },
      transformContext: async () => {
        throw new Error("context transform exploded");
      },
      streamFn: () => {
        throw new Error("the model must not be reached");
      },
    });

    const seen: string[] = [];
    agent.subscribe((event) => {
      seen.push((event as { type: string }).type);
    });
    const entries: TranscriptEntryBody[] = [];
    const driver = createTranscriptDriver(agent, { onEntry: (entry) => void entries.push(entry) });

    await agent.prompt("hello");

    // The exact tail `handleRunFailure` emits on the pinned Pi.
    expect(seen.slice(-4)).toEqual(["message_start", "message_end", "turn_end", "agent_end"]);
    expect(driver.terminalError()?.message).toBe("context transform exploded");
    expect(entries.map((e) => (e.kind === "step" ? e.type : e.role))).toEqual([
      "assistant",
      "error",
    ]);
    expect(entries[0]).toMatchObject({ finish_reason: "error", parts: [] });
  });
});

describe("transcript driver — usage", () => {
  it("counts a message once, though Pi reports it at message_end, turn_end and agent_end", () => {
    const { session, driver, usages } = drive();
    const message = { role: "assistant", content: [], stopReason: "stop", usage: USAGE };
    session.emit({ type: "message_end", message });
    session.emit({ type: "turn_end", message, toolResults: [] });
    session.emit({ type: "agent_end", messages: [message] });

    expect(driver.usage()).toEqual({
      input_tokens: 10,
      output_tokens: 20,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    });
    expect(driver.cost()).toBeCloseTo(0.001, 9);
    // Reported for the request: the end of the loop has nothing to add.
    expect(usages).toHaveLength(1);
  });

  it("reports no usage for a request that reported no tokens", () => {
    const { session, usages } = drive();
    session.endMessage({ stopReason: "stop" });
    session.endMessage({ stopReason: "stop", usage: { input: 0, output: 0 } });
    expect(usages).toEqual([]);
  });

  it("reports NO cost — not 0 — for an unpriced model", () => {
    const { session, driver, usages } = drive({ unpriced: true });
    session.endMessage({ stopReason: "stop", usage: USAGE });
    expect(driver.cost()).toBeUndefined();
    expect(usages[0]!.cost).toBeUndefined();
  });

  describe("price tiers", () => {
    const COST: ModelCost = {
      input: 0.1,
      output: 0.5,
      cacheRead: 0.01,
      cacheWrite: 0.125,
      tiers: [
        { inputTokensAbove: 100_000, input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 },
      ],
    };
    // Prompts of 55k (base rate), 161k and 120k (the tier).
    const UNDER = { input: 20_000, output: 1_000, cacheRead: 30_000, cacheWrite: 5_000 };
    const OVER = { input: 10_000, output: 2_000, cacheRead: 150_000, cacheWrite: 1_000 };
    const COMPACTION = { input: 120_000, output: 900, cacheRead: 0, cacheWrite: 0 };
    // Pi stamps every message with its own `calculateCost`.
    const priced = (usage: typeof UNDER) => ({
      ...usage,
      cost: { total: piTokenCostUsd(COST, usage) },
    });

    // The summary request reaches the driver through the meter, as Pi's compaction sends it.
    async function runSession(cost?: ModelCost) {
      const requests = createModelRequestMeter();
      const summary = createAssistantMessageEventStream();
      const runtime = { streamSimple: () => summary };
      requests.install(runtime as never);
      const run = drive({ requests, ...(cost ? { cost } : {}) });
      for (const usage of [UNDER, OVER]) {
        run.session.endMessage({ stopReason: "stop", usage: priced(usage) });
      }
      runtime.streamSimple();
      summary.push({
        type: "done",
        reason: "stop",
        message: { role: "assistant", content: [], usage: priced(COMPACTION) } as never,
      });
      await requests.settled();
      run.session.emit({
        type: "compaction_end",
        reason: "threshold",
        aborted: false,
        willRetry: false,
        result: { summary: "s", firstKeptEntryId: "e", tokensBefore: 1, usage: priced(COMPACTION) },
      });
      run.session.emit({ type: "agent_end", messages: [] });
      return run;
    }

    it("carries the band of the requests priced at a tier, which prices Pi's own sum", async () => {
      const { driver, usages, messages } = await runSession(COST);

      expect(messages("assistant")[0]!.usage).not.toHaveProperty("tiers");
      expect(messages("assistant")[1]!.usage).toHaveProperty("tiers");
      const last = usages.at(-1)!;
      expect(last.usage).toEqual({
        input_tokens: 150_000,
        output_tokens: 3_900,
        cache_creation_input_tokens: 6_000,
        cache_read_input_tokens: 180_000,
        tiers: [
          {
            input_tokens_above: 100_000,
            input_tokens: 130_000,
            output_tokens: 2_900,
            cache_creation_input_tokens: 1_000,
            cache_read_input_tokens: 150_000,
          },
        ],
      });
      expect(driver.usage()).toEqual(last.usage);
      expect(last.cost).toBeCloseTo(usageCostUsd(last.usage, COST), 12);
    });

    it("carries no band without a rate card", async () => {
      const { driver } = await runSession();
      expect(driver.usage()).not.toHaveProperty("tiers");
    });
  });
});

describe("transcript driver — compaction", () => {
  const COMPACTION_USAGE = {
    input: 40_000,
    output: 900,
    cacheRead: 0,
    cacheWrite: 0,
    cost: { total: 0.12 },
  };

  // The summary requests are billed by the meter (`request-meter.test.ts`): the step shows them.
  it("records the pass as a step, its usage shown and not counted again", () => {
    const { session, driver, steps, usages } = drive();
    session.endMessage({ stopReason: "stop", usage: USAGE });
    session.emit({
      type: "compaction_end",
      reason: "threshold",
      aborted: false,
      willRetry: false,
      result: {
        summary: "what happened so far",
        firstKeptEntryId: "entry_9",
        tokensBefore: 120_000,
        estimatedTokensAfter: 20_000,
        usage: COMPACTION_USAGE,
      },
    });

    expect(steps("compaction")).toEqual([
      {
        kind: "step",
        type: "compaction",
        level: "info",
        data: {
          summary: "what happened so far",
          tokens_before: 120_000,
          tokens_after: 20_000,
          first_kept_entry_id: "entry_9",
          usage: {
            input_tokens: 40_000,
            output_tokens: 900,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
          },
          cost: 0.12,
        },
      },
    ]);
    expect(driver.usage()).toMatchObject({ input_tokens: 10, output_tokens: 20 });
    expect(driver.cost()).toBeCloseTo(0.001, 5);
    expect(usages).toHaveLength(1);
  });

  it("records nothing for a pass that produced no result", () => {
    const { session, driver, entries } = drive();
    session.emit({ type: "compaction_end", reason: "threshold", aborted: true, result: undefined });
    expect(entries).toEqual([]);
    expect(driver.cost()).toBe(0);
  });
});

describe("Pi session accounting — where compaction usage lives", () => {
  it("keeps compaction usage off the message stream", async () => {
    const { SessionManager } = await loadPiCodingAgentSdk();
    const sessionManager = SessionManager.inMemory("/tmp");
    const usage = {
      input: 10,
      output: 20,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 30,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.001 },
    };
    const messageId = sessionManager.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "hi" }],
      usage,
      timestamp: 0,
      api: "openai-completions",
      provider: "openai",
      model: "m",
      stopReason: "stop",
    } as never);
    sessionManager.appendCompaction("summary", messageId, 120_000, undefined, false, {
      ...usage,
      input: 40_000,
      cost: { ...usage.cost, total: 0.12 },
    } as never);

    const entries = sessionManager.getEntries() as Array<{
      type: string;
      usage?: { input?: number };
      message?: { usage?: { input?: number } };
    }>;
    expect(entries.map((entry) => entry.type)).toEqual(["message", "compaction"]);
    expect(entries.find((entry) => entry.type === "compaction")?.usage?.input).toBe(40_000);
    // The summarisation call produced no message of its own.
    const messageUsage = entries
      .filter((entry) => entry.type === "message")
      .map((entry) => entry.message?.usage?.input ?? 0);
    expect(messageUsage).toEqual([10]);
  });
});

describe("transcript driver — live deltas", () => {
  it("streams text, reasoning and tool-call argument deltas with their block index", () => {
    const deltas: TranscriptDelta[] = [];
    const { session, entries } = drive({ onDelta: (delta) => deltas.push(delta) });
    const update = (assistantMessageEvent: Record<string, unknown>) =>
      session.emit({
        type: "message_update",
        message: { role: "assistant" },
        assistantMessageEvent,
      });
    update({ type: "thinking_delta", contentIndex: 0, delta: "hm" });
    update({ type: "text_delta", contentIndex: 1, delta: "Hel" });
    update({ type: "text_delta", contentIndex: 1, delta: "lo" });
    update({
      type: "toolcall_delta",
      contentIndex: 2,
      delta: '{"q":',
      partial: {
        content: [{}, {}, { type: "toolCall", id: "call_1", name: "search", arguments: {} }],
      },
    });
    update({ type: "text_start", contentIndex: 3 });

    expect(deltas).toEqual([
      { type: "reasoning", index: 0, delta: "hm" },
      { type: "text", index: 1, delta: "Hel" },
      { type: "text", index: 1, delta: "lo" },
      { type: "tool_call", index: 2, delta: '{"q":', id: "call_1", name: "search" },
    ]);
    // Deltas are live only: nothing settles until message_end.
    expect(entries).toEqual([]);
  });
});

describe("transcript driver — the `output` tool", () => {
  const outputEnd = (session: FakeSession, isError: boolean, id = "o") =>
    session.emit({ type: "tool_execution_end", toolCallId: id, toolName: "output", isError });

  const turnEnd = (session: FakeSession) =>
    session.emit({ type: "turn_end", message: { role: "assistant", stopReason: "toolUse" } });

  it("stops the loop at the end of the turn whose `output` succeeded, not before", () => {
    let settled = 0;
    const { session, driver } = drive({
      outputRequired: true,
      onLoopSettled: () => {
        settled += 1;
      },
    });
    outputEnd(session, true, "o1");
    turnEnd(session);
    expect(settled).toBe(0);
    outputEnd(session, false, "o2");
    // A call made beside `output` is still running: stopping now would cut it.
    expect(driver.completed).toBe(true);
    expect(settled).toBe(0);
    session.emit({ type: "tool_execution_end", toolCallId: "b", toolName: "bash", isError: false });
    turnEnd(session);
    expect(settled).toBe(1);
  });

  it("fails the loop once `output` has refused its budget of calls", () => {
    let settled = 0;
    const { session, driver, steps } = drive({
      outputRequired: true,
      onLoopSettled: () => {
        settled += 1;
      },
    });
    for (let i = 0; i < MAX_OUTPUT_REJECTIONS; i += 1) outputEnd(session, true, `o${i}`);
    // A call of the same batch settling after the verdict changes nothing.
    outputEnd(session, false, "late");
    turnEnd(session);

    expect(settled).toBe(1);
    expect(driver.completed).toBe(false);
    expect(driver.terminalError()).toMatchObject({ code: "terminal_tool_rejected" });
    expect(steps("error")).toHaveLength(1);
    expect(steps("error")[0]!.data).toMatchObject({ code: "terminal_tool_rejected" });
  });

  it("does not count a deferred `output`, and fails the loop on a row of them alone", () => {
    const { session, driver } = drive({ outputRequired: true });
    const defer = (times: number) => {
      for (let i = 0; i < times; i += 1) {
        driver.deferOutput();
        outputEnd(session, true, `d${i}`);
      }
    };
    const almost = MAX_OUTPUT_REJECTIONS - 1;
    defer(almost);
    // Another call succeeding, a child's end told, an alert told: each starts the row again.
    session.emit({ type: "tool_execution_end", toolCallId: "l", toolName: "log", isError: false });
    defer(almost);
    void driver.emitStep("child_run_ended", "info", { message: "ended", runs: [], living: 1 });
    defer(almost);
    void driver.emitStep("child_run_alert", "warn", { message: "silent", reason: "silent" });
    defer(almost);
    // A failing call does not.
    session.emit({ type: "tool_execution_end", toolCallId: "f", toolName: "log", isError: true });
    // None of them was a refusal of what `output` delivers.
    for (let i = 0; i < almost; i += 1) outputEnd(session, true, `r${i}`);
    expect(driver.terminalError()).toBeUndefined();
    defer(1);
    expect(driver.terminalError()).toMatchObject({ code: "terminal_tool_rejected" });
  });

  it("does not count a failing tool other than `output`", () => {
    const { session, driver } = drive({ outputRequired: true });
    for (let i = 0; i < MAX_OUTPUT_REJECTIONS; i += 1) {
      session.emit({
        type: "tool_execution_end",
        toolCallId: `b${i}`,
        toolName: "bash",
        isError: true,
      });
    }
    expect(driver.terminalError()).toBeUndefined();
  });

  it("fails the loop on its verdict, whatever call is handed over after it", () => {
    const { session, driver } = drive({
      outputRequired: true,
      toolCallStamp: () => ({ client: true }),
    });
    session.endMessage({ content: [{ type: "toolCall", id: "c", name: "ask", arguments: {} }] });
    for (let i = 0; i < MAX_OUTPUT_REJECTIONS; i += 1) outputEnd(session, true, `o${i}`);
    session.emit({ type: "tool_execution_end", toolCallId: "c", toolName: "ask", isError: false });
    expect(driver.terminalError()).toMatchObject({ code: "terminal_tool_rejected" });
  });

  it("hands over no call whose id an earlier message gave to the application's tool", () => {
    const { session, driver, messages } = drive({
      toolCallStamp: (name) => (name === "ask" ? { client: true } : undefined),
    });
    const call = (name: string, isError: boolean) => {
      session.endMessage({ content: [{ type: "toolCall", id: "call_0", name, arguments: {} }] });
      session.emit({ type: "tool_execution_end", toolCallId: "call_0", toolName: name, isError });
    };
    call("ask", true);
    call("bash", false);
    expect(driver.handedOver).toBe(false);
    expect(messages("tool")).toHaveLength(2);
    call("ask", false);
    expect(driver.handedOver).toBe(true);
    expect(messages("tool")).toHaveLength(2);
  });

  it("reads the loop's own abort after `output` as a requested stop, recording no message", () => {
    const { session, driver, steps, messages } = drive({ outputRequired: true });
    outputEnd(session, false);
    session.endMessage({ stopReason: "aborted", errorMessage: "Request was aborted" });

    expect(driver.terminalError()).toBeUndefined();
    expect(driver.lastUpstreamError()).toBeUndefined();
    expect(steps("error")).toEqual([]);
    expect(messages("assistant")).toEqual([]);
  });

  it("keeps a failure latched before `output` as the upstream cause", () => {
    const { session, driver } = drive({ outputRequired: true });
    session.endMessage({ stopReason: "error", errorMessage: "upstream 503" });
    outputEnd(session, false);
    session.endMessage({ stopReason: "aborted" });
    expect(driver.lastUpstreamError()?.message).toBe("upstream 503");
  });

  it("still fails a genuine error turn after `output`", () => {
    const { session, driver } = drive({ outputRequired: true });
    outputEnd(session, false);
    session.endMessage({ stopReason: "error", errorMessage: "500 internal" });
    expect(driver.terminalError()?.message).toBe("500 internal");
  });
});

describe("transcript driver — host entries and delivery", () => {
  it("bounds a host step's data like any entry", async () => {
    const { driver, steps } = drive();
    await driver.emitStep("warning", "warn", { message: "m", detail: "d".repeat(600_000) });
    expect(String(steps("warning")[0]!.data.detail)).toContain("…(truncated,");
  });

  it("drops a rejected write and settles once every write has", async () => {
    const session = createFakeSession();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const written: string[] = [];
    const driver = createTranscriptDriver(session, {
      onEntry: async (entry) => {
        if (entry.kind === "step") throw new Error("sink down");
        await gate;
        written.push(entry.role);
      },
    });
    session.endMessage({ stopReason: "stop" });
    await expect(driver.emitStep("log", "info", { message: "x" })).resolves.toBeUndefined();

    let settled = false;
    const settling = driver.settle().then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    release();
    await settling;
    expect(written).toEqual(["assistant"]);
  });
});

describe("driveRunTranscript", () => {
  it("sends each entry as appstrate.transcript.entry and the usage as appstrate.metric", async () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    const driver = driveRunTranscript(session, sink, RUN_ID, { cost: null });
    session.endMessage({
      stopReason: "stop",
      usage: USAGE,
      content: [{ type: "text", text: "hi" }],
    });
    session.emit({ type: "agent_end", messages: [] });
    await driver.settle();

    expect(sink.events.map((e) => e.type)).toEqual([
      "appstrate.transcript.entry",
      "appstrate.metric",
    ]);
    expect(sink.events.every((e) => e.runId === RUN_ID && typeof e.timestamp === "number")).toBe(
      true,
    );
    expect(entriesOf(sink.events)).toHaveLength(1);
    expect(sink.events[1]).toMatchObject({ usage: { input_tokens: 10, output_tokens: 20 } });
  });

  it("keeps Pi's in-memory entry id off a run's compaction step", async () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    const driver = driveRunTranscript(session, sink, RUN_ID, { cost: null });
    session.emit({
      type: "compaction_end",
      reason: "threshold",
      aborted: false,
      willRetry: false,
      result: { summary: "s", firstKeptEntryId: "entry_9", tokensBefore: 10 },
    });
    await driver.settle();

    const [step] = entriesOf(sink.events);
    expect(step).toMatchObject({ kind: "step", type: "compaction", data: { summary: "s" } });
    expect((step as { data: Record<string, unknown> }).data).not.toHaveProperty(
      "first_kept_entry_id",
    );
  });

  it("reads the stop signal as the requested stop", () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    const controller = new AbortController();
    const driver = driveRunTranscript(session, sink, RUN_ID, { stopSignal: controller.signal });
    controller.abort();
    session.endMessage({ stopReason: "aborted", errorMessage: "Request was aborted" });
    expect(driver.terminalError()).toBeUndefined();
  });
});
