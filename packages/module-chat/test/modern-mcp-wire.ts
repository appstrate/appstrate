// SPDX-License-Identifier: Apache-2.0

/**
 * The 2026-07-28 answer shapes the chat's fakes of the platform MCP endpoint share: the
 * revision the endpoint answers and the chat's client negotiates.
 */

import { MODERN_PROTOCOL_VERSION } from "@appstrate/mcp-transport/testing";

/** The methods whose 2026-07-28 result carries cache fields (SEP-2549). */
const CACHEABLE = new Set([
  "server/discover",
  "tools/list",
  "prompts/list",
  "resources/list",
  "resources/templates/list",
  "resources/read",
]);

/** The result of `method`, as a 2026-07-28 server sends it. */
export function modernResult(
  method: string | undefined,
  body: Record<string, unknown>,
): Record<string, unknown> {
  return {
    resultType: "complete",
    ...(method && CACHEABLE.has(method) ? { ttlMs: 0, cacheScope: "private" } : {}),
    ...body,
  };
}

/** The `server/discover` result of a server with these capabilities. */
export function discoverResult(opts: {
  capabilities: Record<string, unknown>;
  instructions?: string;
}): Record<string, unknown> {
  return modernResult("server/discover", {
    supportedVersions: [MODERN_PROTOCOL_VERSION],
    capabilities: opts.capabilities,
    ...(opts.instructions !== undefined ? { instructions: opts.instructions } : {}),
    _meta: {
      "io.modelcontextprotocol/serverInfo": { name: "fake-platform", version: "1.0.0" },
    },
  });
}
