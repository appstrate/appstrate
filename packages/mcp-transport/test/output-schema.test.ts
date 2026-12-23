// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import { ProtocolErrorCode, type CallToolResult } from "@modelcontextprotocol/client";
import { type AppstrateToolDefinition } from "../src/index.ts";
import { serverOutputValidator } from "../src/output-schema-compiler.ts";
import { compileOutputSchema, createInProcessPair } from "../src/testing.ts";

const outputSchema = {
  type: "object" as const,
  required: ["done"],
  properties: { done: { type: "boolean" }, ref: { $ref: "#/$defs/Ref" } },
  additionalProperties: false,
  $defs: { Ref: { type: "string" } },
};

function typedTool(result: CallToolResult): AppstrateToolDefinition {
  return {
    descriptor: { name: "typed", inputSchema: { type: "object" }, outputSchema },
    handler: async () => result,
  };
}

/** Calls without `listTools` first, so the SDK client caches no validator: the verdict is the server's. */
async function call(result: CallToolResult): Promise<CallToolResult> {
  const pair = await createInProcessPair([typedTool(result)]);
  try {
    return (await pair.client.callTool({ name: "typed", arguments: {} })) as CallToolResult;
  } finally {
    await pair.close();
  }
}

const text = [{ type: "text" as const, text: "{}" }];

describe("createInProcessPair — declared outputSchema", () => {
  it("returns a result whose structuredContent matches", async () => {
    const structuredContent = { done: true, ref: "x" };
    expect((await call({ content: text, structuredContent })).structuredContent).toEqual(
      structuredContent,
    );
  });

  it("refuses a mismatching structuredContent as an internal error", async () => {
    const refused = call({ content: text, structuredContent: { done: "yes", extra: 1 } });
    await expect(refused).rejects.toMatchObject({ code: ProtocolErrorCode.InternalError });
    await expect(refused).rejects.toThrow(/outside its outputSchema/);
  });

  it("refuses a success without structuredContent", async () => {
    await expect(call({ content: text })).rejects.toMatchObject({
      code: ProtocolErrorCode.InternalError,
    });
  });

  it("leaves an isError result unchecked", async () => {
    const result = await call({ content: text, isError: true });
    expect(result.isError).toBe(true);
  });
});

describe("createInProcessPair — the outputSchema engine", () => {
  const returning = (name: string, outputSchema: Record<string, unknown>, value: unknown) =>
    ({
      descriptor: { name, inputSchema: { type: "object" }, outputSchema },
      handler: async () => ({ content: text, structuredContent: value }),
    }) as AppstrateToolDefinition;

  it("validates with JSON Schema 2020-12, the dialect of a schema declaring none", async () => {
    const tuple = { type: "array", prefixItems: [{ type: "string" }], items: false };
    const schema = { type: "object", properties: { t: tuple } };
    const pair = await createInProcessPair([returning("tuple", schema, { t: ["a"] })]);
    try {
      const result = await pair.client.callTool({ name: "tuple", arguments: {} });
      expect(result.structuredContent).toEqual({ t: ["a"] });
    } finally {
      await pair.close();
    }
  });

  it("checks a pattern the platform's own schema declares", async () => {
    const schema = { type: "object", properties: { id: { type: "string", pattern: "^b" } } };
    const pair = await createInProcessPair([returning("own", schema, { id: "a" })]);
    try {
      await expect(pair.client.callTool({ name: "own", arguments: {} })).rejects.toThrow(
        /outside its outputSchema/,
      );
    } finally {
      await pair.close();
    }
  });

  it("validates each tool against its own schema when two declare the same $id", async () => {
    const $id = "https://example.com/out";
    const pair = await createInProcessPair([
      returning("a", { $id, type: "object", required: ["a"] }, { a: 1 }),
      returning("b", { $id, type: "object", required: ["b"] }, { b: 1 }),
    ]);
    try {
      for (const name of ["a", "b"]) {
        const result = await pair.client.callTool({ name, arguments: {} });
        expect(result.structuredContent).toEqual({ [name]: 1 });
      }
    } finally {
      await pair.close();
    }
  });
});

describe("compileOutputSchema", () => {
  const refuses = (schema: Record<string, unknown>, value: unknown) => {
    const compiled = compileOutputSchema(schema);
    return compiled.ok ? !compiled.validate(value).valid : compiled.error;
  };

  it("reads a schema in the dialect it declares, and refuses one it does not know", () => {
    const tuple = (dialect: string) => ({
      $schema: `http://json-schema.org/${dialect}/schema#`,
      items: [{ type: "string" }],
      prefixItems: [{ type: "number" }],
    });
    expect(refuses(tuple("draft-07"), [1])).toBe(true);
    expect(refuses(tuple("draft-07"), ["a"])).toBe(false);
    expect(refuses({ prefixItems: [{ type: "number" }] }, ["a"])).toBe(true);
    expect(refuses(tuple("draft-04"), [1])).toContain("unsupported dialect");
  });

  it("reports the first error alone", () => {
    const compiled = compileOutputSchema({ items: { type: "string" } });
    if (!compiled.ok) throw new Error(compiled.error);
    expect(compiled.validate([1, 2, 3]).errorMessage).toBe("data/0 must be string");
  });

  it("answers at once for a schema that declares itself asynchronous", () => {
    expect(refuses({ $async: true, type: "object" }, 1)).toBe(true);
  });
});

describe("serverOutputValidator", () => {
  it("compiles a schema once, whatever the number of calls", () => {
    let reads = 0;
    const schema = {
      get type() {
        reads += 1;
        return "object";
      },
    };
    expect(serverOutputValidator.getValidator(schema)(1).valid).toBe(false);
    const compiling = reads;
    expect(compiling).toBeGreaterThan(0);
    expect(serverOutputValidator.getValidator(schema)(1).valid).toBe(false);
    expect(reads).toBe(compiling);
  });
});
