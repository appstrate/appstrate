// SPDX-License-Identifier: Apache-2.0

/**
 * A JSON-RPC request to the sidecar's `/mcp` as the agent sends it (`runtime-pi/entrypoint.ts`):
 * MCP 2026-07-28, version, client identity and capabilities in `_meta`, mirrored by the
 * `MCP-Protocol-Version`, `Mcp-Method` and, when the method names a target, `Mcp-Name` headers.
 */

import type { Hono } from "hono";
import { MODERN_PROTOCOL_VERSION } from "@appstrate/mcp-transport/testing";

export interface McpMessage {
  method: string;
  params?: Record<string, unknown>;
  id?: number;
}

/** `host` is the `Host` header (`null`: none), which Hono's in-process `app.request()` never sets. */
export function mcpRequestInit(
  { method, params = {}, id = 1 }: McpMessage,
  host: string | null = "localhost",
): RequestInit {
  const target = method === "resources/read" ? params.uri : params.name;
  return {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(host !== null ? { Host: host } : {}),
      "MCP-Protocol-Version": MODERN_PROTOCOL_VERSION,
      "Mcp-Method": method,
      ...(typeof target === "string" ? { "Mcp-Name": target } : {}),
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
          "io.modelcontextprotocol/clientInfo": { name: "appstrate-agent", version: "1" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  };
}

/** One request answered as JSON (no `progressToken`, so no SSE). */
export async function mcpRpc<T = Record<string, unknown>>(
  app: Hono,
  message: McpMessage,
): Promise<{ status: number; json: T }> {
  const res = await app.request("/mcp", mcpRequestInit(message));
  return { status: res.status, json: JSON.parse(await res.text()) as T };
}
