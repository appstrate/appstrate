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
 * replace it once it offers a JSON answer.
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
  type ListToolsResult,
  type ServerCapabilities,
  type ServerContext,
} from "@modelcontextprotocol/server";
import type { Implementation, ServerNotification } from "@modelcontextprotocol/sdk/types.js";
import {
  createMcpServer,
  createMcpSurface,
  McpError,
  serveAuthenticatedStatelessPost,
  type AppstrateRequestExtra,
  type AppstrateToolDefinition,
  type CreateMcpServerOptions,
  type McpPost,
} from "@appstrate/mcp-transport";

/** Skills results are per caller and no `list_changed` tells a client to refetch. */
const SKILLS_CACHE = { ttlMs: 0, cacheScope: "private" } as const;
const SKILLS_LIST_PARAMS = z.object({});
const SKILLS_GET_PARAMS = z.object({ uri: z.string() });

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

const onModernWire = <T>(result: Promise<T>): Promise<T> =>
  result.catch((err: unknown) => {
    throw modernWireError(err);
  });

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

  server.setRequestHandler("tools/list", async () => ({
    // v1 types a schema property as `object`, v2 as a JSON value: the same wire shape.
    tools: (await onModernWire(surface.listTools())) as ListToolsResult["tools"],
  }));
  server.setRequestHandler("tools/call", (request, ctx) =>
    onModernWire(
      surface.callTool(request.params.name, request.params.arguments, requestExtra(ctx)),
    ),
  );

  const { resources, prompts, skills } = surface;
  if (resources) {
    server.setRequestHandler("resources/list", async (_request, ctx) => ({
      resources: await onModernWire(resources.list(requestExtra(ctx))),
    }));
    server.setRequestHandler("resources/read", (request, ctx) =>
      onModernWire(resources.read(request.params.uri, requestExtra(ctx))),
    );
  }
  if (prompts) {
    server.setRequestHandler("prompts/list", async (_request, ctx) => ({
      prompts: await onModernWire(prompts.list(requestExtra(ctx))),
    }));
    server.setRequestHandler("prompts/get", (request, ctx) =>
      onModernWire(prompts.get(request.params.name, request.params.arguments, requestExtra(ctx))),
    );
  }
  if (skills) {
    // Not the SDK's `SkillsExtension` (`/ext/skills`): it attaches to the high-level `McpServer`
    // and serves skill files through a resource template of its own, where both eras here read
    // the surface's providers. The SDK adds the cache fields to spec results only; `skills/*`
    // require them too.
    server.setRequestHandler(
      "skills/list",
      { params: SKILLS_LIST_PARAMS },
      async (_params, ctx) => ({
        skills: await onModernWire(skills.list(requestExtra(ctx))),
        ...SKILLS_CACHE,
      }),
    );
    server.setRequestHandler("skills/get", { params: SKILLS_GET_PARAMS }, async (params, ctx) => ({
      skill: await onModernWire(skills.get(params.uri, requestExtra(ctx))),
      ...SKILLS_CACHE,
    }));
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
