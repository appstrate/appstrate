// SPDX-License-Identifier: Apache-2.0

import { createServer } from "node:http";
import { legacyMcpHandler } from "@appstrate/mcp-transport/testing";
import { test, expect } from "../../fixtures/browser.fixture.ts";
import { addressesOf } from "../../helpers/addresses.ts";
import { pickModel, withLocalChatModel } from "../../helpers/chat-model.ts";

test("a call of an integration's tool is named for its integration while it runs", async ({
  authedPage: page,
  apiClient,
  browserCtx,
}) => {
  test.slow();
  // The remote tool answers only once released: the call stays in flight meanwhile.
  const held = Promise.withResolvers<void>();
  let entered = false;
  const mcp = legacyMcpHandler({
    tools: [
      {
        descriptor: { name: "hold", inputSchema: { type: "object" } },
        handler: async () => {
          entered = true;
          await held.promise;
          return { content: [{ type: "text" as const, text: "released" }] };
        },
      },
    ],
  });
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const response = await mcp(
      new Request("http://localhost/mcp", {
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
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Missing MCP port");
    const { orgSlug, defaultSpaceId } = browserCtx.org;
    const integration = `@${orgSlug}/lenteur`;
    const created = await apiClient.post("/packages/integrations", {
      manifest: {
        schema_version: "0.3",
        type: "integration",
        name: integration,
        version: "1.0.0",
        display_name: "Lenteur",
        description: "Answers when released",
        source: {
          kind: "remote",
          remote: { url: `http://127.0.0.1:${addr.port}/mcp`, transport: "streamable-http" },
        },
        tools_policy: { hold: {} },
        default_tools: ["hold"],
      },
    });
    expect(created.ok(), await created.text()).toBe(true);

    const modelId = "local-call-shown";
    const answer = "Appel terminé.";
    await withLocalChatModel(
      apiClient,
      {
        modelId,
        input: ["text"],
        reply: (body) => {
          const results = body.messages.filter((message) => message.role === "tool");
          if (!results.length) {
            return {
              name: "search",
              arguments: { kinds: ["integration_tool"], integration, space_id: defaultSpaceId },
            };
          }
          if (results.length > 1) return answer;
          const tool = JSON.stringify(results[0]?.content).match(/[a-z0-9_]+__hold/)?.[0];
          if (!tool) return "Missing remote tool";
          return {
            name: "call_integration_tool",
            arguments: { tool, space_id: defaultSpaceId, arguments: {} },
          };
        },
      },
      async () => {
        await page.goto(addressesOf(browserCtx.org).chat(defaultSpaceId));
        await pickModel(page, modelId);
        await page
          .getByRole("textbox", { name: "Message Appstrate…", exact: true })
          .fill("Appelle l'outil lent.");
        await page.getByRole("button", { name: "Envoyer", exact: true }).click();

        await expect.poll(() => entered).toBe(true);
        // In flight: the line already reads « integration · tool », not the platform tool's name.
        await expect(page.getByRole("button", { name: "Lenteur · hold" })).toBeVisible();
        await expect(page.getByText(answer, { exact: true })).toHaveCount(0);

        held.resolve();
        await expect(page.getByText(answer, { exact: true })).toBeVisible();
      },
    );
  } finally {
    held.resolve();
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  }
});
