// SPDX-License-Identifier: Apache-2.0

/**
 * The sidecar's `/mcp` relays a runner's MCP server whose tools use what SEP-2106 allows: an
 * `outputSchema` whose root is not an object (`type: ["null","object"]`, `type: "array"`) and a
 * `structuredContent` of any JSON value (#2722). The platform's client, pinned to 2026-07-28 as
 * the run loop connects it (`run-loop/sandbox-session.ts`), must list and call them as the
 * upstream declared them, driven through the run loop's Pi bridge (`mcpToolForwardFactory`).
 */

import { afterEach, describe, expect, it } from "bun:test";
import {
  createMcpHttpClient,
  parseMcpPost,
  serveDualEraPost,
  type AppstrateMcpClient,
  type AppstrateToolDefinition,
} from "@appstrate/mcp-transport";
import {
  forgetProtocolEras,
  handlerFetch,
  legacyMcpHandler,
  type McpHandler,
} from "@appstrate/mcp-transport/testing";
import { mcpToolForwardFactory } from "@appstrate/runner-pi";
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

/** The runner's server, on a modern (and dual-era) connection. */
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

/** The same upstream on a 2025-only server, as a stdio runner's connection always is. */
const legacyUpstream = legacyMcpHandler({
  tools: UPSTREAM_TOOLS,
  serverInfo: { name: "upstream", version: "1.0.0" },
});

/**
 * A sidecar app relaying the upstream under the `gh` namespace, as the integration boot does:
 * connected on negotiation, which must land on `era`, the one the endpoint speaks.
 */
async function relayingSidecar(
  relay: {
    endpoint?: McpHandler;
    era?: "modern" | "legacy";
    allowedTools?: string[];
  } = {},
) {
  const { endpoint = upstreamEndpoint, era = "modern", allowedTools } = relay;
  const upstream = await createMcpHttpClient("http://upstream.test/mcp", {
    fetch: handlerFetch(endpoint),
  });
  expect(upstream.getProtocol()?.era).toBe(era);
  /** The tools the host logged as rejected: `detail` says what is wrong, in this log only. */
  const rejected: Array<{ name: string; reason: string; detail?: string }> = [];
  const host = new McpHost({
    onLog: ({ data }) => {
      const event = data as {
        event: string;
        originalName: string;
        reason: string;
        detail?: string;
      };
      if (event.event !== "tool_rejected") return;
      const { originalName, reason, detail } = event;
      rejected.push({ name: originalName, reason, ...(detail === undefined ? {} : { detail }) });
    },
  });
  const registration = await host.register({
    connection: { label: "work", accountId: null },
    integrationId: "@test/github",
    namespace: "gh",
    client: upstream,
    ...(allowedTools ? { allowedTools } : {}),
  });
  const app = createTestApp({
    config: { platformApiUrl: "http://mock:3000", runToken: "tok" },
    mcpToolsProvider: () => host.buildTools(),
  });
  /** The platform's fetch to the sidecar, routed into the in-process app. */
  const fetchSidecar = ((input: URL | string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    headers.set("Host", "sidecar:8080");
    return app.request(new URL(String(input)).pathname, { ...init, headers });
  }) as typeof fetch;
  return { fetchSidecar, registration, rejected, close: () => host.dispose() };
}

/** Every call the model makes: relayed tool name, value the upstream returns. */
const CALLS: [string, unknown][] = [
  ["gh__get_issue", null],
  ["gh__get_issue", { id: "x" }],
  ["gh__list_items", [{ n: 1 }, { n: 2 }]],
  ["gh__get_status", { ok: true }],
];

afterEach(() => forgetProtocolEras());

/** The run loop's Pi tools over `client`: one per listed tool, as its tool sources wire them. */
async function piTools(client: AppstrateMcpClient) {
  type Executed = { content: { type: string; text?: string }[]; details: unknown };
  const registered = new Map<
    string,
    (id: string, params: Record<string, unknown>) => Promise<Executed>
  >();
  const pi = {
    on: () => {},
    registerTool: (tool: {
      name: string;
      execute: (id: string, params: Record<string, unknown>) => Promise<Executed>;
    }) => registered.set(tool.name, tool.execute),
  };
  for (const tool of (await client.listTools()).tools) {
    mcpToolForwardFactory({
      mcp: client,
      tool,
      runId: "run_1",
      workspace: "/tmp",
      emit: () => {},
    })(pi as never);
  }
  return registered;
}

describe("sidecar /mcp — the platform's 2026-07-28 connection", () => {
  async function platformClient(fetchSidecar: typeof fetch): Promise<AppstrateMcpClient> {
    // As the run loop connects it (`run-loop/sandbox-session.ts`): pinned, no probe.
    const client = await createMcpHttpClient("http://sidecar:8080/mcp", {
      era: "modern",
      fetch: fetchSidecar,
    });
    expect(client.getProtocol()?.era).toBe("modern");
    return client;
  }

  it("lists the relayed tools with their outputSchema verbatim", async () => {
    const sidecar = await relayingSidecar();
    const platform = await platformClient(sidecar.fetchSidecar);
    try {
      const listed: Record<string, unknown> = Object.fromEntries(
        (await platform.listTools()).tools.map((tool) => [tool.name, tool.outputSchema]),
      );
      expect(listed).toEqual({
        gh__get_issue: NULLABLE,
        gh__list_items: LIST,
        gh__get_status: OBJECT,
        gh__get_unmirrored: NULLABLE,
      });
    } finally {
      await platform.close();
      await sidecar.close();
    }
  });

  it("registers every relayed tool as a Pi tool and executes it, the value reaching the model as text", async () => {
    const sidecar = await relayingSidecar();
    const platform = await platformClient(sidecar.fetchSidecar);
    try {
      const registered = await piTools(platform);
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
      await platform.close();
      await sidecar.close();
    }
  });
});

describe("sidecar /mcp — a relayed definition the run cannot serve", () => {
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
  /** A header declaration the platform's 2026-07-28 client must exclude, whatever the upstream's era. */
  const BAD_HEADER = {
    name: "bad_header",
    inputSchema: {
      type: "object",
      properties: { region: { type: "string", "x-mcp-header": "Bad Header" } },
    },
  };
  /** What the 2026-07-28 wire carries but JSON Schema refuses, in the schema the model is given. */
  const NOT_FOR_THE_MODEL = [
    { name: "array_properties", inputSchema: { type: "object", properties: [] } },
    { name: "null_required", inputSchema: { type: "object", required: null } },
  ];
  /** What only a 2025 page can carry: the 2026-07-28 wire schema refuses the whole page for it. */
  const MALFORMED = [
    { name: "untyped_input", inputSchema: {} },
    { name: "array_input", inputSchema: { type: "array" } },
    { name: "string_input", inputSchema: "nope" },
    { name: "boolean_output", inputSchema: { type: "object" }, outputSchema: true },
    { name: "numeric_title", inputSchema: { type: "object" }, title: 5 },
    { name: "string_hint", inputSchema: { type: "object" }, annotations: { readOnlyHint: "yes" } },
    { name: "numeric_icon", inputSchema: { type: "object" }, icons: [{ src: 5 }] },
    { name: "numeric_dialect", inputSchema: { type: "object", $schema: 5 } },
  ];

  /** `upstream`, with `extra` appended to each `tools/list` page it answers. */
  const listingAlso =
    (upstream: McpHandler, extra: readonly object[]) =>
    async (request: Request): Promise<Response> => {
      const listing =
        request.method === "POST" && (await request.clone().text()).includes('"tools/list"');
      const response = await upstream(request);
      if (!listing) return response;
      const body = (await response.json()) as { result: { tools: unknown[] } };
      body.result.tools.push(...extra);
      const headers = new Headers(response.headers);
      headers.delete("content-length");
      return new Response(JSON.stringify(body), { status: response.status, headers });
    };

  const UPSTREAM_NAMES = UPSTREAM_TOOLS.map((tool) => tool.descriptor.name);
  const RELAYED = ["gh__get_issue", "gh__get_status", "gh__get_unmirrored", "gh__list_items"];

  for (const [era, upstream, invalid] of [
    ["modern", upstreamEndpoint, [...UNCOMPILABLE, BAD_HEADER, ...NOT_FOR_THE_MODEL]],
    ["legacy", legacyUpstream, [...UNCOMPILABLE, BAD_HEADER, ...NOT_FOR_THE_MODEL, ...MALFORMED]],
  ] as const) {
    const endpoint = listingAlso(upstream, invalid);

    it(`${era} upstream: serves the other tools, and reports each selected invalid one and logs what is wrong`, async () => {
      const sidecar = await relayingSidecar({
        endpoint,
        era,
        allowedTools: [...UPSTREAM_NAMES, ...invalid.map((tool) => tool.name)],
      });
      try {
        expect(sidecar.registration.listed.map((tool) => tool.name)).toEqual(UPSTREAM_NAMES);
        const details: Record<string, RegExp> = {
          missing_ref: /^outputSchema does not compile: can't resolve reference/,
          draft_04: /^outputSchema does not compile: .*unsupported dialect/,
          bad_header: /^region: x-mcp-header 'Bad Header' is not an RFC 9110 token$/,
          array_properties: /^inputSchema\.properties: /,
          null_required: /^inputSchema\.required: /,
          untyped_input: /^inputSchema\.type: /,
          array_input: /^inputSchema\.type: /,
          string_input: /^inputSchema: /,
          boolean_output: /^outputSchema: /,
          numeric_title: /^title: /,
          string_hint: /^annotations\.readOnlyHint: /,
          numeric_icon: /^icons\.0\.src: /,
          numeric_dialect: /^inputSchema\.\$schema: /,
        };
        const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);
        expect(sidecar.registration.unavailable.toSorted(byName)).toEqual(
          invalid.toSorted(byName).map(({ name }) => ({ name, reason: "invalid_definition" })),
        );
        expect(sidecar.rejected.toSorted(byName)).toEqual(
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
        expect(sidecar.rejected).toEqual([]);
      } finally {
        await sidecar.close();
      }
    });

    it(`${era} upstream: under "*", logs each invalid tool as rejected, not as a loss`, async () => {
      const sidecar = await relayingSidecar({ endpoint, era });
      try {
        expect(sidecar.registration.unavailable).toEqual([]);
        expect(sidecar.rejected.map(({ name, reason }) => [name, reason]).sort()).toEqual(
          invalid.map(({ name }) => [name, "invalid_definition"]).sort(),
        );
      } finally {
        await sidecar.close();
      }
    });

    it(`${era} upstream: the platform's 2026-07-28 connection lists and wires the other tools`, async () => {
      const sidecar = await relayingSidecar({ endpoint, era });
      const platform = await createMcpHttpClient("http://sidecar:8080/mcp", {
        era: "modern",
        fetch: sidecar.fetchSidecar,
      });
      try {
        expect((await platform.listTools()).tools.map((tool) => tool.name).sort()).toEqual(RELAYED);
        expect([...(await piTools(platform)).keys()].sort()).toEqual(RELAYED);
      } finally {
        await platform.close();
        await sidecar.close();
      }
    });
  }
});
