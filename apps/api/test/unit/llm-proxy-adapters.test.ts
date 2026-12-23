// SPDX-License-Identifier: Apache-2.0

/**
 * Unit tests for the LLM-proxy adapters.
 *
 * Covers the pure transformations each adapter performs — model
 * substitution, upstream-header construction, and usage extraction from
 * both non-streaming JSON bodies and accumulated SSE frames.
 *
 * Anything touching the HTTP round-trip, permissions, or DB writes
 * lives in the route-level integration tests in
 * `apps/api/test/integration/routes/llm-proxy.test.ts`.
 */

import { describe, it, expect } from "bun:test";
import { buildPiModel, listPiModels } from "@appstrate/runner-pi/pi-model";
import { recordSpec } from "../../../../packages/runner-pi/src/pi-payload.ts";
import { captureRequest } from "../../../../packages/runner-pi/test/pi-payload.ts";
import { ApiError } from "../../src/lib/errors.ts";
import { openaiCompletionsAdapter } from "../../src/services/llm-proxy/openai.ts";
import { anthropicMessagesAdapter } from "../../src/services/llm-proxy/anthropic.ts";
import { mistralConversationsAdapter } from "../../src/services/llm-proxy/mistral.ts";
import { openaiResponsesAdapter } from "../../src/services/llm-proxy/openai-responses.ts";
import { googleGenerativeAiAdapter } from "../../src/services/llm-proxy/google.ts";
import { parseProxyRequest } from "../../src/services/llm-proxy/helpers.ts";
import { refusesApiKey } from "../../src/services/model-providers/refused-key.ts";

function rewriteModel(rawBody: Uint8Array, upstreamModelId: string): Uint8Array {
  return parseProxyRequest(rawBody, "openai-completions").rewriteModel(upstreamModelId);
}

const enc = new TextEncoder();
const dec = new TextDecoder();

// One forwarding policy (`@appstrate/connect/llm-request-headers`) for every
// wire: the SDK's own headers reach upstream, the caller's credentials, the
// platform's routing headers and the client's network identity never do.
describe("upstream headers — shared forwarding policy", () => {
  const incoming = new Headers({
    "x-opencode-session": "ses_abc",
    "http-referer": "https://pi.dev",
    "x-vendor-foo": "bar",
    "content-type": "text/plain",
    authorization: "Bearer appstrate-caller-token",
    "x-api-key": "ask_caller",
    "x-goog-api-key": "AIza-caller",
    "x-goog-user-project": "caller-project",
    cookie: "session=abc",
    "x-forwarded-for": "10.0.0.1",
    "x-appstrate-sidecar-auth": "run-secret",
    "x-org-id": "org_1",
    "x-run-id": "run_1",
  });
  const adapters = [
    openaiCompletionsAdapter,
    openaiResponsesAdapter,
    anthropicMessagesAdapter,
    mistralConversationsAdapter,
    googleGenerativeAiAdapter,
  ];
  const credentialHeaders = ["authorization", "x-api-key", "x-goog-api-key"];
  const upstreamCredential: Record<string, Record<string, string>> = {
    "anthropic-messages": { "x-api-key": "sk-upstream" },
    "google-generative-ai": { "x-goog-api-key": "sk-upstream" },
  };

  for (const adapter of adapters) {
    it(`${adapter.apiShape}: forwards provider headers, never credentials or platform headers`, () => {
      const headers = adapter.buildUpstreamHeaders(incoming, "sk-upstream");
      expect(headers.get("x-opencode-session")).toBe("ses_abc");
      expect(headers.get("http-referer")).toBe("https://pi.dev");
      expect(headers.get("x-vendor-foo")).toBe("bar");
      // The proxy re-serialises the body as JSON.
      expect(headers.get("content-type")).toBe("application/json");
      for (const name of [
        "cookie",
        "x-forwarded-for",
        "x-appstrate-sidecar-auth",
        "x-org-id",
        "x-run-id",
      ]) {
        expect(headers.get(name)).toBeNull();
      }
      // The only credential upstream is the platform's own key.
      const credentials = Object.fromEntries(
        [...headers].filter(([name]) => credentialHeaders.includes(name)),
      );
      expect(credentials).toEqual(
        upstreamCredential[adapter.apiShape] ?? { authorization: "Bearer sk-upstream" },
      );
    });

    // An anthropic-compatible gateway behind any wire honours the header too.
    it(`${adapter.apiShape}: forwards only Pi's own betas, never x-anthropic-beta`, () => {
      const headers = adapter.buildUpstreamHeaders(
        new Headers({
          "Anthropic-Beta": "context-1m-2025-08-07, interleaved-thinking-2025-05-14",
          "X-Anthropic-Beta": "interleaved-thinking-2025-05-14",
        }),
        "sk-upstream",
      );
      expect(headers.get("anthropic-beta")).toBe("interleaved-thinking-2025-05-14");
      expect(headers.get("x-anthropic-beta")).toBeNull();
      const none = adapter.buildUpstreamHeaders(
        new Headers({ "anthropic-beta": "mcp-client-2025-04-04" }),
        "sk-upstream",
      );
      expect(none.get("anthropic-beta")).toBeNull();
    });
  }
});

describe("openaiCompletionsAdapter", () => {
  it("apiShape discriminator matches the /api/llm-proxy/openai-completions/ route", () => {
    expect(openaiCompletionsAdapter.apiShape).toBe("openai-completions");
  });

  it("rewrites body.model while preserving the rest of the payload verbatim", () => {
    const original = {
      model: "m_preset_abc",
      messages: [{ role: "user", content: "hi" }],
      stream: true,
      response_format: { type: "json_object" },
      tools: [{ type: "function", function: { name: "echo", parameters: {} } }],
    };
    const rewritten = rewriteModel(enc.encode(JSON.stringify(original)), "gpt-4o-2024-08-06");
    const parsed = JSON.parse(dec.decode(rewritten));
    expect(parsed.model).toBe("gpt-4o-2024-08-06");
    expect(parsed.messages).toEqual(original.messages);
    expect(parsed.stream).toBe(true);
    expect(parsed.response_format).toEqual(original.response_format);
    expect(parsed.tools).toEqual(original.tools);
  });

  it("injects Authorization: Bearer <apiKey> in place of the caller's", () => {
    const headers = openaiCompletionsAdapter.buildUpstreamHeaders(
      new Headers({ authorization: "Bearer appstrate-caller-token" }),
      "sk-upstream",
    );
    expect(headers.get("authorization")).toBe("Bearer sk-upstream");
    expect(headers.get("content-type")).toBe("application/json");
  });

  it("parses OpenAI-shape usage, subtracting cached tokens out of inputTokens", () => {
    // OpenAI: `cached_tokens ⊂ prompt_tokens`, so inputTokens is the cache-MISS
    // remainder (120 − 32 = 88) — cost bills input and cacheRead disjointly.
    const usage = openaiCompletionsAdapter.parseJsonUsage({
      usage: {
        prompt_tokens: 120,
        completion_tokens: 45,
        prompt_tokens_details: { cached_tokens: 32 },
      },
    });
    expect(usage).toEqual({
      inputTokens: 88,
      outputTokens: 45,
      cacheReadTokens: 32,
    });
  });

  it("parses DeepSeek-shape usage (prompt_cache_hit_tokens = cache reads)", () => {
    // DeepSeek: `prompt_tokens = hit + miss`; hit → cacheReadTokens, and
    // inputTokens is the miss remainder (200 − 150 = 50).
    const usage = openaiCompletionsAdapter.parseJsonUsage({
      usage: {
        prompt_tokens: 200,
        completion_tokens: 60,
        prompt_cache_hit_tokens: 150,
        prompt_cache_miss_tokens: 50,
      },
    });
    expect(usage).toEqual({
      inputTokens: 50,
      outputTokens: 60,
      cacheReadTokens: 150,
    });
  });

  it("prefers the nested cached_tokens when both cache sources are present (pi-ai precedence)", () => {
    const usage = openaiCompletionsAdapter.parseJsonUsage({
      usage: {
        prompt_tokens: 100,
        completion_tokens: 10,
        prompt_cache_hit_tokens: 40,
        prompt_tokens_details: { cached_tokens: 25 },
      },
    });
    // pi-ai reads `prompt_tokens_details.cached_tokens ?? prompt_cache_hit_tokens`
    // — the nested field wins. inputTokens = 100 − 25.
    expect(usage).toEqual({
      inputTokens: 75,
      outputTokens: 10,
      cacheReadTokens: 25,
    });
  });

  it("keeps cache reads and writes separate as reported by Pi 0.84", () => {
    const usage = openaiCompletionsAdapter.parseJsonUsage({
      usage: {
        prompt_tokens: 1000,
        completion_tokens: 50,
        prompt_tokens_details: { cached_tokens: 400, cache_write_tokens: 300 },
      },
    });
    expect(usage).toEqual({
      inputTokens: 300,
      outputTokens: 50,
      cacheReadTokens: 400,
      cacheWriteTokens: 300,
    });
  });

  it("leaves inputTokens untouched when no cache source is present", () => {
    const usage = openaiCompletionsAdapter.parseJsonUsage({
      usage: { prompt_tokens: 70, completion_tokens: 30 },
    });
    expect(usage).toEqual({ inputTokens: 70, outputTokens: 30 });
  });

  it("floors negative upstream counts at zero", () => {
    // A negative count would produce a NEGATIVE cost_usd, which SUBTRACTS from
    // the run's cost and from the corresponding debit. Never accepted.
    const usage = openaiCompletionsAdapter.parseJsonUsage({
      usage: { prompt_tokens: -100, completion_tokens: -5 },
    });
    expect(usage).toEqual({ inputTokens: 0, outputTokens: 0 });
  });

  it("returns null when usage is missing from the JSON body", () => {
    expect(openaiCompletionsAdapter.parseJsonUsage({ id: "x" })).toBeNull();
    expect(openaiCompletionsAdapter.parseJsonUsage(null)).toBeNull();
  });

  it("parses SSE usage from the final data frame (cached subtracted from input)", () => {
    const frames = [
      `data: {"id":"x","choices":[{"delta":{"content":"he"}}]}`,
      `data: {"id":"x","choices":[{"delta":{"content":"llo"}}]}`,
      `data: {"id":"x","usage":{"prompt_tokens":10,"completion_tokens":5,"prompt_tokens_details":{"cached_tokens":2}}}`,
      `data: [DONE]`,
    ];
    const usage = openaiCompletionsAdapter.parseSseUsage(frames);
    expect(usage).toEqual({
      inputTokens: 8,
      outputTokens: 5,
      cacheReadTokens: 2,
    });
  });
});

describe("anthropicMessagesAdapter", () => {
  it("apiShape discriminator matches the /api/llm-proxy/anthropic-messages/ route", () => {
    expect(anthropicMessagesAdapter.apiShape).toBe("anthropic-messages");
  });

  it("rewrites body.model and leaves cache_control / system / tools untouched", () => {
    const original = {
      model: "m_preset_claude",
      max_tokens: 1024,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "hi" },
            { type: "text", text: "ctx", cache_control: { type: "ephemeral" } },
          ],
        },
      ],
      system: [{ type: "text", text: "sys", cache_control: { type: "ephemeral" } }],
      tools: [{ name: "search", input_schema: {} }],
      stream: true,
    };
    const rewritten = rewriteModel(
      enc.encode(JSON.stringify(original)),
      "claude-sonnet-4-5-20250929",
    );
    const parsed = JSON.parse(dec.decode(rewritten));
    expect(parsed.model).toBe("claude-sonnet-4-5-20250929");
    expect(parsed.messages).toEqual(original.messages);
    expect(parsed.system).toEqual(original.system);
    expect(parsed.tools).toEqual(original.tools);
    expect(parsed.max_tokens).toBe(1024);
    expect(parsed.stream).toBe(true);
  });

  it("injects x-api-key, defaults anthropic-version when caller omits it", () => {
    const headers = anthropicMessagesAdapter.buildUpstreamHeaders(
      new Headers({ accept: "application/json" }),
      "sk-anthropic",
    );
    expect(headers.get("x-api-key")).toBe("sk-anthropic");
    expect(headers.get("anthropic-version")).toBe("2023-06-01");
    expect(headers.get("content-type")).toBe("application/json");
  });

  it("forwards anthropic-version + anthropic-beta when caller supplies them", () => {
    const headers = anthropicMessagesAdapter.buildUpstreamHeaders(
      new Headers({
        "anthropic-version": "2024-10-01",
        "anthropic-beta": "interleaved-thinking-2025-05-14",
      }),
      "sk-anthropic",
    );
    expect(headers.get("anthropic-version")).toBe("2024-10-01");
    expect(headers.get("anthropic-beta")).toBe("interleaved-thinking-2025-05-14");
  });

  // A beta can switch on a feature billed outside the reported tokens (server
  // fallbacks, MCP, premium context): only the betas Pi sends reach upstream.
  it("forwards only the betas Pi itself sends", () => {
    const headers = anthropicMessagesAdapter.buildUpstreamHeaders(
      new Headers({
        "anthropic-beta":
          "server-side-fallback-2026-07-01, fine-grained-tool-streaming-2025-05-14,mcp-client-2025-04-04",
      }),
      "sk-anthropic",
    );
    expect(headers.get("anthropic-beta")).toBe("fine-grained-tool-streaming-2025-05-14");
    const none = anthropicMessagesAdapter.buildUpstreamHeaders(
      new Headers({ "anthropic-beta": "context-1m-2025-08-07" }),
      "sk-anthropic",
    );
    expect(none.get("anthropic-beta")).toBeNull();
  });

  function refusedParam(body: Record<string, unknown>): string | undefined {
    try {
      anthropicMessagesAdapter.prepareRequest!(body);
    } catch (err) {
      if (err instanceof ApiError) return err.param ?? "(none)";
      throw err;
    }
    return undefined;
  }

  it("refuses server-side fallbacks and server-executed tools", () => {
    const base = { model: "p", max_tokens: 10, messages: [] };
    expect(refusedParam({ ...base, fallbacks: [{ model: "claude-opus-5" }] })).toBe("fallbacks");
    expect(
      refusedParam({ ...base, tools: [{ type: "web_search_20250305", name: "web_search" }] }),
    ).toBe("tools");
    expect(
      refusedParam({
        ...base,
        tools: [
          { name: "search", input_schema: { type: "object" } },
          { type: "custom", name: "echo", input_schema: { type: "object" } },
        ],
      }),
    ).toBeUndefined();
  });

  // `auto` may serve (and bill) at priority-tier rates the proxy meters at standard.
  it("refuses any service_tier but standard_only", () => {
    const base = { model: "p", max_tokens: 10, messages: [] };
    expect(refusedParam({ ...base, service_tier: "auto" })).toBe("service_tier");
    expect(refusedParam({ ...base, service_tier: "priority" })).toBe("service_tier");
    for (const service_tier of ["standard_only", null, undefined]) {
      expect(refusedParam({ ...base, service_tier })).toBeUndefined();
    }
  });

  // US-only inference is priced above the rates the proxy meters at.
  it("refuses inference_geo", () => {
    const base = { model: "p", max_tokens: 10, messages: [] };
    expect(refusedParam({ ...base, inference_geo: "us" })).toBe("inference_geo");
    expect(refusedParam({ ...base, inference_geo: null })).toBeUndefined();
  });

  // A 1-hour cache write bills 2× input; the meter prices every write as 5-minute.
  describe("cache_control TTL", () => {
    const hourly = { type: "ephemeral", ttl: "1h" };
    const block = (cache_control: unknown) => ({ type: "text", text: "t", cache_control });
    const tool = (cache_control: unknown) => ({
      name: "f",
      input_schema: { type: "object" },
      cache_control,
    });
    const placements: [string, (cc: unknown) => Record<string, unknown>][] = [
      ["top level", (cc) => ({ cache_control: cc })],
      ["system block", (cc) => ({ system: [block(cc)] })],
      ["message block", (cc) => ({ messages: [{ role: "user", content: [block(cc)] }] })],
      [
        "tool_result block",
        (cc) => ({
          messages: [
            {
              role: "user",
              content: [{ type: "tool_result", tool_use_id: "t1", content: [block(cc)] }],
            },
          ],
        }),
      ],
      ["tool", (cc) => ({ tools: [tool(cc)] })],
    ];
    const base = { model: "p", max_tokens: 10, messages: [] };

    for (const [where, place] of placements) {
      it(`refuses a non-5m TTL on a ${where}`, () => {
        expect(refusedParam({ ...base, ...place(hourly) })).toBe("cache_control");
        expect(refusedParam({ ...base, ...place({ type: "ephemeral", ttl: 3600 }) })).toBe(
          "cache_control",
        );
      });

      it(`accepts the default and the explicit 5m TTL on a ${where}`, () => {
        expect(refusedParam({ ...base, ...place({ type: "ephemeral" }) })).toBeUndefined();
        expect(
          refusedParam({ ...base, ...place({ type: "ephemeral", ttl: "5m" }) }),
        ).toBeUndefined();
      });
    }
  });

  // What Pi puts on the wire for every Anthropic record, platform-built (as
  // chat and llm-proxy presets build it), with a tool and with thinking.
  it("lets a Pi-built request through unchanged", async () => {
    const records = listPiModels("anthropic", "anthropic-messages");
    expect(records.length).toBeGreaterThan(0);
    const betasSent = new Set<string>();
    for (const record of records) {
      const model = buildPiModel({
        id: "preset",
        ...recordSpec(record),
        apiShape: "anthropic-messages",
        piProvider: "anthropic",
        baseUrl: "http://127.0.0.1",
      });
      for (const reasoning of [undefined, "medium"] as const) {
        const { headers, body } = await captureRequest(model, reasoning);
        const prepared = structuredClone(body);
        anthropicMessagesAdapter.prepareRequest!(prepared);
        expect(prepared).toEqual(body);
        const beta = headers.get("anthropic-beta");
        const forwarded = anthropicMessagesAdapter.buildUpstreamHeaders(headers, "sk-anthropic");
        expect(forwarded.get("anthropic-beta")).toBe(beta);
        for (const sent of beta?.split(",") ?? []) betasSent.add(sent);
      }
    }
    // The header comparison above is not vacuous.
    expect(betasSent.size).toBeGreaterThan(0);
  }, 30_000);

  // Note: the Anthropic OAuth (sk-ant-oat-…) code path that previously
  // injected subscription identity headers + required betas was removed
  // in PR 6 (Anthropic Consumer ToS forbids using OAuth subscription
  // tokens in third-party tools). The adapter now ALWAYS routes through
  // the API-key path — any caller passing an OAuth token gets the same
  // x-api-key treatment, which Anthropic rejects at the API layer.
  it("treats every token form as x-api-key (no Authorization header is ever set)", () => {
    const headers = anthropicMessagesAdapter.buildUpstreamHeaders(
      new Headers({ "anthropic-beta": "interleaved-thinking-2025-05-14" }),
      "sk-ant-api03-AbCd",
    );
    expect(headers.get("x-api-key")).toBe("sk-ant-api03-AbCd");
    expect(headers.get("authorization")).toBeNull();
    expect(headers.get("x-app")).toBeNull();
    expect(headers.get("user-agent")).toBeNull();
    // Caller's beta forwarded as-is, no OAuth markers.
    expect(headers.get("anthropic-beta")).toBe("interleaved-thinking-2025-05-14");
  });

  it("parses non-streaming JSON usage with cache tokens", () => {
    const usage = anthropicMessagesAdapter.parseJsonUsage({
      usage: {
        input_tokens: 100,
        output_tokens: 40,
        cache_read_input_tokens: 80,
        cache_creation_input_tokens: 20,
      },
    });
    expect(usage).toEqual({
      inputTokens: 100,
      outputTokens: 40,
      cacheReadTokens: 80,
      cacheWriteTokens: 20,
    });
  });

  it("merges message_start (input + cache) with message_delta (output) frames", () => {
    const frames = [
      `event: message_start\ndata: {"type":"message_start","message":{"id":"m","usage":{"input_tokens":150,"cache_read_input_tokens":120,"cache_creation_input_tokens":30,"output_tokens":1}}}`,
      `event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"ok"}}`,
      `event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":42}}`,
      `event: message_stop\ndata: {"type":"message_stop"}`,
    ];
    const usage = anthropicMessagesAdapter.parseSseUsage(frames);
    expect(usage).toEqual({
      inputTokens: 150,
      outputTokens: 42,
      cacheReadTokens: 120,
      cacheWriteTokens: 30,
    });
  });

  it("floors negative upstream counts at zero", () => {
    const usage = anthropicMessagesAdapter.parseJsonUsage({
      usage: {
        input_tokens: -10,
        output_tokens: 5,
        cache_read_input_tokens: -3,
        cache_creation_input_tokens: -1,
      },
    });
    expect(usage).toEqual({
      inputTokens: 0,
      outputTokens: 5,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });
  });

  it("returns null when no usage frames were observed", () => {
    expect(anthropicMessagesAdapter.parseSseUsage([])).toBeNull();
    expect(
      anthropicMessagesAdapter.parseSseUsage([
        'event: content_block_delta\ndata: {"type":"content_block_delta"}',
      ]),
    ).toBeNull();
  });
});

describe("mistralConversationsAdapter", () => {
  it("apiShape discriminator matches the /api/llm-proxy/mistral-conversations/ route", () => {
    expect(mistralConversationsAdapter.apiShape).toBe("mistral-conversations");
  });

  it("rewrites body.model while preserving the rest of the payload verbatim", () => {
    const original = {
      model: "m_preset_mistral",
      messages: [{ role: "user", content: "salut" }],
      stream: true,
      temperature: 0.7,
      max_tokens: 512,
      tools: [{ type: "function", function: { name: "echo", parameters: {} } }],
    };
    const rewritten = rewriteModel(enc.encode(JSON.stringify(original)), "mistral-large-latest");
    const parsed = JSON.parse(dec.decode(rewritten));
    expect(parsed.model).toBe("mistral-large-latest");
    expect(parsed.messages).toEqual(original.messages);
    expect(parsed.stream).toBe(true);
    expect(parsed.temperature).toBe(0.7);
    expect(parsed.max_tokens).toBe(512);
    expect(parsed.tools).toEqual(original.tools);
  });

  it("injects Authorization: Bearer <apiKey> in place of the caller's", () => {
    const headers = mistralConversationsAdapter.buildUpstreamHeaders(
      new Headers({ authorization: "Bearer caller-bearer-must-not-leak" }),
      "mistral-upstream-key",
    );
    expect(headers.get("authorization")).toBe("Bearer mistral-upstream-key");
    expect(headers.get("content-type")).toBe("application/json");
  });

  it("parses non-streaming JSON usage with prompt/completion tokens", () => {
    const usage = mistralConversationsAdapter.parseJsonUsage({
      usage: {
        prompt_tokens: 200,
        completion_tokens: 80,
        total_tokens: 280,
      },
    });
    expect(usage).toEqual({
      inputTokens: 200,
      outputTokens: 80,
    });
  });

  it("returns null when usage is missing or malformed", () => {
    expect(mistralConversationsAdapter.parseJsonUsage({ id: "x" })).toBeNull();
    expect(mistralConversationsAdapter.parseJsonUsage(null)).toBeNull();
    expect(mistralConversationsAdapter.parseJsonUsage({ usage: { foo: "bar" } })).toBeNull();
  });

  it("parses SSE usage from the final data frame", () => {
    const frames = [
      `data: {"id":"x","choices":[{"delta":{"content":"sa"}}]}`,
      `data: {"id":"x","choices":[{"delta":{"content":"lut"}}]}`,
      `data: {"id":"x","usage":{"prompt_tokens":12,"completion_tokens":7,"total_tokens":19}}`,
      `data: [DONE]`,
    ];
    const usage = mistralConversationsAdapter.parseSseUsage(frames);
    expect(usage).toEqual({
      inputTokens: 12,
      outputTokens: 7,
    });
  });

  it("returns null when no SSE frame carries usage", () => {
    expect(mistralConversationsAdapter.parseSseUsage([])).toBeNull();
    expect(
      mistralConversationsAdapter.parseSseUsage([
        `data: {"id":"x","choices":[{"delta":{"content":"hi"}}]}`,
        `data: [DONE]`,
      ]),
    ).toBeNull();
  });
});

describe("openaiCompletionsAdapter — request guard", () => {
  function guard(extra: Record<string, unknown>): void {
    openaiCompletionsAdapter.prepareRequest?.({ model: "m", messages: [], ...extra });
  }

  it("refuses server-side model fallbacks, which bill a model the proxy does not price", () => {
    for (const [field, value] of [
      ["models", ["openai/gpt-5", "anthropic/claude-opus-5"]],
      ["route", "fallback"],
    ] as const) {
      try {
        guard({ [field]: value });
        throw new Error(`${field} was not refused`);
      } catch (err) {
        const e = err as { status?: number; param?: string };
        expect(e.status).toBe(400);
        expect(e.param).toBe(field);
      }
    }
  });

  function refusedParam(extra: Record<string, unknown>): string | undefined {
    try {
      guard(extra);
    } catch (err) {
      if (err instanceof ApiError) return err.param ?? "(none)";
      throw err;
    }
    return undefined;
  }

  it("accepts an ordinary chat-completions body", () => {
    expect(() => guard({ stream: true, tools: [{ type: "function" }] })).not.toThrow();
  });

  // A string `"true"` streams at the vendor but skips the forced usage opt-in.
  it("refuses a non-boolean stream", () => {
    for (const stream of ["true", 1, {}]) expect(refusedParam({ stream })).toBe("stream");
    for (const stream of [true, false, null, undefined]) {
      expect(refusedParam({ stream })).toBeUndefined();
    }
  });

  it("refuses a service_tier billed above the standard rate, like the responses wire", () => {
    for (const service_tier of ["priority", "flex", "scale"]) {
      expect(refusedParam({ service_tier })).toBe("service_tier");
    }
    for (const service_tier of ["auto", "default", null, undefined]) {
      expect(refusedParam({ service_tier })).toBeUndefined();
    }
  });

  // Not rewritten to `false`: a non-OpenAI vendor may reject the unknown field.
  it("refuses store: true and leaves store otherwise untouched", () => {
    expect(refusedParam({ store: true })).toBe("store");
    const body: Record<string, unknown> = { model: "m", messages: [] };
    openaiCompletionsAdapter.prepareRequest?.(body);
    expect("store" in body).toBe(false);
    expect(refusedParam({ store: false })).toBeUndefined();
  });

  it("refuses OpenRouter's separately billed extras", () => {
    expect(refusedParam({ plugins: [{ id: "web" }] })).toBe("plugins");
    expect(refusedParam({ web_search_options: { search_context_size: "high" } })).toBe(
      "web_search_options",
    );
    expect(refusedParam({ transforms: ["middle-out"] })).toBe("transforms");
  });

  // pi-ai emits `provider` only from `compat.openRouterRouting`, which no
  // platform-built model sets: a raw caller is the only source.
  it("refuses OpenRouter provider routing", () => {
    expect(refusedParam({ provider: { order: ["anthropic"], allow_fallbacks: false } })).toBe(
      "provider",
    );
  });

  // OpenRouter honours Anthropic-format cache_control on this wire too.
  it("refuses a non-5m cache_control TTL anywhere in the body", () => {
    const hourly = { type: "ephemeral", ttl: "1h" };
    const part = (cache_control: unknown) => ({ type: "text", text: "t", cache_control });
    for (const extra of [
      { messages: [{ role: "system", content: [part(hourly)] }] },
      { messages: [{ role: "user", content: [part(hourly)] }] },
      { tools: [{ type: "function", function: { name: "f" }, cache_control: hourly }] },
      { cache_control: hourly },
    ]) {
      expect(refusedParam(extra)).toBe("cache_control");
    }
    for (const cache_control of [{ type: "ephemeral" }, { type: "ephemeral", ttl: "5m" }]) {
      expect(refusedParam({ messages: [{ role: "user", content: [part(cache_control)] }] })).toBe(
        undefined,
      );
    }
  });

  // What Pi puts on the wire for every record of this wire, platform-built.
  it("lets a Pi-built request through unchanged", async () => {
    let checked = 0;
    for (const piProvider of ["openai", "openrouter", "deepseek", "xai", "groq"]) {
      for (const record of listPiModels(piProvider, "openai-completions").slice(0, 3)) {
        const model = buildPiModel({
          id: "preset",
          ...recordSpec(record),
          apiShape: "openai-completions",
          piProvider,
          baseUrl: "http://127.0.0.1",
        });
        const { body } = await captureRequest(model, record.reasoning ? "medium" : undefined);
        const prepared = structuredClone(body);
        openaiCompletionsAdapter.prepareRequest!(prepared);
        expect(prepared).toEqual(body);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(0);
  }, 30_000);
});

describe("googleGenerativeAiAdapter", () => {
  function refusedParam(extra: Record<string, unknown>): string | undefined {
    try {
      googleGenerativeAiAdapter.prepareRequest!({ contents: [], ...extra });
    } catch (err) {
      if (err instanceof ApiError && err.status === 400) return err.param ?? "(none)";
      throw err;
    }
    return undefined;
  }

  it("never lets the caller name the project Google bills", () => {
    const headers = googleGenerativeAiAdapter.buildUpstreamHeaders(
      new Headers({ "x-goog-user-project": "caller-project", "x-goog-api-client": "sdk/1" }),
      "AIza-upstream",
    );
    expect(headers.get("x-goog-user-project")).toBeNull();
    expect(headers.get("x-goog-api-client")).toBe("sdk/1");
  });

  it("needs no body model, streams, and drops the one a caller wrote", () => {
    const body = { model: "models/other", contents: [{ parts: [{ text: "hi" }] }] };
    const request = parseProxyRequest(enc.encode(JSON.stringify(body)), "google-generative-ai");
    expect(request.presetId).toBeUndefined();
    expect(request.stream).toBe(true);
    expect(JSON.parse(dec.decode(request.rewriteModel("gemini-real")))).toEqual({
      contents: body.contents,
    });
  });

  it("refuses every tool but function declarations, under both spellings", () => {
    const declarations = [{ name: "lookup" }];
    for (const tools of [
      [{ googleSearch: {} }],
      [{ google_search: {} }],
      [{ codeExecution: {} }],
      [{ url_context: {} }],
      [{ aToolGoogleShipsLater: {} }],
      [{ functionDeclarations: declarations, googleSearch: {} }],
      [{ functionDeclarations: declarations }, { googleMaps: {} }],
      { googleSearch: {} },
      ["googleSearch"],
    ]) {
      expect({ tools, param: refusedParam({ tools }) }).toEqual({ tools, param: "tools" });
    }
    for (const tools of [
      [{ functionDeclarations: declarations }],
      [{ function_declarations: declarations }],
      { functionDeclarations: declarations },
      [],
      null,
    ]) {
      expect(refusedParam({ tools })).toBeUndefined();
    }
  });

  it("refuses an explicit cache, which Google bills by the hour", () => {
    expect(refusedParam({ cachedContent: "cachedContents/1" })).toBe("cachedContent");
    expect(refusedParam({ cached_content: "cachedContents/1" })).toBe("cached_content");
    expect(refusedParam({ cachedContent: null })).toBeUndefined();
  });

  it("refuses a service tier billed off the standard rate", () => {
    for (const tier of ["priority", "flex", "SERVICE_TIER_LATER", 3]) {
      expect(refusedParam({ serviceTier: tier })).toBe("serviceTier");
      expect(refusedParam({ service_tier: tier })).toBe("serviceTier");
    }
    // Under both names at once, neither hides the other.
    expect(refusedParam({ serviceTier: "standard", service_tier: "priority" })).toBe("serviceTier");
    for (const serviceTier of ["standard", "unspecified", null]) {
      expect(refusedParam({ serviceTier })).toBeUndefined();
    }
  });

  it("refuses any output but text", () => {
    for (const key of ["generationConfig", "generation_config"]) {
      for (const [config, param] of [
        [{ responseModalities: ["TEXT", "IMAGE"] }, "generationConfig.responseModalities"],
        [{ response_modalities: ["AUDIO"] }, "generationConfig.responseModalities"],
        [{ responseModalities: "AUDIO" }, "generationConfig.responseModalities"],
        [{ speechConfig: { voiceConfig: {} } }, "speechConfig"],
        [{ speech_config: {} }, "speech_config"],
        [{ imageConfig: { imageSize: "4K" } }, "imageConfig"],
        [{ image_config: {} }, "image_config"],
        [{ responseFormat: [{ text: {} }, { audio: {} }] }, "generationConfig.responseFormat"],
        [{ response_format: { image: {} } }, "generationConfig.responseFormat"],
        [[{ responseModalities: ["IMAGE"] }], "generationConfig"],
        ["IMAGE", "generationConfig"],
      ] as const) {
        expect({ key, config, param: refusedParam({ [key]: config }) }).toEqual({
          key,
          config,
          param,
        });
      }
    }
    expect(
      refusedParam({
        generationConfig: {
          responseModalities: ["TEXT"],
          responseFormat: [{ text: {} }],
          temperature: 0,
        },
      }),
    ).toBeUndefined();
  });

  describe("input media", () => {
    /** Every place a request holds a part, under both spellings. */
    const PLACES: ReadonlyArray<[string, (part: unknown) => Record<string, unknown>]> = [
      ["contents", (part) => ({ contents: [{ parts: [{ text: "hi" }] }, { parts: [part] }] })],
      ["a lone content and a lone part", (part) => ({ contents: { parts: part } })],
      ["systemInstruction", (part) => ({ systemInstruction: { parts: [part] } })],
      ["system_instruction", (part) => ({ system_instruction: { parts: [part] } })],
      [
        "functionResponse",
        (part) => ({ contents: [{ parts: [{ functionResponse: { parts: [part] } }] }] }),
      ],
      [
        "function_response",
        (part) => ({ contents: [{ parts: [{ function_response: { parts: [part] } }] }] }),
      ],
    ];
    const refusedParams = (part: unknown) =>
      Object.fromEntries(PLACES.map(([place, body]) => [place, refusedParam(body(part))]));
    const everywhere = (param: string | undefined) =>
      Object.fromEntries(PLACES.map(([place]) => [place, param]));

    it("refuses what Google may price above text, or whose type is not given", () => {
      for (const mimeType of [
        "audio/mp3",
        "AUDIO/L16;codec=pcm;rate=24000",
        " audio/wav",
        "video/mp4",
        "Video/webm; codecs=opus",
        "application/ogg",
        "application/octet-stream",
        "",
        3,
        null,
        undefined,
      ]) {
        for (const part of [
          { inlineData: { mimeType, data: "AAAA" } },
          { inline_data: { mime_type: mimeType, data: "AAAA" } },
        ]) {
          expect({ part, params: refusedParams(part) }).toEqual({
            part,
            params: everywhere("inlineData.mimeType"),
          });
        }
      }
      // Under both names at once, neither hides the other.
      for (const part of [
        { inlineData: { mimeType: "image/png", mime_type: "audio/mp3" } },
        { inlineData: { mimeType: "image/png" }, inline_data: { mimeType: "audio/mp3" } },
      ]) {
        expect(refusedParams(part)).toEqual(everywhere("inlineData.mimeType"));
      }
    });

    it("refuses a file named by its address, whatever its type", () => {
      expect(refusedParams({ fileData: { fileUri: "files/1", mimeType: "image/png" } })).toEqual(
        everywhere("fileData"),
      );
      expect(refusedParams({ file_data: { file_uri: "https://youtu.be/x" } })).toEqual(
        everywhere("file_data"),
      );
    });

    it("passes images, text and documents, and what a tool call only mentions", () => {
      for (const part of [
        { text: "hi" },
        { inlineData: { mimeType: "image/png", data: "AAAA" } },
        { inline_data: { mime_type: "Application/PDF", data: "AAAA" } },
        { inlineData: { mimeType: "text/csv; charset=utf-8", data: "AAAA" } },
        { inlineData: null, fileData: null },
        { functionCall: { name: "f", args: { fileData: "x", inlineData: "audio/mp3" } } },
        { functionResponse: { name: "f", response: { fileData: { mimeType: "audio/mp3" } } } },
      ]) {
        expect({ part, params: refusedParams(part) }).toEqual({
          part,
          params: everywhere(undefined),
        });
      }
    });

    it("refuses a value it cannot look into", () => {
      const audio = { inlineData: { mimeType: "audio/mp3" } };
      expect(refusedParam({ contents: [[{ parts: [audio] }]] })).toBe("contents");
      expect(refusedParam({ systemInstruction: "hi" })).toBe("systemInstruction");
      expect(refusedParam({ contents: [{ parts: [[audio]] }] })).toBe("parts");
      expect(refusedParams({ inlineData: [{ mimeType: "audio/mp3" }] })).toEqual(
        everywhere("inlineData"),
      );
      expect(refusedParams({ functionResponse: [{ parts: [audio] }] })).toEqual(
        everywhere("functionResponse"),
      );
    });
  });

  it("splits usage into disjoint buckets, thinking counted as output", () => {
    const usageMetadata = {
      promptTokenCount: 1_000,
      cachedContentTokenCount: 600,
      candidatesTokenCount: 40,
      thoughtsTokenCount: 25,
      totalTokenCount: 1_065,
    };
    expect(googleGenerativeAiAdapter.parseJsonUsage({ usageMetadata })).toEqual({
      inputTokens: 400,
      outputTokens: 65,
      cacheReadTokens: 600,
    });
  });

  it("leaves a bucket Google did not report absent, and reads no usage as none", () => {
    const usage = googleGenerativeAiAdapter.parseJsonUsage({
      usageMetadata: { promptTokenCount: 7 },
    });
    expect(usage).toEqual({ inputTokens: 7, outputTokens: 0 });
    expect("cacheReadTokens" in usage!).toBe(false);
    for (const body of [null, {}, { usageMetadata: {} }, { usageMetadata: "x" }]) {
      expect(googleGenerativeAiAdapter.parseJsonUsage(body)).toBeNull();
    }
  });

  it("floors negative upstream counts at zero", () => {
    expect(
      googleGenerativeAiAdapter.parseJsonUsage({
        usageMetadata: { promptTokenCount: 5, cachedContentTokenCount: 9, thoughtsTokenCount: -4 },
      }),
    ).toEqual({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 9 });
  });

  it("reads the cumulative usage of the last frame that carries one", () => {
    const frame = (value: unknown) => `data: ${JSON.stringify(value)}`;
    expect(
      googleGenerativeAiAdapter.parseSseUsage([
        frame({ usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 1 } }),
        frame({ usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 8 } }),
        frame({ candidates: [] }),
      ]),
    ).toEqual({ inputTokens: 10, outputTokens: 8 });
  });

  // What Pi puts on the wire for every Gemini record, platform-built.
  it("lets a Pi-built request through unchanged", async () => {
    const records = listPiModels("google", "google-generative-ai");
    expect(records.length).toBeGreaterThan(0);
    for (const record of records) {
      const model = buildPiModel({
        id: record.id,
        ...recordSpec(record),
        apiShape: "google-generative-ai",
        piProvider: "google",
        baseUrl: "http://127.0.0.1",
      });
      const { body } = await captureRequest(model, record.reasoning ? "medium" : undefined);
      expect(body.tools).toBeDefined();
      const prepared = structuredClone(body);
      googleGenerativeAiAdapter.prepareRequest!(prepared);
      expect(prepared).toEqual(body);
    }
  }, 30_000);
});

describe("refusesApiKey", () => {
  const error = (details: unknown, status = 400) =>
    Response.json({ error: { code: status, status: "INVALID_ARGUMENT", details } }, { status });

  it("reads a 401, and Google's 400 naming the key, whose body stays readable", async () => {
    expect(await refusesApiKey(new Response("no", { status: 401 }))).toBe(true);
    const refused = error([{ "@type": "ErrorInfo", reason: "API_KEY_INVALID" }]);
    expect(await refusesApiKey(refused)).toBe(true);
    expect(await refused.text()).toContain("API_KEY_INVALID");
  });

  it("never counts another failure, a 400 that merely quotes the reason included", async () => {
    for (const response of [
      error([{ reason: "INVALID_PROMPT" }]),
      error(undefined),
      error([{ reason: "API_KEY_INVALID" }], 403),
      Response.json({ error: { message: "you said API_KEY_INVALID" } }, { status: 400 }),
      new Response("API_KEY_INVALID", { status: 400 }),
      new Response(null, { status: 400 }),
    ]) {
      expect(await refusesApiKey(response)).toBe(false);
    }
  });

  it("stops reading a body too long to be the refusal, and leaves it whole", async () => {
    const chunk = new Uint8Array(32 * 1024).fill(120);
    let pulled = 0;
    const response = new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          if (++pulled > 100) return controller.close();
          controller.enqueue(chunk);
        },
      }),
      { status: 400 },
    );
    expect(await refusesApiKey(response)).toBe(false);
    expect(pulled).toBeLessThan(10);
    expect((await response.arrayBuffer()).byteLength).toBe(100 * chunk.byteLength);
  });
});
