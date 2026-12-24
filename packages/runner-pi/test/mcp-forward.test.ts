// SPDX-License-Identifier: Apache-2.0

import { afterAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { validateToolArguments, type ToolCall } from "@earendil-works/pi-ai";
import {
  TOOL_INTEGRATION_META_KEY,
  type AppstrateTool,
  type CallToolResult,
} from "@appstrate/mcp-transport";
import { mcpToolForwardFactory, type McpToolForwardOptions } from "../src/mcp-forward.ts";
import { integrationOf } from "../src/tool-integration.ts";
import { runAgainstStub, stubGatewayModel } from "./helpers.ts";

const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "mcp-forward-"));
afterAll(() => fs.rm(workspace, { recursive: true, force: true }));

interface Registered {
  name: string;
  description: string;
  parameters: unknown;
  execute: (id: string, params: unknown, signal?: AbortSignal) => Promise<unknown>;
}

/** The tool the factory registers, over a client answering `result`, with what it saw. */
function forward(result: CallToolResult, options: Partial<McpToolForwardOptions> = {}) {
  const calls: Array<{ name: string; arguments?: Record<string, unknown> }> = [];
  const mcp: McpToolForwardOptions["mcp"] = {
    callTool: async (args) => {
      calls.push(args);
      return result;
    },
    readResource: async () => ({ contents: [] }),
  };
  let registered: Registered | undefined;
  mcpToolForwardFactory({
    mcp,
    tool: { name: "docs__search", inputSchema: { type: "object" } },
    workspace,
    ...options,
  })({ registerTool: (tool: Registered) => (registered = tool) } as never);
  return { tool: registered!, calls };
}

const text = (value: string): CallToolResult => ({ content: [{ type: "text", text: value }] });

describe("mcpToolForwardFactory", () => {
  /** What the loop makes of a call's `args`: the arguments it passes on, or its refusal. */
  function check(inputSchema: AppstrateTool["inputSchema"], args: ToolCall["arguments"]) {
    const { tool } = forward(text("ok"), { tool: { name: "docs__search", inputSchema } });
    const call = { type: "toolCall" as const, id: "c1", name: tool.name, arguments: args };
    try {
      return validateToolArguments(tool as never, call);
    } catch (err) {
      return (err as Error).message.split("\n")[1]!.trim();
    }
  }
  const object = (properties: Record<string, object>, rest: object = {}) =>
    ({ type: "object", properties, ...rest }) as AppstrateTool["inputSchema"];

  it("sends the model the schema the server wrote", async () => {
    const inputSchema = object(
      { id: { type: "string", pattern: "^a", format: "uri" }, next: { $ref: "#/$defs/node" } },
      {
        required: ["id"],
        additionalProperties: false,
        $defs: { node: { oneOf: [{ $ref: "#" }, { type: "null" }] } },
      },
    );
    const extension = mcpToolForwardFactory({
      mcp: { callTool: async () => text("ok"), readResource: async () => ({ contents: [] }) },
      tool: { name: "docs__search", inputSchema },
      workspace,
    });
    type Sent = { name: string; parameters?: unknown; input_schema?: unknown };
    for (const api of ["openai-completions", "anthropic-messages"] as const) {
      const { requests } = await runAgainstStub({
        model: stubGatewayModel(api),
        runner: { noWorkspace: true, extensionFactories: [extension], modelRetry: false },
      });
      const { tools } = JSON.parse(requests[0]!.body) as {
        tools: Array<Sent | { function: Sent }>;
      };
      const sent = tools
        .map((tool) => ("function" in tool ? tool.function : tool))
        .find((tool) => tool.name === "docs__search");
      expect(sent!.parameters ?? sent!.input_schema).toEqual(inputSchema);
    }
  });

  it("coerces a call's arguments, and refuses those outside what it checks", () => {
    const optional = { anyOf: [{ type: "integer" }, { type: "null" }] };
    const schema = object(
      {
        n: { type: "integer", minimum: 1 },
        optional,
        list: { type: "array", items: object({ on: { type: "boolean" } }), maxItems: 1 },
        mode: { enum: ["a", "b"] },
      },
      { required: ["n"] },
    );
    expect(check(schema, { n: "2", optional: "42", list: [{ on: "true" }], mode: "a" })).toEqual({
      n: 2,
      optional: 42,
      list: [{ on: true }],
      mode: "a",
    });
    expect(check(schema, { n: 1, optional: null })).toEqual({ n: 1, optional: null });
    expect(check(schema, {})).toBe("- n: missing");
    expect(check(schema, { n: 0 })).toStartWith("- n: ");
    expect(check(schema, { n: 1, mode: "c" })).toStartWith("- mode: ");
    expect(check(schema, { n: 1, list: [{}, {}] })).toStartWith("- list: ");
    expect(check(schema, { n: 1, optional: {} })).toStartWith("- optional: ");
  });

  it("converts the values of a map, and those of an optional list or object", () => {
    const optional = (schema: object) => ({ anyOf: [schema, { type: "null" }] });
    const schema = object(
      {
        headers: { type: "object", additionalProperties: { type: "string" } },
        tags: optional({ type: "array", items: { type: "string" } }),
        filter: optional(object({ on: { type: "boolean" } })),
      },
      { additionalProperties: false },
    );
    expect(
      check(schema, { headers: { "X-Size": 100 }, tags: "a", filter: { on: "true" } }),
    ).toEqual({ headers: { "X-Size": "100" }, tags: ["a"], filter: { on: true } });
    expect(check(schema, { tags: null, filter: null })).toEqual({ tags: null, filter: null });
    expect(check(schema, { other: 1 })).toStartWith("- other: ");
  });

  it("converts what a reference to a definition describes", () => {
    const filter = { $ref: "#/$defs/Filter" };
    const schema = object(
      {
        one: filter,
        list: { type: "array", items: filter },
        optional: { anyOf: [filter, { type: "null" }] },
        defaulted: { allOf: [filter], default: {}, description: "How to filter" },
        older: { $ref: "#/definitions/Size" },
      },
      {
        $defs: {
          Filter: object({ limit: { type: "integer" }, mode: { $ref: "#/$defs/Mode" } }),
          Mode: { type: "string", enum: ["1", "2"] },
        },
        definitions: { Size: { type: "integer" } },
      },
    );
    const given = { limit: "10", mode: 1 };
    const converted = { limit: 10, mode: "1" };
    expect(
      check(schema, { one: given, list: given, optional: given, defaulted: given, older: "3" }),
    ).toEqual({
      one: converted,
      list: [converted],
      optional: converted,
      defaulted: converted,
      older: 3,
    });
    expect(check(schema, { optional: null })).toEqual({ optional: null });
    expect(check(schema, { one: { mode: "3" } })).toStartWith("- one.mode: ");
  });

  it("converts by definitions that refer to themselves or to one another", () => {
    const ref = (name: string) => ({ $ref: `#/$defs/${name}` });
    const optional = (schema: object) => ({ anyOf: [schema, { type: "null" }] });
    type Value = ToolCall["arguments"][string];
    const nested = (depth: number, value: Value): Value =>
      depth === 0 ? value : { a: nested(depth - 1, value) };
    const names = Array.from({ length: 12 }, (_, i) => `d${i}`);
    const everyName = Object.fromEntries(names.map((name) => [name, optional(ref(name))]));
    /** What is made of `value` where `definitions` names its first definition. */
    const checkBy = (definitions: Record<string, object>, value: Value) =>
      check(object({ a: ref(Object.keys(definitions)[0]!) }, { $defs: definitions }), { a: value });
    const start = performance.now();

    const tree = { node: object({ n: { type: "integer" }, a: optional(ref("node")) }) };
    expect(checkBy(tree, { n: "1", a: { n: "2", a: { n: "3" } } })).toEqual({
      a: { n: 1, a: { n: 2, a: { n: 3 } } },
    });
    const recursive: Array<Record<string, object>> = [
      tree,
      { node: ref("node") },
      { node: ref("other"), other: ref("node") },
      { node: { allOf: [ref("node")] } },
      { node: optional(ref("node")) },
      { node: { anyOf: [ref("node"), ref("node")] } },
      { node: { type: "object", additionalProperties: optional(ref("node")) } },
      { node: { anyOf: [object({ a: ref("node") }), object({ a: ref("node"), b: {} })] } },
      { node: { ...optional({ type: "string" }), properties: { a: ref("node") } } },
      Object.fromEntries(names.map((name) => [name, object({ ...everyName, a: ref("d1") })])),
      Object.fromEntries(names.map((name) => [name, { anyOf: names.map(ref) }])),
    ];
    for (const definitions of recursive) {
      expect(checkBy(definitions, nested(200, "x"))).toEqual({ a: nested(200, "x") });
    }
    const list = { node: optional({ type: "array", items: ref("node") }) };
    expect(checkBy(list, [[], [[null]]])).toEqual({ a: [[], [[null]]] });
    expect(checkBy(list, "x")).toHaveProperty("a");

    // Unions within unions, each beside members of its own.
    let union: object = { type: "integer" };
    for (let depth = 0; depth < 16; depth++) {
      union = { ...optional({ type: "string" }), properties: { a: union } };
    }
    expect(check(object({ a: union }), { a: nested(16, []) })).toStartWith("- a.a.");

    expect(performance.now() - start).toBeLessThan(2_000);
  });

  it("leaves to the server what it does not check", () => {
    const string = { type: "string" };
    const integer = { type: "integer" };
    const schema = object(
      {
        union: { anyOf: [object({ a: string }, { required: ["a"] }), { $ref: "#/$defs/code" }] },
        missing: { $ref: "#/$defs/none" },
        elsewhere: { $ref: "https://acme.test/schema.json#/$defs/code" },
        within: { $ref: "#/$defs/code/anyOf/0" },
        root: { type: "array", items: { $ref: "#" } },
        renamed: { $id: "https://acme.test/other", properties: { a: { $ref: "#/$defs/code" } } },
        both: { allOf: [integer, { minimum: 2 }] },
        tuple: { type: "array", prefixItems: [string], items: integer },
        untyped: { items: integer },
        id: { type: "string", pattern: "^a", format: "uri" },
      },
      {
        patternProperties: { "^x-": string },
        additionalProperties: false,
        $defs: { code: integer, "code/anyOf/0": integer },
      },
    );
    const args = {
      union: { b: 1 },
      missing: "1",
      elsewhere: "1",
      within: "1",
      root: ["1"],
      renamed: { a: "1" },
      both: "1",
      tuple: ["a", 1],
      untyped: "1",
      id: "b",
      other: true,
    };
    expect(check(schema, args)).toEqual(args);
  });

  it("forwards a call to the upstream name", async () => {
    const { tool, calls } = forward(text("found"), { upstreamName: "search" });
    expect(tool.description).toBe("Integration tool: docs__search");
    expect(await tool.execute("call_1", { q: "x" })).toEqual({
      content: [{ type: "text", text: "found" }],
      details: undefined,
    });
    expect(calls).toEqual([{ name: "search", arguments: { q: "x" } }]);
  });

  it("records the integration tool its host stamped on the descriptor, none without one", () => {
    const integration = { id: "@acme/docs", tool: "search", title: "Search" };
    const { tool } = forward(text(""), {
      tool: {
        name: "docs__search",
        inputSchema: { type: "object" },
        _meta: { [TOOL_INTEGRATION_META_KEY]: integration },
      },
    });
    expect(integrationOf(tool)).toEqual(integration);
    expect(integrationOf(forward(text("")).tool)).toBeUndefined();
  });

  it("spills an embedded resource to the workspace", async () => {
    const { tool } = forward({
      content: [{ type: "resource", resource: { uri: "file:///r.txt", text: "body" } }],
    });
    const result = (await tool.execute("call_2", {})) as { content: Array<{ text: string }> };
    expect(result.content[0]!.text).toContain("resources/call_2-r.txt");
    expect(await Bun.file(path.join(workspace, "resources/call_2-r.txt")).text()).toBe("body");
  });

  it("projects mixed model audiences before either reading a link or writing a workspace file", async () => {
    const raw: CallToolResult = {
      content: [
        { type: "text", text: "visible", annotations: { audience: ["assistant"] } },
        { type: "text", text: "unrestricted" },
        {
          type: "resource",
          resource: { uri: "file:///private.txt", text: "private text" },
          annotations: { audience: ["user"] },
        },
        {
          type: "image",
          data: "cHJpdmF0ZQ==",
          mimeType: "image/png",
          annotations: { audience: ["user"] },
        },
        {
          type: "resource_link",
          name: "private",
          uri: "file:///private",
          annotations: { audience: ["user"] },
        },
      ],
      structuredContent: { also: "private text" },
    };
    let reads = 0;
    const { tool } = forward(raw, {
      mcp: {
        callTool: async () => raw,
        readResource: async () => {
          reads++;
          return { contents: [] };
        },
      },
    });
    const result = await tool.execute("audience", {});
    expect(JSON.stringify(result)).toContain("visible");
    expect(JSON.stringify(result)).toContain("unrestricted");
    expect(JSON.stringify(result)).not.toContain("private");
    expect(reads).toBe(0);
    expect(await Bun.file(path.join(workspace, "resources/audience-private.txt")).exists()).toBe(
      false,
    );
    expect(raw.structuredContent).toBeDefined();
  });

  it("hands the model a lone structuredContent as text, whatever its JSON value", async () => {
    for (const value of [null, [{ n: 1 }], { ok: true }]) {
      const { tool } = forward({ content: [], structuredContent: value } as never);
      expect(await tool.execute("lone", {})).toEqual({
        content: [{ type: "text", text: JSON.stringify(value) }],
        details: value,
      });
    }
  });

  it("ends a call its plan refuses without reaching the server", async () => {
    const { tool, calls } = forward(text("unused"), {
      plan: async () => ({ error: "no such file" }),
    });
    await expect(tool.execute("call_3", {})).rejects.toThrow("no such file");
    expect(calls).toEqual([]);
  });

  it("rethrows what the server or the plan throws", async () => {
    const failing = forward(text("unused"), {
      mcp: {
        callTool: async () => {
          throw new Error("connection reset");
        },
        readResource: async () => ({ contents: [] }),
      },
    });
    await expect(failing.tool.execute("call_5", {})).rejects.toThrow("connection reset");
    const planFailing = forward(text("unused"), {
      plan: async () => {
        throw new Error("plan broke");
      },
    });
    await expect(planFailing.tool.execute("call_6", {})).rejects.toThrow("plan broke");
  });

  it("sends the plan's arguments and finishes with its result", async () => {
    const { tool, calls } = forward(text("raw"), {
      plan: async (args) => ({
        args: { ...args, extra: true },
        finish: async (result, toolCallId) => ({
          content: [{ type: "text", text: `${toolCallId}:${result.content.length}` }],
          details: undefined,
        }),
      }),
    });
    expect(await tool.execute("call_4", { q: 1 })).toEqual({
      content: [{ type: "text", text: "call_4:1" }],
      details: undefined,
    });
    expect(calls).toEqual([{ name: "docs__search", arguments: { q: 1, extra: true } }]);
  });
});
