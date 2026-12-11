// SPDX-License-Identifier: Apache-2.0

/**
 * A runtime adapter for boot tests that spawns nothing: every runner is an
 * in-process MCP server serving the given tools, so `bootIntegrations` runs its
 * whole local pipeline (bundle fetch, credentials, egress, registration)
 * without a process or a container. Tests select it through
 * `INTEGRATION_RUNTIME_ADAPTER`, set to the id this returns.
 */

import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  createMcpServer,
  type AppstrateToolDefinition,
  type SubprocessTransport,
} from "@appstrate/mcp-transport";
import { zipArtifact } from "@appstrate/core/zip";
import { registerIntegrationRuntimeAdapter } from "../../integration-runtime-adapter.ts";

/** The archive a fake platform serves on `/internal/integration-bundle/*`. */
export const RUNNER_BUNDLE = zipArtifact({
  "server.ts": new TextEncoder().encode("export {};\n"),
});

/** A runner tool answering `echoed`. */
const ECHO_TOOL: AppstrateToolDefinition = {
  descriptor: { name: "echo", description: "echo", inputSchema: { type: "object" } },
  handler: async () => ({ content: [{ type: "text", text: "echoed" }] }),
};

/** Register an adapter whose runners serve `tools`; returns its id. */
export function registerInProcessRunnerAdapter(
  tools: AppstrateToolDefinition[] = [ECHO_TOOL],
): string {
  const id = `in-process-runner-${Math.random().toString(36).slice(2, 10)}`;
  registerIntegrationRuntimeAdapter({
    id,
    create: () => ({
      id,
      async prepare() {
        return {
          listenerBindHost: "127.0.0.1",
          proxyUrlFor: (port: number) => `http://127.0.0.1:${port}`,
        };
      },
      async spawn() {
        const server = createMcpServer(tools);
        const [clientEnd, serverEnd] = InMemoryTransport.createLinkedPair();
        await server.connect(serverEnd);
        return { transport: clientEnd as unknown as SubprocessTransport, diagnosticId: null };
      },
      peerAttribution: () => async () => null,
      async shutdown() {},
    }),
  });
  return id;
}

/** Run `fn` with `INTEGRATION_RUNTIME_ADAPTER` set to `adapterId`, restoring it after. */
export async function withAdapter<T>(adapterId: string, fn: () => Promise<T>): Promise<T> {
  const previous = process.env.INTEGRATION_RUNTIME_ADAPTER;
  process.env.INTEGRATION_RUNTIME_ADAPTER = adapterId;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env.INTEGRATION_RUNTIME_ADAPTER;
    else process.env.INTEGRATION_RUNTIME_ADAPTER = previous;
  }
}
