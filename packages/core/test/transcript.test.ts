// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import { AGENT_MESSAGE_MAX_BYTES } from "../src/agent-message.ts";
import {
  boundTranscriptEntry,
  fitConversationEntry,
  fitTranscriptEntry,
  isCutPart,
  publicTranscriptEntrySchema,
  questionAsked,
  runLaunchedStepDataSchema,
  toPublicTranscriptEntry,
  TRANSCRIPT_ENTRY_BYTE_LIMIT,
  transcriptEntryBodySchema,
  type PublicTranscriptEntry,
  type TranscriptEntry,
  type TranscriptEntryBody,
} from "../src/transcript.ts";

const KIB = 1024;

const assistant: TranscriptEntryBody = {
  kind: "message",
  role: "assistant",
  parts: [
    { type: "reasoning", content: "Let me look.", signature: "sig_opaque" },
    { type: "text", content: "Looking it up.", signature: "msg_opaque" },
    {
      type: "tool_call",
      id: "call_1",
      name: "invoke_operation",
      arguments: { agent: "@acme/report" },
      presentation: {
        call: "operation",
        method: "POST",
        subject: { kind: "agent", id: "@acme/report" },
      },
      signature: "call_opaque",
    },
  ],
  finish_reason: "tool_call",
  model: "claude-sonnet",
  effort: "medium",
  usage: { input_tokens: 10, output_tokens: 5 },
};

const toolResponse: TranscriptEntryBody = {
  kind: "message",
  role: "tool",
  parts: [
    {
      type: "tool_call_response",
      id: "call_1",
      response: { status: "success" },
      is_error: false,
      duration_ms: 1200,
      acted_space_ids: ["spc_1"],
    },
  ],
};

const system: TranscriptEntryBody = {
  kind: "message",
  role: "system",
  parts: [{ type: "text", content: "## System\nYou are an AI agent." }],
};

const parse = (value: unknown) => transcriptEntryBodySchema.safeParse(value);

describe("transcriptEntryBodySchema", () => {
  it("accepts each kind of entry", () => {
    expect(parse(assistant).success).toBe(true);
    expect(parse(toolResponse).success).toBe(true);
    expect(
      parse({
        kind: "message",
        role: "user",
        parts: [
          { type: "text", content: "Fais le rapport" },
          { type: "file", uri: "appfile://file_abc", mime_type: "application/pdf", name: "a.pdf" },
        ],
      }).success,
    ).toBe(true);
    expect(
      parse({ kind: "step", type: "reprompt", level: "info", data: { reason: "output" } }).success,
    ).toBe(true);
    expect(
      parse({
        kind: "message",
        role: "assistant",
        parts: [{ type: "reasoning", content: "", redacted: true, signature: "enc" }],
        finish_reason: "cancelled",
      }).success,
    ).toBe(true);
  });

  it("refuses a part its role cannot carry", () => {
    expect(
      parse({ kind: "message", role: "user", parts: [{ type: "reasoning", content: "x" }] })
        .success,
    ).toBe(false);
    expect(
      parse({ kind: "message", role: "tool", parts: [{ type: "text", content: "x" }] }).success,
    ).toBe(false);
    expect(parse({ ...assistant, parts: [toolResponse.parts[0]] }).success).toBe(false);
  });

  it("refuses unknown fields, step types, levels and finish reasons", () => {
    expect(parse({ ...assistant, extra: 1 }).success).toBe(false);
    expect(parse({ ...assistant, finish_reason: "tool_calls" }).success).toBe(false);
    expect(parse({ kind: "step", type: "turn", level: "info", data: {} }).success).toBe(false);
    expect(parse({ kind: "step", type: "log", level: "notice", data: {} }).success).toBe(false);
    // A run a call launched is the platform's `run_launched` step, never its response's.
    const response = toolResponse.kind === "message" ? toolResponse.parts[0] : undefined;
    expect(parse({ ...toolResponse, parts: [{ ...response, runId: "run_1" }] }).success).toBe(
      false,
    );
  });

  it("describes the run a call launched", () => {
    const data = { tool_call_id: "call_1", runId: "run_1", spaceId: "spc_1", packageId: "@a/b" };
    expect(runLaunchedStepDataSchema.safeParse(data).success).toBe(true);
    expect(parse({ kind: "step", type: "run_launched", level: "info", data }).success).toBe(true);
    expect(runLaunchedStepDataSchema.safeParse({ ...data, runId: "" }).success).toBe(false);
  });

  it("refuses a file that is not a platform reference", () => {
    expect(
      parse({
        kind: "message",
        role: "user",
        parts: [{ type: "file", uri: "https://example.com/a.pdf", mime_type: "application/pdf" }],
      }).success,
    ).toBe(false);
  });

  it("refuses empty user and tool messages, and an entry with a position", () => {
    expect(parse({ kind: "message", role: "user", parts: [] }).success).toBe(false);
    expect(parse({ kind: "message", role: "tool", parts: [] }).success).toBe(false);
    expect(parse({ ...toolResponse, id: "42" }).success).toBe(false);
  });

  it("takes a message's durations as whole milliseconds, each optional", () => {
    expect(parse({ ...assistant, time_to_first_token_ms: 0, latency_ms: 40 }).success).toBe(true);
    expect(parse({ ...assistant, time_to_first_token_ms: -1 }).success).toBe(false);
    expect(parse({ ...assistant, time_to_first_token_ms: 1.5 }).success).toBe(false);
    expect(parse({ ...toolResponse, time_to_first_token_ms: 1 }).success).toBe(false);
  });

  it("marks a call to the application's tool, stored and served", () => {
    const entry = (client: unknown) => ({
      kind: "message",
      role: "assistant",
      parts: [{ type: "tool_call", id: "call_1", name: "ask", arguments: {}, client }],
    });
    expect(parse(entry(true)).success).toBe(true);
    expect(parse(entry(false)).success).toBe(false);
    const served = { ...entry(true), id: "7", turn_id: "run_1" } as TranscriptEntry;
    expect(publicTranscriptEntrySchema.parse(toPublicTranscriptEntry(served))).toEqual(
      served as PublicTranscriptEntry,
    );
  });

  it("refuses malformed usage", () => {
    expect(parse({ ...assistant, usage: { input_tokens: -1 } }).success).toBe(false);
  });

  it("accepts system instructions as text parts only, never empty", () => {
    expect(parse(system).success).toBe(true);
    expect(
      publicTranscriptEntrySchema.safeParse({ ...system, id: "1", turn_id: "run_1" }).success,
    ).toBe(true);
    expect(parse({ kind: "message", role: "system", parts: [] }).success).toBe(false);
    expect(
      parse({
        kind: "message",
        role: "system",
        parts: [{ type: "file", uri: "appfile://file_abc", mime_type: "text/plain" }],
      }).success,
    ).toBe(false);
  });
});

describe("entry `message` key and served `turn_id`", () => {
  it("accepts the streamed message's key on an assistant entry only, never empty", () => {
    expect(parse({ ...assistant, message: "9f1c" }).success).toBe(true);
    expect(parse({ ...assistant, message: "" }).success).toBe(false);
    expect(parse({ ...toolResponse, message: "9f1c" }).success).toBe(false);
  });

  it("requires a turn on a served entry and keeps the key", () => {
    const served = {
      kind: "message",
      role: "assistant",
      parts: [{ type: "text", content: "hi" }],
      id: "7",
      message: "9f1c",
    };
    expect(publicTranscriptEntrySchema.safeParse(served).success).toBe(false);
    const parsed = publicTranscriptEntrySchema.safeParse({ ...served, turn_id: "run_1" });
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data).toMatchObject({ turn_id: "run_1", message: "9f1c" });
  });
});

describe("toPublicTranscriptEntry", () => {
  it("strips what only the model's provider reads and keeps the rest", () => {
    const entry: TranscriptEntry = {
      ...assistant,
      id: "7",
      turn_id: "run_1",
      parts: [
        ...(assistant.kind === "message" ? assistant.parts : []),
        { type: "reasoning", content: "", redacted: true, signature: "enc" },
        { type: "text", content: "", signature: "end_opaque" },
      ],
    } as TranscriptEntry;
    const served = toPublicTranscriptEntry(entry);
    expect(JSON.stringify(served)).not.toContain("opaque");
    expect(JSON.stringify(served)).not.toContain('"signature"');
    expect(served).not.toHaveProperty("effort");
    expect(publicTranscriptEntrySchema.safeParse(served).success).toBe(true);
    expect(served).toMatchObject({ id: "7", turn_id: "run_1", finish_reason: "tool_call" });
    // A text that only held a signature is no text to show.
    expect((served as { parts: unknown[] }).parts).toEqual([
      { type: "reasoning", content: "Let me look." },
      { type: "text", content: "Looking it up." },
      expect.objectContaining({ type: "tool_call", id: "call_1", name: "invoke_operation" }),
      { type: "reasoning", content: "", redacted: true },
    ]);
  });

  it("refuses a signature in the public schema, on any part", () => {
    const { effort: _effort, ...body } = assistant as Extract<
      TranscriptEntryBody,
      { role: "assistant" }
    >;
    const accepts = (parts: unknown[]) =>
      publicTranscriptEntrySchema.safeParse({ ...body, parts, id: "7", turn_id: "run_1" }).success;
    for (const part of body.parts) {
      const { signature: _signature, ...bare } = part;
      expect([part.type, accepts([bare]), accepts([part])]).toEqual([part.type, true, false]);
    }
  });

  it("serves other entries as they are", () => {
    const entry = { ...toolResponse, id: "8", turn_id: "run_1" } as TranscriptEntry;
    expect<unknown>(toPublicTranscriptEntry(entry)).toBe(entry);
  });
});

describe("questionAsked", () => {
  const asks = (id: string, ...callIds: string[]): TranscriptEntry => ({
    kind: "message",
    role: "assistant",
    id,
    turn_id: "run_1",
    parts: callIds.map((callId) => ({
      type: "tool_call",
      id: callId,
      name: "appstrate__ask_user",
      arguments: { questions: [{ question: `${id} ${callId}` }] },
      question: true,
    })),
  });
  const names = (entry_id: string, tool_call_id: string): TranscriptEntry => ({
    kind: "step",
    type: "question_asked",
    level: "info",
    data: { entry_id, tool_call_id },
    id: "9",
    turn_id: "run_1",
  });

  it("is the call the step names, by its entry: another message may use its id", () => {
    const entries = [asks("1", "call_1"), asks("2", "call_1", "call_2")];
    expect(questionAsked([...entries, names("2", "call_1")])).toEqual({
      entryId: "2",
      callId: "call_1",
      questions: [{ question: "2 call_1" }],
    });
  });

  it("is none without the step, however many calls have no response", () => {
    expect(questionAsked([asks("1", "call_1", "call_2")])).toBeUndefined();
  });

  it("is none when the entries do not hold the call as a question", () => {
    expect(questionAsked([asks("1", "call_1"), names("2", "call_1")])).toBeUndefined();
    expect(questionAsked([asks("1", "call_1"), names("1", "call_2")])).toBeUndefined();
    const other: TranscriptEntry = {
      kind: "message",
      role: "assistant",
      id: "1",
      turn_id: "run_1",
      parts: [
        {
          type: "tool_call",
          id: "call_1",
          name: "search",
          arguments: { questions: [{ question: "Which country?" }] },
        },
      ],
    };
    expect(questionAsked([other, names("1", "call_1")])).toBeUndefined();
  });
});

describe("boundTranscriptEntry", () => {
  const long = "é".repeat(100); // 200 bytes

  it("bounds every part and keeps the structure", () => {
    const bounded = boundTranscriptEntry(
      {
        kind: "message",
        role: "assistant",
        parts: [
          { type: "reasoning", content: long, signature: "sig" },
          { type: "text", content: long },
          { type: "tool_call", id: "c", name: "t", arguments: { q: "x".repeat(500) } },
        ],
      },
      64,
    );
    expect(parse(bounded).success).toBe(true);
    if (bounded.kind !== "message" || bounded.role !== "assistant") throw new Error("shape");
    const [reasoning, text, call] = bounded.parts;
    const textHead = (text as { content: string }).content.split("…")[0]!;
    expect(Buffer.byteLength(textHead)).toBeLessThanOrEqual(64);
    expect(reasoning).toEqual({
      type: "reasoning",
      content: expect.stringContaining("…(truncated, 200 bytes)"),
    });
    expect(text).toMatchObject({
      type: "text",
      content: expect.stringContaining("…(truncated, 200 bytes)"),
    });
    expect(call).toMatchObject({
      type: "tool_call",
      id: "c",
      arguments: { __truncated: true, limit: 64 },
    });
  });

  it("keeps a signature when the part fits, and drops it with a cut text or cut arguments", () => {
    const signed: TranscriptEntryBody = {
      kind: "message",
      role: "assistant",
      parts: [
        { type: "text", content: long, signature: "msg_1" },
        { type: "tool_call", id: "c", name: "t", arguments: { q: long }, signature: "call_1" },
      ],
    };
    expect(boundTranscriptEntry(signed, 64)).toMatchObject({
      parts: [
        { content: expect.stringContaining("truncated") },
        { arguments: { __truncated: true, limit: 64 } },
      ],
    });
    expect(JSON.stringify(boundTranscriptEntry(signed, 64))).not.toContain("signature");

    const entry = assistant;
    expect(boundTranscriptEntry(entry, 10_000)).toEqual(entry);
  });

  it("bounds tool responses, system and user text and step data values, key by key", () => {
    const tool = boundTranscriptEntry(
      {
        ...toolResponse,
        parts: [{ type: "tool_call_response", id: "c", response: "y".repeat(300), is_error: true }],
      },
      32,
    );
    expect(tool).toMatchObject({
      parts: [
        { id: "c", is_error: true, response: expect.stringContaining("truncated, 300 bytes") },
      ],
    });

    const user = boundTranscriptEntry(
      { kind: "message", role: "user", parts: [{ type: "text", content: long }] },
      16,
    );
    expect(user).toMatchObject({
      parts: [{ type: "text", content: expect.stringContaining("truncated") }],
    });

    const instructions = boundTranscriptEntry(
      { kind: "message", role: "system", parts: [{ type: "text", content: long }] },
      16,
    );
    expect(parse(instructions).success).toBe(true);
    expect(instructions).toMatchObject({
      role: "system",
      parts: [{ type: "text", content: expect.stringContaining("truncated") }],
    });

    const step = boundTranscriptEntry(
      { kind: "step", type: "log", level: "info", data: { message: "z".repeat(300), short: 1 } },
      32,
    );
    expect(step).toMatchObject({
      kind: "step",
      data: { short: 1, message: expect.stringContaining("truncated") },
    });
    expect(parse(step).success).toBe(true);
  });

  it("bounding twice at the part budget keeps the original size", () => {
    const entry: TranscriptEntryBody = {
      kind: "message",
      role: "assistant",
      parts: [
        { type: "text", content: "t".repeat(100_000) },
        { type: "tool_call", id: "c", name: "t", arguments: { q: "q".repeat(100_000) } },
      ],
    };
    const once = boundTranscriptEntry(entry, 64 * KIB);
    if (once.kind !== "message" || once.role !== "assistant") throw new Error("shape");
    expect((once.parts[0] as { content: string }).content).toEndWith("…(truncated, 100000 bytes)");
    expect(boundTranscriptEntry(once, 64 * KIB)).toEqual(once);

    const tool = boundTranscriptEntry(
      {
        ...toolResponse,
        parts: [
          { type: "tool_call_response", id: "c", response: "r".repeat(70_000), is_error: false },
        ],
      },
      64 * KIB,
    );
    expect(boundTranscriptEntry(tool, 64 * KIB)).toEqual(tool);
  });

  it("cuts a text over the part budget that only ends like a cut", () => {
    const content = `${"u".repeat(70_000)}…(truncated, 99999 bytes)`;
    const bounded = boundTranscriptEntry(
      { kind: "message", role: "assistant", parts: [{ type: "text", content }] },
      64 * KIB,
    );
    expect(bounded).toMatchObject({
      parts: [
        {
          content: `${"u".repeat(64 * KIB)}…(truncated, ${Buffer.byteLength(content)} bytes)`,
        },
      ],
    });
  });
});

describe("boundTranscriptEntry, what a person wrote", () => {
  const userText = (content: string): TranscriptEntryBody => ({
    kind: "message",
    role: "user",
    parts: [{ type: "text", content }],
  });
  const contentOf = (entry: TranscriptEntryBody): string => {
    if (entry.kind !== "message") throw new Error("shape");
    return (entry.parts[0] as { content?: string; response?: string; instructions?: string })
      .content!;
  };

  it("keeps a user text of 150 000 bytes whole at the part budget", () => {
    const entry = userText("u".repeat(150_000));
    expect(boundTranscriptEntry(entry, 64 * KIB)).toEqual(entry);
  });

  it("keeps a user text of the size a message is accepted at, and cuts one past it", () => {
    const whole = userText("u".repeat(AGENT_MESSAGE_MAX_BYTES));
    expect(boundTranscriptEntry(whole, 64 * KIB)).toEqual(whole);
    const over = userText("u".repeat(AGENT_MESSAGE_MAX_BYTES + 1));
    const cut = contentOf(boundTranscriptEntry(over, 64 * KIB));
    expect(cut).toEndWith(`…(truncated, ${AGENT_MESSAGE_MAX_BYTES + 1} bytes)`);
    expect(Buffer.byteLength(cut)).toBeLessThan(AGENT_MESSAGE_MAX_BYTES + 100);
  });

  it("still cuts an assistant text, a tool response and launch instructions at the part budget", () => {
    const assistantCut = boundTranscriptEntry(
      {
        kind: "message",
        role: "assistant",
        parts: [{ type: "text", content: "a".repeat(150_000) }],
      },
      64 * KIB,
    );
    expect(contentOf(assistantCut)).toEndWith("…(truncated, 150000 bytes)");
    expect(Buffer.byteLength(contentOf(assistantCut))).toBeLessThan(64 * KIB + 100);

    const tool = boundTranscriptEntry(
      {
        ...toolResponse,
        parts: [
          { type: "tool_call_response", id: "c", response: "r".repeat(150_000), is_error: false },
        ],
      },
      64 * KIB,
    );
    if (tool.kind !== "message" || tool.role !== "tool") throw new Error("shape");
    expect(tool.parts[0]!.response as string).toEndWith("…(truncated, 150000 bytes)");

    const launch = boundTranscriptEntry(
      {
        kind: "message",
        role: "user",
        parts: [
          { type: "agent_launch", name: "run", title: "Run", instructions: "i".repeat(150_000) },
        ],
      },
      64 * KIB,
    );
    if (launch.kind !== "message" || launch.role !== "user") throw new Error("shape");
    const instructions = (launch.parts[0] as { instructions: string }).instructions;
    expect(instructions).toEndWith("…(truncated, 150000 bytes)");
    expect(Buffer.byteLength(instructions)).toBeLessThan(64 * KIB + 100);
  });
});

describe("fitTranscriptEntry", () => {
  const user = (...contents: string[]): TranscriptEntryBody => ({
    kind: "message",
    role: "user",
    parts: contents.map((content) => ({ type: "text" as const, content })),
  });
  const response = (...sizes: number[]): TranscriptEntryBody => ({
    kind: "message",
    role: "tool",
    parts: sizes.map((size, at) => ({
      type: "tool_call_response" as const,
      id: `c${at}`,
      response: "r".repeat(size),
      is_error: false,
    })),
  });

  it("keeps an entry within the limit whole, whatever the size of its parts", () => {
    for (const entry of [
      response(500 * KIB),
      user("m".repeat(AGENT_MESSAGE_MAX_BYTES)),
      assistant,
    ]) {
      const fitted = fitTranscriptEntry(entry);
      expect(fitted.entry).toBe(entry);
      expect(fitted.storedBytes).toBe(fitted.bytes);
    }
  });

  it("bounds the parts of an entry over the limit, no more than it takes", () => {
    const fitted = fitTranscriptEntry(response(600 * KIB, 10 * KIB));
    expect(fitted.partBudgetBytes).toBe(256 * KIB);
    expect(fitted.storedBytes).toBeLessThanOrEqual(TRANSCRIPT_ENTRY_BYTE_LIMIT);
    expect(fitted.entry).toMatchObject({
      parts: [
        { response: expect.stringContaining(`…(truncated, ${600 * KIB} bytes)`) },
        { response: "r".repeat(10 * KIB) },
      ],
    });
    const twoTexts = user("m".repeat(AGENT_MESSAGE_MAX_BYTES), "n".repeat(AGENT_MESSAGE_MAX_BYTES));
    expect(fitTranscriptEntry(twoTexts).storedBytes).toBeLessThanOrEqual(
      TRANSCRIPT_ENTRY_BYTE_LIMIT,
    );
  });

  it("changes nothing on an entry already fitted", () => {
    const { entry } = fitTranscriptEntry(response(600 * KIB));
    expect(fitTranscriptEntry(entry).entry).toBe(entry);
  });

  it("leaves a text that can be told from one kept whole, at any budget", () => {
    const contents = ({ entry }: { entry: TranscriptEntryBody }) =>
      entry.kind === "message"
        ? entry.parts.map((part) => (part.type === "text" ? part.content : ""))
        : [];
    const [long, short] = contents(fitTranscriptEntry(user("m".repeat(600 * KIB), "short")));
    expect([long!, short!].map(isCutPart)).toEqual([true, false]);
    const many = Array.from({ length: 4000 }, () => "p".repeat(2000));
    expect(contents(fitTranscriptEntry(user(...many))).every(isCutPart)).toBe(true);
    expect(isCutPart("It said …(truncated, 9 bytes)")).toBe(false);
  });

  it("keeps an entry no budget fits, at the smallest", () => {
    const fitted = fitTranscriptEntry(
      user(...Array.from({ length: 4000 }, () => "p".repeat(2000))),
    );
    expect(fitted.partBudgetBytes).toBe(256);
    if (fitted.entry.kind !== "message") throw new Error("shape");
    expect(fitted.entry.parts).toHaveLength(4000);
    expect(fitted.entry.parts[0]).toMatchObject({
      content: expect.stringContaining("…(truncated, 2000 bytes)"),
    });
  });
});

describe("fitConversationEntry", () => {
  type UserEntry = Extract<TranscriptEntryBody, { role: "user" }>;
  const user = (...parts: UserEntry["parts"]): UserEntry => ({
    kind: "message",
    role: "user",
    parts,
  });
  const text = (content: string) => ({ type: "text" as const, content });
  const platform = (content: string) => ({
    type: "platform" as const,
    now: "2026-12-30T10:00:00.000Z",
    sections: [
      { key: "spaces", text: content },
      { key: "notes", text: "Likes tables." },
    ],
  });
  const jsonBytes = (entry: TranscriptEntryBody) => Buffer.byteLength(JSON.stringify(entry));
  const long = "s".repeat(600 * KIB);
  const cut = `${"s".repeat(256 * KIB)}…(truncated, ${600 * KIB} bytes)`;

  it("never cuts what a person wrote, whatever its JSON weighs, beside a platform part it cuts", () => {
    for (const character of ["\n", '"', "\u0001"]) {
      const written = text(character.repeat(AGENT_MESSAGE_MAX_BYTES));
      const alone = user(platform("Yours."), written);
      const bytes = jsonBytes(alone);
      expect(bytes).toBeGreaterThan(TRANSCRIPT_ENTRY_BYTE_LIMIT);
      expect(fitTranscriptEntry(alone).entry).not.toEqual(alone);
      expect(fitConversationEntry(alone)).toEqual({ entry: alone, bytes, storedBytes: bytes });
      const told = user(platform(long), written);
      const fitted = user(platform(cut), written);
      expect(fitConversationEntry(told)).toEqual({
        entry: fitted,
        bytes: jsonBytes(told),
        storedBytes: jsonBytes(fitted),
        partBudgetBytes: 256 * KIB,
      });
    }
  });

  it("keeps the parts in their order, and bounds the others as if no text were there", () => {
    const file = {
      type: "file" as const,
      uri: "appfile://file_abc",
      mime_type: "application/pdf",
      name: "a.pdf",
    };
    const launch = (instructions: string) => ({
      type: "agent_launch" as const,
      name: "run",
      title: "Run",
      instructions,
    });
    const texts = ["\n", "n", '"'].map((character) => text(character.repeat(300 * KIB)));
    const others = [platform(long), launch(long), file];
    const { entry, partBudgetBytes } = fitTranscriptEntry(user(...others));
    const [told, launched] = (entry as UserEntry).parts;
    expect(partBudgetBytes).toBe(128 * KIB);
    const fitted = fitConversationEntry(
      user(texts[0]!, others[0]!, texts[1]!, others[1]!, others[2]!, texts[2]!),
    );
    expect(fitted.partBudgetBytes).toBe(partBudgetBytes);
    expect(fitted.entry).toEqual(user(texts[0]!, told!, texts[1]!, launched!, file, texts[2]!));
  });

  it("changes nothing on an entry already fitted", () => {
    const { entry } = fitConversationEntry(user(platform(long), text(long)));
    expect(fitConversationEntry(entry).entry).toBe(entry);
  });

  it("fits any other entry of the conversation as one of a run", () => {
    const step: TranscriptEntryBody = {
      kind: "step",
      type: "reprompt",
      level: "info",
      data: { reason: "runs_ended", platform: long },
    };
    const reply: TranscriptEntryBody = {
      kind: "message",
      role: "assistant",
      parts: [{ type: "text", content: long }],
    };
    const result: TranscriptEntryBody = {
      kind: "message",
      role: "tool",
      parts: [{ type: "tool_call_response", id: "c", response: long, is_error: false }],
    };
    for (const entry of [step, reply, result]) {
      const fitted = fitConversationEntry(entry);
      expect(fitted).toEqual(fitTranscriptEntry(entry));
      expect(fitted.partBudgetBytes).toBe(256 * KIB);
    }
  });
});
