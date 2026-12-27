// SPDX-License-Identifier: Apache-2.0

/** The question of any run: who is given the tool, which replies fit it, and what they make. */

import { describe, expect, it } from "bun:test";
import { PLATFORM_INTEGRATION_ID } from "@appstrate/core/integration";
import { QUESTION_REPLY_FORMS, type AskedQuestion } from "@appstrate/core/question";
import type { TranscriptEntryBody } from "@appstrate/core/transcript";
import {
  checkReply,
  holdsAskUser,
  openingResponse,
  recordedOutcome,
  selectsAskUser,
} from "../../../src/services/run-question.ts";
import { ApiError } from "../../../src/lib/errors.ts";

const FORMAT: AskedQuestion = {
  question: "Which format?",
  choices: [{ label: "PDF" }, { label: "Word" }],
};
const TEAMS: AskedQuestion = {
  question: "Which teams?",
  choices: [{ label: "Sales" }, { label: "Finance" }],
  multiple: true,
};

/** The detail of the refusal `act` throws; `null` when it throws none. */
function refusal(act: () => unknown): string | null {
  try {
    act();
    return null;
  } catch (err) {
    if (!(err instanceof ApiError)) throw err;
    expect({ status: err.status, param: err.param }).toEqual({ status: 400, param: "answer" });
    return err.message;
  }
}
const textOf = (entry: TranscriptEntryBody) => {
  const part = entry.kind === "message" && entry.role === "tool" ? entry.parts[0]! : undefined;
  return (part!.response as { content: { text: string }[] }).content[0]!.text;
};

describe("ask_user", () => {
  it("is given to an agent that selects it by name, by its manifest and by what its run holds", () => {
    for (const [tools, given] of [
      [["log", "ask_user"], true],
      [["log"], false],
      ["*", false],
      [undefined, false],
    ] as const) {
      const manifest = {
        dependencies: { integrations: { [PLATFORM_INTEGRATION_ID]: "^1.0.0" } },
        ...(tools ? { integrations_configuration: { [PLATFORM_INTEGRATION_ID]: { tools } } } : {}),
      };
      expect(selectsAskUser(manifest)).toBe(given);
      const held = tools === undefined || tools === "*" ? "*" : new Set(tools);
      expect(holdsAskUser(new Map([[PLATFORM_INTEGRATION_ID, held]]))).toBe(given);
    }
    expect(holdsAskUser(new Map([["@acme/other", new Set(["ask_user"])]]))).toBe(false);
  });
});

describe("a reply to a question", () => {
  it("has an answer per question, each among the choices offered", () => {
    const asked = [FORMAT, TEAMS];
    const answers = (...given: { choices?: string[]; text?: string }[]) =>
      refusal(() => checkReply(asked, { answers: given }));
    expect(answers({ choices: ["PDF"] }, { choices: ["Sales", "Finance"], text: "both" })).toBe(
      null,
    );
    expect(answers({}, { text: "none" })).toBe(null);
    expect(refusal(() => checkReply(asked, { skipped: true }))).toBe(null);
    // As a text alone is, for one question.
    expect(answers({ text: "PDF" })).toBe(
      `2 answers are expected and 1 given: ${QUESTION_REPLY_FORMS}.`,
    );
    expect(answers({}, {})).toContain("At least one question");
    expect(answers({ choices: ["Excel"] }, {})).toContain("Answer 1 names a choice");
    expect(answers({}, { choices: ["Sales", "Sales"] })).toContain("Answer 2 names a choice");
    expect(answers({ choices: ["PDF", "Word"] }, {})).toBe("Question 1 takes one choice.");
  });

  it("is told to the model without saying where it was given, and read back", () => {
    const question = { callId: "call_1", questions: [FORMAT, TEAMS] };
    const outcome = { answers: [{ choices: ["PDF"], text: "A4" }, {}] };
    const given = openingResponse(question, outcome);
    expect(textOf(given)).toBe(
      "Answered.\n1. Which format?\nChosen: PDF\nWritten: A4\n2. Which teams?\nNo answer.",
    );
    expect(recordedOutcome(given)).toEqual(outcome);
    const skipped = openingResponse(question, { skipped: true });
    expect(textOf(skipped)).toStartWith("No answer: go on without asking it again.");
    expect(recordedOutcome(skipped)).toEqual({ skipped: true });
    const inMessage = openingResponse(question, { in_message: true });
    expect(textOf(inMessage)).toBe("Answered by the message that follows.");
    expect(recordedOutcome(inMessage)).toEqual({ in_message: true });
    expect(recordedOutcome(undefined)).toBeUndefined();
  });
});
