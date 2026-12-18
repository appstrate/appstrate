// SPDX-License-Identifier: Apache-2.0

/**
 * The sidecar's `/mcp` relays a third-party MCP 2026-07-28 server whose tools use what SEP-2106
 * allows: an `outputSchema` whose root is not an object (`type: ["null","object"]`, `type:
 * "array"`) and a `structuredContent` of any JSON value (#2722). The agent's client, pinned to
 * 2026-07-28 as `runtime-pi/entrypoint.ts` connects it, must list and call them as the upstream
 * declared them; a 2025 client must get a list and results its own schemas accept. The agent-side
 * path (`buildMcpDirectFactories`) is driven over the same connection.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  createMcpHttpClient,
  parseMcpPost,
  serveDualEraPost,
  type AppstrateMcpClient,
  type AppstrateToolDefinition,
} from "@appstrate/mcp-transport";
import { forgetProtocolEras, handlerFetch } from "@appstrate/mcp-transport/testing";
import { buildMcpDirectFactories } from "../../mcp/direct.ts";
import { McpHost } from "../mcp-host.ts";
import { createTestApp } from "./helpers/authed-app.ts";

const NULLABLE = {
  type: ["null", "object"],
  properties: { id: { type: "string" } },
  required: ["id"],
};
const LIST = {
  type: "array",
  items: { type: "object", properties: { n: { type: "number" } }, required: ["n"] },
};
const OBJECT = {
  type: "object",
  properties: { ok: { type: "boolean" } },
  required: ["ok"],
};

/**
 * An upstream tool returning `args.value` as its `structuredContent`, mirrored in a text block
 * unless `mirrored` is false (a server SHOULD mirror it, and may not).
 */
function upstreamTool(
  name: string,
  outputSchema: Record<string, unknown>,
  mirrored = true,
): AppstrateToolDefinition {
  return {
    descriptor: { name, inputSchema: { type: "object" }, outputSchema },
    // An upstream on the 2026-07-28 wire answers any JSON value, whatever the v1 type says.
    handler: async (args) =>
      ({
        content: mirrored ? [{ type: "text", text: JSON.stringify(args.value) }] : [],
        structuredContent: args.value,
      }) as never,
  };
}

const UPSTREAM_TOOLS = [
  upstreamTool("get_issue", NULLABLE),
  upstreamTool("list_items", LIST),
  upstreamTool("get_status", OBJECT),
  upstreamTool("get_unmirrored", NULLABLE, false),
];

/** The third-party server: modern (and dual-era), as GitHub's MCP server is. */
async function upstreamEndpoint(request: Request): Promise<Response> {
  if (request.method !== "POST") return new Response(null, { status: 405 });
  const body = await request.arrayBuffer();
  return serveDualEraPost(
    {
      tools: UPSTREAM_TOOLS,
      serverInfo: { name: "upstream", version: "1.0.0" },
      options: {},
      request,
      body,
      post: parseMcpPost(body),
    },
    { debug: () => {}, warn: () => {} },
  );
}

/** A sidecar app relaying the upstream under the `gh` namespace, as the integration boot does. */
async function relayingSidecar(
  relay: {
    endpoint?: (request: Request) => Promise<Response>;
    era?: "modern" | "legacy";
    allowedTools?: string[];
  } = {},
) {
  const { endpoint = upstreamEndpoint, era = "modern", allowedTools } = relay;
  const upstream = await createMcpHttpClient("http://upstream.test/mcp", {
    fetch: handlerFetch(endpoint),
    ...(era === "legacy" ? { era } : {}),
  });
  expect(upstream.getProtocol()?.era).toBe(era);
  const host = new McpHost();
  const registration = await host.register({
    connection: { label: "work", accountId: null },
    integrationId: "@test/github",
    namespace: "gh",
    client: upstream,
    ...(allowedTools ? { allowedTools } : {}),
  });
  const app = createTestApp({
    config: { platformApiUrl: "http://mock:3000", runToken: "tok", proxyUrl: "" },
    cookieJar: new Map(),
    isReady: () => true,
    mcpToolsProvider: () => host.buildTools(),
  });
  /** The agent container's fetch to the sidecar, routed into the in-process app. */
  const fetchSidecar = ((input: URL | string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    headers.set("Host", "sidecar:8080");
    return app.request(new URL(String(input)).pathname, { ...init, headers });
  }) as typeof fetch;
  return { fetchSidecar, registration, close: () => host.dispose() };
}

/** Every call each era is given: relayed tool name, value the upstream returns. */
const CALLS: [string, unknown][] = [
  ["gh__get_issue", null],
  ["gh__get_issue", { id: "x" }],
  ["gh__list_items", [{ n: 1 }, { n: 2 }]],
  ["gh__get_status", { ok: true }],
];

const wrapped = (schema: Record<string, unknown>) => ({
  type: "object",
  properties: { result: schema },
  required: ["result"],
});

afterEach(() => forgetProtocolEras());

describe("sidecar /mcp — the agent's 2026-07-28 connection", () => {
  async function agentClient(fetchSidecar: typeof fetch): Promise<AppstrateMcpClient> {
    // As `runtime-pi/entrypoint.ts` connects it: pinned, no probe.
    const client = await createMcpHttpClient("http://sidecar:8080/mcp", {
      era: "modern",
      fetch: fetchSidecar,
    });
    expect(client.getProtocol()?.era).toBe("modern");
    return client;
  }

  it("lists the relayed tools with their outputSchema verbatim", async () => {
    const sidecar = await relayingSidecar();
    const agent = await agentClient(sidecar.fetchSidecar);
    try {
      const listed: Record<string, unknown> = Object.fromEntries(
        (await agent.listTools()).tools.map((tool) => [tool.name, tool.outputSchema]),
      );
      expect(listed).toEqual({
        gh__get_issue: NULLABLE,
        gh__list_items: LIST,
        gh__get_status: OBJECT,
        gh__get_unmirrored: NULLABLE,
      });
    } finally {
      await agent.close();
      await sidecar.close();
    }
  });

  for (const [name, value] of CALLS) {
    it(`relays ${name} → ${JSON.stringify(value)} verbatim`, async () => {
      const sidecar = await relayingSidecar();
      const agent = await agentClient(sidecar.fetchSidecar);
      try {
        await agent.listTools();
        const result = await agent.callTool({ name, arguments: { value } });
        expect(result.structuredContent as unknown).toEqual(value);
        expect(result.content).toEqual([{ type: "text", text: JSON.stringify(value) }]);
      } finally {
        await agent.close();
        await sidecar.close();
      }
    });
  }

  it("registers every relayed tool as a Pi tool and executes it, the value reaching the model as text", async () => {
    const sidecar = await relayingSidecar();
    const agent = await agentClient(sidecar.fetchSidecar);
    try {
      const factories = await buildMcpDirectFactories({
        mcp: agent,
        runId: "run_1",
        workspace: "/tmp",
        emit: () => {},
      });
      type Executed = { content: { type: string; text?: string }[]; details: unknown };
      const registered = new Map<
        string,
        (id: string, params: Record<string, unknown>) => Promise<Executed>
      >();
      const pi = {
        registerTool: (tool: {
          name: string;
          execute: (id: string, params: Record<string, unknown>) => Promise<Executed>;
        }) => registered.set(tool.name, tool.execute),
      };
      for (const factory of factories) factory(pi as never);
      expect([...registered.keys()].sort()).toEqual([
        "gh__get_issue",
        "gh__get_status",
        "gh__get_unmirrored",
        "gh__list_items",
      ]);
      for (const [name, value] of [...CALLS, ["gh__get_unmirrored", null] as const]) {
        const executed = await registered.get(name)!("call_1", { value });
        expect(executed.details).toEqual(value);
        // The unmirrored result too: the sidecar mirrors a lone `structuredContent` into text.
        expect(executed.content).toEqual([{ type: "text", text: JSON.stringify(value) }]);
      }
    } finally {
      await agent.close();
      await sidecar.close();
    }
  });
});

describe("sidecar /mcp — a 2025 connection", () => {
  /** The `structuredContent` a 2025 client receives: only an object result of an object schema is carried as is. */
  const legacyValue = (name: string, value: unknown) =>
    name === "gh__get_status" ? value : { result: value };

  it("lists every relayed tool in a shape the v1 SDK client accepts and validates each result", async () => {
    const sidecar = await relayingSidecar();
    const client = new Client({ name: "v1", version: "1.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL("http://sidecar:8080/mcp"), {
        fetch: sidecar.fetchSidecar,
      }),
    );
    try {
      const listed: Record<string, unknown> = Object.fromEntries(
        (await client.listTools()).tools.map((tool) => [tool.name, tool.outputSchema]),
      );
      expect(listed).toEqual({
        gh__get_issue: wrapped(NULLABLE),
        gh__list_items: wrapped(LIST),
        gh__get_status: OBJECT,
        gh__get_unmirrored: wrapped(NULLABLE),
      });
      for (const [name, value] of CALLS) {
        const result = await client.callTool({ name, arguments: { value } });
        expect(result.structuredContent).toEqual(legacyValue(name, value));
      }
    } finally {
      await client.close();
      await sidecar.close();
    }
  });

  it("answers the v2 client on the 2025 era", async () => {
    const sidecar = await relayingSidecar();
    const client = await createMcpHttpClient("http://sidecar:8080/mcp", {
      era: "legacy",
      fetch: sidecar.fetchSidecar,
    });
    try {
      expect(client.getProtocol()?.era).toBe("legacy");
      expect((await client.listTools()).tools).toHaveLength(UPSTREAM_TOOLS.length);
      for (const [name, value] of CALLS) {
        const result = await client.callTool({ name, arguments: { value } });
        expect(result.structuredContent as unknown).toEqual(legacyValue(name, value));
      }
    } finally {
      await client.close();
      await sidecar.close();
    }
  });
});

describe("sidecar /mcp — a relayed definition no client could call", () => {
  /** What the 2026-07-28 wire carries but no validator compiles. */
  const UNCOMPILABLE = [
    {
      name: "missing_ref",
      inputSchema: { type: "object" },
      outputSchema: { type: "object", properties: { a: { $ref: "#/$defs/Missing" } } },
    },
    {
      name: "draft_04",
      inputSchema: { type: "object" },
      outputSchema: { $schema: "http://json-schema.org/draft-04/schema#", type: "object" },
    },
  ];
  /** A header the 2026-07-28 client must refuse to mirror; the 2025 era mirrors none. */
  const BAD_HEADER = {
    name: "bad_header",
    inputSchema: {
      type: "object",
      properties: { region: { type: "string", "x-mcp-header": "Bad Header" } },
    },
  };
  /** What only a 2025 page can carry: the 2026-07-28 wire schema refuses the page for it. */
  const MALFORMED = [
    { name: "untyped_input", inputSchema: {} },
    { name: "array_input", inputSchema: { type: "array" } },
    { name: "string_input", inputSchema: "nope" },
    { name: "boolean_output", inputSchema: { type: "object" }, outputSchema: true },
  ];
  /** Rejected when listed, so never a definition the host reads. */
  const UNREADABLE = new Set(["bad_header", "string_input"]);

  /** The upstream, with `extra` appended to each `tools/list` page it answers. */
  const listingAlso =
    (extra: readonly object[]) =>
    async (request: Request): Promise<Response> => {
      const listing =
        request.method === "POST" && (await request.clone().text()).includes('"tools/list"');
      const response = await upstreamEndpoint(request);
      if (!listing) return response;
      const body = (await response.json()) as { result: { tools: unknown[] } };
      body.result.tools.push(...extra);
      const headers = new Headers(response.headers);
      headers.delete("content-length");
      return new Response(JSON.stringify(body), { status: response.status, headers });
    };

  const UPSTREAM_NAMES = UPSTREAM_TOOLS.map((tool) => tool.descriptor.name);
  const RELAYED = ["gh__get_issue", "gh__get_status", "gh__get_unmirrored", "gh__list_items"];

  for (const [era, invalid] of [
    ["modern", [...UNCOMPILABLE, BAD_HEADER]],
    ["legacy", [...UNCOMPILABLE, ...MALFORMED]],
  ] as const) {
    const endpoint = listingAlso(invalid);

    it(`${era} upstream: serves the other tools, and reports each selected invalid one with what is wrong`, async () => {
      const sidecar = await relayingSidecar({
        endpoint,
        era,
        allowedTools: [...UPSTREAM_NAMES, ...invalid.map((tool) => tool.name)],
      });
      try {
        expect(sidecar.registration.listed.map((tool) => tool.name)).toEqual([
          ...UPSTREAM_NAMES,
          ...invalid.map((tool) => tool.name).filter((name) => !UNREADABLE.has(name)),
        ]);
        const objectRoot =
          /^inputSchema is not a JSON Schema whose root is \{ "type": "object" \}$/;
        const details: Record<string, RegExp> = {
          missing_ref: /^outputSchema does not compile: can't resolve reference/,
          draft_04: /^outputSchema does not compile: .*unsupported dialect/,
          bad_header: /^region: x-mcp-header 'Bad Header' is not an RFC 9110 token$/,
          untyped_input: objectRoot,
          array_input: objectRoot,
          string_input: /^inputSchema is not a JSON object$/,
          boolean_output: /^outputSchema is not a JSON object$/,
        };
        const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);
        expect(sidecar.registration.unavailable.toSorted(byName)).toEqual(
          invalid.toSorted(byName).map(({ name }) => ({
            name,
            reason: "invalid_definition",
            detail: expect.stringMatching(details[name]!),
          })),
        );
      } finally {
        await sidecar.close();
      }
    });

    it(`${era} upstream: names no invalid tool the agent did not select`, async () => {
      const sidecar = await relayingSidecar({ endpoint, era, allowedTools: UPSTREAM_NAMES });
      try {
        expect(sidecar.registration.unavailable).toEqual([]);
      } finally {
        await sidecar.close();
      }
    });

    it(`${era} upstream: boots the agent, whose 2026-07-28 connection lists and wires the other tools`, async () => {
      const sidecar = await relayingSidecar({ endpoint, era });
      const agent = await createMcpHttpClient("http://sidecar:8080/mcp", {
        era: "modern",
        fetch: sidecar.fetchSidecar,
      });
      try {
        expect((await agent.listTools()).tools.map((tool) => tool.name).sort()).toEqual(RELAYED);
        const factories = await buildMcpDirectFactories({
          mcp: agent,
          runId: "run_1",
          workspace: "/tmp",
          emit: () => {},
        });
        expect(factories).toHaveLength(RELAYED.length);
      } finally {
        await agent.close();
        await sidecar.close();
      }
    });
  }

  it("gives a 2025 client a list its schemas accept", async () => {
    const sidecar = await relayingSidecar({
      endpoint: listingAlso([...UNCOMPILABLE, ...MALFORMED]),
      era: "legacy",
    });
    const client = new Client({ name: "v1", version: "1.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL("http://sidecar:8080/mcp"), {
        fetch: sidecar.fetchSidecar,
      }),
    );
    try {
      expect((await client.listTools()).tools.map((tool) => tool.name).sort()).toEqual(RELAYED);
    } finally {
      await client.close();
      await sidecar.close();
    }
  });
});
