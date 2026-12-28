// SPDX-License-Identifier: Apache-2.0

/**
 * A local MCP server the instance reaches over loopback and, for the chat specs, that server
 * published as an integration, whose tools a message calls once it is on the assistant's list.
 */

import { createServer } from "node:http";
import { expect } from "@playwright/test";
import {
  legacyMcpHandler,
  type LegacyServerOptions,
  type McpHandler,
} from "@appstrate/mcp-transport/testing";
import type { ApiClient } from "./api-client.ts";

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

interface RemoteIntegration {
  name: string;
  display_name: string;
  description: string;
  tools: RemoteTools;
}

/** The assistant of the signed-in person, and a client on the personal space it lives in. */
interface Assistant {
  id: string;
  client: ApiClient;
}

export async function openAssistant(apiClient: ApiClient, orgId: string): Promise<Assistant> {
  const opened = await apiClient.post(`/orgs/${orgId}/assistant`);
  expect(opened.ok(), await opened.text()).toBe(true);
  const { id, spaceId } = (await opened.json()) as { id: string; spaceId: string };
  return { id, client: apiClient.withSpace(spaceId) };
}

/** Puts the integration `name` on the assistant's list, with its default tools. */
export async function listIntegration(
  { id, client }: Assistant,
  name: string,
  configuration: { required?: boolean } = {},
): Promise<void> {
  const path = `/packages/agents/${id}`;
  const read = await client.get(path);
  const { manifest } = (await read.json()) as {
    manifest: {
      dependencies: { integrations: Record<string, string> };
      integrations_configuration: Record<string, unknown>;
    };
  };
  manifest.dependencies.integrations[name] = "*";
  manifest.integrations_configuration[name] = configuration;
  const listed = await client.patch(path, { manifest }, { "If-Match": read.headers()["etag"]! });
  expect(listed.ok(), await listed.text()).toBe(true);
}

/**
 * Runs `run` with the integration published in the personal space of the signed-in person, where
 * their assistant lives; its server is closed afterwards.
 */
export async function withRemoteIntegration<T>(
  apiClient: ApiClient,
  orgId: string,
  { tools, ...identity }: RemoteIntegration,
  run: (assistant: Assistant) => Promise<T>,
): Promise<T> {
  return withMcpServer(legacyMcpHandler({ tools }), async (url) => {
    const assistant = await openAssistant(apiClient, orgId);
    const names = tools.map((tool) => tool.descriptor.name);
    const created = await assistant.client.post("/packages/integrations", {
      manifest: {
        schema_version: "0.3",
        type: "integration",
        version: "1.0.0",
        ...identity,
        source: {
          kind: "remote",
          remote: { url, transport: "streamable-http" },
        },
        tools_policy: Object.fromEntries(names.map((name) => [name, {}])),
        default_tools: names,
      },
    });
    expect(created.ok(), await created.text()).toBe(true);
    return run(assistant);
  });
}

/** {@link withRemoteIntegration}, the integration being on the assistant's list, with its default tools. */
export async function withAssistantIntegration<T>(
  apiClient: ApiClient,
  orgId: string,
  integration: RemoteIntegration,
  run: () => Promise<T>,
): Promise<T> {
  return withRemoteIntegration(apiClient, orgId, integration, async (assistant) => {
    await listIntegration(assistant, integration.name);
    return run();
  });
}
