// SPDX-License-Identifier: Apache-2.0

/**
 * Tests for `parseServedModels` — the pure half of model listing — plus the
 * one `listServedModels` verdict reachable without a network: a base URL the
 * egress guard refuses. The rest of the network half is covered where it is
 * used, by the `POST /api/model-provider-credentials/discover` route tests.
 */

import { describe, it, expect } from "bun:test";
import {
  listServedModels,
  parseServedModels,
  type ListServedModelsResult,
  type ParsedServedModels,
} from "../../src/services/model-providers/model-listing.ts";

/** A page on the layout every format but Google's shares. */
const parse = (body: unknown) => parseServedModels("openai-completions", body);

/** Ids only — the shape assertions below are about the container, not the hints. */
function ids(parsed: ParsedServedModels | null): string[] | null {
  return parsed?.models.map((m) => m.id) ?? null;
}

describe("parseServedModels", () => {
  it("reads ids from { data: [{ id }] } in response order", () => {
    expect(
      ids(parse({ data: [{ id: "gpt-5" }, { id: "gpt-4o", display_name: "GPT-4o" }] })),
    ).toEqual(["gpt-5", "gpt-4o"]);
  });

  it("ignores a body that lists under any other key", () => {
    expect(parse({ models: [{ name: "m" }] })).toBeNull();
  });

  it("dedupes, keeping the first occurrence and its hints", () => {
    expect(
      parse({
        data: [{ id: "a", max_model_len: 4096 }, { id: "b" }, { id: "a", max_model_len: 8192 }],
      })?.models,
    ).toEqual([
      { id: "a", hints: { contextWindow: 4096 } },
      { id: "b", hints: {} },
    ]);
  });

  it("caps a runaway listing at 1000 models and says it cut one", () => {
    const data = Array.from({ length: 1500 }, (_, i) => ({ id: `m-${i}` }));
    const parsed = parse({ data });
    expect(parsed?.models).toHaveLength(1000);
    expect(parsed?.models[999]?.id).toBe("m-999");
    expect(parsed?.capped).toBe(true);
  });

  it("a listing of exactly 1000 fills the cap without being cut", () => {
    const data = Array.from({ length: 1000 }, (_, i) => ({ id: `m-${i}` }));
    const parsed = parse({ data });
    expect(parsed?.models).toHaveLength(1000);
    expect(parsed?.capped).toBe(false);
  });

  it("entries past the cap that are all duplicates do not count as a cut", () => {
    const data = [
      ...Array.from({ length: 1000 }, (_, i) => ({ id: `m-${i}` })),
      { id: "m-0" },
      { id: "m-1" },
    ];
    const parsed = parse({ data });
    expect(parsed?.models).toHaveLength(1000);
    expect(parsed?.capped).toBe(false);
  });

  it("accepts an empty listing as an empty list, not an unreadable one", () => {
    expect(parse({ data: [] })?.models).toEqual([]);
  });

  it("returns null for a body that is not an object", () => {
    for (const body of [null, undefined, "models", 42, [{ id: "a" }]]) {
      expect(parse(body)).toBeNull();
    }
  });

  it("returns null when the array is missing or not an array", () => {
    expect(parse({})).toBeNull();
    expect(parse({ data: { id: "a" } })).toBeNull();
  });

  it("skips entries with no usable id and keeps the readable ones", () => {
    expect(
      ids(
        parse({
          data: [{ id: "a" }, { id: 7 }, "b", null, { display_name: "no id" }, { id: "c" }],
        }),
      ),
    ).toEqual(["a", "c"]);
  });

  it("skips an empty id", () => {
    expect(parse({ data: [{ id: "" }] })?.models).toEqual([]);
    expect(parse({ data: [{}] })?.models).toEqual([]);
  });
});

describe("parseServedModels hints", () => {
  /** One entry through the parser — the sniffing is what is under test. */
  function hintsOf(entry: Record<string, unknown>): unknown {
    return parse({ data: [entry] })?.models[0]?.hints;
  }

  it("plain OpenAI: an entry that publishes nothing carries no hint", () => {
    expect(
      hintsOf({ id: "gpt-4o", object: "model", created: 1715367049, owned_by: "system" }),
    ).toEqual({});
  });

  it("vLLM: reads max_model_len", () => {
    expect(
      hintsOf({ id: "meta-llama/Llama-3.1-8B-Instruct", object: "model", max_model_len: 131072 }),
    ).toEqual({ contextWindow: 131072 });
  });

  it("Mistral: reads capabilities.vision and capabilities.reasoning", () => {
    expect(
      hintsOf({
        id: "mistral-medium-latest",
        max_context_length: 131072,
        capabilities: { completion_chat: true, vision: true, function_calling: true },
      }),
    ).toEqual({ contextWindow: 131072, input: ["text", "image"] });

    expect(
      hintsOf({ id: "magistral-small", capabilities: { vision: false, reasoning: true } }),
    ).toEqual({ input: ["text"], reasoning: true });
  });

  it("OpenRouter: reads context_length, top_provider and architecture/supported_parameters", () => {
    expect(
      hintsOf({
        id: "openai/gpt-5",
        context_length: 400000,
        architecture: { input_modalities: ["text", "image", "file"], output_modalities: ["text"] },
        top_provider: { context_length: 400000, max_completion_tokens: 128000 },
        supported_parameters: ["max_tokens", "reasoning", "tools"],
      }),
    ).toEqual({
      contextWindow: 400000,
      maxTokens: 128000,
      input: ["text", "image"],
      reasoning: true,
    });
  });

  it("LM Studio: reads max_context_length", () => {
    expect(
      hintsOf({ id: "qwen3-8b", object: "model", type: "llm", max_context_length: 40960 }),
    ).toEqual({ contextWindow: 40960 });
  });

  it("takes the first positive context window and ignores a non-positive one", () => {
    expect(hintsOf({ id: "m", max_model_len: 8192, context_length: 4096 })).toEqual({
      contextWindow: 8192,
    });
    expect(hintsOf({ id: "m", max_model_len: 0, context_length: 4096 })).toEqual({
      contextWindow: 4096,
    });
  });

  it("reads max_output_tokens when there is no top_provider", () => {
    expect(hintsOf({ id: "m", max_output_tokens: 8192 })).toEqual({ maxTokens: 8192 });
  });

  it("leaves a key absent when the value has the wrong type", () => {
    expect(
      hintsOf({
        id: "m",
        max_model_len: "131072",
        context_length: 4096.5,
        max_output_tokens: null,
        top_provider: "openai",
        architecture: { input_modalities: "text" },
        capabilities: { vision: "yes", reasoning: 1 },
        supported_parameters: "reasoning",
      }),
    ).toEqual({});
  });

  it("ignores modalities it does not model, and falls back to nothing when none match", () => {
    expect(hintsOf({ id: "m", architecture: { input_modalities: ["text", "audio"] } })).toEqual({
      input: ["text"],
    });
    expect(hintsOf({ id: "m", architecture: { input_modalities: ["audio"] } })).toEqual({});
  });
});

describe("parseServedModels on Google's listing", () => {
  const google = (body: unknown) => parseServedModels("google-generative-ai", body);
  const FLASH = {
    name: "models/gemini-4-hydrogen",
    displayName: "Gemini 4 Hydrogen",
    inputTokenLimit: 1048576,
    outputTokenLimit: 65536,
    supportedGenerationMethods: ["generateContent", "countTokens"],
    thinking: true,
  };

  it("reads the id out of the resource name, and what the entry says of the model", () => {
    expect(google({ models: [FLASH] })).toEqual({
      models: [
        {
          id: "gemini-4-hydrogen",
          hints: { contextWindow: 1048576, maxTokens: 65536, reasoning: true },
        },
      ],
      capped: false,
      next: { more: false, query: null },
    });
  });

  it("leaves out what generateContent does not serve, and unusable names", () => {
    const methods = ["generateContent"];
    expect(
      ids(
        google({
          models: [
            { name: "models/gemini-embedding-2", supportedGenerationMethods: ["embedContent"] },
            { name: "models/gemini-live", supportedGenerationMethods: ["bidiGenerateContent"] },
            { name: "models/undeclared" },
            { name: "models/", supportedGenerationMethods: methods },
            { name: 7, supportedGenerationMethods: methods },
            FLASH,
          ],
        }),
      ),
    ).toEqual(["gemini-4-hydrogen"]);
  });

  it("asks for the next page with the token, and stops on an empty one", () => {
    expect(google({ models: [], nextPageToken: "t/2=" })?.next).toEqual({
      more: true,
      query: { name: "pageToken", value: "t/2=" },
    });
    expect(google({ models: [], nextPageToken: "" })?.next).toEqual({ more: false, query: null });
  });

  it("is no other format's: each one reads its own container alone", () => {
    expect(google({ data: [{ id: "gpt-5" }] })).toBeNull();
    expect(parse({ models: [FLASH] })).toBeNull();
  });
});

describe("listServedModels", () => {
  it("keeps the BLOCKED_URL verdict distinct from an unreachable provider", async () => {
    // The egress guard refuses the link-local metadata address before any
    // socket is opened; the operator lifts such a refusal with
    // EGRESS_ALLOW_INTERNAL_HOSTS, so the caller must be able to tell it from
    // "the provider did not answer". (Loopback would not do: the test preload
    // puts 127.0.0.1 on that very allowlist.)
    const result = await listServedModels({
      apiShape: "openai-responses",
      baseUrl: "http://169.254.169.254/v1",
      apiKey: "k",
      providerId: "openai",
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe("BLOCKED_URL");
  });

  /** Serves the given pages in order on loopback — which the test preload allowlists. */
  async function listFrom(pages: unknown[]): Promise<ListServedModelsResult> {
    let served = 0;
    const server = Bun.serve({ port: 0, fetch: () => Response.json(pages[served++]) });
    try {
      return await listServedModels({
        apiShape: "openai-responses",
        baseUrl: `http://127.0.0.1:${server.port}/v1`,
        apiKey: "k",
        providerId: "openai",
      });
    } finally {
      await server.stop(true);
    }
  }

  it("reports a single page cut by the model cap as truncated", async () => {
    const result = await listFrom([
      { data: Array.from({ length: 1500 }, (_, i) => ({ id: `m-${i}` })) },
    ]);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.models).toHaveLength(1000);
    expect(result.truncated).toBe(true);
  });

  it("a full page whose successor only repeats known ids is not truncated", async () => {
    const result = await listFrom([
      {
        data: Array.from({ length: 1000 }, (_, i) => ({ id: `m-${i}` })),
        has_more: true,
        last_id: "m-999",
      },
      { data: [{ id: "m-0" }] },
    ]);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.models).toHaveLength(1000);
    expect(result.truncated).toBe(false);
  });
});
