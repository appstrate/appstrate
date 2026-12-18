// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * Both MCP eras from one v2 SDK server factory, as the SDK prescribes: 2026-07-28 traffic on
 * `createMcpHandler`, 2025 traffic on a stateless transport answering JSON unless a progress token
 * asks for SSE (the SDK's own 2025 leg always streams). Its 2025 codec carries 2026-07-28 tools
 * down to that wire (SEP-2106).
 */

import { z } from "zod";
import {
  createMcpHandler,
  isLegacyRequest,
  ProtocolError,
  Server,
  WebStandardStreamableHTTPServerTransport,
  type CallToolResult,
  type ServerCapabilities,
  type ServerContext,
} from "@modelcontextprotocol/server";
import {
  McpError,
  type Implementation,
  type ServerNotification,
} from "@modelcontextprotocol/sdk/types.js";
import type { Logger } from "@appstrate/core/logger";
import { serveAuthenticatedPost, type McpPost } from "./streamable-post.ts";
import {
  createMcpSurface,
  methodEntries,
  type AppstrateRequestExtra,
  type AppstrateToolDefinition,
  type CreateMcpServerOptions,
} from "./surface.ts";

/** Skills results are per caller and no `list_changed` tells a client to refetch. */
const SKILLS_CACHE = { ttlMs: 0, cacheScope: "private" } as const;

function requestExtra(ctx: ServerContext): AppstrateRequestExtra {
  return {
    signal: ctx.mcpReq.signal,
    _meta: ctx.mcpReq._meta,
    sendNotification: (notification: ServerNotification) => ctx.mcpReq.notify(notification),
  };
}

/** The providers throw the v1 `McpError` (message prefixed with its code), which the v2 SDK would answer as an internal error. */
function wireError(err: unknown): unknown {
  if (!(err instanceof McpError)) return err;
  const prefix = `MCP error ${err.code}: `;
  const message = err.message.startsWith(prefix) ? err.message.slice(prefix.length) : err.message;
  return new ProtocolError(err.code, message, err.data);
}

/** Params of the `skills/*` extension methods, which the SDK has no schema for. */
const SKILLS_PARAMS = {
  "skills/list": z.object({}),
  "skills/get": z.object({ uri: z.string() }),
} as const;

export function createServer(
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

  // The surface's handlers return v1 shapes and throw v1 errors. Their results are the same wire
  // shapes the v2 SDK declares, so one cast stands for every method here; the SDK has already
  // parsed the params against the shape each handler declares.
  const register = server.setRequestHandler.bind(server) as unknown as (
    method: string,
    ...rest: unknown[]
  ) => void;
  for (const [method, handler] of methodEntries(surface)) {
    const serve = (params: unknown, ctx: ServerContext) =>
      handler(params, requestExtra(ctx)).catch((err: unknown) => {
        throw wireError(err);
      });
    if (method === "skills/list" || method === "skills/get") {
      // Not the SDK's `SkillsExtension` (`/ext/skills`): it attaches to the high-level `McpServer`
      // and serves skill files through a resource template of its own, where this server reads
      // the surface's providers. The SDK adds cache fields to spec results only; `skills/*`
      // require them too on 2026-07-28, whose requests alone carry the `_meta` envelope.
      register(
        method,
        { params: SKILLS_PARAMS[method] },
        async (params: unknown, ctx: ServerContext) => ({
          ...(await serve(params, ctx)),
          ...(ctx.mcpReq.envelope ? SKILLS_CACHE : {}),
        }),
      );
    } else if (method === "tools/call") {
      register(method, async (request: { params: { name: string } }, ctx: ServerContext) =>
        server.projectCallToolResult(
          (await serve(request.params, ctx)) as CallToolResult,
          surface.tools.get(request.params.name)?.outputSchema,
        ),
      );
    } else {
      register(method, (request: { params?: unknown }, ctx: ServerContext) =>
        serve(request.params, ctx),
      );
    }
  }

  return server;
}

/** One authenticated POST: what the caller may do, and the request with its bytes already read. */
interface DualEraPost {
  tools: ReadonlyArray<AppstrateToolDefinition>;
  serverInfo: Implementation;
  options: CreateMcpServerOptions;
  request: Request;
  body: ArrayBuffer | Uint8Array<ArrayBuffer>;
  /** `parseMcpPost` of `body`. */
  post: McpPost | null;
}

/**
 * Serves one POST; a registration error throws to the caller. The modern leg's out-of-band reports
 * are logged: one answered with a 4xx (a request the SDK refused) at debug, any other as a fault.
 */
export async function serveDualEraPost(
  { tools, serverInfo, options, request, body, post }: DualEraPost,
  logger: Pick<Logger, "debug" | "warn">,
): Promise<Response> {
  const server = createServer(tools, serverInfo, options);
  if (post === null || (await isLegacyRequest(request, post.payload))) {
    return serveAuthenticatedPost(
      server,
      WebStandardStreamableHTTPServerTransport,
      request,
      body,
      post,
    );
  }
  const report = (error: Error, status: number | undefined) =>
    status !== undefined && status >= 400 && status < 500
      ? logger.debug("mcp.modern_request_rejected", { error: error.message, status })
      : logger.warn("mcp.modern_leg_fault", { error: error.message, status });
  const reported: Error[] = [];
  let answered = false;
  const modern = createMcpHandler(() => server, {
    legacy: "reject",
    onerror: (error) => (answered ? report(error, undefined) : reported.push(error)),
  });
  const response = await modern.fetch(request, { parsedBody: post.payload });
  answered = true;
  for (const error of reported) report(error, response.status);
  return response;
}
