// SPDX-License-Identifier: Apache-2.0

/** A question and its answer, from a transcript's entries to the lines it draws. */

import { describe, expect, it } from "bun:test";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import {
  agentAnswerText,
  externalToolResult,
  transcriptBlocks,
  transcriptItems,
  type ClientResultItem,
} from "../src/transcript/transcript-rows.ts";
import { parseTranscriptEntries } from "../src/transcript/transcript-state.ts";

const ASKED = {
  questions: [
    {
      question: "Quel format ?",
      choices: [{ label: "PDF", help: "À imprimer" }, { label: "Word" }],
    },
    { question: "Pour qui ?", choices: [{ label: "A" }, { label: "B" }], multiple: true },
    { question: "Autre chose ?" },
  ],
};
const asking = {
  id: "2",
  turn_id: "trn_1",
  kind: "message",
  role: "assistant",
  parts: [
    { type: "text", content: "Avant de commencer" },
    { type: "tool_call", id: "c1", name: "ask_user", arguments: ASKED, question: true },
  ],
};
const answering = (response: Record<string, unknown>): PublicTranscriptEntry => ({
  id: "4",
  turn_id: "trn_2",
  kind: "message",
  role: "tool",
  parts: [{ type: "tool_call_response", id: "c1", name: "ask_user", response, is_error: false }],
});
const reprompt: PublicTranscriptEntry = {
  id: "5",
  turn_id: "trn_2",
  kind: "step",
  type: "reprompt",
  level: "info",
  data: { reason: "question_answered" },
};

describe("a question as an entry", () => {
  it("is read by its mark, never by its tool's name", () => {
    const [entry] = parseTranscriptEntries([asking]);
    const [, question] = transcriptItems([entry!], [], { running: false });
    expect(question).toMatchObject({ kind: "tool", callId: "c1", question: true });

    const unmarked = {
      ...asking,
      parts: [{ type: "tool_call", id: "c1", name: "ask_user", arguments: ASKED }],
    };
    const [call] = transcriptItems(parseTranscriptEntries([unmarked]), [], { running: false });
    expect(call).not.toHaveProperty("question");
  });
});

describe("a question in a transcript", () => {
  const step = (data: object) => ({
    id: "3",
    turn_id: "trn_1",
    kind: "step",
    type: "question_asked",
    level: "info",
    data,
  });
  const asked = step({ entry_id: "2", tool_call_id: "c1" });
  const read = (
    entries: object[],
    progress: Parameters<typeof transcriptItems>[2] = { running: false },
  ) => transcriptItems(parseTranscriptEntries(entries), [], progress);
  const states = (...of: Parameters<typeof read>) =>
    read(...of).flatMap((item) => (item.kind === "tool" ? `${item.id} ${item.state}` : []));
  const drawn = (...of: Parameters<typeof read>) =>
    transcriptBlocks(read(...of)).flatMap((block) => (block.kind === "tool" ? block.id : []));
  const calling = (id: string, ...parts: object[]) => ({
    ...asking,
    id,
    parts: parts.map((part) => ({
      type: "tool_call",
      id: "c1",
      name: "ask_user",
      arguments: {},
      ...part,
    })),
  });
  const QUESTION = { arguments: ASKED, question: true };

  it("is the person's once its run ended on it, which a step drawn nowhere says", () => {
    expect(states([asking], { running: true })).toEqual(["2:1 running"]);
    expect(states([asking, asked])).toEqual(["2:1 handed_over"]);
    expect(read([asking, asked]).map(({ id }) => id)).toEqual(["2:0", "2:1"]);
    expect(drawn([asking, asked])).toEqual(["2:1"]);
  });

  it("no step names, was never asked: an item, interrupted, no block", () => {
    const elsewhere = step({ entry_id: "1", tool_call_id: "c1" });
    for (const entries of [[asking], [asking, step({})], [asking, elsewhere]]) {
      expect(states(entries)).toEqual(["2:1 interrupted"]);
      expect(drawn(entries)).toEqual([]);
    }
    // Only a call to a tool of the application is handed over by how its run ended.
    expect(states([asking], { running: false, handsOver: true })).toEqual(["2:1 interrupted"]);
  });

  it("is told by its place from one whose refusal was lost", () => {
    const twice = calling("2", QUESTION, { ...QUESTION, id: "c2" });
    expect(states([twice, asked])).toEqual(["2:0 handed_over", "2:1 interrupted"]);
    expect(drawn([twice, asked])).toEqual(["2:0"]);
    const again = [calling("1", QUESTION), calling("2", QUESTION), asked];
    expect(states(again)).toEqual(["1:0 interrupted", "2:0 handed_over"]);
    expect(drawn(again)).toEqual(["2:0"]);
  });

  it("leaves another call of its message the response that bears its id", () => {
    const found = {
      ...asking,
      id: "2.5",
      role: "tool",
      parts: [{ type: "tool_call_response", id: "c1", response: "found", is_error: false }],
    };
    for (const parts of [
      [{ name: "search" }, QUESTION],
      [QUESTION, { name: "search" }],
    ]) {
      const items = read([calling("2", ...parts), found, asked]);
      expect(items.map((item) => item.kind === "tool" && [item.name, item.state])).toEqual(
        parts.map((part) =>
          part === QUESTION ? ["ask_user", "handed_over"] : ["search", "success"],
        ),
      );
    }
  });

  it("without the step, is only in the last message: the loop goes on from a refused one", () => {
    const again = [calling("1", QUESTION), calling("2", QUESTION)];
    for (const progress of [{ running: true }, { running: false, unread: true }]) {
      expect(states(again, progress)).toEqual(["1:0 interrupted", "2:0 running"]);
      expect(drawn(again, progress)).toEqual(["2:0"]);
    }
    const said = { ...asking, id: "2", parts: [{ type: "text", content: "Finalement" }] };
    expect(drawn([calling("1", QUESTION), said], { running: true })).toEqual([]);
    const writes = [{ turn_id: "trn_1", message: "m", seq: 1, parts: [] }];
    const [, question] = transcriptItems(parseTranscriptEntries([asking]), writes, {
      running: true,
    });
    expect(question).toMatchObject({ callId: "c1", state: "interrupted" });
  });

  it("stays as it was until its transcript is read to its end, and no other call does", () => {
    const unread = { running: false, unread: true };
    const other = calling("1", { id: "c0", name: "search" });
    expect(states([other, asking], unread)).toEqual(["1:0 interrupted", "2:1 running"]);
    expect(drawn([other, asking], unread)).toEqual(["2:1"]);
    expect(states([asking, asked], unread)).toEqual(["2:1 handed_over"]);
    // The step read, it says it all: the end adds nothing.
    const twice = calling("2", QUESTION, { ...QUESTION, id: "c2" });
    expect(drawn([twice], unread)).toEqual(["2:0", "2:1"]);
    expect(drawn([twice, asked], unread)).toEqual(["2:0"]);
  });

  it("is a block of its own, never a step of an activity", () => {
    const lookup = {
      ...asking,
      id: "1",
      parts: [{ type: "tool_call", id: "c0", name: "search", arguments: {} }],
    };
    const items = transcriptItems(parseTranscriptEntries([lookup, asking]), [], { running: true });
    expect(transcriptBlocks(items).map(({ kind }) => kind)).toEqual([
      "activity",
      "message",
      "tool",
    ]);
  });

  it("refused in its own message, was never asked: an item, no block", () => {
    const calls = (id: string, call: Record<string, unknown>) => ({
      ...asking,
      id,
      parts: [{ type: "tool_call", arguments: {}, ...call }],
    });
    const refusal = { id: "c1", response: "Too many questions", is_error: true };
    const entries = parseTranscriptEntries([
      calls("1", { id: "c0", name: "search" }),
      calls("2", { id: "c1", name: "ask_user", question: true }),
      {
        ...asking,
        id: "3",
        role: "tool",
        parts: [{ type: "tool_call_response", ...refusal }],
      },
      calls("4", { id: "c2", name: "search" }),
    ]);
    const items = transcriptItems(entries, [], { running: true });
    expect(items.map(({ id }) => id)).toEqual(["1:0", "2:0", "4:0"]);
    expect(items[1]).toMatchObject({ question: true, state: "error" });
    // The work on each side of it is one.
    expect(transcriptBlocks(items)).toMatchObject([
      { kind: "activity", items: [{ id: "1:0" }, { id: "4:0" }] },
    ]);
  });

  it("opens the next message on its answer, the step beside it unsaid", () => {
    const items = transcriptItems([answering({ content: "x", skipped: true }), reprompt], [], {
      running: true,
    });
    expect(items).toMatchObject([
      { kind: "client_result", callId: "c1", answer: { skipped: true } },
    ]);
    // Found and copied as what was answered, never as the text its model reads.
    expect(externalToolResult(items[0] as ClientResultItem)).toEqual({ skipped: true });
  });
});

describe("a reply to an agent", () => {
  const part = {
    type: "agent_answer" as const,
    runId: "run_1",
    agent: "Bilan",
    questions: ASKED.questions,
  };

  it("reads as what the person took and wrote", () => {
    const answers = [{ choices: ["PDF"] }, { choices: ["A", "B"], text: "et C" }, {}];
    expect(agentAnswerText({ ...part, reply: { answers } })).toBe("PDF\nA\nB\net C");
    expect(agentAnswerText({ ...part, reply: { skipped: true } })).toBe("");
  });
});
