// SPDX-License-Identifier: Apache-2.0

/** What the person's side of a run shows: what they said, and nothing else of its input. */

import { describe, expect, it } from "bun:test";
import type { EnrichedRun } from "@appstrate/shared-types";
import type { UserPart } from "@appstrate/ui/transcript/rows";
import { makeRun } from "../../test/run-fixture.ts";
import { runOpeningText, runSaid, type RunSaid } from "../run-said.ts";

const uri = (id: string) => `appfile://${id}`;
const INLINE = { package_ephemeral: true, inline_prompt: "Sum up", inline_manifest: {} };
/** An agent that names `request` as its message field. */
const TALK: Partial<EnrichedRun> = { message_field: "request" };

const said = (text: string | null, over: Partial<RunSaid> = {}): RunSaid => ({
  text,
  expired: false,
  inlineFileNames: [],
  ...over,
});
const given = (input: unknown, run: Partial<EnrichedRun> = {}) => makeRun({ input, ...run });
const told = (request: unknown) => given({ request }, TALK);

const CASES: [name: string, run: EnrichedRun, expected: RunSaid | null][] = [
  [
    "the field its agent names alone, the other values staying on the run's overview",
    given({ language: "fr", request: "Hello", message: "Other" }, TALK),
    said("Hello"),
  ],
  ["nothing for a task agent, whatever it was given", given({ message: "Trees" }), null],
  ["nothing for a run given nothing", given(null), null],
  ["a number", told(0), said("0")],
  ["a boolean", told(false), said("false")],
  ["a list one item per line", told(["Lyon", "Paris"]), said("Lyon\nParis")],
  ["any other structure as indented JSON", told({ from: 1 }), said('{\n  "from": 1\n}')],
  ["no words for a message left empty", told(" "), said(null)],
  ["no words for a file, which has its chip", told(uri("file_pdf00000001")), said(null)],
  [
    "the files sent inside the input, whichever the field, by their names",
    given(
      {
        request: "data:application/pdf;name=bilan%20d%C3%A9cembre.pdf;base64,",
        pictures: ["data:image/png;name=100%.png;base64,"],
      },
      TALK,
    ),
    said(null, { inlineFileNames: ["bilan décembre.pdf", "100%.png"] }),
  ],
  ["no words for a run that answers a question", given(null, TALK), said(null)],
  ["an inline run's prompt, never its input", given({ topic: "Trees" }, INLINE), said("Sum up")],
  [
    "an inline run past its retention",
    given({ message: "Trees" }, { ...INLINE, inline_prompt: null, inline_manifest: null }),
    said(null, { expired: true }),
  ],
];

describe("runSaid", () => {
  for (const [name, run, expected] of CASES) {
    it(`gives ${name}`, () => expect(runSaid(run)).toEqual(expected));
  }
});

describe("the copy of the person's side", () => {
  const answer = { answers: [{ choices: ["PDF"], text: "sans logo" }, { text: "A4" }] };

  it("is their words, nothing when they wrote none", () => {
    expect(runOpeningText(told("Hello"), undefined, undefined)).toBe("Hello");
    expect(runOpeningText(told(""), undefined, undefined)).toBe("");
    expect(runOpeningText(given({ message: "Trees" }), undefined, undefined)).toBe("");
  });

  it("is the answer they gave, nothing when they skipped the question", () => {
    expect(runOpeningText(given(null, TALK), undefined, answer)).toBe("PDF\nsans logo\nA4");
    expect(runOpeningText(given(null, TALK), undefined, { skipped: true })).toBe("");
    // The prompt of the inline run that asked was not said again.
    expect(runOpeningText(given(null, INLINE), undefined, answer)).toBe("PDF\nsans logo\nA4");
    expect(runOpeningText(told("In words"), undefined, { in_message: true })).toBe("In words");
  });

  it("is the text of a chat message, its files left out", () => {
    const run = given(null, { ...INLINE, message_session_id: "chs_1" });
    const file = { type: "file", uri: "appfile://file_a", name: "a.csv" } as const;
    const parts = [{ type: "text", content: "Compare" }, file, { type: "text", content: "vite" }];
    expect(runOpeningText(run, parts as readonly UserPart[], undefined)).toBe("Compare\n\nvite");
  });
});
