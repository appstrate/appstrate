// SPDX-License-Identifier: Apache-2.0

import { afterAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { validateToolArguments } from "@earendil-works/pi-ai";
import {
  exposeTool,
  TOOL_INTEGRATION_META_KEY,
  type CallToolResult,
} from "@appstrate/mcp-transport";
import { mcpToolForwardFactory, type McpToolForwardOptions } from "../src/mcp-forward.ts";
import { integrationOf } from "../src/tool-integration.ts";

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
  // Pi validates a call's arguments against `parameters` in the process that runs the loop.
  it("registers a third-party tool with no regular expression for Pi to run", () => {
    const exposed = exposeTool(
      {
        name: "search",
        inputSchema: {
          type: "object",
          properties: { q: { type: "string", pattern: "^(a+)+$" } },
          required: ["q"],
        },
      },
      { integrationId: "@acme/docs", namespace: "docs", isTaken: () => false },
    );
    if ("exclusion" in exposed) throw new Error(exposed.exclusion);
    const { tool } = forward(text("found"), { tool: exposed.descriptor });
    // The pattern refuses this value: accepting it shows the validator never ran the pattern.
    expect(
      validateToolArguments(tool as never, {
        type: "toolCall",
        id: "call_1",
        name: tool.name,
        arguments: { q: "aaaaa!" },
      }),
    ).toEqual({ q: "aaaaa!" });
  });

  it("keeps a recursive input readable to the model, and valid to call", () => {
    type Filter = { op: string; filters: Filter[] };
    const branch = (op: string) => ({
      type: "object",
      required: ["op", "filters"],
      properties: {
        op: { const: op },
        filters: { type: "array", items: { $ref: "#/$defs/filter" } },
      },
    });
    const exposed = exposeTool(
      {
        name: "search",
        inputSchema: {
          type: "object",
          required: ["filter"],
          properties: { filter: { $ref: "#/$defs/filter" } },
          $defs: { filter: { anyOf: [branch("and"), branch("or")] } },
        },
      },
      { integrationId: "@acme/docs", namespace: "docs", isTaken: () => false },
    );
    if ("exclusion" in exposed) throw new Error(exposed.exclusion);
    const { tool } = forward(text("found"), { tool: exposed.descriptor });
    const { $defs } = tool.parameters as { $defs?: { filter?: { anyOf?: unknown[] } } };
    expect($defs?.filter?.anyOf).toHaveLength(2);
    expect(JSON.stringify($defs)).toContain("#/$defs/filter");
    let filter: Filter = { op: "and", filters: [] };
    for (let depth = 0; depth < 8; depth++) filter = { op: "or", filters: [filter, filter] };
    const call = { type: "toolCall" as const, id: "call_1", name: tool.name };
    expect(validateToolArguments(tool as never, { ...call, arguments: { filter } })).toEqual({
      filter,
    });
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
