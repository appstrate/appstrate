// SPDX-License-Identifier: Apache-2.0

/** What a question's call and its response hold, as every reader of a transcript reads them. */

import { describe, expect, it } from "bun:test";
import { askedQuestions, questionOutcome, questionReplySchema } from "../src/question.ts";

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
    const content = [{ type: "text", text: "The user answered." }];
    expect(questionOutcome({ content, answers: [{ choices: ["A"] }, {}] })).toEqual({
      answers: [{ choices: ["A"] }, {}],
    });
    expect(questionOutcome({ content, skipped: true })).toEqual({ skipped: true });
    expect(questionOutcome({ content, in_message: true })).toEqual({ in_message: true });
    expect(questionOutcome({ content })).toBeUndefined();
    expect(questionOutcome(undefined)).toBeUndefined();
  });

  it("takes answers or a skip, never both nor neither", () => {
    const reply = { turn_id: "run_1", call_id: "call_1" };
    const takes = (body: Record<string, unknown>) =>
      questionReplySchema.safeParse({ ...reply, ...body }).success;
    expect(takes({ answers: [{ text: " yes " }, {}] })).toBe(true);
    expect(takes({ skipped: true })).toBe(true);
    expect(takes({})).toBe(false);
    expect(takes({ answers: [{}], skipped: true })).toBe(false);
    expect(takes({ skipped: false })).toBe(false);
    expect(takes({ answers: [{ choices: [] }] })).toBe(false);
  });
});
