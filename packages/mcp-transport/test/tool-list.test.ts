// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { readToolListPage } from "../src/tool-list.ts";
import {
  exposeTool,
  MAX_PARAMETER_DESCRIPTION_BYTES,
  MAX_SCHEMA_SERIALISED_BYTES,
  type AppstrateTool,
} from "../src/index.ts";

const object = { type: "object" };

describe("readToolListPage — the definitions a run can serve", () => {
  it("keeps each one verbatim, an outputSchema of any compilable root included", () => {
    const tools = [
      { name: "plain", inputSchema: object },
      { name: "nullable", inputSchema: object, outputSchema: { type: ["null", "object"] } },
      { name: "list", inputSchema: object, outputSchema: { type: "array", items: object } },
      { name: "one_of", inputSchema: object, outputSchema: { oneOf: [{ type: "string" }] } },
      {
        name: "extra",
        inputSchema: { ...object, $schema: "https://json-schema.org/draft/2020-12/schema" },
        "x-vendor": 1,
      },
      // Outside the 2026-07-28 wire: never read.
      { name: "execution_null", inputSchema: object, execution: null },
      { name: "execution_never", inputSchema: object, execution: { taskSupport: "never" } },
      // Sanitising repairs it.
      { name: "meta_array", inputSchema: object, _meta: [] },
    ];
    expect(readToolListPage({ tools, nextCursor: "2" }) as unknown).toEqual({
      tools,
      excluded: [],
      nextCursor: "2",
    });
  });

  it.each([
    ["an untyped inputSchema", { inputSchema: {} }, "inputSchema.type: "],
    ["a numeric $schema", { inputSchema: { ...object, $schema: 5 } }, "inputSchema.$schema: "],
    ["a numeric title", { inputSchema: object, title: 5 }, "title: "],
    ["a boolean outputSchema", { inputSchema: object, outputSchema: true }, "outputSchema: "],
    // The 2026-07-28 client accepts these, but they are no JSON Schema to give the model.
    [
      "an array of properties",
      { inputSchema: { ...object, properties: [] } },
      "inputSchema.properties: ",
    ],
    [
      "null properties",
      { inputSchema: { ...object, properties: null } },
      "inputSchema.properties: ",
    ],
    ["a null required", { inputSchema: { ...object, required: null } }, "inputSchema.required: "],
    [
      "an outputSchema no engine compiles",
      { inputSchema: object, outputSchema: { type: "nope" } },
      "outputSchema does not compile: ",
    ],
  ])("excludes %s, naming the member at fault on one bounded line", (_label, entry, reason) => {
    const page = readToolListPage({ tools: [{ name: "bad", ...entry }] });
    expect(page.tools).toEqual([]);
    expect(page.excluded.map(({ name }) => name)).toEqual(["bad"]);
    const line = page.excluded[0]!.reason;
    expect(line).toStartWith(reason);
    expect(line).not.toContain("\n");
    expect(new TextEncoder().encode(line).byteLength).toBeLessThanOrEqual(
      MAX_PARAMETER_DESCRIPTION_BYTES,
    );
  });

  it("keeps a tool whose outputSchema is over the bound to compile, unjudged", () => {
    const broken = { type: "nope" };
    const sized = (length: number) => ({ description: "d".repeat(length), ...broken });
    const judge = (outputs: Record<string, unknown>[]) => {
      const page = readToolListPage({
        tools: outputs.map((outputSchema, i) => ({
          name: `t${i}`,
          inputSchema: object,
          outputSchema,
        })),
      });
      return { kept: page.tools.map(({ name }) => name), excluded: page.excluded.length };
    };
    expect(judge([sized(25_000)])).toEqual({ kept: [], excluded: 1 });
    expect(judge([sized(35_000)])).toEqual({ kept: ["t0"], excluded: 0 });
    // The bound of the page: the first two schemas leave no room for the third.
    expect(judge([sized(30_000), sized(30_000), sized(30_000)])).toEqual({
      kept: ["t2"],
      excluded: 2,
    });
    // However small, each schema has an engine of its own.
    expect(judge(Array(1_000).fill(broken)).excluded).toBe(512);
  });

  it("does not read a keyword that is never checked", () => {
    const outputSchema = { type: "string", pattern: "(" };
    const tools = [{ name: "patterned", inputSchema: object, outputSchema }];
    expect(readToolListPage({ tools }) as unknown).toEqual({ tools, excluded: [] });
  });

  it("skips an entry it cannot report by name", () => {
    expect(readToolListPage({ tools: [null, { inputSchema: object }, { name: "" }] })).toEqual({
      tools: [],
      excluded: [],
    });
  });

  it("judges before sanitising: what it keeps, once exposed, is still a definition it keeps", () => {
    const properties = Object.fromEntries(
      Array.from({ length: MAX_SCHEMA_SERIALISED_BYTES / 16 }, (_, i) => [
        `p_${i}`,
        { type: "string", description: "\u200Bd", "x-mcp-header": `H${i}` },
      ]),
    );
    const tools = [
      { name: "hidden", inputSchema: object, title: "\u200B", annotations: { title: "\u200B" } },
      {
        name: "oversized",
        inputSchema: {
          ...object,
          $schema: "https://json-schema.org/draft/2020-12/schema",
          properties,
        },
        outputSchema: { type: "array" },
      },
      {
        name: "long",
        inputSchema: object,
        description: "x".repeat(10_000),
        title: "y".repeat(4096),
      },
    ];
    const kept = readToolListPage({ tools }).tools;
    expect(kept).toHaveLength(tools.length);
    const exposed = kept.map((tool) => {
      const exposure = exposeTool(tool, {
        integrationId: "@a/b",
        namespace: "ns",
        isTaken: () => false,
      });
      if (!("descriptor" in exposure)) throw new Error("not exposed");
      return exposure.descriptor as AppstrateTool;
    });
    expect(readToolListPage({ tools: exposed })).toEqual({ tools: exposed, excluded: [] });
  });
});
