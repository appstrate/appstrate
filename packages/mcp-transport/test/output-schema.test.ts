// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import { ProtocolErrorCode, type CallToolResult } from "@modelcontextprotocol/client";
import { type AppstrateToolDefinition } from "../src/index.ts";
import { createInProcessPair } from "../src/testing.ts";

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
