// SPDX-License-Identifier: Apache-2.0

import type { AppstrateToolDefinition } from "@appstrate/mcp-transport";
import { handlerFetch, modernMcpHandler } from "@appstrate/mcp-transport/testing";

/**
 * A 2026-07-28 platform MCP server listing `tools` and answering `tools/call` with `call`; its URL
 * is distinct per use, as the chat caches a surface by URL.
 */
export function stubPlatformMcp(
  tools: Array<{ name: string; [key: string]: unknown }>,
  call: (params: { name: string; arguments: Record<string, unknown> }) => unknown = () => ({}),
): { url: string; fetch: typeof fetch } {
  const handler = modernMcpHandler({
    tools: tools.map((descriptor): AppstrateToolDefinition => ({
      descriptor: descriptor as AppstrateToolDefinition["descriptor"],
      handler: async (args) =>
        call({ name: descriptor.name, arguments: args }) as Awaited<
          ReturnType<AppstrateToolDefinition["handler"]>
        >,
    })),
  });
  return {
    url: `http://127.0.0.1:1/api/mcp/o/org_stub_${crypto.randomUUID()}`,
    fetch: handlerFetch(handler),
  };
}
