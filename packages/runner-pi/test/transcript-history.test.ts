// SPDX-License-Identifier: Apache-2.0

/**
 * The projection of stored transcript entries back to the Pi messages the model read, as a chain
 * of runs needs it. What a chat adds (attachments, launches, notices, redaction) is asserted in
 * `module-chat`, and the byte-for-byte rule against a real engine in its `pi-chat-engine-live`.
 */

import { describe, it, expect } from "bun:test";
import {
  fitTranscriptEntry,
  TRANSCRIPT_ENTRY_BYTE_LIMIT,
  type TranscriptEntry,
  type TranscriptEntryBody,
} from "@appstrate/core/transcript";
import {
  buildTranscriptHistory,
  resolveSummaryCheckpoint,
  type HistoryModel,
  type TranscriptHost,
} from "../src/transcript/history.ts";
import { piSessionId } from "../src/transcript/session.ts";

const MODEL: HistoryModel = {
  api: "anthropic-messages",
  provider: "anthropic",
  model: "claude-test",
};

/** A chain of runs whose every message the running model wrote, unless `host` says otherwise. */
function project(bodies: readonly TranscriptEntryBody[], host: Partial<TranscriptHost> = {}) {
  const entries = bodies.map(
    (body, at) => ({ ...body, id: String(at + 1), turn_id: "run_1" }) as TranscriptEntry,
  );
  return buildTranscriptHistory(entries, MODEL, {
    estimateTokens: () => 10,
    baseTokens: 0,
    host: { byRunningModel: () => true, ...host },
  });
}

const user = (...texts: string[]): TranscriptEntryBody => ({
  kind: "message",
  role: "user",
  parts: texts.map((content) => ({ type: "text" as const, content })),
});

type AssistantParts = Extract<TranscriptEntryBody, { role: "assistant" }>["parts"];
const assistant = (
  parts: AssistantParts,
  over: {
    finish_reason?: "stop" | "cancelled" | "length" | "tool_call";
    effort?: string;
  } = {},
): TranscriptEntryBody => ({
  kind: "message",
  role: "assistant",
  model: "claude-test",
  finish_reason: "stop",
  ...over,
  parts,
});

const calls = (...ids: string[]) =>
  assistant(
    ids.map((id) => ({ type: "tool_call" as const, id, name: `tool_${id}`, arguments: {} })),
    { finish_reason: "tool_call" },
  );

const result = (id: string, response: unknown): TranscriptEntryBody => ({
  kind: "message",
  role: "tool",
  parts: [{ type: "tool_call_response", id, response, is_error: false }],
});

type StepType = Extract<TranscriptEntryBody, { kind: "step" }>["type"];
const step = (type: StepType, data: Record<string, unknown>): TranscriptEntryBody => ({
  kind: "step",
  type,
  level: "info",
  data,
});

const text = (value: string) => ({ type: "text" as const, text: value });
/** Each message as its role and its content. */
const shape = (built: ReturnType<typeof project>) =>
  built.history.map((message) => [message.role, message.content] as [string, unknown]);

describe("what the model read of a run", () => {
  it("projects the task and the answer, and nothing of the system message", () => {
    const built = project([
      { kind: "message", role: "system", parts: [{ type: "text", content: "You are an agent." }] },
      user("Write the report."),
      step("runtime_ready", {}),
      assistant([{ type: "text", content: "Done." }]),
    ]);
    expect(shape(built)).toEqual([
      ["user", [text("Write the report.")]],
      ["assistant", [text("Done.")]],
    ]);
    expect(built.origins).toEqual(["2", "4"]);
  });

  it("joins the texts of one message, which the prompt held in one block", () => {
    expect(shape(project([user("Look at this.", "[Attached file: a.csv]")]))).toEqual([
      ["user", [text("Look at this.\n\n[Attached file: a.csv]")]],
    ]);
  });

  it("puts the images the host gives after the text", () => {
    const image = { type: "image" as const, data: "AAAA", mimeType: "image/png" };
    const built = project([user("ignored")], {
      userContent: () => ({ texts: ["a", "b"], images: [image] }),
    });
    expect(shape(built)).toEqual([["user", [text("a\n\nb"), image]]]);
  });

  it("hands each message back as the model that wrote it", () => {
    const turns: Record<string, boolean> = { "1": true, "2": false };
    const built = project(
      [
        assistant([{ type: "text", content: "mine" }], { effort: "high" }),
        assistant([{ type: "text", content: "another's" }], { effort: "high" }),
      ],
      { byRunningModel: (entry) => turns[entry.id] === true },
    );
    const [mine, others] = built.history as Array<{
      model: string;
      providerThinkingLevel?: string;
    }>;
    expect(mine).toMatchObject({ model: "claude-test", providerThinkingLevel: "high" });
    expect(others!.model).not.toBe("claude-test");
    expect(others).not.toHaveProperty("providerThinkingLevel");
  });

  it("hands the running model its reasoning back as it had it, signed or not", () => {
    const parts: AssistantParts = [
      { type: "reasoning", content: "first", signature: "sig-1" },
      { type: "reasoning", content: "", redacted: true, signature: "enc-2" },
      { type: "reasoning", content: "unsigned" },
      { type: "text", content: "Hello" },
    ];
    expect(project([assistant(parts)]).history[0]!.content).toEqual([
      { type: "thinking", thinking: "first", thinkingSignature: "sig-1" },
      { type: "thinking", thinking: "", thinkingSignature: "enc-2", redacted: true },
      { type: "thinking", thinking: "unsigned" },
      text("Hello"),
    ]);
    const another = project([assistant(parts)], { byRunningModel: () => false });
    expect(JSON.stringify(another.history)).not.toContain("unsigned");
  });

  it("leaves out reasoning the store cut, which its provider could read as an answer", () => {
    const { entry } = fitTranscriptEntry(
      assistant([
        { type: "reasoning", content: "r".repeat(TRANSCRIPT_ENTRY_BYTE_LIMIT), signature: "sig" },
        { type: "text", content: "Hello", signature: "msg_1" },
      ]),
    );
    // Given back as another model's, which Pi sends without its reasoning nor the ids that go with it.
    const { history } = project([entry]);
    expect(history).toMatchObject([{ content: [{ type: "text", text: "Hello" }] }]);
    expect((history as Array<{ model: string }>)[0]!.model).not.toBe("claude-test");
  });

  it("keeps only the text of a cancelled message: no reasoning, no tool call, no result for it", () => {
    const built = project([
      user("go"),
      assistant(
        [
          { type: "reasoning", content: "hm", signature: "sig-1" },
          { type: "text", content: "The start of an answer" },
          { type: "tool_call", id: "a", name: "search", arguments: {} },
        ],
        { finish_reason: "cancelled" },
      ),
      result("a", "not executed"),
      assistant([{ type: "reasoning", content: "hm", signature: "sig-2" }], {
        finish_reason: "cancelled",
      }),
    ]);
    expect(shape(built)).toEqual([
      ["user", [text("go")]],
      ["assistant", [text("The start of an answer")]],
    ]);
    expect(built).toMatchObject({ origins: ["1", "2"], toolCallCount: 0, toolResultCount: 0 });
  });

  it("keeps whole an answer cut at the output limit", () => {
    const built = project([
      assistant(
        [
          { type: "reasoning", content: "hm", signature: "sig-1" },
          { type: "text", content: "The start of an answer", signature: "msg_1" },
        ],
        { finish_reason: "length" },
      ),
    ]);
    expect(built.history).toMatchObject([
      {
        content: [
          { type: "thinking", thinking: "hm", thinkingSignature: "sig-1" },
          { type: "text", text: "The start of an answer", textSignature: "msg_1" },
        ],
        // Never `length`, which Pi reads on its own model's last message as an answer to recover.
        stopReason: "stop",
      },
    ]);
  });

  it("keeps whole a message whose calls the output limit cut, and the refusals they got", () => {
    const built = project([
      assistant(
        [
          { type: "reasoning", content: "hm", signature: "sig-1" },
          { type: "text", content: "Searching.", signature: "msg_1" },
          { type: "tool_call", id: "a", name: "search", arguments: { query: "the sta" } },
        ],
        { finish_reason: "length" },
      ),
      result("a", "not executed"),
    ]);
    expect(built.history).toMatchObject([
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "hm", thinkingSignature: "sig-1" },
          { type: "text", text: "Searching.", textSignature: "msg_1" },
          { type: "toolCall", id: "a", name: "search", arguments: { query: "the sta" } },
        ],
        stopReason: "toolUse",
      },
      { role: "toolResult", toolCallId: "a", content: [text("not executed")] },
    ]);
  });

  // A provider refuses a reasoning item with nothing after it, and refuses it on every later turn.
  it.each([{ signature: "sig-2" }, {}])(
    "leaves out the reasoning a message ends on (%o)",
    (cut) => {
      const kept: AssistantParts = [
        { type: "reasoning", content: "hm", signature: "sig-1" },
        { type: "text", content: "I look at the files first.", signature: "msg_1" },
      ];
      const built = project([
        assistant([...kept, { type: "reasoning", content: "Then", ...cut }], {
          finish_reason: "length",
        }),
      ]);
      expect(built.history).toEqual([
        expect.objectContaining({
          content: [
            { type: "thinking", thinking: "hm", thinkingSignature: "sig-1" },
            { type: "text", text: "I look at the files first.", textSignature: "msg_1" },
          ],
        }),
      ]);
    },
  );

  it("leaves out a message that holds nothing but reasoning", () => {
    const built = project([
      user("go"),
      assistant([{ type: "reasoning", content: "hm", signature: "sig-1" }]),
    ]);
    expect(shape(built)).toEqual([["user", [text("go")]]]);
    expect(built.origins).toEqual(["1"]);
  });

  it("names a text to its provider only beside all of its reasoning", () => {
    const parts: AssistantParts = [
      { type: "reasoning", content: "hm", signature: "sig" },
      { type: "text", content: "Hello", signature: "msg_1" },
    ];
    const signed = { type: "text", text: "Hello", textSignature: "msg_1" };
    const contentOf = (entry: TranscriptEntryBody) =>
      (project([entry]).history[0] as { content: unknown[] }).content;
    expect(contentOf(assistant(parts)).at(-1)).toEqual(signed);
    expect(contentOf(assistant(parts, { finish_reason: "cancelled" }))).toEqual([text("Hello")]);
    expect(contentOf(assistant([{ type: "reasoning", content: "hm" }, parts[1]!]))).toEqual([
      { type: "thinking", thinking: "hm" },
      signed,
    ]);
  });

  it("gives back a call's signature, and an empty text's to the model that wrote it alone", () => {
    const call = { type: "tool_call" as const, name: "log", arguments: { a: 1 } };
    const parts: AssistantParts = [
      { type: "text", content: "Hello" },
      { type: "text", content: "", signature: "end" },
      { ...call, id: "a", signature: "call_sig" },
      { ...call, id: "b" },
    ];
    const contentOf = (entry: TranscriptEntryBody, host?: Partial<TranscriptHost>) =>
      (project([entry], host).history[0] as { content: unknown[] }).content;
    const block = { type: "toolCall", name: "log", arguments: { a: 1 } };
    const calls = [
      { ...block, id: "a", thoughtSignature: "call_sig" },
      { ...block, id: "b" },
    ];
    const entry = assistant(parts, { finish_reason: "tool_call" });
    const signed = { type: "text", text: "", textSignature: "end" };
    expect(contentOf(entry)).toEqual([text("Hello"), signed, ...calls]);
    expect(contentOf(entry, { byRunningModel: () => false })).toEqual([text("Hello"), ...calls]);
    expect(contentOf(assistant(parts, { finish_reason: "cancelled" }))).toEqual([text("Hello")]);
  });
});

describe("tool results", () => {
  it("puts the results of one message in the order of its calls, whatever order they ended in", () => {
    const built = project([
      user("go"),
      calls("a", "b", "c"),
      result("c", "C"),
      step("log", { message: "between" }),
      result("a", "A"),
      result("b", "B"),
      calls("d", "e"),
      result("e", "E"),
      result("d", "D"),
    ]);
    const order = built.history.map((message, at) =>
      message.role === "toolResult" ? [message.toolCallId, built.origins[at]] : message.role,
    );
    expect(order).toEqual([
      "user",
      "assistant",
      ["a", "5"],
      ["b", "6"],
      ["c", "3"],
      "assistant",
      ["d", "9"],
      ["e", "8"],
    ]);
    expect(built).toMatchObject({ toolCallCount: 5, toolResultCount: 5 });
  });

  // Some models number their calls from one again in each message.
  it("orders the results of calls whose ids an earlier message used", () => {
    const built = project([
      calls("a", "b", "c"),
      result("a", "A1"),
      result("b", "B1"),
      result("c", "C1"),
      calls("a", "b"),
      result("a", "A2"),
      result("b", "B2"),
    ]);
    expect(built.history.slice(5).map((message) => message.content)).toEqual([
      [text("A2")],
      [text("B2")],
    ]);
  });

  it("puts the results that open the next run after the calls the run before left open", () => {
    const next: TranscriptEntryBody[] = [
      { kind: "message", role: "system", parts: [{ type: "text", content: "Instructions." }] },
      user("Go on."),
    ];
    const before = [user("Task."), calls("a", "b", "c"), result("b", "own")];
    const roles = (entries: TranscriptEntryBody[]) =>
      project(entries).history.map((message) =>
        message.role === "toolResult" ? message.toolCallId : message.role,
      );
    expect(roles([...before, result("c", "given"), result("a", "given"), ...next])).toEqual([
      "user",
      "assistant",
      "a",
      "b",
      "c",
      "user",
    ]);
    // Pi gives a call left open its "No result provided" (`client-tools.test.ts`).
    expect(roles([...before, ...next])).toEqual(["user", "assistant", "b", "user"]);
  });

  it("drops the result of a cancelled call whose id an earlier message used", () => {
    const built = project([
      calls("a"),
      result("a", "A1"),
      assistant(
        [
          { type: "text", content: "Again" },
          { type: "tool_call", id: "a", name: "tool_a", arguments: {} },
        ],
        { finish_reason: "cancelled" },
      ),
      result("a", "not executed"),
    ]);
    expect(built.history.map(({ role }) => role)).toEqual(["assistant", "toolResult", "assistant"]);
  });

  it("keeps the blocks of a result in place, one that has no text as a pointer", () => {
    const built = project([
      calls("a"),
      result("a", {
        content: [
          { type: "text", text: "before" },
          { type: "image", mimeType: "image/png", bytes: 70 },
          { type: "text", text: "after" },
          { type: "resource" },
        ],
      }),
    ]);
    expect(built.history[1]!.content).toEqual([
      text("before"),
      text("[image image/png, 70 bytes]"),
      text("after"),
      text("[resource]"),
    ]);
  });

  it("reads a result with no content blocks as its text, or its JSON", () => {
    const contents = (response: unknown) => project([calls("a"), result("a", response)]).history[1];
    expect(contents("plain")).toMatchObject({ content: [text("plain")] });
    expect(contents({ rows: 3 })).toMatchObject({ content: [text('{"rows":3}')] });
    expect(contents({ content: [] })).toMatchObject({ content: [] });
  });

  it("hands the host each response with its call", () => {
    const seen: unknown[] = [];
    const built = project([calls("a"), result("a", "secret")], {
      toolResponse: (call, response) => {
        seen.push([call, response]);
        return "hidden";
      },
    });
    expect(seen).toEqual([[{ name: "tool_a", arguments: {} }, "secret"]]);
    expect(built.history[1]).toMatchObject({ content: [text("hidden")] });
  });
});

describe("the messages a step records", () => {
  it("reads a reprompt and a deadline as the user messages they were", () => {
    const built = project([
      user("go"),
      step("reprompt", { message: "Call `output` now.", attempt: 1 }),
      step("reprompt", { text: "Answer now.", reason: "tool_step_budget" }),
      step("deadline", { message: "Time check: 90 seconds.", fraction: 0.75 }),
      step("deadline", { message: "Time check: 30 seconds.", fraction: 0.9 }),
    ]);
    expect(shape(built).slice(1)).toEqual([
      ["user", [text("Call `output` now.")]],
      ["user", [text("Answer now.")]],
      ["user", [text("Time check: 90 seconds.")]],
      ["user", [text("Time check: 30 seconds.")]],
    ]);
  });

  it("joins the news of child runs given in one prompt", () => {
    const built = project([
      user("go"),
      step("child_run_ended", { message: "Run A ended.", living: 1 }),
      step("child_run_alert", { message: "Run B is silent." }),
      assistant([{ type: "text", content: "Waiting." }]),
      step("child_run_ended", { message: "Run B ended.", living: 0 }),
    ]);
    expect(shape(built).slice(1)).toEqual([
      ["user", [text("Run A ended.\n\nRun B is silent.")]],
      ["assistant", [text("Waiting.")]],
      ["user", [text("Run B ended.")]],
    ]);
    expect(built.origins).toEqual(["1", "2", "4", "5"]);
  });

  it("keeps apart the news given before and after an answer that says nothing", () => {
    const built = project([
      user("go"),
      step("child_run_ended", { message: "Run A ended." }),
      assistant([{ type: "text", content: "" }]),
      step("child_run_ended", { message: "Run B ended." }),
    ]);
    expect(shape(built).slice(1)).toEqual([
      ["user", [text("Run A ended.")]],
      ["user", [text("Run B ended.")]],
    ]);
  });

  it("keeps apart the news given in messages of their own while the model worked", () => {
    const built = project([
      calls("a"),
      result("a", "ok"),
      step("child_run_ended", { message: "Run A ended.", steered: true }),
      step("child_run_ended", { message: "Run B ended.", steered: true }),
    ]);
    expect(shape(built).slice(2)).toEqual([
      ["user", [text("Run A ended.")]],
      ["user", [text("Run B ended.")]],
    ]);
  });

  it("reads the steps only a host knows as the model's own words", () => {
    const built = project([user("go"), step("turn_end", { note: "Run finished." })], {
      ownWords: (entry) => (entry.type === "turn_end" ? String(entry.data.note) : undefined),
    });
    expect(built.history[1]).toMatchObject({
      role: "assistant",
      content: [text("Run finished.")],
      stopReason: "stop",
    });
  });
});

describe("resolveSummaryCheckpoint", () => {
  const compaction = (keptFrom: string, summary: string) =>
    step("compaction", {
      summary,
      tokens_before: 900,
      tokens_after: 300,
      kept_from_entry_id: keptFrom,
    });
  const resolve = (bodies: readonly TranscriptEntryBody[]) => {
    const skipped: string[] = [];
    const found = resolveSummaryCheckpoint(
      bodies.map((body, at) => ({ ...body, id: String(at + 1), turn_id: "t" }) as TranscriptEntry),
      (entryId) => skipped.push(entryId),
    );
    return { found, skipped };
  };

  it("keeps history from the newest compaction's anchor", () => {
    const { found, skipped } = resolve([
      user("a"),
      user("b"),
      compaction("2", "summary"),
      user("c"),
    ]);
    expect(found).toEqual({
      startIndex: 1,
      stepIndex: 2,
      text: "summary",
      tokensBefore: 900,
      tokensAfter: 300,
    });
    expect(skipped).toEqual([]);
  });

  it("falls back to an older compaction when the newest names no earlier entry, and says so", () => {
    const { found, skipped } = resolve([
      user("a"),
      compaction("1", "older"),
      user("b"),
      compaction("9", "newest"),
    ]);
    expect(found?.text).toBe("older");
    expect(skipped).toEqual(["4"]);
  });
});

describe("piSessionId", () => {
  it("is stable, and never shared by two organizations or two conversations", () => {
    const ids = [
      piSessionId("org_a", "run_1"),
      piSessionId("org_a", "run_2"),
      piSessionId("org_b", "run_1"),
    ];
    expect(new Set(ids).size).toBe(3);
    expect(piSessionId("org_a", "run_1")).toBe(ids[0]!);
    expect(ids[0]).toMatch(/^[0-9a-f]{32}$/);
  });
});
