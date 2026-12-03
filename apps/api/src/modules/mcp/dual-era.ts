// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * An authenticated MCP endpoint speaking both protocol eras from one surface:
 * 2025 traffic (the `initialize` handshake) on the v1 SDK, exactly as
 * {@link serveAuthenticatedStatelessPost} serves it, and 2026-07-28 traffic on
 * the v2 SDK's `createMcpHandler`. Lives beside its one consumer, so
 * `@appstrate/mcp-transport` (shipped in the runtime image) never depends on
 * the v2 server.
 */

import {
  createMcpHandler,
  isLegacyRequest,
  Server,
  type ListToolsResult,
  type ServerCapabilities,
  type ServerContext,
} from "@modelcontextprotocol/server";
import type { Implementation, ServerNotification } from "@modelcontextprotocol/sdk/types.js";
import {
  createMcpServer,
  createMcpSurface,
  ErrorCode,
  McpError,
  serveAuthenticatedStatelessPost,
  type AppstrateRequestExtra,
  type AppstrateToolDefinition,
  type CreateMcpServerOptions,
  type McpPost,
} from "@appstrate/mcp-transport";

/** Skills results are per caller and no `list_changed` tells a client to refetch. */
const SKILLS_CACHE = { ttlMs: 0, cacheScope: "private" } as const;

function requestExtra(ctx: ServerContext): AppstrateRequestExtra {
  return {
    signal: ctx.mcpReq.signal,
    _meta: ctx.mcpReq._meta,
    sendNotification: (notification: ServerNotification) => ctx.mcpReq.notify(notification),
  };
}

function createModernServer(
  tools: ReadonlyArray<AppstrateToolDefinition>,
  serverInfo: Implementation,
  options: CreateMcpServerOptions,
): Server {
  const surface = createMcpSurface(tools, options);
  const server = new Server(serverInfo, {
    // The surface's capabilities are SDK-neutral records of the same wire shape.
    capabilities: surface.capabilities as ServerCapabilities,
    instructions: surface.instructions,
  });

  server.setRequestHandler("tools/list", async () => ({
    // v1 types a schema property as `object`, v2 as a JSON value: the same wire shape.
    tools: (await surface.listTools()) as ListToolsResult["tools"],
  }));
  server.setRequestHandler("tools/call", async (request, ctx) =>
    surface.callTool(request.params.name, request.params.arguments, requestExtra(ctx)),
  );

  const { listResources, readResource, listPrompts, getPrompt, listSkills, getSkill } = surface;
  if (listResources && readResource) {
    server.setRequestHandler("resources/list", async (_request, ctx) => ({
      resources: await listResources(requestExtra(ctx)),
    }));
    server.setRequestHandler("resources/read", async (request, ctx) =>
      readResource(request.params.uri, requestExtra(ctx)),
    );
  }
  if (listPrompts && getPrompt) {
    server.setRequestHandler("prompts/list", async (_request, ctx) => ({
      prompts: await listPrompts(requestExtra(ctx)),
    }));
    server.setRequestHandler("prompts/get", async (request, ctx) =>
      getPrompt(request.params.name, request.params.arguments, requestExtra(ctx)),
    );
  }
  if (listSkills && getSkill) {
    // The SDK adds the cache fields to spec results only; `skills/*` require them too.
    server.fallbackRequestHandler = async (request, ctx) => {
      if (request.method === "skills/list") {
        return { skills: await listSkills(requestExtra(ctx)), ...SKILLS_CACHE };
      }
      if (request.method === "skills/get") {
        return { skill: await getSkill(request.params?.uri, requestExtra(ctx)), ...SKILLS_CACHE };
      }
      throw new McpError(ErrorCode.MethodNotFound, "Method not found");
    };
  }

  return server;
}

/** One authenticated POST: what the caller may do, and the request with its bytes already read. */
export interface DualEraPost {
  tools: ReadonlyArray<AppstrateToolDefinition>;
  serverInfo: Implementation;
  options: CreateMcpServerOptions;
  request: Request;
  body: ArrayBuffer;
  /** {@link parseMcpPost} of `body`. */
  post: McpPost | null;
}

/**
 * The server of one endpoint. `onError` receives what the modern leg reports
 * out of band: the requests its validation ladder rejects (version, headers,
 * media type) and transport failures; it never alters a response.
 */
export function createDualEraPostServer(
  onError: (error: Error) => void,
): (input: DualEraPost) => Promise<Response> {
  // The handler outlives the request; the server is the caller's, keyed by the
  // exact `Request` handed to `fetch`, which the factory receives as `requestInfo`.
  const pending = new WeakMap<Request, Server>();
  const modern = createMcpHandler(
    ({ requestInfo }) => {
      const server = requestInfo && pending.get(requestInfo);
      if (!server) throw new Error("No MCP server was registered for this request");
      return server;
    },
    { legacy: "reject", onerror: onError },
  );

  return async ({ tools, serverInfo, options, request, body, post }) => {
    if (post === null || (await isLegacyRequest(request, post.payload))) {
      return serveAuthenticatedStatelessPost(
        createMcpServer(tools, serverInfo, options),
        request,
        body,
        post,
      );
    }
    // Built before `fetch`: a registration error throws to the caller, as on the legacy leg.
    pending.set(request, createModernServer(tools, serverInfo, options));
    return modern.fetch(request, { parsedBody: post.payload });
  };
}
