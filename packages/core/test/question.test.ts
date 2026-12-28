// SPDX-License-Identifier: Apache-2.0

/** What a question's call and its response hold, as every reader of a transcript reads them. */

import { describe, expect, it } from "bun:test";
import {
  ANSWER_TEXT_MAX_CHARS,
  askedQuestions,
  chatQuestionReplySchema,
  questionOutcome,
  questionReplySchema,
  readQuestionReply,
} from "../src/question.ts";

describe("a question", () => {
  it("is read from its call, whatever else that holds", () => {
    const question = {
      question: "Which?",
      choices: [{ label: "A", help: "first" }, { label: "B" }],
    };
    expect(askedQuestions({ questions: [question], extra: 1 })).toEqual([question]);
    // Cut by the size limit of what is served, or no question at all.
    for (const args of [{ __truncated: true }, "text", null, { questions: "x" }]) {
      expect(askedQuestions(args)).toEqual([]);
    }
  });

  it("has one of three outcomes, or none", () => {
    const content = [{ type: "text", text: "Answered." }];
    expect(questionOutcome({ content, answers: [{ choices: ["A"] }, {}] })).toEqual({
      answers: [{ choices: ["A"] }, {}],
    });
    expect(questionOutcome({ content, skipped: true })).toEqual({ skipped: true });
    expect(questionOutcome({ content, in_message: true })).toEqual({ in_message: true });
    expect(questionOutcome({ content })).toBeUndefined();
    expect(questionOutcome(undefined)).toBeUndefined();
  });

  it("takes answers or a skip, never both nor neither", () => {
    for (const [schema, named] of [
      [questionReplySchema, {}],
      [chatQuestionReplySchema, { runId: "run_1" }],
    ] as const) {
      const read = (body: Record<string, unknown>) => schema.safeParse({ ...named, ...body });
      expect(read({ answers: [{ text: " yes " }, {}] }).data).toEqual({
        ...named,
        answers: [{ text: "yes" }, {}],
      } as never);
      expect(read({ skipped: true }).data).toEqual({ ...named, skipped: true } as never);
      for (const refused of [
        {},
        { answers: [{}], skipped: true },
        { skipped: false },
        { answers: [{ choices: [] }] },
      ]) {
        expect(read(refused).success).toBe(false);
      }
    }
  });

  it("reads a reply given as such, as its JSON, or as the text of one answer", () => {
    const reply = { answers: [{ choices: ["PDF"] }, {}] };
    expect(readQuestionReply(reply)).toEqual(reply);
    expect(readQuestionReply(JSON.stringify(reply))).toEqual(reply);
    expect(readQuestionReply('{"skipped":true}')).toEqual({ skipped: true });
    expect(readQuestionReply(" PDF, please ")).toEqual({ answers: [{ text: "PDF, please" }] });
    // JSON that is no reply is what the person wrote.
    for (const text of ["42", '{"format":"PDF"}', '["PDF"]']) {
      expect(readQuestionReply(text)).toEqual({ answers: [{ text }] });
    }
    const longest = "x".repeat(ANSWER_TEXT_MAX_CHARS);
    expect(readQuestionReply(longest)).toEqual({ answers: [{ text: longest }] });
    for (const given of ["  ", `${longest}x`, '{"answers":"PDF"}', { answers: "PDF" }, 42, null]) {
      expect(readQuestionReply(given)).toBeUndefined();
    }
  });

  it("names the run that asked in the chat alone", () => {
    const skipped = true;
    expect(chatQuestionReplySchema.safeParse({ skipped }).success).toBe(false);
    expect(questionReplySchema.safeParse({ skipped, runId: "run_1" }).success).toBe(false);
  });
});
