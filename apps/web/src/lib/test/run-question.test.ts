// SPDX-License-Identifier: Apache-2.0

/** What the person's side of a message shows of its run's input. */

import { describe, expect, it } from "bun:test";
import type { EnrichedRun } from "@appstrate/shared-types";
import { makeRun } from "../../test/run-fixture.ts";
import { runQuestion, type RunQuestion } from "../run-question.ts";

const PDF = "file_pdf00000001";
const PNG = "file_png00000001";
const uri = (id: string) => `appfile://${id}`;
const HISTORY = [
  { role: "user", text: "Hello" },
  { role: "assistant", text: "Hi" },
];
const INLINE = { package_ephemeral: true, inline_prompt: "Sum up", inline_manifest: {} };
const TOOLS: Partial<EnrichedRun> = { client_tools: [] };

const text = (said: string) => ({ kind: "text", text: said }) as const;
const values = (said: Record<string, string>) =>
  ({
    kind: "values",
    values: Object.entries(said).map(([name, value]) => ({ name, text: value })),
  }) as const;

const NOTHING_ELSE = { history: false, inlineFileNames: [] };
type Expected = Pick<RunQuestion, "kind"> & Record<string, unknown>;

const given = (input: unknown, run: Partial<EnrichedRun> = {}) => makeRun({ input, ...run });

const CASES: [name: string, run: EnrichedRun, expected: Expected][] = [
  ["the text of `message`", given({ message: "Hello" }), text("Hello")],
  [
    "`message` alone, the other values staying on the run's page",
    given({ language: "fr", message: "Hello", tone: "warm" }),
    text("Hello"),
  ],
  ["the only value, whatever its name", given({ topic: "Trees" }), text("Trees")],
  [
    "several values, each with its name",
    given({ topic: "Trees", words: 300 }),
    values({ topic: "Trees", words: "300" }),
  ],
  [
    "values left empty as absent, false and 0 as given",
    given({ a: null, b: "", c: " ", d: [], e: {}, f: false, g: 0 }),
    values({ f: "false", g: "0" }),
  ],
  [
    "a list one item per line, any other structure as indented JSON",
    given({ cities: ["Lyon", "Paris"], range: { from: 1 }, rows: [{ id: 1 }] }),
    values({
      cities: "Lyon\nParis",
      range: '{\n  "from": 1\n}',
      rows: '[\n  {\n    "id": 1\n  }\n]',
    }),
  ],
  [
    "a `message` that is not a text as any value",
    given({ message: 12, unit: "kg" }),
    values({ message: "12", unit: "kg" }),
  ],

  [
    "the earlier messages as sent, beside `message`",
    given({ message: "And now?", history: HISTORY }),
    { ...text("And now?"), history: true },
  ],
  [
    "the earlier messages as sent, beside another single field",
    given({ history: HISTORY, topic: "Trees" }),
    { ...text("Trees"), history: true },
  ],
  ["no earlier message for an empty list", given({ message: "Hi", history: [] }), text("Hi")],
  [
    "a `history` that holds no message as any value",
    given({ history: "Founded in 1912", topic: "Trees" }),
    values({ history: "Founded in 1912", topic: "Trees" }),
  ],

  [
    "the files in the input's order, once each, apart from the text",
    given({ scan: uri(PNG), message: "Read it", others: [uri(PDF), uri(PNG)] }),
    { ...text("Read it") },
  ],
  [
    "a single file field with no text, nothing missing",
    given({ report: uri(PDF) }),
    { kind: "none" },
  ],
  [
    "a file sent inside the input by its name",
    given({
      topic: "Sum up",
      report: "data:application/pdf;name=bilan%20d%C3%A9cembre.pdf;base64,",
      pictures: ["data:image/png;name=100%.png;base64,"],
    }),
    { ...text("Sum up"), inlineFileNames: ["bilan décembre.pdf", "100%.png"] },
  ],

  [
    "an inline run's prompt",
    given(null, INLINE),
    { kind: "inline", prompt: "Sum up", input: null },
  ],
  [
    "an inline run's prompt, then its input",
    given({ topic: "Trees", words: 300 }, INLINE),
    { kind: "inline", prompt: "Sum up", input: values({ topic: "Trees", words: "300" }) },
  ],
  [
    "an inline run's files, not as its input",
    given({ _context_files: [uri(PDF)] }, INLINE),
    { kind: "inline", prompt: "Sum up", input: null },
  ],
  [
    "an inline run past its retention",
    given({ topic: "Trees" }, { ...INLINE, inline_prompt: null, inline_manifest: null }),
    { kind: "expired" },
  ],

  ["no input recorded", given(null), { kind: "missing" }],
  ["an input that says nothing as none recorded", given({ note: "" }), { kind: "missing" }],
  ["results of external tools alone, nothing missing", given(null, TOOLS), { kind: "none" }],
  [
    "the message sent along with results of external tools",
    given({ message: "In June." }, TOOLS),
    text("In June."),
  ],
];

describe("runQuestion", () => {
  for (const [name, run, expected] of CASES) {
    it(`gives ${name}`, () => {
      expect(runQuestion(run, true)).toEqual({ ...NOTHING_ELSE, ...expected } as RunQuestion);
    });
  }

  it("says that the reader's role withholds a saved agent's input, whatever was given", () => {
    const withheld: RunQuestion = { kind: "withheld", ...NOTHING_ELSE };
    expect(runQuestion(given(null), false)).toEqual(withheld);
    expect(runQuestion(given(null, TOOLS), false)).toEqual(withheld);
  });

  it("gives an inline run's prompt and input to a reader without `agents:read`", () => {
    expect(runQuestion(given({ topic: "Trees" }, INLINE), false)).toEqual({
      kind: "inline",
      prompt: "Sum up",
      input: text("Trees"),
      ...NOTHING_ELSE,
    });
  });
});
