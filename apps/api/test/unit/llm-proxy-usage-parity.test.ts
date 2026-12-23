// SPDX-License-Identifier: Apache-2.0

/**
 * Token-bucket PARITY between the two normalisations of the same upstream reply.
 *
 * The identical provider response is parsed twice in this product:
 *
 *   - by the platform proxy adapter (`llm-proxy/openai.ts`), for remote runs and
 *     chat's proxy-routed turns — the result is priced by Pi's `calculateCost`
 *     (`services/token-cost.ts`) and written to `llm_usage`;
 *   - by `@earendil-works/pi-ai` (`dist/api/openai-completions.js`,
 *     `parseChunkUsage`), for every platform-side Pi run — the result is priced
 *     by the SAME `calculateCost` and reaches `llm_usage` through the
 *     `appstrate.metric` side channel.
 *
 * The four buckets are billed at four different rates, so any disagreement means
 * the same consumption costs a different amount depending on WHERE the run
 * executed. This file pins the two together: `piAiReference` is a literal
 * transcription of the library's formula, `libraryFormulaUnchanged` fails if the
 * installed library stops matching that transcription, and every case is
 * asserted against both. The Gemini wire is held to the library itself: one
 * stream, read by Pi's own client and by the proxy's tap.
 */

import { describe, it, expect } from "bun:test";
import { openaiCompletionsAdapter } from "../../src/services/llm-proxy/openai.ts";
import { openaiResponsesAdapter } from "../../src/services/llm-proxy/openai-responses.ts";
import { googleGenerativeAiAdapter } from "../../src/services/llm-proxy/google.ts";
import { computeCostUsd, tapSseUsage } from "../../src/services/llm-proxy/metering.ts";
import { nativeModel, usageOf } from "../../../../packages/runner-pi/test/pi-payload.ts";

/** The four disjoint buckets, in the platform's own vocabulary. */
interface Buckets {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/**
 * pi-ai's `parseChunkUsage`, transcribed from
 * `node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js`:
 *
 *   const promptTokens = rawUsage.prompt_tokens || 0;
 *   const cacheReadTokens = rawUsage.prompt_tokens_details?.cached_tokens
 *     ?? rawUsage.prompt_cache_hit_tokens ?? rawUsage.cached_tokens ?? 0;
 *   const cacheWriteTokens = rawUsage.prompt_tokens_details?.cache_write_tokens || 0;
 *   const input = Math.max(0, promptTokens - cacheReadTokens - cacheWriteTokens);
 *   const outputTokens = rawUsage.completion_tokens || 0;
 */
function piAiReference(raw: Record<string, unknown>): Buckets {
  const details = (raw["prompt_tokens_details"] ?? undefined) as
    Record<string, number | undefined> | undefined;
  const promptTokens = (raw["prompt_tokens"] as number | undefined) || 0;
  const cacheReadTokens =
    details?.cached_tokens ??
    (raw["prompt_cache_hit_tokens"] as number | undefined) ??
    (raw["cached_tokens"] as number | undefined) ??
    0;
  const cacheWriteTokens = details?.cache_write_tokens || 0;
  const input = Math.max(0, promptTokens - cacheReadTokens - cacheWriteTokens);
  return {
    input,
    output: (raw["completion_tokens"] as number | undefined) || 0,
    cacheRead: cacheReadTokens,
    cacheWrite: cacheWriteTokens,
  };
}

/** Platform adapter output, projected onto the same four buckets. */
function platformBuckets(raw: Record<string, unknown>): Buckets {
  const usage = openaiCompletionsAdapter.parseJsonUsage({ usage: raw });
  if (!usage) throw new Error("adapter returned no usage for a usage-bearing payload");
  return {
    input: usage.inputTokens,
    output: usage.outputTokens,
    cacheRead: usage.cacheReadTokens ?? 0,
    cacheWrite: usage.cacheWriteTokens ?? 0,
  };
}

const cases: { name: string; usage: Record<string, unknown> }[] = [
  {
    name: "plain OpenAI (no cache fields)",
    usage: { prompt_tokens: 1200, completion_tokens: 300 },
  },
  {
    name: "OpenAI prompt caching (nested cached_tokens ⊂ prompt_tokens)",
    usage: {
      prompt_tokens: 1200,
      completion_tokens: 300,
      prompt_tokens_details: { cached_tokens: 1024 },
    },
  },
  {
    name: "DeepSeek (top-level prompt_cache_hit_tokens)",
    usage: {
      prompt_tokens: 1_000_000,
      completion_tokens: 1_000_000,
      prompt_cache_hit_tokens: 800_000,
      prompt_cache_miss_tokens: 200_000,
    },
  },
  {
    name: "provider reporting cache writes (OpenRouter dialect)",
    usage: {
      prompt_tokens: 10_000,
      completion_tokens: 500,
      prompt_tokens_details: { cached_tokens: 6_000, cache_write_tokens: 4_000 },
    },
  },
  {
    name: "both cache dialects present at once",
    usage: {
      prompt_tokens: 900,
      completion_tokens: 100,
      prompt_cache_hit_tokens: 400,
      prompt_tokens_details: { cached_tokens: 250, cache_write_tokens: 50 },
    },
  },
  {
    name: "Kimi (top-level usage.cached_tokens)",
    usage: {
      prompt_tokens: 4_000,
      completion_tokens: 200,
      cached_tokens: 3_000,
    },
  },
  {
    name: "Kimi dialect loses to the nested field when both are present",
    usage: {
      prompt_tokens: 4_000,
      completion_tokens: 200,
      cached_tokens: 3_000,
      prompt_tokens_details: { cached_tokens: 1_000 },
    },
  },
  {
    name: "cache write with no reported cache hits",
    usage: {
      prompt_tokens: 5_000,
      completion_tokens: 10,
      prompt_tokens_details: { cache_write_tokens: 2_000 },
    },
  },
];

describe("openai-compatible usage parity: platform proxy vs pi-ai (runner)", () => {
  for (const { name, usage } of cases) {
    it(`agrees on all four buckets — ${name}`, () => {
      expect(platformBuckets(usage)).toEqual(piAiReference(usage));
    });
  }

  it("never double-counts cache reads inside input", () => {
    for (const { usage } of cases) {
      const b = platformBuckets(usage);
      const prompt = (usage["prompt_tokens"] as number | undefined) ?? 0;
      // The three prompt-side buckets partition `prompt_tokens` exactly (no
      // token counted twice, none dropped) for every dialect.
      expect(b.input + b.cacheRead + b.cacheWrite).toBe(prompt);
    }
  });

  it("prices cache writes at the cache-write rate, not the cache-read rate", () => {
    // The money statement of the divergence. GPT-4.1-class rates: input $2/M,
    // cacheRead $0.5/M (0.25×), cacheWrite $2.5/M (1.25×). 4M written tokens.
    const usage = {
      prompt_tokens: 10_000_000,
      completion_tokens: 0,
      prompt_tokens_details: { cached_tokens: 6_000_000, cache_write_tokens: 4_000_000 },
    };
    const cost = { input: 2, output: 8, cacheRead: 0.5, cacheWrite: 2.5 };
    const parsed = openaiCompletionsAdapter.parseJsonUsage({ usage })!;

    // cacheRead = 6M; cacheWrite = 4M; input = 10M − 6M − 4M = 0.
    // 6M×0.5 + 4M×2.5 = 3 + 10 = 13.
    expect(computeCostUsd(parsed, cost)).toBeCloseTo(13, 9);

    // Pre-0.84 parity logic subtracted writes from `cached_tokens`, yielding
    // cacheRead = 2M and input = 4M. That no longer matches Pi's buckets.
    // 4M×2 + 2M×0.5 + 4M×2.5 = 8 + 1 + 10 = 19.
    const pre084 = computeCostUsd(
      {
        inputTokens: 4_000_000,
        outputTokens: 0,
        cacheReadTokens: 2_000_000,
        cacheWriteTokens: 4_000_000,
      },
      cost,
    );
    expect(pre084).toBeCloseTo(19, 9);
    expect(computeCostUsd(parsed, cost)).not.toBe(pre084);
  });

  it("library formula unchanged — the transcription above still matches node_modules", async () => {
    // Anchors `piAiReference` to the installed library: a pi-ai upgrade that
    // rewrites the normalisation fails HERE (re-read the source, re-transcribe,
    // re-check the adapter) instead of silently reopening the divergence.
    const source = await Bun.file(
      new URL(
        "../../../../node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js",
        import.meta.url,
      ),
    ).text();
    const normalizedSource = source.replace(/\s+/g, " ");

    expect(normalizedSource).toContain(
      "rawUsage.prompt_tokens_details?.cached_tokens ?? rawUsage.prompt_cache_hit_tokens" +
        " ?? rawUsage.cached_tokens ?? 0",
    );
    expect(normalizedSource).toContain("rawUsage.prompt_tokens_details?.cache_write_tokens || 0");
    expect(normalizedSource).toContain(
      "Math.max(0, promptTokens - cacheReadTokens - cacheWriteTokens)",
    );
  });
});

/**
 * pi-ai's Responses-API normalisation, transcribed from `finalizeResponse` in
 * `node_modules/@earendil-works/pi-ai/dist/api/openai-responses-shared.js`,
 * which the `openai-responses` runner path uses:
 *
 *   const cachedTokens = inputDetails?.cached_tokens || 0;
 *   const cacheWriteTokens = inputDetails?.cache_write_tokens || 0;
 *   input: Math.max(0, (response.usage.input_tokens || 0) - cachedTokens - cacheWriteTokens),
 *   output: response.usage.output_tokens || 0,
 */
function piAiResponsesReference(raw: Record<string, unknown>): Buckets {
  const details = raw["input_tokens_details"] as Record<string, number | undefined> | undefined;
  const cachedTokens = details?.cached_tokens || 0;
  const cacheWriteTokens = details?.cache_write_tokens || 0;
  return {
    input: Math.max(
      0,
      ((raw["input_tokens"] as number | undefined) || 0) - cachedTokens - cacheWriteTokens,
    ),
    output: (raw["output_tokens"] as number | undefined) || 0,
    cacheRead: cachedTokens,
    cacheWrite: cacheWriteTokens,
  };
}

function platformResponsesBuckets(raw: Record<string, unknown>): Buckets {
  const usage = openaiResponsesAdapter.parseJsonUsage({ usage: raw });
  if (!usage) throw new Error("adapter returned no usage for a usage-bearing payload");
  return {
    input: usage.inputTokens,
    output: usage.outputTokens,
    cacheRead: usage.cacheReadTokens ?? 0,
    cacheWrite: usage.cacheWriteTokens ?? 0,
  };
}

const responsesCases: { name: string; usage: Record<string, unknown> }[] = [
  { name: "no cache details", usage: { input_tokens: 1_200, output_tokens: 300 } },
  {
    name: "cached input + reasoning output",
    usage: {
      input_tokens: 1_500,
      input_tokens_details: { cached_tokens: 1_024 },
      output_tokens: 320,
      output_tokens_details: { reasoning_tokens: 128 },
      total_tokens: 1_820,
    },
  },
  {
    name: "cache reads and writes",
    usage: {
      input_tokens: 10_000,
      input_tokens_details: { cached_tokens: 6_000, cache_write_tokens: 3_000 },
      output_tokens: 50,
    },
  },
  {
    name: "reported zero cached tokens",
    usage: { input_tokens: 42, input_tokens_details: { cached_tokens: 0 }, output_tokens: 7 },
  },
];

describe("openai-responses usage parity: platform proxy vs pi-ai (runner)", () => {
  for (const { name, usage } of responsesCases) {
    it(`agrees on all four buckets — ${name}`, () => {
      expect(platformResponsesBuckets(usage)).toEqual(piAiResponsesReference(usage));
    });
  }

  it("library formula unchanged — the transcription above still matches node_modules", async () => {
    const source = await Bun.file(
      new URL(
        "../../../../node_modules/@earendil-works/pi-ai/dist/api/openai-responses-shared.js",
        import.meta.url,
      ),
    ).text();
    const normalizedSource = source.replace(/\s+/g, " ");

    expect(normalizedSource).toContain("const cachedTokens = inputDetails?.cached_tokens || 0;");
    expect(normalizedSource).toContain(
      "const cacheWriteTokens = inputDetails?.cache_write_tokens || 0;",
    );
    expect(normalizedSource).toContain(
      "input: Math.max(0, (response.usage.input_tokens || 0) - cachedTokens - cacheWriteTokens)",
    );
    expect(normalizedSource).toContain("output: response.usage.output_tokens || 0,");
    // The events whose `response.usage` pi-ai finalizes — the adapter meters both.
    expect(normalizedSource).toContain(
      'event.type === "response.completed" || event.type === "response.incomplete"',
    );
  });
});

describe("google-generative-ai usage parity: platform proxy vs pi-ai (runner)", () => {
  const cases: Array<{ name: string; usage: Array<Record<string, number>> }> = [
    {
      name: "cached prompt and thinking, cumulative over the chunks",
      usage: [
        { promptTokenCount: 90_000, cachedContentTokenCount: 64_000, thoughtsTokenCount: 300 },
        {
          promptTokenCount: 90_000,
          cachedContentTokenCount: 64_000,
          candidatesTokenCount: 1_200,
          thoughtsTokenCount: 800,
          totalTokenCount: 92_000,
        },
      ],
    },
    { name: "nothing cached", usage: [{ promptTokenCount: 1_200, candidatesTokenCount: 300 }] },
    {
      name: "a prompt past the 200k price tier",
      usage: [
        {
          promptTokenCount: 250_000,
          cachedContentTokenCount: 10_000,
          candidatesTokenCount: 5_000,
          thoughtsTokenCount: 700,
        },
      ],
    },
  ];

  for (const modelId of ["gemini-3.1-pro-preview", "gemini-2.5-flash"]) {
    for (const { name, usage } of cases) {
      it(`${modelId}: same tokens and cost — ${name}`, async () => {
        const record = nativeModel("google", modelId)!;
        const chunks = usage.map((usageMetadata, i) => ({
          candidates: [
            {
              content: { role: "model", parts: [{ text: "ok" }] },
              ...(i === usage.length - 1 ? { finishReason: "STOP" } : {}),
            },
          ],
          usageMetadata,
          modelVersion: modelId,
        }));
        const response = () =>
          new Response(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\r\n\r\n`).join(""), {
            headers: { "content-type": "text/event-stream" },
          });
        const pi = await usageOf(record, response());
        const proxy = (await tapSseUsage(response().body!, googleGenerativeAiAdapter))!;
        expect({
          input: proxy.inputTokens,
          output: proxy.outputTokens,
          cacheRead: proxy.cacheReadTokens ?? 0,
          cacheWrite: proxy.cacheWriteTokens ?? 0,
        }).toEqual({
          input: pi.input,
          output: pi.output,
          cacheRead: pi.cacheRead,
          cacheWrite: pi.cacheWrite,
        });
        expect(pi.cost.total).toBeGreaterThan(0);
        expect(computeCostUsd(proxy, record.cost)).toBeCloseTo(pi.cost.total, 12);
      });
    }
  }
});
