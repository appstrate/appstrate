// SPDX-License-Identifier: Apache-2.0

/**
 * `src/pi-chat/pi-turn-closure.ts` — how a Pi chat turn ends and what the user
 * is told about it: telling a deadline from an explicit stop, the notice a
 * truncated turn writes, and `closePiTurn`, the single emitter both of the
 * engine's exits (its loop returning, and an exception escaping) go through.
 */

import { describe, expect, it } from "bun:test";
import { readUIMessageStream, type UIMessage, type UIMessageChunk } from "ai";
import {
  CHAT_MAX_STEPS,
  CHAT_TOOL_STEP_BUDGET,
  turnMetadataFromMessage,
} from "@appstrate/core/chat-turn-metadata";
import { contextReading } from "../src/ui/turn-context.ts";
import type { PiUsage } from "../src/pi-chat/pi-events.ts";
import {
  ChatTurnDeadlineError,
  closePiTurn,
  isChatTurnDeadline,
  resolveTurnClosure,
  turnDeadlineNoticeText,
  turnContextOf,
  turnNoticeChunks,
} from "../src/pi-chat/pi-turn-closure.ts";

const TEN_MINUTES = 10 * 60_000;
/** Every exit stamps the model it bound to; the engine always has one. */
const MODEL = { modelId: "mdl_opus", modelLabel: "Claude Opus 5" };

async function assemble(chunks: UIMessageChunk[]): Promise<UIMessage | undefined> {
  const stream = new ReadableStream<UIMessageChunk>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
  let last: UIMessage | undefined;
  for await (const message of readUIMessageStream({ stream })) last = message;
  return last;
}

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
  it("writes a real, non-empty text part (not an error chunk)", () => {
    const chunks = turnNoticeChunks("notice-1", turnDeadlineNoticeText(TEN_MINUTES));
    expect(chunks.map((c) => c.type)).toEqual(["text-start", "text-delta", "text-end"]);
    expect(chunks.some((c) => c.type === "error")).toBe(false);
    const delta = chunks.find((c) => c.type === "text-delta") as { delta: string };
    expect(delta.delta.length).toBeGreaterThan(0);
  });

  it("states the time limit, the surviving runs, and how to resume", () => {
    const text = turnDeadlineNoticeText(TEN_MINUTES);
    expect(text).toContain("10 minutes");
    expect(text).toContain("arrière-plan");
    expect(text).toContain("message");
  });
});

describe("closePiTurn", () => {
  it("makes a setup failure reconstructable and persists safe error metadata", async () => {
    const chunks = closePiTurn({
      error: new Error("upstream 503 req_public123 leaked detail"),
      finishReason: "error",
      streamStarted: false,
      aborted: false,
      abortReason: undefined,
      stepCount: 0,
      stepCapReached: false,
      ...MODEL,
      lastToolName: "read",
      newId: () => "assistant-before-start",
    }).chunks;

    expect(chunks.map((chunk) => chunk.type)).toEqual(["start", "error", "finish"]);
    const message = await assemble(chunks);
    expect(message?.id).toBe("assistant-before-start");
    expect(turnMetadataFromMessage(message)).toMatchObject({
      finishReason: "error",
      errorCategory: "upstream_unavailable",
      errorRetryable: true,
      requestId: "req_public123",
      stepCount: 0,
      maxSteps: CHAT_MAX_STEPS,
      toolStepBudget: CHAT_TOOL_STEP_BUDGET,
      toolStepBudgetReached: false,
      maxStepsReached: false,
      lastToolName: "read",
    });
    expect(JSON.stringify(message)).not.toContain("leaked detail");
  });

  it("reports a failure that named no request id under the turn's own, live and persisted", async () => {
    const chunks = closePiTurn({
      error: new Error("Authentication Fails"),
      finishReason: "error",
      streamStarted: false,
      aborted: false,
      abortReason: undefined,
      stepCount: 0,
      stepCapReached: false,
      ...MODEL,
      requestId: "req_turn1",
      newId: () => "assistant-1",
    }).chunks;

    // Live: the transient error chunk is all the client reads before a reload.
    expect(chunks.find((chunk) => chunk.type === "error")).toEqual({
      type: "error",
      errorText: "appstrate:chat-turn-error:credential_unavailable:req_turn1",
    });
    // Reloaded: the persisted metadata.
    expect(turnMetadataFromMessage(await assemble(chunks))).toMatchObject({
      errorCategory: "credential_unavailable",
      requestId: "req_turn1",
    });
  });

  it("carries a runtime-version refusal's reason, live and persisted", async () => {
    const chunks = closePiTurn({
      error: new Error(
        '400 {"type":"error","error":{"type":"invalid_request_error","message":"Claude Code 2.1.280 does not support this model","details":{"error_code":"claude_code_version_too_old"}}}',
      ),
      finishReason: "error",
      streamStarted: false,
      aborted: false,
      abortReason: undefined,
      stepCount: 0,
      stepCapReached: false,
      ...MODEL,
      newId: () => "assistant-1",
    }).chunks;

    expect(chunks.find((chunk) => chunk.type === "error")).toEqual({
      type: "error",
      errorText: "appstrate:chat-turn-error:invalid_request+runtime_version_too_old",
    });
    const message = await assemble(chunks);
    expect(turnMetadataFromMessage(message)).toMatchObject({
      errorCategory: "invalid_request",
      errorRetryable: false,
      errorReason: "runtime_version_too_old",
    });
    expect(JSON.stringify(message)).not.toContain("2.1.280");
  });

  it("finishes a started prompt failure exactly once for reload persistence", async () => {
    const chunks: UIMessageChunk[] = [
      { type: "start", messageId: "assistant-after-start" },
      ...closePiTurn({
        error: new Error("rate limit 429"),
        finishReason: "error",
        streamStarted: true,
        aborted: false,
        abortReason: undefined,
        stepCount: 3,
        stepCapReached: false,
        ...MODEL,
        newId: () => "unused",
      }).chunks,
    ];

    expect(chunks.filter((chunk) => chunk.type === "start")).toHaveLength(1);
    expect(chunks.filter((chunk) => chunk.type === "finish")).toHaveLength(1);
    expect(turnMetadataFromMessage(await assemble(chunks))).toMatchObject({
      finishReason: "error",
      errorCategory: "rate_limited",
      errorRetryable: true,
      stepCount: 3,
    });
  });

  it("preserves deadline semantics when setup aborts before start", async () => {
    const closing = closePiTurn({
      // The caller suppresses the abort's own error: a stop is a normal ending.
      finishReason: "stop",
      streamStarted: false,
      aborted: true,
      abortReason: new ChatTurnDeadlineError(10),
      stepCount: 0,
      stepCapReached: false,
      ...MODEL,
      newId: (() => {
        const ids = ["assistant-deadline", "deadline-notice"];
        return () => ids.shift()!;
      })(),
    });

    expect(closing.deadlineReached).toBe(true);
    expect(closing.chunks.some((chunk) => chunk.type === "error")).toBe(false);
    const message = await assemble(closing.chunks);
    expect(turnMetadataFromMessage(message)?.finishReason).toBe("deadline");
    const text = message?.parts.find((part) => part.type === "text");
    expect(text && "text" in text ? text.text : undefined).toBe(
      turnDeadlineNoticeText(10 * 60_000),
    );
  });

  it("keeps an explicit stop distinct from a failure and a deadline", async () => {
    const closing = closePiTurn({
      finishReason: "stop",
      streamStarted: false,
      aborted: true,
      abortReason: new Error("stopped by user"),
      stepCount: 0,
      stepCapReached: false,
      ...MODEL,
      newId: () => "assistant-stopped",
    });

    expect(closing.deadlineReached).toBe(false);
    expect(closing.chunks.map((chunk) => chunk.type)).toEqual(["start", "finish"]);
    expect(turnMetadataFromMessage(await assemble(closing.chunks))?.finishReason).toBe("stop");
  });

  it("does NOT suppress an error just because the turn was aborted", async () => {
    // The negative half of the case above, and the reason it is not a
    // tautology: passing no `error` is a CALLER decision, not something this
    // emitter infers from `aborted`. Hand it an error on an aborted turn and it
    // still surfaces one — documented on `closePiTurn` as "Suppression is the
    // caller's call".
    //
    // Which is what makes `engine.ts`'s `...(aborted ? {} : { error: err })`
    // load-bearing rather than decorative: it is the only thing standing
    // between a user pressing stop and a turn rendered as a failure. That
    // decision is exercised end to end in `pi-chat-engine-live.test.ts`
    // ("closes a stopped turn as a plain stop, with no error chunk"); if this
    // assertion ever flips, the suppression has moved back in here and that
    // test is the one to re-point.
    const closing = closePiTurn({
      error: new DOMException("aborted", "AbortError"),
      finishReason: "stop",
      streamStarted: false,
      aborted: true,
      abortReason: new Error("stopped by user"),
      stepCount: 0,
      stepCapReached: false,
      ...MODEL,
      newId: () => "assistant-aborted-with-error",
    });

    expect(closing.chunks.map((chunk) => chunk.type)).toEqual(["start", "error", "finish"]);
    const metadata = turnMetadataFromMessage(await assemble(closing.chunks));
    expect(metadata?.finishReason).toBe("stop");
    expect(metadata?.errorCategory).toBeDefined();
  });

  it("closes the success path with the loop's own finish reason and no start", async () => {
    // What `engine.ts` does when the Pi loop returns normally: the `start` was
    // already written, so no second one is owed, and the model's finish reason
    // flows through untouched.
    const closing = closePiTurn({
      finishReason: "stop",
      streamStarted: true,
      aborted: false,
      abortReason: undefined,
      stepCount: 4,
      stepCapReached: true,
      ...MODEL,
      lastToolName: "run_and_wait",
    });

    expect(closing.chunks.map((chunk) => chunk.type)).toEqual(["finish"]);
    const chunks: UIMessageChunk[] = [
      { type: "start", messageId: "assistant-ok" },
      ...closing.chunks,
    ];
    expect(turnMetadataFromMessage(await assemble(chunks))).toMatchObject({
      finishReason: "stop",
      stepCount: 4,
      toolStepBudgetReached: true,
      maxStepsReached: true,
      lastToolName: "run_and_wait",
    });
  });

  it("surfaces a model-reported error even though nothing was thrown", async () => {
    // The other success-path shape: the loop ended with `finishReason: "error"`,
    // so the engine hands the model's own error text to the same emitter.
    const closing = closePiTurn({
      error: "unknown model error",
      finishReason: "error",
      streamStarted: true,
      aborted: false,
      abortReason: undefined,
      stepCount: 2,
      stepCapReached: false,
      ...MODEL,
    });

    expect(closing.chunks.map((chunk) => chunk.type)).toEqual(["error", "finish"]);
    const chunks: UIMessageChunk[] = [
      { type: "start", messageId: "assistant-model-error" },
      ...closing.chunks,
    ];
    expect(turnMetadataFromMessage(await assemble(chunks))).toMatchObject({
      finishReason: "error",
      stepCount: 2,
    });
  });
});

describe("the model a turn bound to", () => {
  it("is stamped on a turn that simply finished", async () => {
    const chunks = closePiTurn({
      finishReason: "stop",
      streamStarted: true,
      aborted: false,
      abortReason: undefined,
      stepCount: 2,
      stepCapReached: false,
      ...MODEL,
      newId: () => "unused",
    }).chunks;

    expect(turnMetadataFromMessage(await assemble(chunks))).toMatchObject({
      modelId: "mdl_opus",
      modelLabel: "Claude Opus 5",
    });
  });

  it("names the connection that served the turn, and nothing when none is named", async () => {
    const close = (connectionLabel?: string) =>
      closePiTurn({
        finishReason: "stop",
        streamStarted: true,
        aborted: false,
        abortReason: undefined,
        stepCount: 1,
        stepCapReached: false,
        ...MODEL,
        ...(connectionLabel ? { connectionLabel } : {}),
        newId: () => "unused",
      }).chunks;

    expect(turnMetadataFromMessage(await assemble(close("Team subscription")))).toMatchObject({
      connectionLabel: "Team subscription",
    });
    expect(turnMetadataFromMessage(await assemble(close()))).not.toHaveProperty("connectionLabel");
  });

  it("is stamped on a turn that FAILED — which model failed is the question asked of one", async () => {
    // The discriminating half of the test above: a stamp that only survived the
    // happy path would leave every error card unattributed, which is exactly
    // the case where the user needs to know what answered.
    const chunks = closePiTurn({
      error: new Error("upstream 503"),
      finishReason: "error",
      streamStarted: false,
      aborted: false,
      abortReason: undefined,
      stepCount: 0,
      stepCapReached: false,
      ...MODEL,
      newId: () => "assistant-error",
    }).chunks;

    expect(turnMetadataFromMessage(await assemble(chunks))).toMatchObject({
      modelId: "mdl_opus",
      modelLabel: "Claude Opus 5",
      errorCategory: "upstream_unavailable",
    });
  });
});

describe("turnContextOf", () => {
  const MEASURE = {
    sizing: { contextWindow: 200_000, compaction: { reserveTokens: 16_384 } },
    contextTokens: (u: PiUsage) => u.input + u.output + u.cacheRead + u.cacheWrite,
  };
  const used = (input: number): PiUsage => ({
    input,
    output: 200,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  });

  it("states the call's tokens by Pi's measure, over the window and its threshold", () => {
    expect(turnContextOf({ lastSettledUsage: used(48_000) }, MEASURE)).toEqual({
      context: { tokens: 48_200, window: 200_000, compactAt: 183_616 },
    });
  });

  it("marks a window the model did not declare as assumed", () => {
    const assumed = { ...MEASURE, windowAssumed: true as const };
    expect(turnContextOf({ lastSettledUsage: used(48_000) }, assumed).context).toEqual({
      tokens: 48_200,
      window: 200_000,
      compactAt: 183_616,
      windowAssumed: true,
    });
  });

  it("states nothing when no call settled, it reported no tokens, or no model was bound", () => {
    expect(turnContextOf({}, MEASURE)).toEqual({});
    const empty = { ...used(0), output: 0 };
    expect(turnContextOf({ lastSettledUsage: empty }, MEASURE)).toEqual({});
    expect(turnContextOf({ lastSettledUsage: used(5) }, undefined)).toEqual({});
  });

  const ANCHORS = {
    origins: new Map([["entry_a2", { messageId: "a2", offset: 1 }]]),
    branchHeadId: "u3",
    estimateRestart: (summary: string) => 1_000 + summary.length,
  };
  const compaction = (firstKeptEntryId: string) => ({
    summary: "Résumé",
    firstKeptEntryId,
    tokensBefore: 190_000,
  });

  it("states where the kept history starts, in branch message ids", () => {
    expect(turnContextOf({ compaction: compaction("entry_a2") }, MEASURE, ANCHORS)).toEqual({
      summary: { text: "Résumé", keptFrom: { messageId: "a2", offset: 1 }, tokensBefore: 190_000 },
    });
  });

  it("starts the kept history at the turn's user message when Pi kept one of the turn's own entries", () => {
    expect(
      turnContextOf({ compaction: compaction("entry_live") }, MEASURE, ANCHORS).summary?.keptFrom,
    ).toEqual({ messageId: "u3", offset: 0 });
  });

  it("states the post-summary estimate over the pre-summary measure, and grades it below full", () => {
    const state = turnContextOf(
      {
        lastSettledUsage: used(190_000),
        compaction: compaction("entry_a2"),
        contextAfterCompaction: 40_000,
      },
      MEASURE,
      ANCHORS,
    );
    expect(state.context).toEqual({ tokens: 40_000, window: 200_000, compactAt: 183_616 });
    expect(contextReading(state.context!).level).toBe("ok");
  });

  it("estimates the whole turn after a summary Pi cut inside it, which the next turn resends", () => {
    const state = turnContextOf(
      {
        lastSettledUsage: used(190_000),
        compaction: compaction("entry_live"),
        contextAfterCompaction: 40_000,
      },
      MEASURE,
      ANCHORS,
    );
    expect(state.context?.tokens).toBe(1_000 + "Résumé".length);
    expect(state.summary?.keptFrom).toEqual({ messageId: "u3", offset: 0 });
  });

  it("keeps the summary of a turn whose calls all failed", () => {
    const state = turnContextOf({ compaction: compaction("entry_a2") }, undefined, ANCHORS);
    expect(state).not.toHaveProperty("context");
    expect(state.summary?.text).toBe("Résumé");
  });

  it("persists the context and the summary with the turn's closing metadata", async () => {
    const chunks = closePiTurn({
      finishReason: "stop",
      streamStarted: false,
      aborted: false,
      abortReason: undefined,
      stepCount: 1,
      stepCapReached: false,
      ...MODEL,
      ...turnContextOf(
        { lastSettledUsage: used(48_000), compaction: compaction("entry_a2") },
        MEASURE,
        ANCHORS,
      ),
      newId: () => "assistant-ctx",
    }).chunks;
    const turn = turnMetadataFromMessage(await assemble(chunks));
    expect(turn?.context).toEqual({ tokens: 48_200, window: 200_000, compactAt: 183_616 });
    expect(turn?.summary?.keptFrom).toEqual({ messageId: "a2", offset: 1 });
  });
});
