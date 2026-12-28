// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { StructuredOutput } from "../src/components/structured-output.tsx";

/** What each field shows under its label, its description left out. */
const shown = (value: Record<string, unknown>) =>
  [
    ...renderToStaticMarkup(<StructuredOutput value={value} />).matchAll(/<dd[^>]*>(.*?)<\/dd>/gs),
  ].map(([, held]) => held!.replace(/<[^>]*>/g, "").replaceAll("&quot;", '"'));

describe("StructuredOutput", () => {
  it("says of a field returned empty that it is", () => {
    const empty = { list: [], object: {}, text: " ", none: null };
    expect(shown(empty)).toEqual(["—", "—", "—", "—"]);
  });

  it("does not take a zero nor a no for nothing", () => {
    expect(shown({ count: 0, done: false })).toEqual(["0", "false"]);
  });

  it("reads a list of values as one line, and as JSON when one of them is empty", () => {
    expect(shown({ list: ["a", 1, true] })).toEqual(["a, 1, true"]);
    expect(shown({ list: ["a", null] })).toEqual(['[\n  "a",\n  null\n]']);
  });

  it("puts the fields of the schema first, under their titles", () => {
    const schema = { properties: { b: { title: "Bilan", description: "Compteurs" }, c: {} } };
    const html = renderToStaticMarkup(<StructuredOutput value={{ a: 1, b: 2 }} schema={schema} />);
    expect(
      html
        .replace(/<[^>]*>/g, " ")
        .split(/\s+/)
        .filter(Boolean),
    ).toEqual([...["Bilan", "2", "Compteurs"], ...["a", "1"]]);
  });
});
