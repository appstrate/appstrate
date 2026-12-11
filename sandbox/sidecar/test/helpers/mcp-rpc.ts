// SPDX-License-Identifier: Apache-2.0

/**
 * One MCP 2026-07-28 request to the sidecar's `/mcp`, shaped as the platform's client sends it:
 * version and client identity in `_meta`, mirrored by the `MCP-Protocol-Version`, `Mcp-Method`
 * and, when the method names a target, `Mcp-Name` headers.
 *
 * `Host` is set because Hono's `app.request()` does not synthesise one, and the sidecar's
 * DNS-rebinding guard refuses a request without a recognised Host.
 */

import { MODERN_PROTOCOL_VERSION } from "@appstrate/mcp-transport/testing";

export interface McpRpcBody {
  method: string;
  params?: Record<string, unknown>;
  /** The JSON-RPC id; omitted = 1. */
  id?: number;
}

/** The `RequestInit` of one modern `/mcp` POST, with `headers` merged over the defaults. */
export function modernMcpInit(
  { method, params = {}, id = 1 }: McpRpcBody,
  headers: Record<string, string> = {},
): RequestInit {
  const target = method === "resources/read" ? params.uri : params.name;
  return {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Host: "localhost",
      "MCP-Protocol-Version": MODERN_PROTOCOL_VERSION,
      "Mcp-Method": method,
      ...(typeof target === "string" ? { "Mcp-Name": target } : {}),
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: {
        ...params,
        _meta: {
          ...(params._meta as Record<string, unknown> | undefined),
          "io.modelcontextprotocol/protocolVersion": MODERN_PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientInfo": { name: "appstrate-platform", version: "1" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  };
}

/** One JSON-RPC response envelope. */
export interface McpEnvelope {
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
  [key: string]: unknown;
}

/** POST one modern request to `/mcp` and parse its one JSON-RPC envelope. */
export async function mcpRpc(
  app: { request: (path: string, init: RequestInit) => Response | Promise<Response> },
  body: McpRpcBody,
): Promise<{ status: number; json: McpEnvelope }> {
  const res = await app.request("/mcp", modernMcpInit(body));
  return { status: res.status, json: JSON.parse(await res.text()) };
}
