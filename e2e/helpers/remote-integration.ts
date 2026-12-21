// SPDX-License-Identifier: Apache-2.0

/**
 * A local MCP server the instance reaches over loopback and, for the chat specs, that server
 * published as an integration of the org, whose tools the chat finds with `search` and calls with
 * `call_integration_tool`.
 */

import { createServer } from "node:http";
import { expect } from "@playwright/test";
import {
  legacyMcpHandler,
  type LegacyServerOptions,
  type McpHandler,
} from "@appstrate/mcp-transport/testing";
import type { ApiClient } from "./api-client.ts";
import type { CompletionAnswer } from "./completion-stream.ts";

type RemoteTools = NonNullable<LegacyServerOptions["tools"]>;

/** Runs `run` with `handler` served at the URL it is given; the server is closed afterwards. */
export async function withMcpServer<T>(
  handler: McpHandler,
  run: (url: string) => Promise<T>,
): Promise<T> {
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const response = await handler(
      new Request(new URL(req.url ?? "/", "http://localhost"), {
        method: req.method,
        headers: Object.entries(req.headers).flatMap(([key, value]): [string, string][] =>
          value === undefined ? [] : [[key, String(value)]],
        ),
        ...(chunks.length ? { body: Buffer.concat(chunks) } : {}),
      }),
    );
    res.writeHead(response.status, Object.fromEntries(response.headers)).end(await response.text());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing MCP port");
    return await run(`http://127.0.0.1:${address.port}/mcp`);
  } finally {
    // A tool call a failed `run` left in flight would hold the close open.
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  }
}

/** Runs `run` with the integration `name` published; its server is closed afterwards. */
export async function withRemoteIntegration<T>(
  apiClient: Pick<ApiClient, "post">,
  options: { name: string; display_name: string; description: string; tools: RemoteTools },
  run: () => Promise<T>,
): Promise<T> {
  return withMcpServer(legacyMcpHandler({ tools: options.tools }), async (url) => {
    const names = options.tools.map((tool) => tool.descriptor.name);
    const created = await apiClient.post("/packages/integrations", {
      manifest: {
        schema_version: "0.3",
        type: "integration",
        name: options.name,
        version: "1.0.0",
        display_name: options.display_name,
        description: options.description,
        source: {
          kind: "remote",
          remote: { url, transport: "streamable-http" },
        },
        tools_policy: Object.fromEntries(names.map((name) => [name, {}])),
        default_tools: names,
      },
    });
    expect(created.ok(), await created.text()).toBe(true);
    return run();
  });
}

/**
 * The scripted model's step toward one call of `tool` of `integration` in `spaceId`: the search
 * that lists it, then the call, from the tool `results` the turn holds so far. `undefined` once
 * the call has answered.
 */
export function remoteToolStep(
  results: Array<{ content: unknown }>,
  call: { integration: string; tool: string; spaceId: string },
): CompletionAnswer | undefined {
  if (!results.length) {
    return {
      name: "search",
      arguments: {
        kinds: ["integration_tool"],
        integration: call.integration,
        space_id: call.spaceId,
      },
    };
  }
  if (results.length > 1) return undefined;
  const listed = JSON.stringify(results[0]?.content).match(
    new RegExp(`[a-z0-9_]+__${call.tool}`),
  )?.[0];
  if (!listed) return "Missing remote tool";
  return {
    name: "call_integration_tool",
    arguments: { tool: listed, space_id: call.spaceId, arguments: {} },
  };
}
