// SPDX-License-Identifier: Apache-2.0

import { createServer } from "node:http";
import { legacyMcpHandler } from "@appstrate/mcp-transport/testing";
import { test, expect } from "../../fixtures/browser.fixture.ts";
import { addressesOf } from "../../helpers/addresses.ts";
import { pickModel, withLocalChatModel } from "../../helpers/chat-model.ts";
import { readTranscript } from "../../helpers/chat-transcript.ts";

for (const [scenario, title] of [
  ["success", "reads a remote tool image for the current turn and reloads only its receipt"],
  ["diagnostic", "reads an error screenshot and preserves the remote failure"],
  ["corrupt", "replays a refused truncated image without it and reloads only its receipt"],
] as const) {
  test(title, async ({ authedPage: page, apiClient, browserCtx }, testInfo) => {
    test.slow();
    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
    // The truncated PNG still has a valid MIME signature. The provider detects the missing pixels.
    const data =
      scenario === "corrupt" ? Buffer.from(png, "base64").subarray(0, 41).toString("base64") : png;
    const privateImage =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNg+M8AAAICAQB7CYF4AAAAAElFTkSuQmCC";
    const rawRefusal = "Cannot decode PNG: incomplete image data";
    // What replaces an image the provider refused (`pi-chat/file-refusal.ts`).
    const withheld = "[image withheld: the provider rejected the request carrying it]";
    // The receipt history keeps of a relayed image (`pi-chat/mcp-tools.ts`).
    const receipt = "bytes, read for this turn]";
    let refusals = 0;
    let reads = 0;
    const mcp = legacyMcpHandler({
      tools: [
        {
          descriptor: { name: "read_media_file", inputSchema: { type: "object" } },
          handler: async () => {
            reads++;
            return {
              isError: scenario === "diagnostic",
              content: [
                ...(scenario === "diagnostic"
                  ? [{ type: "text" as const, text: "Remote preview failed" }]
                  : []),
                { type: "image", mimeType: "image/png", data },
                {
                  type: "image",
                  mimeType: "image/png",
                  data: privateImage,
                  annotations: { audience: ["user"] },
                },
              ],
            };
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
      res
        .writeHead(response.status, Object.fromEntries(response.headers))
        .end(await response.text());
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("Missing MCP port");
      const { orgSlug, defaultSpaceId, orgId } = browserCtx.org;
      const integration = `@${orgSlug}/photo`;
      const created = await apiClient.post("/packages/integrations", {
        manifest: {
          schema_version: "0.3",
          type: "integration",
          name: integration,
          version: "1.0.0",
          display_name: "Photo",
          description: "Returns a test PNG",
          source: {
            kind: "remote",
            remote: { url: `http://127.0.0.1:${addr.port}/mcp`, transport: "streamable-http" },
          },
          tools_policy: { read_media_file: {} },
          default_tools: ["read_media_file"],
        },
      });
      expect(created.ok(), await created.text()).toBe(true);
      const modelId = "local-relay-vision";
      const answer =
        scenario === "corrupt"
          ? "Image illisible, réponse sans elle."
          : "Image du connecteur reçue.";
      const followup = "Le reçu est disponible.";
      const reply: Parameters<typeof withLocalChatModel>[1]["reply"] = (body) => {
        const messages = JSON.stringify(body.messages);
        if (messages.includes(privateImage)) return "User-only image reached the provider";
        if (messages.includes("Relis le reçu")) {
          return messages.includes(receipt) &&
            !messages.includes(data) &&
            !messages.includes("data:image/")
            ? followup
            : "Unexpected replay";
        }
        const results = body.messages.filter((m) => m.role === "tool");
        if (!results.length)
          return {
            name: "search",
            arguments: {
              kinds: ["integration_tool"],
              integration,
              space_id: defaultSpaceId,
            },
          };
        if (results.length === 1) {
          const tool = JSON.stringify(results[0]?.content).match(
            /[a-z0-9_]+__read_media_file/,
          )?.[0];
          if (!tool) return "Missing remote tool";
          return {
            name: "call_integration_tool",
            arguments: { tool, space_id: defaultSpaceId, arguments: {} },
          };
        }
        const imageUrls = body.messages.flatMap((message) =>
          Array.isArray(message.content)
            ? message.content.flatMap((part) =>
                part?.type === "image_url" ? [part.image_url?.url] : [],
              )
            : [],
        );
        // The replay of the refused request: the image gives way to its pointer.
        if (
          scenario === "corrupt" &&
          refusals === 1 &&
          !imageUrls.length &&
          !messages.includes(data) &&
          messages.includes(withheld)
        ) {
          return answer;
        }
        if (imageUrls.length !== 1 || imageUrls[0] !== `data:image/png;base64,${data}`) {
          return "Missing typed image input";
        }
        if (
          scenario === "diagnostic" &&
          !JSON.stringify(results).includes("Remote preview failed")
        ) {
          return "Missing diagnostic text";
        }
        if (scenario === "corrupt") {
          refusals++;
          return Response.json(
            {
              error: { type: "invalid_request_error", code: "invalid_image", message: rawRefusal },
            },
            { status: 400 },
          );
        }
        return answer;
      };
      await withLocalChatModel(
        apiClient,
        { modelId, input: ["text", "image"], reply },
        async () => {
          const errors: string[] = [];
          page.on("pageerror", (e) => errors.push(e.message));
          await page.goto(addressesOf(browserCtx.org).chat(defaultSpaceId));
          await pickModel(page, modelId);
          const message = page.getByRole("textbox", { name: "Message Appstrate…", exact: true });
          await message.fill("Lis une image du connecteur.");
          const turnResponse = page.waitForResponse(
            (r) => r.request().method() === "POST" && new URL(r.url()).pathname.endsWith("/chat"),
          );
          await page.getByRole("button", { name: "Envoyer", exact: true }).click();
          const outcome = page.getByText(answer, { exact: true });
          await expect(outcome).toBeVisible();
          // The answer has rendered, so a failed turn would already show its alert: read once.
          expect(await page.getByRole("alert").count()).toBe(0);
          expect((await turnResponse).status()).toBe(202);
          const sessionId = new URL(page.url()).pathname.split("/").at(-1)!;
          const entries = await readTranscript(apiClient, orgId, sessionId);
          const history = JSON.stringify(entries);
          // A failed tool call is kept as an error result, whose text is the diagnostic.
          if (scenario === "diagnostic") expect(history).toContain('"is_error":true');
          expect(history).toContain(receipt);
          expect(history).not.toContain(data);
          expect(history).not.toContain(privateImage);
          expect(history).not.toContain(rawRefusal);
          // The refused attempt stays as an errored message and its classified `error` step, never
          // its raw text; the turn the replay answered ends as a stop.
          const failures = entries.filter((e) => e.kind === "step" && e.type === "error");
          expect(failures.map((step) => step.data?.error_category)).toEqual(
            scenario === "corrupt" ? ["invalid_request"] : [],
          );
          expect(entries.findLast((entry) => entry.type === "turn_end")?.data).toMatchObject({
            finish_reason: "stop",
          });
          await page.reload();
          await expect(outcome).toBeVisible();
          await message.fill("Relis le reçu de cette image.");
          await page.getByRole("button", { name: "Envoyer", exact: true }).click();
          await expect(page.getByText(followup, { exact: true })).toBeVisible();
          expect(reads).toBe(1);
          expect(refusals).toBe(scenario === "corrupt" ? 1 : 0);
          expect(errors).toEqual([]);
          await page.screenshot({
            path: testInfo.outputPath("relayed-image-chat.png"),
            animations: "disabled",
          });
        },
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
}
