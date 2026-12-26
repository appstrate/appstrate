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
  const entries = parseTranscriptEntries([asking]);
  const call = (progress: { running: boolean; handsOver?: boolean }) => {
    const items = transcriptItems(entries, [], progress);
    return items.find((item) => item.kind === "tool");
  };

  it("waits for the person once its run ended on it, and is cut short otherwise", () => {
    expect(call({ running: false, handsOver: true })?.state).toBe("handed_over");
    expect(call({ running: false })?.state).toBe("interrupted");
    expect(call({ running: true })?.state).toBe("running");
  });

  it("is a block of its own, never a step of an activity", () => {
    const lookup = {
      ...asking,
      id: "1",
      parts: [{ type: "tool_call", id: "c0", name: "search", arguments: {} }],
    };
    const items = transcriptItems(parseTranscriptEntries([lookup, asking]), [], { running: true });
    expect(transcriptBlocks(items, { fold: true }).map(({ kind }) => kind)).toEqual([
      "activity",
      "message",
      "tool",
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
