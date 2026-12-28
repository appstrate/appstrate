// SPDX-License-Identifier: Apache-2.0

/** What the reader of a run that waits for an answer may do about it, case by case. */

import { describe, expect, it } from "bun:test";
import type { EnrichedRun } from "@appstrate/shared-types";
import { makeRun } from "../../test/run-fixture.ts";
import { pendingQuestion } from "../pending-question.ts";

type Question = NonNullable<EnrichedRun["question"]>;
const QUESTION: Question = {
  asked: { call_id: "c1", questions: [{ question: "Quel format ?" }] },
  awaiting: "user",
  can_answer: false,
  can_abandon: false,
  answer: null,
};
const waiting = (question: Partial<Question>, run: Partial<EnrichedRun> = {}) =>
  makeRun({
    status: "input_required",
    userId: "usr_me",
    can_reply: false,
    question: { ...QUESTION, ...question },
    ...run,
  });
const read = (run: EnrichedRun) => pendingQuestion(run, "usr_me");

describe("pendingQuestion", () => {
  it("is nothing once answered, abandoned, or while the detail is not read", () => {
    const answer = { can_answer: true };
    expect(read(waiting(answer))).toBe("answer");
    expect(read(waiting({ awaiting: null }, { answered: true }))).toBeNull();
    expect(read(waiting(answer, { status: "cancelled" }))).toBeNull();
    expect(read(makeRun({ status: "input_required", question: null }))).toBeNull();
  });

  it("sends the assistant's owner to the chat, though they may answer", () => {
    expect(read(waiting({ can_answer: true }, { can_reply: true }))).toBe("reply");
  });

  it("sends to its conversation the author of a run it launched, and nobody else", () => {
    expect(read(waiting({ awaiting: "chat" }))).toBe("conversation");
    expect(read(waiting({ awaiting: "chat" }, { userId: "usr_other" }))).toBe("others");
  });

  it("never offers the form for a question that is not kept", () => {
    const purged = { asked: null, can_abandon: true };
    expect(read(waiting(purged))).toBe("purged");
    expect(read(waiting({ ...purged, can_answer: true }))).toBe("purged");
    // Only who may abandon it is told so.
    expect(read(waiting({ asked: null }))).toBe("others");
  });

  it("tells one who is awaited but may not launch from one who is not awaited", () => {
    expect(read(waiting({ can_abandon: true }))).toBe("nobody");
    expect(read(waiting({}))).toBe("others");
    expect(read(waiting({ awaiting: "run" }))).toBe("others");
    expect(read(waiting({ awaiting: null, can_abandon: true }))).toBe("nobody");
  });
});
