// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * An authenticated MCP endpoint speaking both protocol eras from one surface:
 * 2026-07-28 traffic on the v2 SDK's `createMcpHandler`, 2025 traffic (the
 * `initialize` handshake) on the v1 SDK through
 * {@link serveAuthenticatedStatelessPost}, routed by `isLegacyRequest`.
 *
 * The handler's own `legacy: "stateless"` leg builds its transport without a
 * JSON-response mode, so it would answer every 2025 request over SSE; the v1
 * leg answers JSON unless the request carries a progress token, and opens an
 * SSE body with a comment so Bun sends its headers at once. Exit condition
 * (the SDK's own leg answering JSON, or 2025 clients accepting SSE): #2563.
 *
 * Lives beside its one consumer, so `@appstrate/mcp-transport` (shipped in the
 * runtime image) never depends on the v2 server.
 */

import { z } from "zod";
import {
  createMcpHandler,
  isLegacyRequest,
  ProtocolError,
  Server,
  type ServerCapabilities,
  type ServerContext,
} from "@modelcontextprotocol/server";
import type { Implementation } from "@modelcontextprotocol/sdk/types.js";
import {
  createMcpServer,
  createMcpSurface,
  McpSurfaceError,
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
    sendNotification: (notification) => ctx.mcpReq.notify(notification),
  };
}

/** The surface's error as the v2 SDK's, with the code and data it carries. */
function modernWireError(err: unknown): unknown {
  return err instanceof McpSurfaceError ? new ProtocolError(err.code, err.message, err.data) : err;
}

/** Runs one surface handler for a v2 request, its errors translated for the v2 wire. */
function serve<P, R>(
  handler: (params: P, extra: AppstrateRequestExtra) => Promise<R>,
  params: P,
  ctx: ServerContext,
): Promise<R> {
  return handler(params, requestExtra(ctx)).catch((err: unknown) => {
    throw modernWireError(err);
  });
}

/** Params of the `skills/*` extension methods, which the SDK has no schema for. */
const SKILLS_PARAMS = {
  "skills/list": z.object({}),
  "skills/get": z.object({ uri: z.string() }),
} as const;

function createModernServer(
  tools: ReadonlyArray<AppstrateToolDefinition>,
  serverInfo: Implementation,
  options: CreateMcpServerOptions,
): Server {
  const surface = createMcpSurface(tools, options);
  const server = new Server(serverInfo, {
    // The surface types its capabilities as a plain record, SDK-neutral; the v2 type is the same wire shape.
    capabilities: surface.capabilities as ServerCapabilities,
    instructions: surface.instructions,
  });
  const { methods } = surface;

  // Each method is registered by its own typed call; the surface returns SDK-neutral wire shapes,
  // which are the shapes the v2 SDK declares for the same methods.
  const toolsList = methods["tools/list"];
  if (toolsList) {
    server.setRequestHandler("tools/list", (request, ctx) => serve(toolsList, request.params, ctx));
  }
  const toolsCall = methods["tools/call"];
  if (toolsCall) {
    server.setRequestHandler("tools/call", (request, ctx) => serve(toolsCall, request.params, ctx));
  }
  const resourcesList = methods["resources/list"];
  if (resourcesList) {
    server.setRequestHandler("resources/list", (request, ctx) =>
      serve(resourcesList, request.params, ctx),
    );
  }
  const resourcesRead = methods["resources/read"];
  if (resourcesRead) {
    server.setRequestHandler("resources/read", (request, ctx) =>
      serve(resourcesRead, request.params, ctx),
    );
  }
  const promptsList = methods["prompts/list"];
  if (promptsList) {
    server.setRequestHandler("prompts/list", (request, ctx) =>
      serve(promptsList, request.params, ctx),
    );
  }
  const promptsGet = methods["prompts/get"];
  if (promptsGet) {
    server.setRequestHandler("prompts/get", (request, ctx) =>
      serve(promptsGet, request.params, ctx),
    );
  }
  // Not the SDK's `SkillsExtension` (`/ext/skills`): it attaches to the high-level `McpServer`
  // and serves skill files through a resource template of its own, where both eras here read
  // the surface's providers. The SDK adds cache fields to spec results only; `skills/*`
  // require them too.
  const skillsList = methods["skills/list"];
  if (skillsList) {
    server.setRequestHandler(
      "skills/list",
      { params: SKILLS_PARAMS["skills/list"] },
      async (params, ctx) => ({ ...(await serve(skillsList, params, ctx)), ...SKILLS_CACHE }),
    );
  }
  const skillsGet = methods["skills/get"];
  if (skillsGet) {
    server.setRequestHandler(
      "skills/get",
      { params: SKILLS_PARAMS["skills/get"] },
      async (params, ctx) => ({ ...(await serve(skillsGet, params, ctx)), ...SKILLS_CACHE }),
    );
  }

  return server;
}

/** One authenticated POST: what the caller may do, and the request with its bytes already read. */
interface DualEraPost {
  tools: ReadonlyArray<AppstrateToolDefinition>;
  serverInfo: Implementation;
  options: CreateMcpServerOptions;
  request: Request;
  body: ArrayBuffer;
  /** `parseMcpPost` of `body`. */
  post: McpPost | null;
}

/**
 * What the modern leg reports out of band, with the HTTP status it answered the request with
 * (`undefined` when reported after the answer, while streaming or closing). It never alters a
 * response.
 */
type ModernLegReport = (error: Error, answeredStatus: number | undefined) => void;

/**
 * Whether a report is the modern leg refusing the request (version, headers, media type,
 * capabilities): the SDK answers those, and only those, with a 4xx. Most come as a plain
 * `Error` naming no class or code, so the answer's status is the one robust discriminator.
 */
export function isRequestRejection(answeredStatus: number | undefined): boolean {
  return answeredStatus !== undefined && answeredStatus >= 400 && answeredStatus < 500;
}

/**
 * Serves one POST. The modern handler is built per request around its server: it holds no
 * timer, listener or registry outside itself, so it needs no closing.
 */
export async function serveDualEraPost(
  { tools, serverInfo, options, request, body, post }: DualEraPost,
  onError: ModernLegReport,
): Promise<Response> {
  if (post === null || (await isLegacyRequest(request, post.payload))) {
    return serveAuthenticatedStatelessPost(
      createMcpServer(tools, serverInfo, options),
      request,
      body,
      post,
    );
  }
  // Built before the handler: a registration error throws to the caller, as on the legacy leg.
  const server = createModernServer(tools, serverInfo, options);
  const reported: Error[] = [];
  let answered = false;
  const modern = createMcpHandler(() => server, {
    legacy: "reject",
    onerror: (error) => (answered ? onError(error, undefined) : reported.push(error)),
  });
  const response = await modern.fetch(request, { parsedBody: post.payload });
  answered = true;
  for (const error of reported) onError(error, response.status);
  return response;
}
