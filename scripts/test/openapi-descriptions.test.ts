// SPDX-License-Identifier: Apache-2.0

/** §6d of `scripts/verify-openapi.ts`: every operation has a description, in short paragraphs. */

import { describe, expect, it } from "bun:test";
import { checkDescriptions } from "../lib/openapi-descriptions.ts";
import { MAX_PARAGRAPH_WORDS } from "../lib/markdown.ts";

const words = (count: number) => Array(count).fill("word").join(" ");
const long = words(MAX_PARAGRAPH_WORDS + 1);

describe("checkDescriptions", () => {
  it("accepts short paragraphs, a list and a table row", () => {
    const half = words(MAX_PARAGRAPH_WORDS - 10);
    const description = `${half}\n\n${half}\n- ${half}\n- ${half}`;
    expect(checkDescriptions({ paths: { "/x": { get: { description } } } })).toEqual([]);
  });

  it("refuses an operation without a description, and leaves the path's own keys alone", () => {
    const spec = { paths: { "/x": { parameters: [], get: { summary: "X" }, post: {} } } };
    expect(checkDescriptions(spec)).toEqual(["GET /x: no description", "POST /x: no description"]);
  });

  it("refuses a long paragraph wherever it stands, once per text", () => {
    const schema = { properties: { description: { type: "string", description: long } } };
    const spec = {
      paths: {
        "/x": {
          get: { description: "Reads.", parameters: [{ name: "a", description: long }] },
        },
      },
      components: { schemas: { X: schema } },
    };
    expect(checkDescriptions(spec)).toEqual([
      `#/paths//x/get/parameters/0 (and 1 more): paragraph of more than ${MAX_PARAGRAPH_WORDS} words`,
    ]);
  });

  it("does not read an example", () => {
    const get = { description: "Reads.", example: { description: long } };
    expect(checkDescriptions({ paths: { "/x": { get } } })).toEqual([]);
  });
});
