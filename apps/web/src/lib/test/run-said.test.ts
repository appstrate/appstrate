// SPDX-License-Identifier: Apache-2.0

/** What the person's side of a run shows: what they said, the files they gave, and no other parameter. */

import { describe, expect, it } from "bun:test";
import type { RecordedMessage } from "@appstrate/core/agent-message";
import type { EnrichedRun } from "@appstrate/shared-types";
import type { UserPart } from "@appstrate/ui/transcript/rows";
import { continuing, makeRun } from "../../test/run-fixture.ts";
import { runOpening, runOpeningText, runSaid, takesWords, type RunSaid } from "../run-said.ts";

const PDF = "appfile://file_pdf00000001";
const OFFER = { uri: PDF, name: "offre.pdf", mime_type: "application/pdf", size: 12 };
const INLINE = { package_ephemeral: true, inline_prompt: "Sum up", inline_manifest: {} };

const said = (text: string | null, over: Partial<RunSaid> = {}): RunSaid => ({
  text,
  expired: false,
  files: [],
  ...over,
});
const given = (input: unknown, run: Partial<EnrichedRun> = {}) => makeRun({ input, ...run });
const told = (text: string, files: RecordedMessage["files"] = [], run: Partial<EnrichedRun> = {}) =>
  makeRun({ message: { text, files }, ...run });

const CASES: [name: string, run: EnrichedRun, expected: RunSaid | null][] = [
  ["the text of its message", told("Hello"), said("Hello")],
  [
    "its message alone, a parameter of that name staying with the others",
    told("Hello", [], { input: { message: "Trees", language: "fr" } }),
    said("Hello"),
  ],
  ["the files of its message", told("Compare", [OFFER]), said("Compare", { files: [OFFER] })],
  ["no words for a message of files alone", told(" ", [OFFER]), said(null, { files: [OFFER] })],
  ["nothing for a run given parameters alone", given({ message: "Trees" }), null],
  ["nothing for a run given nothing", given(null), null],
  ["an inline run's prompt, never its input", given({ topic: "Trees" }, INLINE), said("Sum up")],
  [
    "the message of an inline run, its prompt being its instructions",
    told("Hi", [], INLINE),
    said("Hi"),
  ],
  [
    "an inline run past its retention",
    given({ topic: "Trees" }, { ...INLINE, inline_prompt: null, inline_manifest: null }),
    said(null, { expired: true }),
  ],
];

describe("runSaid", () => {
  for (const [name, run, expected] of CASES) {
    it(`gives ${name}`, () => expect(runSaid(run)).toEqual(expected));
  }
});

describe("the files given in the fields of a run", () => {
  const IN_FIELDS = {
    language: "fr",
    contract: PDF,
    pictures: ["data:image/png;name=100%.png;base64,", "appfile://file_png00000002"],
    bill: "data:application/pdf;name=bilan%20d%C3%A9cembre.pdf;base64,",
  };
  const BY_FIELD = [
    { field: "contract", ids: ["file_pdf00000001"], inlineNames: [] },
    { field: "pictures", ids: ["file_png00000002"], inlineNames: ["100%.png"] },
    { field: "bill", ids: [], inlineNames: ["bilan décembre.pdf"] },
  ];
  const fields = (run: EnrichedRun) => runOpening(run, undefined).fields;

  it("go with what was said, each under its field, whatever the field holds", () => {
    expect(fields(told("Compare", [OFFER], { input: IN_FIELDS }))).toEqual(BY_FIELD);
    expect(fields(given(IN_FIELDS, INLINE))).toEqual(BY_FIELD);
  });

  it("are followed by those given for context, a parameter of that name among them", () => {
    const CONTEXT = { ...INLINE, context_files: ["appfile://file_ctx00000003"] };
    const context = (ids: string[]) => ({ field: "context_files", ids, inlineNames: [] });
    expect(fields(given(IN_FIELDS, CONTEXT))).toEqual([...BY_FIELD, context(["file_ctx00000003"])]);
    expect(fields(given({ context_files: PDF }, CONTEXT))).toEqual([
      context(["file_pdf00000001", "file_ctx00000003"]),
    ]);
  });

  it("are what was given to go on, or to open a conversation, without a word", () => {
    expect(fields(given({ contract: PDF }, continuing()))).toHaveLength(1);
    expect(fields(given({ contract: PDF }, { agent_conversation_id: "chs_1" }))).toHaveLength(1);
  });

  it("stay with the parameters of a run launched with nothing else", () => {
    expect(fields(given(IN_FIELDS))).toEqual([]);
  });

  it("are not given again by an answer", () => {
    const run = given({ contract: PDF }, { ...INLINE, ...continuing() });
    expect(runOpening(run, { skipped: true }).fields).toEqual([]);
  });
});

describe("the copy of the person's side", () => {
  const answer = { answers: [{ choices: ["PDF"], text: "sans logo" }, { text: "A4" }] };

  it("is their words, nothing when they wrote none", () => {
    expect(runOpeningText(told("Hello"), undefined, undefined)).toBe("Hello");
    expect(runOpeningText(told("", [OFFER]), undefined, undefined)).toBe("");
    expect(runOpeningText(given({ message: "Trees" }), undefined, undefined)).toBe("");
  });

  it("is the answer they gave, nothing when they skipped the question", () => {
    expect(runOpeningText(given(null), undefined, answer)).toBe("PDF\nsans logo\nA4");
    expect(runOpeningText(given(null), undefined, { skipped: true })).toBe("");
    // The prompt of the inline run that asked was not said again.
    expect(runOpeningText(given(null, INLINE), undefined, answer)).toBe("PDF\nsans logo\nA4");
    expect(runOpeningText(told("In words"), undefined, { in_message: true })).toBe("In words");
  });

  it("is the answer then the message that came with it, an inline run's too", () => {
    for (const run of [told("Vite"), told("Vite", [], INLINE)]) {
      expect(runOpeningText(run, undefined, answer)).toBe("PDF\nsans logo\nA4\n\nVite");
    }
  });

  it("is the text of a chat message once, its files left out", () => {
    const run = told("Compare", [OFFER], { ...INLINE, message_session_id: "chs_1" });
    const file = { type: "file", uri: "appfile://file_a", name: "a.csv" } as const;
    const parts = [{ type: "text", content: "Compare" }, file, { type: "text", content: "vite" }];
    expect(runOpeningText(run, parts as readonly UserPart[], undefined)).toBe("Compare\n\nvite");
  });
});

describe("whether something is to be said on the person's side, before the run is read", () => {
  const TALKS = { message: { required: false, attachments: false } };
  /** A row of the exchange, which leaves the message out. */
  const { message: _message, ...unread } = makeRun();

  it("is what its row says, where it holds the message or that it is withheld", () => {
    expect(takesWords(told("Hello"), { message: null })).toBe(true);
    expect(takesWords(given(null), TALKS)).toBe(false);
    expect(takesWords(given(null, { message_withheld: true }), { message: null })).toBe(true);
  });

  it("is else what its agent takes, held for one that is not known", () => {
    expect(takesWords(unread, TALKS)).toBe(true);
    expect(takesWords(unread, { message: null })).toBe(false);
    expect(takesWords(unread, undefined)).toBe(true);
  });

  it("holds for an inline run, which opens on its prompt", () => {
    expect(takesWords(given(null, INLINE), { message: null })).toBe(true);
  });
});
