// Copyright 2026 Appstrate
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { isFileField, isMultipleFileField } from "../src/file-field.ts";

const file = { type: "string", format: "uri", contentMediaType: "application/pdf" };
const uri = { type: "string", format: "uri" };

describe("the file-field rule", () => {
  const cases: Array<[string, unknown, "single" | "multiple" | "none"]> = [
    ["a file", file, "single"],
    ["a file of an empty media type", { ...file, contentMediaType: "" }, "single"],
    ["a URI without a media type", uri, "none"],
    ["a URI whose media type is false", { ...uri, contentMediaType: false }, "none"],
    ["a plain string", { type: "string" }, "none"],
    ["an array of files", { type: "array", items: file }, "multiple"],
    [
      "an array of files of an empty media type",
      { type: "array", items: { ...file, contentMediaType: "" } },
      "multiple",
    ],
    ["an array of URIs", { type: "array", items: uri }, "none"],
    ["an array without items", { type: "array", items: false }, "none"],
    ["a tuple whose first item is a file", { type: "array", items: [file] }, "multiple"],
    ["a nullable array of files", { type: ["array", "null"], items: file }, "multiple"],
    ["a value that is no schema", "nope", "none"],
    ["null", null, "none"],
  ];

  for (const [label, node, expected] of cases) {
    it(`reads ${label} as ${expected}`, () => {
      expect(isFileField(node)).toBe(expected !== "none");
      expect(isMultipleFileField(node)).toBe(expected === "multiple");
    });
  }
});
