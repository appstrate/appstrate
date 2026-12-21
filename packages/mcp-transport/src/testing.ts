// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * Fake MCP servers of each protocol era, as `Request → Response` handlers, for the tests of every
 * consumer of {@link createMcpHttpClient}: a legacy server (the `initialize` handshake, served by
 * the 2025 leg of `serveDualEraPost` alone), a modern-only one (MCP 2026-07-28:
 * stateless, no `initialize`, version and identity in each request's `_meta` and headers,
 * `server/discover`), and a dual-era one answering both.
 *
 * The modern handler is written from the specification, not from the client SDK, so a test
 * against it checks the client's wire behaviour rather than the SDK agreeing with itself; so is
 * {@link modernMcpRequestInit}, the request a test sends a server of its own on that revision.
 *
 * {@link createInProcessPair} and {@link inProcessTransport} connect this package's own server
 * in memory, without HTTP.
 */

import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import {
  WebStandardStreamableHTTPServerTransport,
  type Implementation,
  type ListToolsResult,
} from "@modelcontextprotocol/server";
import { MODERN_PROTOCOL_VERSION } from "./client.ts";
export { forgetProtocolEras, MODERN_PROTOCOL_VERSION } from "./client.ts";
/** The engine a served tool's `structuredContent` is checked with, for a test of a tool's `outputSchema`. */
export { compileOutputSchema } from "./output-schema-compiler.ts";
import { createServer } from "./server.ts";
import { parseMcpPost, serveStatelessPost, withBody } from "./streamable-post.ts";
import type {
  AppstrateRequestExtra,
  AppstrateToolDefinition,
  McpServerOptions,
} from "./surface.ts";

export type McpHandler = (request: Request) => Promise<Response>;

/** The `_meta` keys the modern revision puts in every request. */
const PROTOCOL_VERSION_KEY = "io.modelcontextprotocol/protocolVersion";
const SERVER_INFO_KEY = "io.modelcontextprotocol/serverInfo";
const UNSUPPORTED_PROTOCOL_VERSION = -32022;
const HEADER_MISMATCH = -32020;

export interface FakeServerOptions {
  tools?: AppstrateToolDefinition[];
  /** Tools per `tools/list` page; omitted = one page. */
  pageSize?: number;
  serverInfo?: Implementation;
  instructions?: string;
}

export interface LegacyServerOptions
  extends FakeServerOptions, Pick<McpServerOptions, "prompts" | "resources" | "skills"> {
  /**
   * A stateful server: `initialize` mints an `Mcp-Session-Id` the client must echo on every
   * later request (the transport refuses one without it). Stateless when omitted.
   */
  stateful?: boolean;
  /** Answers each request as an SSE stream rather than one JSON body. */
  sse?: boolean;
}

/** The `tools/list` page a cursor (the index of its first tool) names. */
function toolPage(tools: AppstrateToolDefinition[], cursor: unknown, pageSize: number | undefined) {
  const start = Number(cursor ?? 0);
  const end = start + (pageSize ?? Math.max(tools.length, 1));
  return {
    tools: tools.slice(start, end).map((tool) => tool.descriptor),
    ...(end < tools.length ? { nextCursor: String(end) } : {}),
  };
}

/** A 2025-era server: a modern request is a 400 to it. */
export function legacyMcpHandler(opts: LegacyServerOptions = {}): McpHandler {
  const { tools = [], pageSize, serverInfo, instructions, prompts, resources, skills } = opts;
  const build = () => {
    const server = createServer(tools, serverInfo ?? { name: "fake-legacy", version: "1.0.0" }, {
      instructions,
      prompts,
      resources,
      skills,
    });
    if (pageSize !== undefined) {
      server.setRequestHandler(
        "tools/list",
        async (request) => toolPage(tools, request.params?.cursor, pageSize) as ListToolsResult,
      );
    }
    return server;
  };
  if (opts.stateful) {
    const server = build();
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => crypto.randomUUID(),
      enableJsonResponse: !opts.sse,
    });
    const ready = server.connect(transport);
    return async (request) => {
      await ready;
      return transport.handleRequest(request);
    };
  }
  return async (request) => {
    // A stateless server keeps no stream for server-initiated messages.
    if (request.method !== "POST") return new Response(null, { status: 405 });
    const body = await request.arrayBuffer();
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: !opts.sse,
    });
    return serveStatelessPost(build(), transport, withBody(request, body), parseMcpPost(body));
  };
}

export interface ModernServerOptions extends FakeServerOptions {
  /**
   * Answers every non-modern request (`initialize`, a POST without the modern headers, a GET):
   * a dual-era server. Omitted = modern only.
   */
  legacy?: McpHandler;
  /**
   * Refuses the first N modern requests with `UnsupportedProtocolVersion` (-32022), as a
   * server that rotated its version list would: the client must retry with a version the
   * error lists, never fall back to `initialize`.
   */
  refuseFirst?: number;
  /** Advertises no `tools` capability in `server/discover`, while still serving `tools/list`. */
  noToolsCapability?: boolean;
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const rpcError = (status: number, id: unknown, code: number, message: string, data?: unknown) =>
  json(status, {
    jsonrpc: "2.0",
    id: id ?? null,
    error: { code, message, ...(data === undefined ? {} : { data }) },
  });

/** A 2026-07-28 server, modern only unless `legacy` is given. */
export function modernMcpHandler(opts: ModernServerOptions = {}): McpHandler {
  const tools = opts.tools ?? [];
  const serverInfo = opts.serverInfo ?? { name: "fake-modern", version: "1.0.0" };
  let refusals = opts.refuseFirst ?? 0;
  const supported = opts.legacy
    ? [MODERN_PROTOCOL_VERSION, "2025-11-25"]
    : [MODERN_PROTOCOL_VERSION];

  return async (request) => {
    if (request.method !== "POST") {
      return opts.legacy ? opts.legacy(request) : new Response(null, { status: 405 });
    }
    const text = await request.text();
    let message: { id?: unknown; method?: unknown; params?: Record<string, unknown> };
    try {
      message = JSON.parse(text);
    } catch {
      return rpcError(400, null, -32700, "Parse error");
    }
    const meta = message.params?._meta as Record<string, unknown> | undefined;
    const headerVersion = request.headers.get("mcp-protocol-version");
    const isModern = typeof meta?.[PROTOCOL_VERSION_KEY] === "string";
    if (!isModern) {
      if (opts.legacy) {
        return opts.legacy(
          new Request(request.url, { method: "POST", headers: request.headers, body: text }),
        );
      }
      // A modern-only server names the versions it speaks to a legacy client.
      return rpcError(
        400,
        message.id,
        UNSUPPORTED_PROTOCOL_VERSION,
        "Unsupported protocol version",
        {
          supported,
          requested: headerVersion ?? (message.params?.protocolVersion as string | undefined),
        },
      );
    }
    const requested = meta![PROTOCOL_VERSION_KEY] as string;
    if (headerVersion !== requested) {
      return rpcError(
        400,
        message.id,
        HEADER_MISMATCH,
        "MCP-Protocol-Version does not match _meta",
      );
    }
    if (request.headers.get("mcp-method") !== message.method) {
      return rpcError(400, message.id, HEADER_MISMATCH, "Mcp-Method does not match the body");
    }
    if (refusals > 0 || !supported.includes(requested)) {
      refusals = Math.max(0, refusals - 1);
      return rpcError(
        400,
        message.id,
        UNSUPPORTED_PROTOCOL_VERSION,
        "Unsupported protocol version",
        {
          supported,
          requested,
        },
      );
    }
    // Notifications are accepted and dropped; this revision defines none over HTTP.
    if (message.id === undefined) return new Response(null, { status: 202 });

    const result = (body: Record<string, unknown>) =>
      json(200, { jsonrpc: "2.0", id: message.id, result: { resultType: "complete", ...body } });
    // A cacheable result (SEP-2549) states its freshness: never fresh, here.
    const cacheable = { ttlMs: 0, cacheScope: "public" };
    switch (message.method) {
      case "server/discover":
        return result({
          ...cacheable,
          supportedVersions: supported,
          capabilities: opts.noToolsCapability ? {} : { tools: { listChanged: false } },
          _meta: { [SERVER_INFO_KEY]: serverInfo },
          ...(opts.instructions ? { instructions: opts.instructions } : {}),
        });
      case "tools/list":
        return result({ ...cacheable, ...toolPage(tools, message.params?.cursor, opts.pageSize) });
      case "tools/call": {
        const name = message.params?.name;
        if (request.headers.get("mcp-name") !== name) {
          return rpcError(400, message.id, HEADER_MISMATCH, "Mcp-Name does not match the body");
        }
        const tool = tools.find((t) => t.descriptor.name === name);
        if (!tool) return rpcError(200, message.id, -32602, `Unknown tool: ${String(name)}`);
        const args = (message.params?.arguments ?? {}) as Record<string, unknown>;
        // SEP-2243: a top-level parameter declaring `x-mcp-header` rides in `Mcp-Param-<name>`.
        const properties = (tool.descriptor.inputSchema.properties ?? {}) as Record<
          string,
          { "x-mcp-header"?: unknown }
        >;
        for (const [key, property] of Object.entries(properties)) {
          const header = property["x-mcp-header"];
          if (typeof header !== "string" || args[key] === undefined) continue;
          if (request.headers.get(`mcp-param-${header}`) !== String(args[key])) {
            return rpcError(400, message.id, HEADER_MISMATCH, `Mcp-Param-${header} does not match`);
          }
        }
        return result(
          await tool.handler(args, { signal: request.signal } as unknown as AppstrateRequestExtra),
        );
      }
      default:
        return rpcError(404, message.id, -32601, "Method not found");
    }
  };
}

export interface ModernRequestOptions {
  /** The JSON-RPC `id`; 1 when omitted. */
  id?: number;
  /** The revision in `_meta` and `MCP-Protocol-Version`; {@link MODERN_PROTOCOL_VERSION} when omitted. */
  version?: string;
  clientInfo?: Implementation;
  clientCapabilities?: Record<string, unknown>;
  /** The `Mcp-Method` header, when a test sends one that disagrees with the body. */
  headerMethod?: string;
}

/**
 * One JSON-RPC request of MCP 2026-07-28 as a client sends it: version, client identity and
 * capabilities in `_meta` (merged over `params._meta`), mirrored by the `MCP-Protocol-Version`,
 * `Mcp-Method` and, when the method names a target (`params.name`, a read's `params.uri`),
 * `Mcp-Name` headers. The caller adds its own headers (auth, `Host`) and `signal`.
 */
export function modernMcpRequestInit(
  method: string,
  params: Record<string, unknown> = {},
  o: ModernRequestOptions = {},
): { method: "POST"; headers: Record<string, string>; body: string } {
  const version = o.version ?? MODERN_PROTOCOL_VERSION;
  const target = method === "resources/read" ? params.uri : params.name;
  return {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": version,
      "Mcp-Method": o.headerMethod ?? method,
      ...(typeof target === "string" ? { "Mcp-Name": target } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: o.id ?? 1,
      method,
      params: {
        ...params,
        _meta: {
          ...(params._meta as Record<string, unknown> | undefined),
          [PROTOCOL_VERSION_KEY]: version,
          "io.modelcontextprotocol/clientInfo": o.clientInfo ?? { name: "test", version: "1" },
          "io.modelcontextprotocol/clientCapabilities": o.clientCapabilities ?? {},
        },
      },
    }),
  };
}

const DEFAULT_SERVER_INFO: Implementation = {
  name: "appstrate-mcp-server",
  version: "0.0.0",
};

/** A client connected to an in-process server over a linked in-memory transport. */
export interface InProcessMcpPair {
  client: Client;
  /** Closes both ends. Idempotent. */
  close(): Promise<void>;
}

/** The package's server for `tools`, in-process, with a v2 SDK client connected on `initialize`. */
export async function createInProcessPair(
  tools: ReadonlyArray<AppstrateToolDefinition>,
  options: {
    serverInfo?: Implementation;
    clientInfo?: Implementation;
  } & McpServerOptions = {},
): Promise<InProcessMcpPair> {
  const { serverInfo, clientInfo, ...providers } = options;
  const server = createServer(tools, serverInfo ?? DEFAULT_SERVER_INFO, providers);
  const client = new Client(clientInfo ?? { name: "appstrate-mcp-client", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    async close() {
      await client.close();
      await server.close();
    },
  };
}

/** The client end of an in-memory transport to a server of `tools`: a spawned runner, in process. */
export async function inProcessTransport(
  tools: AppstrateToolDefinition[],
): Promise<InMemoryTransport> {
  const [clientEnd, serverEnd] = InMemoryTransport.createLinkedPair();
  await createServer(tools, { name: "fake-runner", version: "1.0.0" }, {}).connect(serverEnd);
  return clientEnd;
}

/** `fetch` answered in process by a handler: what a test injects as the client's `fetch`. */
export function handlerFetch(handler: McpHandler): typeof fetch {
  return ((input: Request | string | URL, init?: RequestInit) =>
    handler(input instanceof Request ? input : new Request(String(input), init))) as typeof fetch;
}
