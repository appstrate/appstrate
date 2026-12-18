// SPDX-License-Identifier: Apache-2.0

/**
 * A tool of the 2026-07-28 model (SEP-2106: any `outputSchema` root, any `structuredContent`)
 * served on both legs of `serveDualEraPost`. The 2025 leg must hand every 2025 client a list and
 * results its own schemas accept, the 2026 leg the tool verbatim; each assertion goes through a
 * client or the SDK's own result schema, so it proves what that client accepts.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema, ListToolsResultSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  createMcpHttpClient,
  ErrorCode,
  parseMcpPost,
  serveDualEraPost,
  type AppstrateToolDefinition,
} from "../src/index.ts";
import { forgetProtocolEras, handlerFetch } from "../src/testing.ts";

const URL_ = "http://mcp.test/mcp";

const NULLABLE = {
  type: ["null", "object"],
  properties: { id: { type: "string" } },
  required: ["id"],
};
const LIST = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "array",
  items: { $ref: "#/$defs/Item" },
  $defs: { Item: { type: "object", properties: { n: { type: "number" } }, required: ["n"] } },
};
const CHOICE = {
  oneOf: [
    { type: "string" },
    { type: "object", properties: { a: { type: "number" } }, required: ["a"] },
  ],
};
/** An object root the v1 `ToolSchema` still refuses: a boolean property schema. */
const BOOLEAN_PROPERTY = { type: "object", properties: { any: true } };
const OBJECT = {
  type: "object",
  properties: { ok: { type: "boolean" } },
  required: ["ok"],
};

/** A tool returning `args.value` as its `structuredContent`, with the JSON in a text block. */
function tool(name: string, outputSchema?: Record<string, unknown>): AppstrateToolDefinition {
  return {
    descriptor: {
      name,
      inputSchema: { type: "object" },
      ...(outputSchema ? { outputSchema } : {}),
    },
    // A relay hands back any JSON value here, whatever the v1 type of the result says.
    handler: async (args) =>
      ({
        content: [{ type: "text", text: JSON.stringify(args.value) }],
        structuredContent: args.value,
      }) as never,
  };
}

const tools = [
  tool("nullable", NULLABLE),
  tool("list", LIST),
  tool("choice", CHOICE),
  tool("boolean_property", BOOLEAN_PROPERTY),
  tool("object", OBJECT),
  tool("untyped"),
];

async function endpoint(request: Request): Promise<Response> {
  if (request.method !== "POST") return new Response(null, { status: 405 });
  const body = await request.arrayBuffer();
  return serveDualEraPost(
    {
      tools,
      serverInfo: { name: "eras", version: "1.0.0" },
      options: {},
      request,
      body,
      post: parseMcpPost(body),
    },
    () => {},
  );
}

/** One raw 2025 request, as a 2025 client sends it after `initialize`; its JSON-RPC answer. */
async function legacyRpc(method: string, params: Record<string, unknown> = {}) {
  const response = await endpoint(
    new Request(URL_, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-11-25",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
  );
  return (await response.json()) as { result?: Record<string, unknown>; error?: { code: number } };
}

const legacyCall = async (name: string, value: unknown) =>
  CallToolResultSchema.parse(
    (await legacyRpc("tools/call", { name, arguments: { value } })).result,
  );

const wrapped = (schema: Record<string, unknown>) => ({
  type: "object",
  properties: { result: schema },
  required: ["result"],
});

/** Every call each era is given: tool, value. */
const CALLS: [string, unknown][] = [
  ["nullable", null],
  ["nullable", { id: "x" }],
  ["list", [{ n: 1 }, { n: 2 }]],
  ["choice", "hi"],
  ["choice", { a: 1 }],
  ["boolean_property", { any: [1] }],
  ["object", { ok: true }],
  ["untyped", [1, 2]],
];

/** The `structuredContent` a 2025 client receives for `value` from `name`: only `object` is carried as is. */
const legacyValue = (name: string, value: unknown) =>
  (name === "object" ? value : { result: value }) as Record<string, unknown>;

afterEach(() => forgetProtocolEras());

describe("serveDualEraPost — the 2025 leg down-levels 2026-07-28 tools", () => {
  it("lists every tool in a shape the v1 ListToolsResultSchema accepts, wrapping each schema it cannot carry", async () => {
    const listed = ListToolsResultSchema.parse((await legacyRpc("tools/list")).result);
    const schemas: Record<string, unknown> = Object.fromEntries(
      listed.tools.map((t) => [t.name, t.outputSchema]),
    );
    expect(schemas).toEqual({
      nullable: wrapped(NULLABLE),
      // A same-document pointer follows its schema under `/properties/result`.
      list: {
        // The dialect stays declared at the root the client compiles.
        $schema: LIST.$schema,
        ...wrapped({ ...LIST, items: { $ref: "#/properties/result/$defs/Item" } }),
      },
      choice: wrapped(CHOICE),
      boolean_property: wrapped(BOOLEAN_PROPERTY),
      object: OBJECT,
      untyped: undefined,
    });
  });

  for (const [name, value] of CALLS) {
    it(`sends ${name} → ${JSON.stringify(value)} as a result the v1 CallToolResultSchema accepts`, async () => {
      const result = await legacyCall(name, value);
      expect(result.structuredContent).toEqual(legacyValue(name, value));
      expect(result.content).toEqual([{ type: "text", text: JSON.stringify(value) }]);
    });
  }

  it("answers the v1 SDK client, which compiles each listed schema and validates each result", async () => {
    const client = new Client({ name: "v1", version: "1.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(URL_), { fetch: handlerFetch(endpoint) }),
    );
    try {
      await client.listTools();
      for (const [name, value] of CALLS) {
        const result = await client.callTool({ name, arguments: { value } });
        expect(result.structuredContent).toEqual(legacyValue(name, value));
      }
    } finally {
      await client.close();
    }
  });

  it("answers the v2 client on the 2025 era, which compiles each listed schema and validates each result", async () => {
    const client = await createMcpHttpClient(URL_, {
      era: "legacy",
      fetch: handlerFetch(endpoint),
    });
    try {
      expect(client.getProtocol()?.era).toBe("legacy");
      expect((await client.listTools()).tools).toHaveLength(tools.length);
      for (const [name, value] of CALLS) {
        const result = await client.callTool({ name, arguments: { value } });
        expect(result.structuredContent).toEqual(legacyValue(name, value));
      }
    } finally {
      await client.close();
    }
  });
});

describe("serveDualEraPost — the 2026-07-28 leg serves tools verbatim", () => {
  it("lists each schema and returns each value as the tool declared them", async () => {
    const client = await createMcpHttpClient(URL_, {
      era: "modern",
      fetch: handlerFetch(endpoint),
    });
    try {
      expect(client.getProtocol()?.era).toBe("modern");
      const listed: Record<string, unknown> = Object.fromEntries(
        (await client.listTools()).tools.map((t) => [t.name, t.outputSchema]),
      );
      expect(listed).toEqual({
        nullable: NULLABLE,
        list: LIST,
        choice: CHOICE,
        boolean_property: BOOLEAN_PROPERTY,
        object: OBJECT,
        untyped: undefined,
      });
      for (const [name, value] of CALLS) {
        const result = await client.callTool({ name, arguments: { value } });
        expect(result.structuredContent as unknown).toEqual(value);
        expect(result.content).toEqual([{ type: "text", text: JSON.stringify(value) }]);
      }
    } finally {
      await client.close();
    }
  });
});

describe("serveDualEraPost — output validation is era-neutral", () => {
  it("refuses a value outside the tool's own schema on both legs, before any wrap", async () => {
    expect(
      (await legacyRpc("tools/call", { name: "nullable", arguments: { value: 42 } })).error,
    ).toMatchObject({ code: ErrorCode.InternalError });
    const client = await createMcpHttpClient(URL_, {
      era: "modern",
      fetch: handlerFetch(endpoint),
    });
    try {
      await expect(client.callTool({ name: "nullable", arguments: { value: 42 } })).rejects.toThrow(
        "returned structuredContent outside its outputSchema",
      );
    } finally {
      await client.close();
    }
  });
});
