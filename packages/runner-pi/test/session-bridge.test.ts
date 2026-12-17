// SPDX-License-Identifier: Apache-2.0

/**
 * Unit tests for the Pi SDK → RunEvent bridge.
 *
 * The bridge is pure (no async, no side effects beyond `sink.emit`) so
 * we feed it hand-rolled Pi SDK events and assert on the captured
 * RunEvents. Every event type documented in the module docstring must
 * have at least one test here — if a new mapping is added to the
 * bridge, add its test here too.
 */

import { describe, it, expect } from "bun:test";
import {
  derivePiCompactionSettings,
  installSessionBridge,
  MAX_OUTPUT_REJECTIONS,
  truncateToolResult,
  type BridgeableSession,
  type InternalSink,
} from "../src/pi-runner.ts";
import { piTokenCostUsd, usageCostUsd } from "../src/pi-model.ts";
import { DEFAULT_CONTEXT_WINDOW } from "@appstrate/core/token-budget";
import { loadPiCodingAgentSdk } from "../src/pi-sdk.ts";
import { createFakeSession, createInternalCapture } from "./helpers.ts";
import type { RunEvent } from "@appstrate/afps-runtime/types";
import type { ModelCost } from "@appstrate/core/module";
import type { TokenUsage } from "@appstrate/core/token-usage";
import { ASSISTANT_MESSAGE_PROGRESS_EVENT } from "@appstrate/afps-runtime/runner";

const RUN_ID = "run_bridge_test";

describe("installSessionBridge — message_update / text_delta", () => {
  it("does NOT forward text_delta streaming chunks (message_end carries the full text)", () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    installSessionBridge(session, sink, RUN_ID);

    // Burst of deltas — historically these each turned into an
    // `appstrate.progress`. We stopped forwarding them to avoid
    // 1000× signed POSTs / run_logs inserts per long assistant reply;
    // the `message_end` mapping still surfaces the assembled text.
    session.emit({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: "Hello " },
    });
    session.emit({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: "world" },
    });
    session.emit({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta" }, // delta: undefined
    });

    expect(sink.events).toHaveLength(0);
  });
});

/**
 * The premise the `compaction_end` case rests on, pinned against the real SDK:
 * Pi records a compaction's LLM usage on a session entry of its OWN type, and
 * emits no assistant message for it. Both halves matter — the first is why a
 * message-only accumulator misses the spend, the second is why adding it back
 * cannot double-count. If a future Pi folds compaction into the message
 * stream, this test fails and the special case must be deleted rather than
 * left to bill twice.
 */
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

    const compaction = entries.find((entry) => entry.type === "compaction");
    expect(compaction?.usage?.input).toBe(40_000);

    // The summarisation call produced no message of its own — the only
    // message present is the assistant turn appended above.
    const messageUsage = entries
      .filter((entry) => entry.type === "message")
      .map((entry) => entry.message?.usage?.input ?? 0);
    expect(messageUsage).toEqual([10]);
  });
});

describe("installSessionBridge — compaction_end", () => {
  const COMPACTION_USAGE = {
    input: 40_000,
    output: 900,
    cacheRead: 0,
    cacheWrite: 0,
    cost: { total: 0.12 },
  };

  it("accounts the summarisation call the message stream never reports", () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    const bridge = installSessionBridge(session, sink, RUN_ID);

    session.pushMessage({
      role: "assistant",
      usage: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, cost: { total: 0.001 } },
      content: [{ type: "text", text: "a" }],
    });
    session.emit({ type: "message_end" });

    session.emit({
      type: "compaction_end",
      reason: "threshold",
      aborted: false,
      result: {
        usage: COMPACTION_USAGE,
        tokensBefore: 120_000,
        estimatedTokensAfter: 20_000,
      },
    });

    expect(bridge.getUsage()).toMatchObject({
      input_tokens: 40_010,
      output_tokens: 920,
    });
    expect(bridge.getCost()).toBeCloseTo(0.121, 5);
  });

  it("emits the cost step and the breadcrumb that explains it", () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    installSessionBridge(session, sink, RUN_ID);

    session.emit({
      type: "compaction_end",
      reason: "threshold",
      aborted: false,
      result: {
        usage: COMPACTION_USAGE,
        tokensBefore: 120_000,
        estimatedTokensAfter: 20_000,
      },
    });

    const breadcrumb = sink.events.find((e) => e.type === "appstrate.progress") as unknown as {
      message: string;
      data: Record<string, unknown>;
    };
    expect(breadcrumb.data).toMatchObject({
      event: "compaction",
      reason: "threshold",
      tokensBefore: 120_000,
      estimatedTokensAfter: 20_000,
      inputTokens: 40_000,
      outputTokens: 900,
    });
    expect(breadcrumb.message).toContain("120000 → 20000");

    // Cause before consequence: an operator reading `run_logs` top-down must
    // meet the explanation before the cost step it explains.
    const order = sink.events.map((e) => e.type);
    expect(order).toEqual(["appstrate.progress", "appstrate.metric"]);

    const metric = sink.events.find((e) => e.type === "appstrate.metric") as unknown as {
      usage: { input_tokens: number };
      cost: number;
    };
    expect(metric.usage.input_tokens).toBe(40_000);
    expect(metric.cost).toBeCloseTo(0.12, 5);
  });

  it("bills nothing for a pass that produced no usage (aborted or failed)", () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    const bridge = installSessionBridge(session, sink, RUN_ID);

    session.emit({ type: "compaction_end", reason: "threshold", aborted: true, result: undefined });
    session.emit({ type: "compaction_end", reason: "threshold", result: { tokensBefore: 10 } });

    expect(bridge.getCost()).toBe(0);
    expect(bridge.getUsage()).toMatchObject({ input_tokens: 0, output_tokens: 0 });
    expect(sink.events).toHaveLength(0);
  });

  it("does not count a compaction as an assistant turn", () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    installSessionBridge(session, sink, RUN_ID);

    session.emit({
      type: "compaction_end",
      result: { usage: COMPACTION_USAGE, tokensBefore: 1, estimatedTokensAfter: 0 },
    });

    // The turn breadcrumb is the per-assistant-turn context gauge; a
    // compaction has no turn index to claim.
    const turns = sink.events.filter(
      (e) => (e as unknown as { data?: { event?: string } }).data?.event === "turn",
    );
    expect(turns).toHaveLength(0);
  });
});

describe("installSessionBridge — message_end", () => {
  it("emits appstrate.progress with full assistant text", () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    installSessionBridge(session, sink, RUN_ID);

    session.pushMessage({
      role: "assistant",
      content: [
        { type: "text", text: "Line one" },
        { type: "text", text: "Line two" },
      ],
    });
    session.emit({ type: "message_end" });

    const textEvent = sink.events.find((e) => e.type === "appstrate.progress");
    expect(textEvent).toBeDefined();
    expect((textEvent as unknown as { message: string }).message).toBe("Line one\nLine two");
    expect((textEvent as unknown as { data: { event: string } }).data.event).toBe(
      ASSISTANT_MESSAGE_PROGRESS_EVENT,
    );
  });

  it("emits appstrate.error when stopReason is error", () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    installSessionBridge(session, sink, RUN_ID);

    session.pushMessage({
      role: "assistant",
      stopReason: "error",
      errorMessage: "LLM timeout",
      content: [],
    });
    session.emit({ type: "message_end" });

    const errorEvent = sink.events.find((e) => e.type === "appstrate.error");
    expect(errorEvent).toBeDefined();
    expect((errorEvent as unknown as { message: string }).message).toBe("LLM timeout");
  });

  it("emits appstrate.error when stopReason is aborted (mirrors getTerminalError)", () => {
    // A provider-side abort is a terminal failure `getTerminalError()`
    // stamps as failed — the live trail must log it too so the failure is
    // not visible only on `runs.error`.
    const sink = createInternalCapture();
    const session = createFakeSession();
    installSessionBridge(session, sink, RUN_ID);

    session.pushMessage({
      role: "assistant",
      stopReason: "aborted",
      errorMessage: "Request was aborted",
      content: [],
    });
    session.emit({ type: "message_end" });

    const errorEvent = sink.events.find((e) => e.type === "appstrate.error");
    expect(errorEvent).toBeDefined();
    expect((errorEvent as unknown as { message: string }).message).toBe("Request was aborted");
  });

  it("emits appstrate.error with a fallback message when an error turn has no errorMessage", () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    installSessionBridge(session, sink, RUN_ID);

    session.pushMessage({ role: "assistant", stopReason: "error", content: [] });
    session.emit({ type: "message_end" });

    const errorEvent = sink.events.find((e) => e.type === "appstrate.error");
    expect(errorEvent).toBeDefined();
    expect((errorEvent as unknown as { message: string }).message).toMatch(/ended in an error/);
  });

  it("ignores message_end when no assistant message was pushed", () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    installSessionBridge(session, sink, RUN_ID);

    session.emit({ type: "message_end" });
    expect(sink.events).toHaveLength(0);
  });

  it("ignores message_end when last message is not from assistant", () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    installSessionBridge(session, sink, RUN_ID);

    session.pushMessage({ role: "user", content: [{ type: "text", text: "hi" }] });
    session.emit({ type: "message_end" });

    expect(sink.events).toHaveLength(0);
  });

  it("skips non-text content parts when assembling progress text", () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    installSessionBridge(session, sink, RUN_ID);

    session.pushMessage({
      role: "assistant",
      content: [{ type: "text", text: "visible" }, { type: "image" }, { type: "tool_use" }],
    });
    session.emit({ type: "message_end" });

    const textEvent = sink.events.find((e) => e.type === "appstrate.progress");
    expect(textEvent).toBeDefined();
    expect((textEvent as unknown as { message: string }).message).toBe("visible");
  });

  it("skips progress emit when assembled text is empty", () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    installSessionBridge(session, sink, RUN_ID);

    session.pushMessage({
      role: "assistant",
      content: [{ type: "text", text: "" }],
    });
    session.emit({ type: "message_end" });

    expect(sink.events).toHaveLength(0);
  });
});

describe("installSessionBridge — tool_execution_start", () => {
  it("emits appstrate.progress with tool + args data", () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    installSessionBridge(session, sink, RUN_ID);

    session.emit({
      type: "tool_execution_start",
      toolName: "read_file",
      args: { path: "/tmp/x" },
    });

    expect(sink.events).toHaveLength(1);
    const ev = sink.events[0] as unknown as {
      type: string;
      message: string;
      data: { tool: string; args: unknown };
    };
    expect(ev.type).toBe("appstrate.progress");
    expect(ev.message).toBe("Tool: read_file");
    expect(ev.data).toEqual({ tool: "read_file", args: { path: "/tmp/x" } });
  });

  it("falls back to 'unknown' when toolName is missing", () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    installSessionBridge(session, sink, RUN_ID);

    session.emit({ type: "tool_execution_start" });

    expect((sink.events[0] as unknown as { message: string }).message).toBe("Tool: unknown");
  });

  it("forwards toolCallId on tool_execution_start when provided", () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    installSessionBridge(session, sink, RUN_ID);

    session.emit({
      type: "tool_execution_start",
      toolName: "bash",
      toolCallId: "call_xyz789",
      args: { command: "ls" },
    });

    const ev = sink.events[0] as unknown as { data: { toolCallId?: string } };
    expect(ev.data.toolCallId).toBe("call_xyz789");
  });

  it("cuts oversized arguments by the tool-result rule, under the same cap", () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    installSessionBridge(session, sink, RUN_ID, { toolResultByteLimit: 4096 });

    const args = { path: "big.txt", content: "a".repeat(40 * 1024) };
    session.emit({ type: "tool_execution_start", toolName: "write", toolCallId: "c1", args });

    const ev = sink.events[0] as unknown as { data: { args: unknown; toolCallId?: string } };
    expect(ev.data.args).toEqual(truncateToolResult(args, 4096));
    expect(ev.data.args).toMatchObject({ __truncated: true, reason: "size", limit: 4096 });
    expect(ev.data.toolCallId).toBe("c1");
  });

  it("passes small arguments through untouched", () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    installSessionBridge(session, sink, RUN_ID);
    const args = { path: "/tmp/x" };
    session.emit({ type: "tool_execution_start", toolName: "read", args });
    expect((sink.events[0] as unknown as { data: { args: unknown } }).data.args).toBe(args);
  });
});

describe("installSessionBridge — integration identity", () => {
  const gh = { id: "@acme/github", tool: "list.issues", title: "List issues" };
  const toolIntegration = (name: string) =>
    name === "acme_github__list_issues_1a2b3c4d" ? gh : undefined;

  it("stamps the integration tool on the start and the end event of its call", () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    installSessionBridge(session, sink, RUN_ID, { toolIntegration });

    session.emit({
      type: "tool_execution_start",
      toolName: "acme_github__list_issues_1a2b3c4d",
      toolCallId: "call_1",
      args: {},
    });
    session.emit({
      type: "tool_execution_end",
      toolName: "acme_github__list_issues_1a2b3c4d",
      toolCallId: "call_1",
      result: "[]",
      isError: false,
    });

    const data = sink.events.map((e) => (e as unknown as { data: Record<string, unknown> }).data);
    expect(data[0]).toEqual({
      tool: "acme_github__list_issues_1a2b3c4d",
      args: {},
      toolCallId: "call_1",
      integration: gh,
    });
    expect(data[1]).toMatchObject({ toolCallId: "call_1", isError: false, integration: gh });
  });

  it("stamps nothing on a tool no integration serves", () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    installSessionBridge(session, sink, RUN_ID, { toolIntegration });

    session.emit({ type: "tool_execution_start", toolName: "output", toolCallId: "c", args: {} });
    session.emit({
      type: "tool_execution_end",
      toolName: "output",
      toolCallId: "c",
      isError: false,
    });

    for (const event of sink.events) {
      expect((event as unknown as { data: object }).data).not.toHaveProperty("integration");
    }
  });
});

describe("installSessionBridge — tool_execution_end", () => {
  it("emits appstrate.progress with tool + result data on success", () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    installSessionBridge(session, sink, RUN_ID);

    session.emit({
      type: "tool_execution_end",
      toolName: "read_file",
      result: "file contents here",
      isError: false,
    });

    expect(sink.events).toHaveLength(1);
    const ev = sink.events[0] as unknown as {
      type: string;
      message: string;
      data: { tool: string; result: unknown; isError: boolean };
    };
    expect(ev.type).toBe("appstrate.progress");
    expect(ev.message).toBe("Tool result: read_file");
    expect(ev.data).toEqual({
      tool: "read_file",
      result: "file contents here",
      isError: false,
    });
  });

  it("emits with isError=true and 'Tool error:' prefix on error", () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    installSessionBridge(session, sink, RUN_ID);

    session.emit({
      type: "tool_execution_end",
      toolName: "bash",
      result: "command not found",
      isError: true,
    });

    const ev = sink.events[0] as unknown as {
      message: string;
      data: { isError: boolean };
    };
    expect(ev.message).toBe("Tool error: bash");
    expect(ev.data.isError).toBe(true);
  });

  it("falls back to 'unknown' when toolName is missing", () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    installSessionBridge(session, sink, RUN_ID);

    session.emit({ type: "tool_execution_end", result: "x" });

    expect((sink.events[0] as unknown as { message: string }).message).toBe("Tool result: unknown");
  });

  it("normalises missing isError to false", () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    installSessionBridge(session, sink, RUN_ID);

    session.emit({ type: "tool_execution_end", toolName: "t", result: 1 });

    const ev = sink.events[0] as unknown as { data: { isError: boolean } };
    expect(ev.data.isError).toBe(false);
  });

  it("truncates oversized string results before emit", () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    installSessionBridge(session, sink, RUN_ID);

    const big = "x".repeat(5000);
    session.emit({
      type: "tool_execution_end",
      toolName: "bash",
      result: big,
      isError: false,
    });

    const ev = sink.events[0] as unknown as { data: { result: string } };
    expect(typeof ev.data.result).toBe("string");
    expect(ev.data.result.length).toBeLessThan(big.length);
    expect(ev.data.result).toContain("(truncated, 5000 bytes)");
  });

  it("truncates oversized object results into a structured marker", () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    installSessionBridge(session, sink, RUN_ID);

    // 4 KB JSON payload — well above the 2 KB ceiling.
    const huge = { lines: Array.from({ length: 200 }, (_, i) => `line ${i} `.repeat(2)) };
    session.emit({
      type: "tool_execution_end",
      toolName: "read_file",
      result: huge,
      isError: false,
    });

    const ev = sink.events[0] as unknown as {
      data: {
        result: { __truncated: true; reason: string; bytes: number; preview: string };
      };
    };
    expect(ev.data.result).toMatchObject({
      __truncated: true,
      reason: "size",
    });
    expect(ev.data.result.bytes).toBeGreaterThan(2048);
    expect(typeof ev.data.result.preview).toBe("string");
  });

  it("passes small object results through untouched", () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    installSessionBridge(session, sink, RUN_ID);

    const small = { ok: true, count: 42 };
    session.emit({
      type: "tool_execution_end",
      toolName: "noop",
      result: small,
      isError: false,
    });

    const ev = sink.events[0] as unknown as { data: { result: typeof small } };
    expect(ev.data.result).toEqual(small);
  });

  it("forwards toolCallId on tool_execution_end when provided", () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    installSessionBridge(session, sink, RUN_ID);

    session.emit({
      type: "tool_execution_end",
      toolName: "bash",
      toolCallId: "call_abc123",
      result: "ok",
      isError: false,
    });

    const ev = sink.events[0] as unknown as { data: { toolCallId?: string } };
    expect(ev.data.toolCallId).toBe("call_abc123");
  });

  it("omits toolCallId from data when absent on the SDK event", () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    installSessionBridge(session, sink, RUN_ID);

    session.emit({
      type: "tool_execution_end",
      toolName: "bash",
      result: "ok",
      isError: false,
    });

    const ev = sink.events[0] as unknown as { data: Record<string, unknown> };
    expect("toolCallId" in ev.data).toBe(false);
  });

  it("preserves null and undefined results without truncation", () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    installSessionBridge(session, sink, RUN_ID);

    session.emit({ type: "tool_execution_end", toolName: "a", result: null });
    session.emit({ type: "tool_execution_end", toolName: "b", result: undefined });

    expect((sink.events[0] as unknown as { data: { result: unknown } }).data.result).toBe(null);
    expect((sink.events[1] as unknown as { data: { result: unknown } }).data.result).toBe(
      undefined,
    );
  });

  it("handles non-serialisable (circular) results with a structured marker", () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    installSessionBridge(session, sink, RUN_ID);

    const circ: Record<string, unknown> = {};
    circ.self = circ;
    session.emit({
      type: "tool_execution_end",
      toolName: "loopy",
      result: circ,
      isError: false,
    });

    const ev = sink.events[0] as unknown as { data: { result: unknown } };
    expect(ev.data.result).toEqual({ __truncated: true, reason: "non_serialisable" });
  });
});

describe("truncateToolResult", () => {
  it("returns null/undefined verbatim", () => {
    expect(truncateToolResult(null)).toBe(null);
    expect(truncateToolResult(undefined)).toBe(undefined);
  });

  it("returns primitives verbatim regardless of size", () => {
    expect(truncateToolResult(42)).toBe(42);
    expect(truncateToolResult(true)).toBe(true);
    expect(truncateToolResult(false)).toBe(false);
  });

  it("returns short strings unchanged", () => {
    expect(truncateToolResult("hello")).toBe("hello");
  });

  it("truncates strings exceeding the byte limit with a marker", () => {
    const out = truncateToolResult("a".repeat(3000)) as string;
    expect(out.length).toBeLessThan(3000);
    expect(out).toContain("(truncated, 3000 bytes)");
  });

  it("respects a custom byte limit", () => {
    const out = truncateToolResult("hello world", 5) as string;
    expect(out).toContain("(truncated, ");
    // Boundary safety: content before the marker must be ≤ limit bytes.
    const head = out.split("…")[0];
    expect(Buffer.byteLength(head!, "utf8")).toBeLessThanOrEqual(5);
  });

  it("never produces invalid UTF-8 when truncating multibyte strings", () => {
    // 3-byte UTF-8 chars repeated past the limit — the truncator must
    // step back to a code-point boundary.
    const s = "日".repeat(2000);
    const out = truncateToolResult(s, 100) as string;
    expect(() => new TextEncoder().encode(out)).not.toThrow();
    // Round-trip via Buffer to check no replacement chars.
    const head = out.split("…")[0]!;
    expect(head.length).toBeGreaterThan(0);
    // Each character must be the original 3-byte ideograph.
    for (const ch of head) expect(ch).toBe("日");
  });

  it("returns small objects unchanged", () => {
    const obj = { a: 1, b: "two" };
    expect(truncateToolResult(obj)).toBe(obj);
  });

  it("returns a structured marker for oversized objects", () => {
    const big = { data: "x".repeat(3000) };
    const out = truncateToolResult(big) as Record<string, unknown>;
    expect(out.__truncated).toBe(true);
    expect(out.reason).toBe("size");
    expect(typeof out.bytes).toBe("number");
    expect((out.bytes as number) > 2048).toBe(true);
    expect(out.limit).toBe(2048);
    expect(typeof out.preview).toBe("string");
  });

  it("returns a structured marker for non-serialisable inputs", () => {
    const circ: Record<string, unknown> = {};
    circ.self = circ;
    expect(truncateToolResult(circ)).toEqual({
      __truncated: true,
      reason: "non_serialisable",
    });
  });

  it("reads no process env: the cap is the caller's argument", () => {
    const original = process.env.TOOL_RESULT_BYTE_LIMIT;
    process.env.TOOL_RESULT_BYTE_LIMIT = "8192";
    try {
      const out = truncateToolResult({ data: "x".repeat(3000) }) as Record<string, unknown>;
      expect(out.limit).toBe(2048);
      const s = "a".repeat(3000);
      expect(truncateToolResult(s, 8192)).toBe(s);
    } finally {
      if (original === undefined) delete process.env.TOOL_RESULT_BYTE_LIMIT;
      else process.env.TOOL_RESULT_BYTE_LIMIT = original;
    }
  });

  it("the bridge truncates against its toolResultByteLimit option", () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    installSessionBridge(session, sink, RUN_ID, { toolResultByteLimit: 8192 });
    session.emit({
      type: "tool_execution_end",
      toolName: "read_file",
      result: { data: "x".repeat(10000) },
      isError: false,
    });
    const ev = sink.events[0] as unknown as { data: { result: Record<string, unknown> } };
    expect(ev.data.result.limit).toBe(8192);
  });
});

describe("installSessionBridge — agent_end + usage accumulation", () => {
  it("emits appstrate.metric with zero totals when no messages have usage", () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    installSessionBridge(session, sink, RUN_ID);

    session.emit({ type: "agent_end" });

    const metric = sink.events.find((e) => e.type === "appstrate.metric");
    expect(metric).toBeDefined();
    expect((metric as unknown as { usage: { input_tokens: number } }).usage.input_tokens).toBe(0);
    expect((metric as unknown as { cost: number }).cost).toBe(0);
  });

  it("accumulates usage across multiple assistant messages", () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    installSessionBridge(session, sink, RUN_ID);

    // First turn
    session.pushMessage({
      role: "assistant",
      usage: { input: 10, output: 20, cacheRead: 1, cacheWrite: 2, cost: { total: 0.001 } },
      content: [{ type: "text", text: "a" }],
    });
    session.emit({ type: "message_end" });

    // Second turn
    session.pushMessage({
      role: "assistant",
      usage: { input: 5, output: 15, cacheRead: 0, cacheWrite: 3, cost: { total: 0.002 } },
      content: [{ type: "text", text: "b" }],
    });
    session.emit({ type: "message_end" });

    session.emit({ type: "agent_end" });

    // Each `message_end` with usage now emits a streaming
    // `appstrate.metric` snapshot (cumulative running total) plus
    // the final emit at `agent_end` — three total. The
    // platform-side upsert with monotonic-max semantics means the
    // last (largest) value wins.
    const metricEvents = sink.events.filter((e) => e.type === "appstrate.metric") as unknown as {
      usage: {
        input_tokens: number;
        output_tokens: number;
        cache_creation_input_tokens: number;
        cache_read_input_tokens: number;
      };
      cost: number;
    }[];
    expect(metricEvents).toHaveLength(3);

    // First message_end snapshot — running totals after turn 1.
    expect(metricEvents[0]!.usage.input_tokens).toBe(10);
    expect(metricEvents[0]!.cost).toBeCloseTo(0.001, 5);

    // Second message_end snapshot — running totals after turn 2.
    expect(metricEvents[1]!.usage.input_tokens).toBe(15);
    expect(metricEvents[1]!.usage.output_tokens).toBe(35);
    expect(metricEvents[1]!.cost).toBeCloseTo(0.003, 5);

    // agent_end final snapshot — same totals as the last message_end
    // (no further usage was added between them).
    const final = metricEvents[2]!;
    expect(final.usage.input_tokens).toBe(15);
    expect(final.usage.output_tokens).toBe(35);
    expect(final.usage.cache_creation_input_tokens).toBe(5);
    expect(final.usage.cache_read_input_tokens).toBe(1);
    expect(final.cost).toBeCloseTo(0.003, 5);
  });

  it("emits a streaming metric snapshot on each message_end with usage", () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    installSessionBridge(session, sink, RUN_ID);

    // Turn 1
    session.pushMessage({
      role: "assistant",
      usage: { input: 100, output: 50, cost: { total: 0.005 } },
      content: [{ type: "text", text: "first" }],
    });
    session.emit({ type: "message_end" });

    // No further turns yet — the streaming snapshot from message_end
    // must already exist and reflect turn-1 totals.
    const streamed = sink.events.filter((e) => e.type === "appstrate.metric");
    expect(streamed).toHaveLength(1);
    expect((streamed[0] as unknown as { cost: number }).cost).toBeCloseTo(0.005, 5);
  });

  it("does not emit a metric on a message_end with no usage payload", () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    installSessionBridge(session, sink, RUN_ID);

    // No-op turn — assistant message without `usage` (e.g. tool-only).
    session.pushMessage({
      role: "assistant",
      content: [{ type: "text", text: "tool turn" }],
    });
    session.emit({ type: "message_end" });

    // No streaming snapshot — would just be a duplicate of the prior
    // state and waste a NOTIFY.
    const streamed = sink.events.filter((e) => e.type === "appstrate.metric");
    expect(streamed).toHaveLength(0);
  });

  it("tolerates missing usage.cost on individual messages", () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    installSessionBridge(session, sink, RUN_ID);

    session.pushMessage({
      role: "assistant",
      usage: { input: 1, output: 2 }, // no cost object
      content: [{ type: "text", text: "x" }],
    });
    session.emit({ type: "message_end" });
    session.emit({ type: "agent_end" });

    const metric = sink.events.find((e) => e.type === "appstrate.metric") as unknown as {
      cost: number;
    };
    expect(metric.cost).toBe(0);
  });
});

describe("installSessionBridge — non-mapped events", () => {
  it("ignores events of unknown type silently", () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    installSessionBridge(session, sink, RUN_ID);

    session.emit({ type: "turn_start" });
    session.emit({ type: "turn_end" });
    session.emit({ type: "some_future_event", payload: {} });

    expect(sink.events).toHaveLength(0);
  });
});

describe("installSessionBridge — wire envelope guarantees", () => {
  it("every emitted event carries the runId", () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    installSessionBridge(session, sink, RUN_ID);

    session.emit({ type: "tool_execution_start", toolName: "t" });
    session.emit({ type: "agent_end" });

    expect(sink.events.length).toBeGreaterThan(0);
    for (const ev of sink.events) {
      expect(ev.runId).toBe(RUN_ID);
    }
  });

  it("every emitted event carries a numeric timestamp", () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    installSessionBridge(session, sink, RUN_ID);

    session.emit({ type: "tool_execution_start", toolName: "t" });
    session.emit({ type: "agent_end" });

    expect(sink.events.length).toBeGreaterThan(0);
    for (const ev of sink.events) {
      expect(typeof ev.timestamp).toBe("number");
      expect(ev.timestamp).toBeGreaterThan(0);
    }
  });
});

describe("installSessionBridge — getCost()", () => {
  // The bridge's cost accumulator is the authoritative cost source
  // threaded into RunResult.cost at finalize. The platform synthesises
  // a runner-source `llm_usage` ledger row from this value when the
  // metric event POST never landed, so cost accounting is independent
  // of the side-channel's timing.
  it("returns 0 before any messages have arrived", () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    const bridge = installSessionBridge(session, sink, RUN_ID);

    expect(bridge.getCost()).toBe(0);
  });

  it("accumulates cost across each message_end", () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    const bridge = installSessionBridge(session, sink, RUN_ID);

    session.pushMessage({
      role: "assistant",
      usage: { input: 10, output: 20, cost: { total: 0.001 } },
      content: [{ type: "text", text: "a" }],
    });
    session.emit({ type: "message_end" });
    expect(bridge.getCost()).toBeCloseTo(0.001, 5);

    session.pushMessage({
      role: "assistant",
      usage: { input: 5, output: 15, cost: { total: 0.002 } },
      content: [{ type: "text", text: "b" }],
    });
    session.emit({ type: "message_end" });
    expect(bridge.getCost()).toBeCloseTo(0.003, 5);
  });

  it("matches the cost carried on the appstrate.metric event", () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    const bridge = installSessionBridge(session, sink, RUN_ID);

    session.pushMessage({
      role: "assistant",
      usage: { input: 100, output: 200, cost: { total: 0.005 } },
      content: [{ type: "text", text: "x" }],
    });
    session.emit({ type: "message_end" });
    session.emit({ type: "agent_end" });

    const metric = sink.events.find((e) => e.type === "appstrate.metric") as unknown as {
      cost: number;
    };
    const cost = bridge.getCost();
    // A priced session always reports a number — `getCost()` only widens to
    // `undefined` for an `unpriced` one (covered below).
    expect(typeof cost).toBe("number");
    expect(metric.cost).toBeCloseTo(cost ?? Number.NaN, 5);
  });

  it("reports NO cost — not 0 — when the session is unpriced", () => {
    // No rates reached the container (unpriced model, or an aliased one whose
    // published rate card is withheld because it names the vendor). The Pi SDK
    // still computes a cost against the placeholder zero rates it was handed;
    // reporting that as `$0` would be indistinguishable from a genuinely free
    // model AND, on an aliased run, would sit next to the platform's own
    // server-computed figure and trip its divergence warning every time.
    const sink = createInternalCapture();
    const session = createFakeSession();
    const bridge = installSessionBridge(session, sink, RUN_ID, { unpriced: true });

    session.pushMessage({
      role: "assistant",
      usage: { input: 100, output: 200, cost: { total: 0 } },
      content: [{ type: "text", text: "x" }],
    });
    session.emit({ type: "message_end" });
    session.emit({ type: "agent_end" });

    expect(bridge.getCost()).toBeUndefined();
    const metrics = sink.events.filter((e) => e.type === "appstrate.metric");
    expect(metrics.length).toBeGreaterThan(0);
    // Absent, not zero: `buildMetric` omits the key entirely, and the platform
    // reads a null reported cost as "nothing to compare".
    for (const metric of metrics) expect(metric).not.toHaveProperty("cost");
    // Token counts are OBSERVED, not derived from rates — they must survive.
    expect(bridge.getUsage().input_tokens).toBe(100);
    expect(bridge.getUsage().output_tokens).toBe(200);
  });
});

describe("installSessionBridge — getUsage()", () => {
  // The bridge's accumulator is the authoritative usage source threaded
  // into RunResult.usage at finalize. The platform reads it directly
  // from the finalize body, removing the dependency on the metric event
  // POST having been ingested first.
  it("returns zeroed usage before any messages have arrived", () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    const bridge = installSessionBridge(session, sink, RUN_ID);

    expect(bridge.getUsage()).toEqual({
      input_tokens: 0,
      output_tokens: 0,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    });
  });

  it("reflects accumulated usage after each message_end", () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    const bridge = installSessionBridge(session, sink, RUN_ID);

    session.pushMessage({
      role: "assistant",
      usage: { input: 10, output: 20, cacheRead: 1, cacheWrite: 2 },
      content: [{ type: "text", text: "a" }],
    });
    session.emit({ type: "message_end" });

    expect(bridge.getUsage()).toEqual({
      input_tokens: 10,
      output_tokens: 20,
      cache_creation_input_tokens: 2,
      cache_read_input_tokens: 1,
    });

    session.pushMessage({
      role: "assistant",
      usage: { input: 5, output: 15, cacheRead: 3, cacheWrite: 4 },
      content: [{ type: "text", text: "b" }],
    });
    session.emit({ type: "message_end" });

    expect(bridge.getUsage()).toEqual({
      input_tokens: 15,
      output_tokens: 35,
      cache_creation_input_tokens: 6,
      cache_read_input_tokens: 4,
    });
  });

  it("matches the usage carried on the appstrate.metric event", () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    const bridge = installSessionBridge(session, sink, RUN_ID);

    session.pushMessage({
      role: "assistant",
      usage: { input: 100, output: 200, cacheRead: 5, cacheWrite: 10 },
      content: [{ type: "text", text: "x" }],
    });
    session.emit({ type: "message_end" });
    session.emit({ type: "agent_end" });

    const metric = sink.events.find((e) => e.type === "appstrate.metric") as unknown as {
      usage: {
        input_tokens?: number;
        output_tokens?: number;
        cache_creation_input_tokens?: number;
        cache_read_input_tokens?: number;
      };
    };
    expect(metric.usage).toEqual(bridge.getUsage());
  });
});

describe("installSessionBridge — price tiers", () => {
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

  function runSession(options: { cost?: ModelCost }) {
    const sink = createInternalCapture();
    const session = createFakeSession();
    const bridge = installSessionBridge(session, sink, RUN_ID, options);
    for (const usage of [UNDER, OVER]) {
      session.pushMessage({ role: "assistant", usage: priced(usage), content: [] });
      session.emit({ type: "message_end" });
    }
    session.emit({
      type: "compaction_end",
      reason: "threshold",
      aborted: false,
      result: { usage: priced(COMPACTION) },
    });
    session.emit({ type: "agent_end" });
    const metrics = sink.events.filter((e) => e.type === "appstrate.metric") as unknown as {
      usage: TokenUsage;
      cost?: number;
    }[];
    return { bridge, metrics };
  }

  it("carries the band of the requests priced at a tier, which prices Pi's own sum", () => {
    const { bridge, metrics } = runSession({ cost: COST });

    expect(metrics[0]!.usage).not.toHaveProperty("tiers");
    const last = metrics.at(-1)!;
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
    expect(bridge.getUsage()).toEqual(last.usage);
    expect(last.cost).toBeCloseTo(usageCostUsd(last.usage, COST), 12);
  });

  it("carries no band without a rate card", () => {
    const { bridge } = runSession({});
    expect(bridge.getUsage()).not.toHaveProperty("tiers");
  });
});

describe("installSessionBridge — fire-and-forget rejection handling", () => {
  // The bridge calls `sink.emit(event).catch(() => {})` from the
  // synchronous Pi SDK callback. A rejected emit MUST NOT bubble out as
  // an unhandled promise rejection — the SDK callback returns void and
  // has nowhere to receive an error.
  it("does not throw or reject when sink.emit rejects", async () => {
    const failingSink: InternalSink = {
      emit: async () => {
        throw new Error("network failure");
      },
    };
    const session = createFakeSession();
    const bridge = installSessionBridge(session, failingSink, RUN_ID);

    // The synchronous emit MUST return cleanly even when the sink throws
    // asynchronously. Yield a microtask so the rejected promise's
    // `.catch(() => {})` runs before the test asserts no unhandled
    // rejections were raised.
    expect(() => session.emit({ type: "agent_end" })).not.toThrow();
    await Promise.resolve();

    // Accumulators still work after a failing emit — failure is purely
    // local to the emit and doesn't corrupt bridge state.
    expect(bridge.getUsage().input_tokens).toBe(0);
    expect(bridge.getCost()).toBe(0);
  });
});

describe("installSessionBridge — early stop on `output`", () => {
  it("invokes onOutputSettled once on the first successful `output` execution", () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    let calls = 0;
    installSessionBridge(session, sink, RUN_ID, {
      outputRequired: true,
      onOutputSettled: () => {
        calls += 1;
      },
    });

    session.emit({ type: "tool_execution_end", toolName: "output", result: "ok" });
    session.emit({ type: "tool_execution_end", toolName: "output", result: "ok" });

    expect(calls).toBe(1);
  });

  it("does NOT invoke onOutputSettled on a failed `output` call (validation retry)", () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    let calls = 0;
    installSessionBridge(session, sink, RUN_ID, {
      outputRequired: true,
      onOutputSettled: () => {
        calls += 1;
      },
    });

    session.emit({
      type: "tool_execution_end",
      toolName: "output",
      result: "Output validation failed",
      isError: true,
    });
    expect(calls).toBe(0);

    // The retry that succeeds still triggers the early stop.
    session.emit({ type: "tool_execution_end", toolName: "output", result: "ok" });
    expect(calls).toBe(1);
  });

  it("fails the run once `output` has refused its budget of calls", () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    let exhausted = 0;
    const bridge = installSessionBridge(session, sink, RUN_ID, {
      outputRequired: true,
      onOutputSettled: () => {
        exhausted += 1;
      },
    });
    const refuse = () =>
      session.emit({
        type: "tool_execution_end",
        toolName: "output",
        result: "Output validation failed",
        isError: true,
      });

    for (let i = 1; i < MAX_OUTPUT_REJECTIONS; i += 1) refuse();
    expect(exhausted).toBe(0);
    expect(bridge.getTerminalError()).toBeUndefined();

    refuse();
    // A call still in flight when the loop is aborted does not fire it twice.
    refuse();
    expect(exhausted).toBe(1);
    const verdict = bridge.getTerminalError();
    expect(verdict).toMatchObject({ code: "terminal_tool_rejected" });
    // The log stream carries the verdict too, once, in the same words.
    const errors = sink.events.filter((e) => e.type === "appstrate.error");
    expect(errors.map((e) => e.message)).toEqual([verdict!.message]);

    // The abort the runner raced is not reported as a provider failure.
    session.pushMessage({
      role: "assistant",
      stopReason: "aborted",
      errorMessage: "Request was aborted",
      content: [],
    });
    session.emit({ type: "message_end" });
    expect(sink.events.filter((e) => e.type === "appstrate.error")).toHaveLength(1);
    expect(bridge.getLastUpstreamError()).toBeUndefined();
    expect(bridge.getTerminalError()).toMatchObject({ code: "terminal_tool_rejected" });
  });

  it("keeps the first verdict when the same batch also settles the other way", () => {
    const end = (isError: boolean) => ({
      type: "tool_execution_end",
      toolName: "output",
      result: isError ? "Output validation failed" : "ok",
      isError,
    });

    // Refused out of attempts, then a sibling call succeeds: still failed.
    let stops = 0;
    const failed = createFakeSession();
    const failedBridge = installSessionBridge(failed, createInternalCapture(), RUN_ID, {
      outputRequired: true,
      onOutputSettled: () => {
        stops += 1;
      },
    });
    for (let i = 0; i < MAX_OUTPUT_REJECTIONS; i += 1) failed.emit(end(true));
    failed.emit(end(false));
    expect(stops).toBe(1);
    expect(failedBridge.outputCompleted).toBe(false);
    expect(failedBridge.getTerminalError()).toMatchObject({ code: "terminal_tool_rejected" });

    // Delivered, then sibling calls are refused: still a success.
    stops = 0;
    const done = createFakeSession();
    const doneSink = createInternalCapture();
    const doneBridge = installSessionBridge(done, doneSink, RUN_ID, {
      outputRequired: true,
      onOutputSettled: () => {
        stops += 1;
      },
    });
    done.emit(end(false));
    for (let i = 0; i < MAX_OUTPUT_REJECTIONS; i += 1) done.emit(end(true));
    expect(stops).toBe(1);
    expect(doneBridge.outputCompleted).toBe(true);
    expect(doneBridge.getTerminalError()).toBeUndefined();
    expect(doneSink.events.find((e) => e.type === "appstrate.error")).toBeUndefined();
  });

  it("does not count a failing tool other than `output` against the budget", () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    const bridge = installSessionBridge(session, sink, RUN_ID, { outputRequired: true });

    for (let i = 0; i <= MAX_OUTPUT_REJECTIONS; i += 1) {
      session.emit({ type: "tool_execution_end", toolName: "bash", result: "boom", isError: true });
    }
    expect(bridge.getTerminalError()).toBeUndefined();
  });

  it("does NOT invoke onOutputSettled for tools other than `output`", () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    let calls = 0;
    installSessionBridge(session, sink, RUN_ID, {
      outputRequired: true,
      onOutputSettled: () => {
        calls += 1;
      },
    });

    session.emit({ type: "tool_execution_end", toolName: "log", result: "ok" });
    session.emit({ type: "tool_execution_end", toolName: "gmail__api_call", result: "ok" });

    expect(calls).toBe(0);
  });

  it("treats a trailing aborted turn after a successful `output` as clean (no error event, no terminal error)", () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    const bridge = installSessionBridge(session, sink, RUN_ID, {
      outputRequired: true,
      onOutputSettled: () => {},
    });

    session.emit({ type: "tool_execution_end", toolName: "output", result: "ok" });

    // The runner's own early-stop abort can surface as a partial assistant
    // turn with stopReason "aborted" — semantically a clean finish.
    session.pushMessage({
      role: "assistant",
      stopReason: "aborted",
      errorMessage: "Request was aborted",
      content: [],
    });
    session.emit({ type: "message_end" });

    expect(sink.events.find((e) => e.type === "appstrate.error")).toBeUndefined();
    expect(bridge.getTerminalError()).toBeUndefined();
  });

  it("treats a provider-normalized abort error after a successful `output` as clean", () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    const bridge = installSessionBridge(session, sink, RUN_ID, {
      outputRequired: true,
      onOutputSettled: () => {},
    });

    session.emit({ type: "tool_execution_end", toolName: "output", result: "ok" });

    // Some providers normalize AbortError into stopReason "error" while
    // preserving the abort semantics in errorMessage.
    session.pushMessage({
      role: "assistant",
      stopReason: "error",
      errorMessage: `This operation was aborted${".".repeat(10_000)}`,
      content: [],
    });
    session.emit({ type: "message_end" });

    expect(sink.events.find((e) => e.type === "appstrate.error")).toBeUndefined();
    expect(bridge.getTerminalError()).toBeUndefined();
  });

  it("still reports a genuine error turn after a successful `output`", () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    const bridge = installSessionBridge(session, sink, RUN_ID, {
      outputRequired: true,
      onOutputSettled: () => {},
    });

    session.emit({ type: "tool_execution_end", toolName: "output", result: "ok" });

    session.pushMessage({
      role: "assistant",
      stopReason: "error",
      errorMessage: "provider exploded",
      content: [],
    });
    session.emit({ type: "message_end" });

    expect(sink.events.find((e) => e.type === "appstrate.error")).toBeDefined();
    expect(bridge.getTerminalError()).toEqual({
      context: { error_category: "unknown" },
      code: "adapter_error",
      message: "provider exploded",
    });
  });

  it("keeps aborted-as-failure semantics when no `output` completed", () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    const bridge = installSessionBridge(session, sink, RUN_ID, {
      outputRequired: true,
      onOutputSettled: () => {},
    });

    session.pushMessage({
      role: "assistant",
      stopReason: "aborted",
      errorMessage: "Request was aborted",
      content: [],
    });
    session.emit({ type: "message_end" });

    expect(sink.events.find((e) => e.type === "appstrate.error")).toBeDefined();
    expect(bridge.getTerminalError()).toEqual({
      context: { error_category: "unknown" },
      code: "adapter_error",
      message: "Request was aborted",
    });
  });
});

describe("installSessionBridge — tool duration stamping", () => {
  /** `data` of every tool-result event the bridge emitted, in order. */
  const resultData = (sink: { events: RunEvent[] }): Array<Record<string, unknown>> =>
    sink.events
      .map((e) => (e as unknown as { data?: Record<string, unknown> }).data)
      .filter((d): d is Record<string, unknown> => d !== undefined && "isError" in d);

  it("stamps durationMs on a start → end pair sharing a toolCallId", async () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    installSessionBridge(session, sink, RUN_ID);

    session.emit({ type: "tool_execution_start", toolName: "bash", toolCallId: "c1", args: {} });
    await Bun.sleep(25);
    session.emit({ type: "tool_execution_end", toolName: "bash", toolCallId: "c1", result: "ok" });

    const ev = sink.events[1] as unknown as { data: { durationMs: number } };
    expect(ev.data.durationMs).toBeGreaterThanOrEqual(20);
    expect(ev.data.durationMs).toBeLessThan(5000);
  });

  it("omits durationMs when the SDK reported no toolCallId", () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    installSessionBridge(session, sink, RUN_ID);

    session.emit({ type: "tool_execution_start", toolName: "bash", args: {} });
    session.emit({ type: "tool_execution_end", toolName: "bash", result: "ok" });

    const ev = sink.events[1] as unknown as { data: Record<string, unknown> };
    expect("durationMs" in ev.data).toBe(false);
  });

  it("omits durationMs when an end arrives with no matching start", () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    installSessionBridge(session, sink, RUN_ID);

    // Only the result was observed — e.g. the bridge was installed mid-call.
    session.emit({ type: "tool_execution_end", toolName: "bash", toolCallId: "c1", result: "ok" });

    const ev = sink.events[0] as unknown as { data: Record<string, unknown> };
    expect("durationMs" in ev.data).toBe(false);
  });

  it("attributes durations per call across an interleaved parallel batch", async () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    installSessionBridge(session, sink, RUN_ID);

    // A-start, B-start, B-end, A-end — the shape a parallel `bash` batch takes.
    // Both calls share a tool NAME, so a name-keyed map would swap the two.
    session.emit({ type: "tool_execution_start", toolName: "bash", toolCallId: "a", args: {} });
    await Bun.sleep(25);
    session.emit({ type: "tool_execution_start", toolName: "bash", toolCallId: "b", args: {} });
    await Bun.sleep(25);
    session.emit({ type: "tool_execution_end", toolName: "bash", toolCallId: "b", result: "ok" });
    await Bun.sleep(25);
    session.emit({ type: "tool_execution_end", toolName: "bash", toolCallId: "a", result: "ok" });

    const results = resultData(sink);
    expect(results).toHaveLength(2);
    const [b, a] = results as [
      { toolCallId: string; durationMs: number },
      { toolCallId: string; durationMs: number },
    ];
    expect(b.toolCallId).toBe("b");
    expect(a.toolCallId).toBe("a");
    // B ran for one sleep, A for three — the pairing is by id, not by arrival.
    expect(b.durationMs).toBeGreaterThanOrEqual(20);
    expect(a.durationMs).toBeGreaterThan(b.durationMs);
    expect(a.durationMs).toBeGreaterThanOrEqual(65);
  });

  it("releases each entry on settle, so the map is bounded by in-flight calls", () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    installSessionBridge(session, sink, RUN_ID);

    for (let i = 0; i < 50; i++) {
      session.emit({
        type: "tool_execution_start",
        toolName: "bash",
        toolCallId: `c${i}`,
        args: {},
      });
      session.emit({
        type: "tool_execution_end",
        toolName: "bash",
        toolCallId: `c${i}`,
        result: "ok",
      });
    }
    // The map is private; a replayed end for an already-settled id is the
    // observable proof that its entry was deleted rather than retained.
    session.emit({ type: "tool_execution_end", toolName: "bash", toolCallId: "c0", result: "ok" });

    const replay = sink.events[sink.events.length - 1] as unknown as {
      data: Record<string, unknown>;
    };
    expect("durationMs" in replay.data).toBe(false);
    expect(resultData(sink)).toHaveLength(51);
  });
});

describe("installSessionBridge — per-turn context breadcrumb", () => {
  /** `data` of every `event: "turn"` breadcrumb, in order. */
  const turns = (sink: { events: RunEvent[] }): Array<Record<string, unknown>> =>
    sink.events
      .map((e) => (e as unknown as { data?: Record<string, unknown> }).data)
      .filter((d): d is Record<string, unknown> => d?.event === "turn");

  /** Settle one assistant turn with the given per-turn usage. */
  const settleTurn = (session: ReturnType<typeof createFakeSession>, usage?: unknown): void => {
    session.emit({ type: "message_start", message: { role: "assistant" } });
    session.pushMessage({ role: "assistant", content: [], ...(usage ? { usage } : {}) });
    session.emit({ type: "message_end" });
  };

  it("reports each turn's OWN deltas, not the running totals", () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    installSessionBridge(session, sink, RUN_ID);

    settleTurn(session, { input: 10, output: 5, cacheRead: 1000, cacheWrite: 200 });
    settleTurn(session, { input: 4, output: 7, cacheRead: 3000, cacheWrite: 50 });

    const [t1, t2] = turns(sink);
    expect(t1).toMatchObject({
      event: "turn",
      index: 1,
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 1000,
      cacheWriteTokens: 200,
      // input + cacheRead + cacheWrite — output excluded by contract.
      contextTokens: 1210,
    });
    expect(t2).toMatchObject({
      index: 2,
      inputTokens: 4,
      outputTokens: 7,
      cacheReadTokens: 3000,
      cacheWriteTokens: 50,
      contextTokens: 3054,
    });
    // The cumulative `appstrate.metric` still carries totals — the breadcrumb
    // is additive, it does not replace it.
    const metrics = sink.events.filter((e) => e.type === "appstrate.metric");
    expect(metrics).toHaveLength(2);
    expect((metrics[1] as unknown as { usage: { input_tokens: number } }).usage.input_tokens).toBe(
      14,
    );
  });

  it("measures latencyMs from the assistant message_start", async () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    installSessionBridge(session, sink, RUN_ID);

    session.emit({ type: "message_start", message: { role: "assistant" } });
    await Bun.sleep(25);
    session.pushMessage({ role: "assistant", content: [], usage: { input: 1, output: 1 } });
    session.emit({ type: "message_end" });

    const latency = turns(sink)[0]?.latencyMs as number;
    expect(latency).toBeGreaterThanOrEqual(20);
    expect(latency).toBeLessThan(5000);
  });

  it("omits latencyMs when only a non-assistant message_start was seen", () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    installSessionBridge(session, sink, RUN_ID);

    // A toolResult frame must not start the model-latency clock.
    session.emit({ type: "message_start", message: { role: "toolResult" } });
    session.pushMessage({ role: "assistant", content: [], usage: { input: 1, output: 1 } });
    session.emit({ type: "message_end" });

    expect("latencyMs" in (turns(sink)[0] ?? {})).toBe(false);
  });

  it("emits no breadcrumb for a turn the SDK reported without usage", () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    installSessionBridge(session, sink, RUN_ID);

    settleTurn(session); // no `usage` at all
    settleTurn(session, { input: 0, output: 0, cacheRead: 500 }); // zero counters

    expect(turns(sink)).toHaveLength(0);
    // Same gate as the cumulative metric — the two never disagree.
    expect(sink.events.filter((e) => e.type === "appstrate.metric")).toHaveLength(0);
  });

  it("keeps the index on settled assistant turns, so a skipped turn is visible", () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    installSessionBridge(session, sink, RUN_ID);

    settleTurn(session); // settled but usage-less → counted, not emitted
    settleTurn(session, { input: 3, output: 2 });

    expect(turns(sink).map((t) => t.index)).toEqual([2]);
  });

  it("stamps the context budget on EVERY turn, so a pruned run's gauge still has a scale", () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    installSessionBridge(session, sink, RUN_ID, { contextWindow: 200_000 });

    settleTurn(session, { input: 10, output: 5 });
    settleTurn(session, { input: 4, output: 7 });

    for (const turn of turns(sink)) {
      expect(turn.contextWindow).toBe(200_000);
    }
    expect(turns(sink)).toHaveLength(2);
  });

  it("omits the key when the bridge was installed without a budget", () => {
    const sink = createInternalCapture();
    const session = createFakeSession();
    installSessionBridge(session, sink, RUN_ID);

    settleTurn(session, { input: 10, output: 5 });

    const turn = turns(sink)[0] ?? {};
    expect("contextWindow" in turn).toBe(false);
  });

  it("emits the window derivePiCompactionSettings actually used — the two cannot drift", () => {
    // Guards the bug this design replaced: a denominator computed by a layer
    // that does not apply the fallback reported 200 000 for a run the runner
    // was really sizing at its own default. Feeding the breadcrumb from the
    // SAME call that sizes the SDK makes that class of drift unrepresentable.
    for (const model of [
      { contextWindow: 128_000, maxTokens: 16_384 },
      { contextWindow: 1_000_000, maxTokens: 32_000 },
      // Declares no window: only the runner knows what it fell back to.
      { maxTokens: 16_384 },
      { contextWindow: null, maxTokens: null },
    ]) {
      const derived = derivePiCompactionSettings(model, {});
      const sink = createInternalCapture();
      const session = createFakeSession();
      installSessionBridge(session, sink, RUN_ID, { contextWindow: derived.contextWindow });

      settleTurn(session, { input: 1, output: 1 });

      const turn = turns(sink)[0] ?? {};
      expect(turn.contextWindow).toBe(derived.contextWindow);
    }
  });

  it("a model declaring no window emits the runner's real default, not a caller's guess", () => {
    const derived = derivePiCompactionSettings({ maxTokens: 16_384 }, {});
    const sink = createInternalCapture();
    const session = createFakeSession();
    installSessionBridge(session, sink, RUN_ID, { contextWindow: derived.contextWindow });

    settleTurn(session, { input: 1, output: 1 });

    expect(turns(sink)[0]?.contextWindow).toBe(DEFAULT_CONTEXT_WINDOW);
  });

  it("marks that default as assumed when the runner is told so, and only then", () => {
    for (const assumed of [true, false]) {
      const sink = createInternalCapture();
      const session = createFakeSession();
      installSessionBridge(session, sink, RUN_ID, {
        contextWindow: DEFAULT_CONTEXT_WINDOW,
        ...(assumed ? { contextWindowAssumed: true as const } : {}),
      });
      settleTurn(session, { input: 1, output: 1 });
      expect(turns(sink)[0]?.contextWindowAssumed).toBe(assumed ? true : undefined);
    }
  });
});

/**
 * The bridge has no `turn_end` case: it records a terminal error only from the
 * assistant `message_end` whose message it reads back from `state.messages`. A
 * run failing OUTSIDE the assistant stream (a context transform or tool layer
 * throwing) is settled by pi-agent-core's `Agent.handleRunFailure`, which on the
 * pinned Pi emits `message_start`, `message_end`, `turn_end`, `agent_end` for a
 * synthetic failure message and appends it to `state.messages` at
 * `message_end`. Driven here through the REAL `Agent` that the pinned
 * `pi-coding-agent` resolves, so a Pi bump that stops emitting that
 * `message_end` turns this red instead of letting such runs end without their
 * error.
 */
describe("installSessionBridge — a failure outside the assistant stream (real Pi Agent)", () => {
  async function loadPinnedAgent(): Promise<
    new (options: Record<string, unknown>) => BridgeableSession & {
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
    const sink = createInternalCapture();
    const bridge = installSessionBridge(agent, sink, RUN_ID);

    await agent.prompt("hello");

    // The exact tail `handleRunFailure` emits on the pinned Pi.
    expect(seen.slice(-4)).toEqual(["message_start", "message_end", "turn_end", "agent_end"]);
    expect(bridge.getTerminalError()?.message).toBe("context transform exploded");
    const errors = sink.events.filter((e) => e.type === "appstrate.error");
    expect(errors.map((e) => e.message)).toEqual(["context transform exploded"]);
  });
});
