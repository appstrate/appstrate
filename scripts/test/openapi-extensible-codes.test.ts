// SPDX-License-Identifier: Apache-2.0

/**
 * §6c of `bun run verify:openapi`: a response list item's `code` lists its values with
 * `x-extensible-enum`, never `enum`, and `x-extensible-enum` stands alone.
 */

import { describe, it, expect } from "bun:test";
import { checkExtensibleCodeLists } from "../lib/openapi-extensible-codes.ts";

function specWith(body: unknown, schemas: Record<string, unknown> = {}): unknown {
  return {
    paths: {
      "/x": {
        get: {
          responses: {
            "200": { description: "ok", content: { "application/json": { schema: body } } },
          },
        },
      },
    },
    components: { schemas },
  };
}

const list = (item: unknown) => ({
  type: "object",
  properties: { warnings: { type: "array", items: item } },
});

describe("checkExtensibleCodeLists", () => {
  it("accepts an extensible code on a list item, and a closed enum outside a list", () => {
    const gaps = checkExtensibleCodeLists(
      specWith({
        type: "object",
        properties: {
          code: { type: "string", enum: ["connection_pinned"] },
          warnings: {
            type: "array",
            items: {
              type: "object",
              properties: { code: { type: "string", "x-extensible-enum": ["a", "b"] } },
            },
          },
        },
      }),
    );
    expect(gaps).toEqual([]);
  });

  it("refuses a closed enum on a list item's code, through $ref and allOf", () => {
    const gaps = checkExtensibleCodeLists(
      specWith(list({ $ref: "#/components/schemas/Warning" }), {
        Warning: {
          allOf: [
            { type: "object", properties: { code: { type: "string" } } },
            { type: "object", properties: { code: { type: "string", enum: ["a"] } } },
          ],
        },
      }),
    );
    expect(gaps).toEqual([
      "GET /x 200/warnings[] → #/components/schemas/Warning/allOf/1/code — a list item's code takes x-extensible-enum, not enum",
    ]);
  });

  it("refuses x-extensible-enum beside enum, and a list that is not of strings", () => {
    const gaps = checkExtensibleCodeLists(
      specWith({
        type: "object",
        properties: {
          status: { type: "string", enum: ["a"], "x-extensible-enum": ["a"] },
          reason: { type: "string", "x-extensible-enum": "a" },
        },
      }),
    );
    expect(gaps).toEqual([
      "GET /x 200/reason — x-extensible-enum is not a list of strings",
      "GET /x 200/status — x-extensible-enum beside enum",
    ]);
  });
});
