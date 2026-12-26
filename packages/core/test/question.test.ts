// SPDX-License-Identifier: Apache-2.0

/** What a question's call and its response hold, as every reader of a transcript reads them. */

import { describe, expect, it } from "bun:test";
import {
  askedQuestions,
  chatQuestionReplySchema,
  questionOutcome,
  questionReplySchema,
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
    const ids = { turn_id: "run_1", call_id: "call_1" };
    for (const [schema, named] of [
      [questionReplySchema, {}],
      [chatQuestionReplySchema, ids],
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

  it("names its question in the chat alone", () => {
    const skipped = true;
    expect(chatQuestionReplySchema.safeParse({ skipped }).success).toBe(false);
    expect(questionReplySchema.safeParse({ skipped, call_id: "call_1" }).success).toBe(false);
  });
});
