// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { RUN_OWN_TOOLS } from "@appstrate/core/integration";
import { ApiError } from "../../../../src/lib/errors.ts";
import { MAX_TOOL_DECLARATIONS_BYTES } from "../../../../src/lib/tool-limits.ts";
import { parseCreateRequest } from "../../../../src/services/responses/request.ts";
import { readTools } from "../../../../src/services/responses/tools.ts";

const read = (tools: unknown) =>
  readTools(parseCreateRequest({ model: "@acme/support", input: "Hi", tools }).tools ?? []);

const fn = (name: string, rest: Record<string, unknown> = {}) => ({
  type: "function",
  name,
  ...rest,
});

function refusal(tools: unknown) {
  try {
    read(tools);
  } catch (err) {
    if (!(err instanceof ApiError)) throw err;
    // The body of a refusal names the first field a schema refuses.
    return { status: err.status, param: err.param ?? err.fieldErrors?.[0]?.field };
  }
  throw new Error("Not refused");
}

describe("the application's tools", () => {
  it("are stored as they were sent, without what was not said", () => {
    const parameters = { type: "object", properties: { q: { type: "string" } } };
    expect(
      read([
        fn("ask-1", { description: "Asks.", parameters, strict: false }),
        fn("Open_page", { description: null, parameters: null, strict: null }),
        fn("read"),
      ]),
    ).toEqual([
      { name: "ask-1", description: "Asks.", parameters, strict: false },
      ...["Open_page", "read"].map((name) => ({
        name,
        parameters: { type: "object", properties: {}, additionalProperties: false },
      })),
    ]);
  });

  it.each([
    ["one `$id` for two of them", { $id: "https://example.com/arguments" }],
    ["the `$schema` of another draft", { $schema: "http://json-schema.org/draft-07/schema#" }],
  ])("may have %s", (_, keywords) => {
    const given = ["string", "number"].map((type) => ({
      ...keywords,
      type: "object",
      properties: { q: { type } },
    }));
    for (const schemas of [given, given.toReversed()]) {
      const tools = schemas.map((parameters, at) => fn(`t${at}`, { parameters }));
      expect<unknown>(read(tools).map((tool) => tool.parameters)).toEqual(schemas);
    }
  });

  it("hold no text the database refuses", () => {
    const [tool] = read([
      fn("ask", { description: "a\0b", parameters: { type: "object", description: "a\0b" } }),
    ]);
    expect(JSON.stringify(tool)).not.toContain("\\u0000");
  });

  it.each<[string, unknown, string]>([
    ["no type", [{ name: "ask" }], "tools[0].type"],
    ["no name", [{ type: "function" }], "tools[0].name"],
    ["an empty name", [fn("")], "tools[0].name"],
    ["a name of 65 characters", [fn("a".repeat(65))], "tools[0].name"],
    ["a name with a space", [fn("ask me")], "tools[0].name"],
    ["a name that ends with a line break", [fn("ask\n")], "tools[0].name"],
    ["the name of an integration's tool", [fn("appstrate_platform__note")], "tools[0].name"],
    ["one name twice", [fn("ask"), fn("open"), fn("Ask")], "tools[2].name"],
    ["a field of its own", [fn("ask", { defer_loading: true })], "tools[0].defer_loading"],
    ["parameters that are no schema", [fn("ask", { parameters: "x" })], "tools[0].parameters"],
    [
      "parameters of another type",
      [fn("open"), fn("ask", { parameters: { type: "string" } })],
      "tools[1].parameters",
    ],
    ["parameters of no type", [fn("ask", { parameters: {} })], "tools[0].parameters"],
    [
      "a schema that does not compile",
      [fn("ask", { parameters: { type: "object", properties: { q: { type: "text" } } } })],
      "tools[0].parameters",
    ],
    [
      "a pattern that does not compile",
      [fn("ask", { parameters: { type: "object", properties: { q: { pattern: "(" } } } })],
      "tools[0].parameters",
    ],
    ["more than 128", Array.from({ length: 129 }, (_, i) => fn(`t${i}`)), "tools"],
    [
      "more than 512 KiB together",
      ["a", "b"].map((name) =>
        fn(name, { description: "x".repeat(MAX_TOOL_DECLARATIONS_BYTES / 2) }),
      ),
      "tools",
    ],
  ])("are refused with %s", (_, tools, param) => {
    expect(refusal(tools)).toEqual({ status: 400, param });
  });

  it("are refused under the name of a run's own tool, whatever the case", () => {
    expect(RUN_OWN_TOOLS.size).toBeGreaterThan(0);
    for (const name of [...RUN_OWN_TOOLS, "ask_user"]) {
      for (const taken of [name, name.toUpperCase()]) {
        expect(refusal([fn(taken)])).toEqual({ status: 400, param: "tools[0].name" });
      }
    }
  });

  it("may be 128", () => {
    expect(read(Array.from({ length: 128 }, (_, i) => fn(`t${i}`)))).toHaveLength(128);
  });
});
