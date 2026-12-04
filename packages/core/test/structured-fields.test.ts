// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import { parseStringListOfLists, serializeStringListOfLists } from "../src/structured-fields.ts";

describe("structured field list of inner lists", () => {
  it("serializes inner lists of strings, comma-space separated", () => {
    expect(
      serializeStringListOfLists([
        ["@acme/notion", "export_all"],
        ["@acme/crm", "create"],
      ]),
    ).toBe('("@acme/notion" "export_all"), ("@acme/crm" "create")');
    expect(serializeStringListOfLists([])).toBe("");
  });

  it("escapes a quote and a backslash in a string", () => {
    expect(serializeStringListOfLists([["a", 'say "hi" \\ bye']])).toBe(
      '("a" "say \\"hi\\" \\\\ bye")',
    );
  });

  it("writes non-ASCII text, a percent sign and control characters as a display string", () => {
    expect(serializeStringListOfLists([["a", "créer, 100%"]])).toBe('("a" %"cr%c3%a9er, 100%25")');
    expect(serializeStringListOfLists([["a", "x\ny"]])).toBe('("a" %"x%0ay")');
  });

  it("parses back what it serializes, whatever the characters", () => {
    const lists = [
      ["@acme/notion", "export,all"],
      ["@acme/crm", "ns:créer 🚀"],
      ["@acme/q", 'quote " back \\ percent % newline \n'],
      ["@acme/empty"],
    ];
    expect(parseStringListOfLists(serializeStringListOfLists(lists))).toEqual(lists);
  });

  it("round-trips a leading U+FEFF", () => {
    const lists = [["a", "\uFEFFx"], ["\uFEFF"]];
    expect(parseStringListOfLists(serializeStringListOfLists(lists))).toEqual(lists);
  });

  it("refuses a leading tab before the first member", () => {
    expect(() => parseStringListOfLists('\t("a")')).toThrow();
    expect(parseStringListOfLists(' ("a")')).toEqual([["a"]]);
  });

  it("accepts the optional whitespace around the commas, and an empty value", () => {
    expect(parseStringListOfLists(' ("a" "b") ,\t("c") ')).toEqual([["a", "b"], ["c"]]);
    expect(parseStringListOfLists("")).toEqual([]);
    expect(parseStringListOfLists("()")).toEqual([[]]);
  });

  it.each([
    ['"a"', "a bare item is not an inner list"],
    ['("a" "b"', "unterminated inner list"],
    ['("a""b")', "no space between items"],
    ["(a)", "a token is not a string"],
    ['("a";q=1)', "parameters are not accepted"],
    ['("a"),', "a trailing comma"],
    ['("a") ("b")', "no comma between members"],
    ['("a\\n")', "an unknown escape"],
    ['(%"%C3%A9")', "an uppercase percent-encoding"],
    ['(%"%ff")', "invalid UTF-8"],
    ['("é")', "non-ASCII in a plain string"],
  ])("refuses %s (%s)", (value) => {
    expect(() => parseStringListOfLists(value)).toThrow();
  });
});
