// SPDX-License-Identifier: Apache-2.0

/**
 * A local OpenAI-compatible model for the chat specs: a stub server streaming one reply, wired
 * as an org credential + model. Nothing reaches a real provider.
 */

import { createServer } from "node:http";
import { expect, type Page } from "@playwright/test";
import type { ApiClient } from "./api-client.ts";
import { seedGateway } from "./models.ts";
import { completionStream, type CompletionAnswer } from "./completion-stream.ts";

interface ChatCompletionBody {
  model: string;
  messages: Array<{
    role: string;
    content: unknown;
    tool_calls?: Array<{ function: { name: string } }>;
  }>;
  tools?: Array<{ function: { name: string } }>;
}

export interface LocalChatModel {
  /** The model's id, as the picker lists it. */
  modelId: string;
  /** The org model preset's id (`PATCH /api/models/{id}`). */
  presetId: string;
}

/** Runs `run` with the stub model registered; the stub is closed afterwards. */
export async function withLocalChatModel<T>(
  apiClient: Pick<ApiClient, "post">,
  options: {
    modelId: string;
    input: Array<"text" | "image">;
    /** The assistant's reply to a request; receives the parsed Chat Completions body. */
    reply: (body: ChatCompletionBody) => CompletionAnswer | Response;
  },
  run: (model: LocalChatModel) => Promise<T>,
): Promise<T> {
  const { modelId, input, reply } = options;
  const key = "local-e2e-fixture";
  const provider = createServer(async (req, res) => {
    if (req.url !== "/v1/chat/completions" || req.headers.authorization !== `Bearer ${key}`) {
      res.writeHead(404).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const answer = reply(JSON.parse(Buffer.concat(chunks).toString()) as ChatCompletionBody);
    if (answer instanceof Response) {
      res.writeHead(answer.status, Object.fromEntries(answer.headers));
      for await (const chunk of answer.body ?? []) res.write(chunk);
      res.end();
      return;
    }
    res
      .writeHead(200, { "content-type": "text/event-stream" })
      .end(completionStream("e2e-chat", modelId, answer));
  });
  await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
  try {
    const address = provider.address();
    if (!address || typeof address === "string") throw new Error("Expected local provider port");
    // A gateway's endpoint belongs to its configuration; the key joins it.
    const { configId } = await seedGateway(apiClient, {
      baseUrl: `http://127.0.0.1:${address.port}/v1`,
      apiKey: key,
    });
    const model = await apiClient.post("/models", {
      modelId,
      config_id: configId,
      input,
      cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
    });
    expect(model.status()).toBe(201);
    return await run({ modelId, presetId: (await model.json()).id });
  } finally {
    await new Promise<void>((resolve, reject) =>
      provider.close((err) => (err ? reject(err) : resolve())),
    );
  }
}

/** Selects the model from the composer's tools panel (desktop width), which names it after. */
export async function pickModel(page: Page, modelId: string): Promise<void> {
  const trigger = page.getByTestId("composer-settings-trigger");
  const panel = page.getByTestId("composer-panel");
  await trigger.click();
  await panel.getByTestId("composer-panel-model").click();
  await panel.getByRole("option", { name: new RegExp(modelId) }).click();
  // A pick closes the panel.
  await expect(panel).toBeHidden();
  await trigger.click();
  await expect(panel.getByTestId("composer-panel-model")).toContainText(modelId);
  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();
}

/** The name under which the scripted model is offered `tool` (`{ns}__{tool}`), if it is. */
export const offeredTool = ({ tools = [] }: ChatCompletionBody, tool: string) =>
  tools.map((offered) => offered.function.name).find((name) => name.endsWith(`__${tool}`));

/** The scripted model's one call of `tool`; `undefined` once it was made. */
export function toolStep(
  body: ChatCompletionBody,
  tool: string,
  args: Record<string, unknown> = {},
): CompletionAnswer | undefined {
  const name = offeredTool(body, tool);
  if (!name) return `Missing tool ${tool}`;
  const called = body.messages.some(({ tool_calls }) =>
    tool_calls?.some((call) => call.function.name === name),
  );
  return called ? undefined : { name, arguments: args };
}
