// SPDX-License-Identifier: Apache-2.0

/** What a run may open on, as its transcript holds it, and what is read of it. */

import type { TranscriptEntryBody } from "@appstrate/core/transcript";
import type { readOpening } from "../../src/services/run-opening.ts";
import { END, said } from "./message-fixtures.ts";

const response = (name: string, fields: Record<string, unknown> = {}): TranscriptEntryBody => ({
  kind: "message",
  role: "tool",
  parts: [
    {
      type: "tool_call_response",
      id: `call_${name}`,
      name,
      response: { content: [{ type: "text", text: "Blue." }], ...fields },
      is_error: false,
    },
  ],
});

const france = { answers: [{ text: "France" }] };
const FRANCE = response("ask_user", france);
const PAINTED = response("paint");
const OPENED = response("open_page");
const MESSAGE = said("user", "Go on.");

const answer = { entry: FRANCE, outcome: france };
const none = { results: false, answer: undefined, next: undefined };

export const OPENINGS: [
  title: string,
  entries: TranscriptEntryBody[],
  read: ReturnType<typeof readOpening>,
][] = [
  ["nothing", [], none],
  ["a message", [MESSAGE], { ...none, next: MESSAGE }],
  ["an answer", [FRANCE], { ...none, answer }],
  ["an answer, then a message", [FRANCE, MESSAGE], { ...none, answer, next: MESSAGE }],
  ["an answer, then the end of the run", [FRANCE, END], { ...none, answer, next: END }],
  ["results", [PAINTED, OPENED], { ...none, results: true }],
  ["results, then an answer", [PAINTED, OPENED, FRANCE], { ...none, results: true, answer }],
  [
    "results, an answer, then a message",
    [PAINTED, OPENED, FRANCE, MESSAGE],
    { results: true, answer, next: MESSAGE },
  ],
  [
    "a message, tools called later among which a question",
    [MESSAGE, PAINTED, FRANCE, END],
    { ...none, next: MESSAGE },
  ],
  [
    "a result, and an answer that only comes later",
    [PAINTED, MESSAGE, FRANCE],
    { results: true, answer: undefined, next: MESSAGE },
  ],
  [
    "the result of a tool that has the name of the question's, with no outcome",
    [response("ask_user"), MESSAGE],
    { results: true, answer: undefined, next: MESSAGE },
  ],
];
