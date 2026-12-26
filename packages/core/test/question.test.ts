// SPDX-License-Identifier: Apache-2.0

/** What a question's call and its response hold, as every reader of a transcript reads them. */

import { describe, expect, it } from "bun:test";
import { AGENT_ANSWER_PART_TYPE, submittedChatMessageSchema } from "../src/chat-message.ts";
import {
  ANSWER_TEXT_MAX_CHARS,
  agentQuestionReplySchema,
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

  it("of an agent, is replied to by naming its run, once in a message", () => {
    const reply = { runId: "run_1", answers: [{ choices: ["A"], text: " or B " }] };
    expect(agentQuestionReplySchema.safeParse(reply).data).toEqual({
      runId: "run_1",
      reply: { answers: [{ choices: ["A"], text: "or B" }] },
    });
    const accepts = (...replies: unknown[]) =>
      submittedChatMessageSchema.safeParse({
        id: "msg_1",
        role: "user",
        parts: replies.map((data) => ({ type: AGENT_ANSWER_PART_TYPE, data })),
      }).success;
    expect(accepts(reply)).toBe(true);
    expect(accepts({ runId: "run_1", skipped: true })).toBe(true);
    for (const given of [
      { answers: reply.answers },
      { ...reply, skipped: true },
      { runId: "run_1" },
      { ...reply, questions: [{ question: "Which?" }] },
      undefined,
    ]) {
      expect(accepts(given)).toBe(false);
    }
    expect(accepts(reply, { runId: "run_2", skipped: true })).toBe(false);
  });

  it("names its question in the chat alone", () => {
    const skipped = true;
    expect(chatQuestionReplySchema.safeParse({ skipped }).success).toBe(false);
    expect(questionReplySchema.safeParse({ skipped, call_id: "call_1" }).success).toBe(false);
  });
});
