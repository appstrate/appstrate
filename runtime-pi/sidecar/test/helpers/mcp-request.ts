// SPDX-License-Identifier: Apache-2.0

/**
 * A JSON-RPC request to the sidecar's `/mcp` as the agent sends it (`runtime-pi/entrypoint.ts`):
 * MCP 2026-07-28, built by `modernMcpRequestInit` under the agent's client identity.
 */

import type { Hono } from "hono";
import { modernMcpRequestInit } from "@appstrate/mcp-transport/testing";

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
  const init = modernMcpRequestInit(method, params, {
    id,
    clientInfo: { name: "appstrate-agent", version: "1" },
  });
  return { ...init, headers: { ...init.headers, ...(host !== null ? { Host: host } : {}) } };
}

/** One request answered as JSON (no `progressToken`, so no SSE). */
export async function mcpRpc<T = Record<string, unknown>>(
  app: Hono,
  message: McpMessage,
): Promise<{ status: number; json: T }> {
  const res = await app.request("/mcp", mcpRequestInit(message));
  return { status: res.status, json: JSON.parse(await res.text()) as T };
}
