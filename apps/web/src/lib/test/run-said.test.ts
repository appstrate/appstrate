// SPDX-License-Identifier: Apache-2.0

/** What the person's side of a run shows: what they said, and nothing else of its input. */

import { describe, expect, it } from "bun:test";
import type { EnrichedRun } from "@appstrate/shared-types";
import { makeRun } from "../../test/run-fixture.ts";
import { runSaid, type RunSaid } from "../run-said.ts";

const uri = (id: string) => `appfile://${id}`;
const INLINE = { package_ephemeral: true, inline_prompt: "Sum up", inline_manifest: {} };
/** An agent that names `request` as its message field. */
const TALK: Partial<EnrichedRun> = { message_field: "request" };

const said = (text: string | null, over: Partial<RunSaid> = {}): RunSaid => ({
  text,
  gone: null,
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
    said(null, { gone: "expired" }),
  ],
];

describe("runSaid", () => {
  for (const [name, run, expected] of CASES) {
    it(`gives ${name}`, () => expect(runSaid(run, true)).toEqual(expected));
  }

  it("says that the reader's role withholds what a conversation agent was told", () => {
    expect(runSaid(given(null, TALK), false)).toEqual(said(null, { gone: "withheld" }));
    expect(runSaid(given(null), false)).toBeNull();
    expect(runSaid(given(null, INLINE), false)).toEqual(said("Sum up"));
  });
});
