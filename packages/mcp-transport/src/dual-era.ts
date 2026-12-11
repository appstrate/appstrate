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
 * SSE body with a comment so Bun sends its headers at once. The SDK's leg can
 * replace it once it offers a JSON answer (#2563).
 *
 * A subpath of its own (`@appstrate/mcp-transport/dual-era`): the main entry never imports the v2
 * server, so a consumer that serves no MCP endpoint does not load it. {@link serveDualEraPost}
 * serves the platform's MCP module, whose clients may speak either era; {@link serveModernPost}
 * serves the sidecar's `/mcp`, whose one client is the platform's, on 2026-07-28.
 *
 * The modern leg reads the request's `signal`: a caller that closes the request aborts the
 * handler's `ctx.mcpReq.signal`, which every tool handler receives as `extra.signal`.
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
import type { Implementation, ServerNotification } from "@modelcontextprotocol/sdk/types.js";
import {
  createMcpServer,
  createMcpSurface,
  McpError,
  methodEntries,
  serveAuthenticatedStatelessPost,
  type AppstrateRequestExtra,
  type AppstrateToolDefinition,
  type CreateMcpServerOptions,
  type McpPost,
} from "./index.ts";

/** Skills results are per caller and no `list_changed` tells a client to refetch. */
const SKILLS_CACHE = { ttlMs: 0, cacheScope: "private" } as const;

function requestExtra(ctx: ServerContext): AppstrateRequestExtra {
  return {
    signal: ctx.mcpReq.signal,
    _meta: ctx.mcpReq._meta,
    sendNotification: (notification: ServerNotification) => ctx.mcpReq.notify(notification),
  };
}

/**
 * The providers throw the v1 `McpError`, whose message starts with its code. The modern wire
 * re-encodes some codes (`-32002` goes out as `-32602`), so that prefix would name a code the
 * client never receives: the error is rethrown with its own message, code and data.
 */
function modernWireError(err: unknown): unknown {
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
        throw modernWireError(err);
      });
    if (method === "skills/list" || method === "skills/get") {
      // Not the SDK's `SkillsExtension` (`/ext/skills`): it attaches to the high-level `McpServer`
      // and serves skill files through a resource template of its own, where both eras here read
      // the surface's providers. The SDK adds cache fields to spec results only; `skills/*`
      // require them too.
      register(
        method,
        { params: SKILLS_PARAMS[method] },
        async (params: unknown, ctx: ServerContext) => ({
          ...(await serve(params, ctx)),
          ...SKILLS_CACHE,
        }),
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
 * Serves one POST on 2026-07-28 alone; the handler refuses a 2025 request (`legacy: "reject"`).
 * The handler is built per request around its server: it holds no timer, listener or registry
 * outside itself, so it needs no closing.
 */
export async function serveModernPost(
  { tools, serverInfo, options, request, post }: Omit<DualEraPost, "body">,
  onError: ModernLegReport,
): Promise<Response> {
  // Built before the handler: a registration error throws to the caller.
  const server = createModernServer(tools, serverInfo, options);
  const reported: Error[] = [];
  let answered = false;
  const modern = createMcpHandler(() => server, {
    legacy: "reject",
    onerror: (error) => (answered ? onError(error, undefined) : reported.push(error)),
  });
  // A body that did not parse is read again, and answered, by the handler itself.
  const response = await modern.fetch(request, post ? { parsedBody: post.payload } : undefined);
  answered = true;
  for (const error of reported) onError(error, response.status);
  return response;
}

/** Serves one POST: a 2025 request on the v1 leg, anything else on {@link serveModernPost}. */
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
  return serveModernPost({ tools, serverInfo, options, request, post }, onError);
}
