// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * One v2 SDK server on 2026-07-28 (`createMcpHandler`), or also on 2025 over a stateless transport
 * answering JSON unless a progress token asks for SSE (the SDK's own 2025 leg always streams).
 */

import { z } from "zod";
import {
  createMcpHandler,
  isLegacyRequest,
  McpServer,
  type CallToolResult,
  type Implementation,
  type Server,
  type ServerCapabilities,
  type ServerContext,
  type ServerNotification,
} from "@modelcontextprotocol/server";
import { declaresTasksExtension, TasksExtension } from "@modelcontextprotocol/server/ext/tasks";
import type { Logger } from "@appstrate/core/logger";
import { serveAuthenticatedPost, withBody, type McpPost } from "./streamable-post.ts";
import {
  createMcpSurface,
  methodEntries,
  type AppstrateRequestExtra,
  type AppstrateToolDefinition,
  type McpServerOptions,
} from "./surface.ts";

/** Skills results are per caller and no `list_changed` tells a client to refetch. */
const SKILLS_CACHE = { ttlMs: 0, cacheScope: "private" } as const;

function requestExtra(
  ctx: ServerContext,
  tasks: TasksExtension | undefined,
): AppstrateRequestExtra {
  return {
    signal: ctx.mcpReq.signal,
    _meta: ctx.mcpReq._meta,
    sendNotification: (notification: ServerNotification) => ctx.mcpReq.notify(notification),
    ...(tasks && declaresTasksExtension(ctx)
      ? { createTask: (context: Record<string, unknown>) => tasks.create(ctx, { context }) }
      : {}),
  };
}

/** Params of the `skills/*` extension methods, which the SDK has no schema for. */
const SKILLS_PARAMS = {
  "skills/list": z.object({}),
  "skills/get": z.object({ uri: z.string() }),
} as const;

export function createServer(
  tools: ReadonlyArray<AppstrateToolDefinition>,
  serverInfo: Implementation,
  options: McpServerOptions,
): Server {
  const surface = createMcpSurface(tools, options);
  // The store is the caller's own and applies their rights itself: no principal to bind a task to.
  const tasks = options.tasks && new TasksExtension(options.tasks, { principal: () => undefined });
  // An extension installs on an `McpServer` only; every method is registered on the server below it.
  const { server } = new McpServer(serverInfo, {
    capabilities: surface.capabilities as ServerCapabilities,
    instructions: surface.instructions,
    extensions: tasks ? [tasks] : [],
  });

  // The SDK parsed each handler's params; `methodEntries` erases their per-method types.
  const register = server.setRequestHandler.bind(server) as unknown as (
    method: string,
    ...rest: unknown[]
  ) => void;
  for (const [method, handler] of methodEntries(surface)) {
    const serve = (params: unknown, ctx: ServerContext) =>
      handler(params, requestExtra(ctx, tasks));
    if (method === "skills/list" || method === "skills/get") {
      // Not the SDK's `SkillsExtension`, which serves skill files from a resource template of its
      // own. The SDK adds cache fields to spec results only; 2026-07-28 requires them of `skills/*`.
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
interface AuthenticatedPost {
  tools: ReadonlyArray<AppstrateToolDefinition>;
  serverInfo: Implementation;
  options: McpServerOptions;
  request: Request;
  /**
   * The web origins whose pages may call the endpoint, as a browser sends them
   * (`scheme://host[:port]`). Empty when no page calls it.
   */
  trustedOrigins: readonly string[];
  body: ArrayBuffer | Uint8Array<ArrayBuffer>;
  /** `parseMcpPost` of `body`. */
  post: McpPost | null;
}

/**
 * The Origin rule of the Streamable HTTP transport: a present `Origin` that is not trusted is a
 * 403, `null` included, in a JSON-RPC error that has no `id`. A client that is not a browser sends
 * none. The whole origin is compared: the SDK's `originValidationResponse` compares the hostname
 * alone, so every port and scheme of a trusted host would pass.
 */
function untrustedOriginRefusal({
  request,
  trustedOrigins,
}: Pick<AuthenticatedPost, "request" | "trustedOrigins">): Response | undefined {
  const origin = request.headers.get("origin");
  if (origin === null || trustedOrigins.includes(origin)) return undefined;
  return Response.json(
    { jsonrpc: "2.0", error: { code: -32000, message: "Forbidden: untrusted Origin header" } },
    { status: 403 },
  );
}

/** One POST on 2026-07-28 alone (README, "serveModernPost / serveDualEraPost"). */
export async function serveModernPost(
  input: AuthenticatedPost,
  logger: Pick<Logger, "debug" | "warn">,
): Promise<Response> {
  const refusal = untrustedOriginRefusal(input);
  if (refusal) return refusal;
  const { tools, serverInfo, options, request, body, post } = input;
  const server = createServer(tools, serverInfo, options);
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
  const response = await modern.fetch(
    withBody(request, body),
    post ? { parsedBody: post.payload } : undefined,
  );
  answered = true;
  for (const error of reported) report(error, response.status);
  return response;
}

/** {@link serveModernPost}, with a 2025 request served on the same server's stateless 2025 leg. */
export async function serveDualEraPost(
  input: AuthenticatedPost,
  logger: Pick<Logger, "debug" | "warn">,
): Promise<Response> {
  const { tools, serverInfo, request, body, post } = input;
  if (post === null || (await isLegacyRequest(request, post.payload))) {
    // The Tasks extension belongs to 2026-07-28: a 2025 client is neither offered nor served it.
    const options = { ...input.options, tasks: undefined };
    return (
      untrustedOriginRefusal(input) ??
      serveAuthenticatedPost(createServer(tools, serverInfo, options), request, body, post)
    );
  }
  return serveModernPost(input, logger);
}
