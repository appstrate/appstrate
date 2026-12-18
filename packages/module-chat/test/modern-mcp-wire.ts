// SPDX-License-Identifier: Apache-2.0

/**
 * The wire of the chat's hand-written fakes of the platform MCP endpoint, for the surfaces
 * `modernMcpHandler` (`@appstrate/mcp-transport/testing`) does not serve: skills, resources,
 * prompts. Answers as the real endpoint does on 2026-07-28 (`serveDualEraPost`, `@appstrate/mcp-transport`).
 */

import { MODERN_PROTOCOL_VERSION } from "@appstrate/mcp-transport/testing";

/**
 * The methods the platform endpoint stamps with cache fields: the SDK's closed SEP-2549 list,
 * plus the `skills/*` results the endpoint stamps itself.
 */
const PLATFORM_CACHEABLE = new Set([
  "server/discover",
  "tools/list",
  "prompts/list",
  "resources/list",
  "resources/templates/list",
  "resources/read",
  "skills/list",
  "skills/get",
]);

/** A JSON-RPC error a fake's answer throws: in-band, as a request handler's error is. */
export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
  }
}

/** A method's result, a raw `Response`, or `undefined` for a method the fake does not serve. */
export type FakeAnswer = (
  method: string,
  params: Record<string, unknown> | undefined,
  req: Request,
) =>
  | Record<string, unknown>
  | Response
  | undefined
  | Promise<Record<string, unknown> | Response | undefined>;

/** An endpoint answering each POST with `answer`; an unserved method is the SDK's 404 `-32601`. */
export function modernMcpFake(answer: FakeAnswer): (req: Request) => Promise<Response> {
  return async (req) => {
    if (req.method !== "POST") return new Response(null, { status: 405 });
    const { id, method, params } = (await req.json()) as {
      id: unknown;
      method: string;
      params?: Record<string, unknown>;
    };
    const reply = (body: Record<string, unknown>, status = 200) =>
      Response.json({ jsonrpc: "2.0", id, ...body }, { status });
    try {
      const result = await answer(method, params, req);
      if (result instanceof Response) return result;
      if (!result) return reply({ error: { code: -32601, message: "Method not found" } }, 404);
      const cache = PLATFORM_CACHEABLE.has(method) ? { ttlMs: 0, cacheScope: "private" } : {};
      return reply({ result: { resultType: "complete", ...cache, ...result } });
    } catch (err) {
      if (!(err instanceof RpcError)) throw err;
      const data = err.data === undefined ? {} : { data: err.data };
      return reply({ error: { code: err.code, message: err.message, ...data } });
    }
  };
}

/** The `server/discover` result of a server with these capabilities. */
export function discoverResult(opts: {
  capabilities: Record<string, unknown>;
  instructions?: string;
}): Record<string, unknown> {
  return {
    supportedVersions: [MODERN_PROTOCOL_VERSION],
    capabilities: opts.capabilities,
    ...(opts.instructions !== undefined ? { instructions: opts.instructions } : {}),
    _meta: {
      "io.modelcontextprotocol/serverInfo": { name: "fake-platform", version: "1.0.0" },
    },
  };
}
