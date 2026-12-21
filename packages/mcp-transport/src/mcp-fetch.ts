// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * A `fetch` for an MCP client transport, which calls `fetch(url, init)`. A `Request` input is
 * refused: its method, headers and body are not in the `init` that `send` reads.
 */
export function mcpFetch(
  send: (url: string | URL, init: RequestInit | undefined) => Promise<Response>,
): typeof fetch {
  return Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (input instanceof Request) throw new TypeError("an MCP fetch takes a URL, not a Request");
      return send(input, init);
    },
    // `typeof fetch` (Bun) carries `preconnect`; the transports' `fetch` option demands it.
    { preconnect: fetch.preconnect },
  );
}

/** The methods whose exchange is an MCP operation itself, not its session's handshake or upkeep. */
const OPERATION_METHODS: ReadonlySet<string> = new Set(["tools/call", "tools/list"]);

/** The JSON-RPC message an exchange sends, as a call journal records it. */
export interface McpRequest {
  method: string;
  /** The tool a `tools/call` names, as the server names it. */
  toolName?: string;
  /** A `tools/call` or a `tools/list` page: the exchanges a call journal records as one row each. */
  operation: boolean;
}

/** The JSON-RPC request or notification `body` carries, or `undefined` when it carries none. */
export function mcpRequestOf(body: RequestInit["body"]): McpRequest | undefined {
  if (typeof body !== "string") return undefined;
  let message: { method?: unknown; params?: { name?: unknown } | null } | null;
  try {
    message = JSON.parse(body);
  } catch {
    return undefined;
  }
  const method = message?.method;
  if (typeof method !== "string") return undefined;
  const name = method === "tools/call" ? message?.params?.name : undefined;
  return {
    method,
    ...(typeof name === "string" ? { toolName: name } : {}),
    operation: OPERATION_METHODS.has(method),
  };
}
