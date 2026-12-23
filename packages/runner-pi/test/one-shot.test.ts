// SPDX-License-Identifier: Apache-2.0

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { completeText } from "../src/one-shot.ts";
import { getPiModel } from "../src/pi-model.ts";
import { stubGatewayModel } from "./helpers.ts";

const chunk = (body: Record<string, unknown>) =>
  `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 0, model: "gateway-model", ...body })}\n\n`;

interface Captured {
  headers: Headers;
  body: Record<string, unknown>;
}

let server: ReturnType<typeof Bun.serve>;
let captured: Captured[] = [];
let respond: () => Response;

beforeAll(() => {
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      captured.push({
        headers: request.headers,
        body: (await request.json()) as Record<string, unknown>,
      });
      return respond();
    },
  });
});
afterAll(() => server.stop(true));

const model = () => stubGatewayModel("openai-completions")(server.url.origin);

function answer(text: string): Response {
  return new Response(
    chunk({
      choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
    }) +
      chunk({
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 120, completion_tokens: 6, total_tokens: 126 },
      }) +
      "data: [DONE]\n\n",
    { headers: { "Content-Type": "text/event-stream" } },
  );
}

describe("completeText", () => {
  it("sends one system prompt and one user message, and returns the text and the usage", async () => {
    captured = [];
    respond = () => answer("  Planifier la semaine  ");
    const result = await completeText({
      model: model(),
      systemPrompt: "Name it.",
      prompt: "Bonjour",
      apiKey: "proxy",
      headers: { authorization: "Bearer minted" },
      maxTokens: 40,
    });

    expect(result.text).toBe("Planifier la semaine");
    expect(result.usage).toMatchObject({ input: 120, output: 6 });
    expect(captured).toHaveLength(1);
    const [request] = captured;
    expect(request!.headers.get("authorization")).toBe("Bearer minted");
    expect(request!.body.messages).toEqual([
      { role: "system", content: "Name it." },
      { role: "user", content: "Bonjour" },
    ]);
    expect(request!.body.tools).toBeUndefined();
  });

  it("sends the request on the transport it is given", async () => {
    captured = [];
    const seen: string[] = [];
    const result = await completeText({
      model: model(),
      systemPrompt: "Name it.",
      prompt: "Bonjour",
      apiKey: "proxy",
      headers: { authorization: "Bearer minted" },
      maxTokens: 40,
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const request =
          input instanceof Request ? new Request(input, init) : new Request(String(input), init);
        seen.push(request.headers.get("authorization") ?? "");
        return answer("Planifier");
      }) as typeof fetch,
    });
    expect(result.text).toBe("Planifier");
    expect(seen).toEqual(["Bearer minted"]);
    expect(captured).toEqual([]);
  });

  it("returns only the answer of a model that reasons first, and forwards the cap", async () => {
    captured = [];
    respond = () =>
      new Response(
        chunk({
          choices: [
            {
              index: 0,
              delta: { role: "assistant", reasoning_content: "The user greets; name it." },
              finish_reason: null,
            },
          ],
        }) +
          chunk({
            choices: [{ index: 0, delta: { content: "Salutation" }, finish_reason: null }],
          }) +
          chunk({
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: { prompt_tokens: 90, completion_tokens: 40, total_tokens: 130 },
          }) +
          "data: [DONE]\n\n",
        { headers: { "Content-Type": "text/event-stream" } },
      );
    const result = await completeText({
      model: model(),
      systemPrompt: "Name it.",
      prompt: "Salut",
      apiKey: "proxy",
      maxTokens: 1_000,
    });

    expect(result.text).toBe("Salutation");
    expect(result.usage).toMatchObject({ input: 90, output: 40 });
    const sent = captured[0]!.body;
    expect(sent.max_tokens ?? sent.max_completion_tokens).toBe(1_000);
  });

  // Gemini counts its thinking against the cap, and refuses a budget of 0 from a model that cannot
  // stop reasoning.
  it.each([
    ["gemini-2.5-pro", { thinkingBudget: 128 }],
    ["gemini-pro-latest", { thinkingLevel: "LOW" }],
    ["gemini-robotics-er-2-preview", { thinkingLevel: "MINIMAL" }],
    ["gemini-2.5-flash", { thinkingBudget: 0 }],
    ["gemini-4-neon", { thinkingLevel: "LOW" }],
    ["gemma-4-31b-it", { thinkingLevel: "MINIMAL" }],
  ])("asks %s for as little reasoning as it takes", async (id, thinkingConfig) => {
    let body: Record<string, unknown> | undefined;
    const upstream = async (_url: string | URL | Request, init?: RequestInit) => {
      body = JSON.parse(init!.body as string) as Record<string, unknown>;
      return Response.json({ error: { message: "captured" } }, { status: 400 });
    };
    await expect(
      completeText({
        model: getPiModel("google", id, "google-generative-ai")!,
        systemPrompt: "Name it.",
        prompt: "Bonjour",
        apiKey: "proxy",
        maxTokens: 1_000,
        fetch: Object.assign(upstream, { preconnect() {} }),
      }),
    ).rejects.toThrow("captured");
    expect(body!.generationConfig).toEqual({ maxOutputTokens: 1_000, thinkingConfig });
  });

  it("throws on a provider error rather than answering empty", async () => {
    respond = () => new Response(JSON.stringify({ error: { message: "quota" } }), { status: 429 });
    await expect(
      completeText({ model: model(), systemPrompt: "s", prompt: "p", apiKey: "k", maxTokens: 10 }),
    ).rejects.toThrow();
  });
});
