// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPiCodingAgentSdk } from "../src/index.ts";
import { PLATFORM_MODEL_COMPAT } from "../src/model-compat.ts";
import type { SubscriptionModelRequests } from "../src/model-requests.ts";
import { getPiModel, piModelDialect } from "../src/pi-model.ts";
import {
  createPiOAuthModelBinding,
  createPiProxyModelBinding,
  piModelRuntimeOptions,
} from "../src/model-binding.ts";

const ORIGIN = "http://127.0.0.1:3400";

type OrgModel = Parameters<typeof createPiProxyModelBinding>[0]["model"];

function orgModel(overrides: Partial<OrgModel> = {}): OrgModel {
  return {
    id: "preset_chat",
    modelId: "upstream-model-must-stay-behind-proxy",
    apiShape: "openai-completions",
    piProvider: "openai",
    dialect: null,
    input: ["text"],
    contextWindow: 128_000,
    maxTokens: 8_192,
    reasoning: true,
    cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1.25 },
    ...overrides,
  };
}

function dialectOf(piProvider: string, id: string, api: string) {
  return piModelDialect(getPiModel(piProvider, id, api)!);
}

/** The proxy binding of `model`, under the Pi key the platform resolved for it. */
function proxyBinding(model: OrgModel, piProvider: string | null) {
  return createPiProxyModelBinding({
    model: { ...model, piProvider },
    origin: ORIGIN,
    dispatch: fetch,
  });
}

/** The binding of an Anthropic subscription's model, `overrides` apart. */
function oauthBinding(overrides: Partial<Parameters<typeof createPiOAuthModelBinding>[0]> = {}) {
  return createPiOAuthModelBinding(
    {
      modelId: "claude-sonnet-4-5",
      apiShape: "anthropic-messages",
      piProvider: "anthropic",
      dialect: null,
      baseUrl: "https://api.anthropic.com",
      input: ["text", "image"],
      contextWindow: 200_000,
      maxTokens: 16_384,
      reasoning: true,
      cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
      ...overrides,
    },
    {} as SubscriptionModelRequests,
  );
}

describe("Pi model binding", () => {
  it("never reads the host's Pi CLI credential store", async () => {
    // A stored credential outranks the key the message registers: a Pi CLI login
    // in Pi's default store would answer for the org's own credential.
    const hostAgentDir = await mkdtemp(join(tmpdir(), "pi-host-agent-"));
    const previous = process.env.PI_CODING_AGENT_DIR;
    try {
      await Bun.write(
        join(hostAgentDir, "auth.json"),
        JSON.stringify({ anthropic: { type: "api_key", key: "host-cli-key" } }),
      );
      process.env.PI_CODING_AGENT_DIR = hostAgentDir;
      const { ModelRuntime } = await loadPiCodingAgentSdk();
      const runtime = await ModelRuntime.create(piModelRuntimeOptions());
      runtime.registerProvider("anthropic", { apiKey: "org-key" });

      expect((await runtime.getAuth("anthropic"))?.auth).toEqual({ apiKey: "org-key" });
    } finally {
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
      await rm(hostAgentDir, { recursive: true, force: true });
    }
  });

  it("gives every message its own credential store", () => {
    expect(piModelRuntimeOptions().credentials).not.toBe(piModelRuntimeOptions().credentials);
  });

  it("skips the redundant full-catalog refresh for an already resolved chat model", () => {
    expect(piModelRuntimeOptions()).toMatchObject({
      modelsPath: null,
      allowModelNetwork: false,
      refreshOnCreate: false,
    });
  });

  // Regression (#1173 fallout): the proxy binding replaces `baseUrl` with
  // llm-proxy's, one of the two inputs Pi derives a provider's request shape
  // from. With `provider` also generic (derived from the api shape), a message on
  // a DeepSeek-backed preset went out with `role: "developer"` — a 400 there,
  // surfaced as "Le modèle a refusé la demande". The real provider key keeps
  // Pi's detection alive.
  it("keeps the backing's Pi provider key on the proxied model", () => {
    const binding = proxyBinding(orgModel({ modelId: "kimi-k2.6" }), "moonshotai");

    expect(binding?.model.provider).toBe("moonshotai");
    expect(binding?.model.baseUrl).toBe(`${ORIGIN}/api/llm-proxy/openai-completions/v1`);
  });

  // Pi drops every image of a model whose modalities say text only, so unknown ones must not.
  it("hands Pi text and image for unknown modalities, and declared ones as declared", () => {
    expect(proxyBinding(orgModel({ input: null }), "openai")?.model.input).toEqual([
      "text",
      "image",
    ]);
    expect(proxyBinding(orgModel(), "openai")?.model.input).toEqual(["text"]);
    expect(oauthBinding({ input: null }).model.input).toEqual(["text", "image"]);
    expect(oauthBinding({ input: ["text"] }).model.input).toEqual(["text"]);
  });

  // OpenCode Go is unknown to Pi's provider-level detection: the dialect comes
  // from Pi's record for the upstream model, never the wire id.
  it("takes the dialect the platform resolved, under the preset id", () => {
    const dialect = dialectOf("opencode-go", "deepseek-v4.1-flash", "openai-completions");
    const bind = (over: Partial<OrgModel>) =>
      proxyBinding(orgModel({ modelId: "deepseek-v4.1-flash", ...over }), "opencode-go")!.model;

    expect(bind({ dialect })).toMatchObject({
      id: "preset_chat",
      provider: "opencode-go",
      reasoning: true,
      compat: { thinkingFormat: "deepseek", requiresReasoningContentOnAssistantMessages: true },
    });
    expect(JSON.stringify(bind({ dialect }))).not.toContain("deepseek-v4.1-flash");
    // A binding reads no registry: a recorded id given without a dialect gets none.
    expect(bind({}).compat).toEqual({ ...PLATFORM_MODEL_COMPAT });
  });

  // A gateway names no Pi provider: the api shape's generic key, no record.
  it("binds a gateway model to the api shape's generic key", () => {
    const binding = proxyBinding(
      orgModel({
        apiShape: "anthropic-messages",
        modelId: "claude-fable-5",
      }),
      null,
    );
    expect(binding?.model.provider).toBe("anthropic");
    expect(binding?.model.compat).toEqual({ ...PLATFORM_MODEL_COMPAT });
  });

  it("maps every API-key family to its native Pi serializer through llm-proxy", () => {
    const cases = [
      ["anthropic-messages", `${ORIGIN}/api/llm-proxy/anthropic-messages`, "anthropic"],
      ["openai-completions", `${ORIGIN}/api/llm-proxy/openai-completions/v1`, "openai"],
      ["mistral-conversations", `${ORIGIN}/api/llm-proxy/mistral-conversations`, "mistral"],
    ] as const;

    for (const [apiShape, baseUrl, provider] of cases) {
      // A provider's api shape comes from its own definition.
      const binding = proxyBinding(orgModel({ apiShape }), provider);
      expect(binding).toMatchObject({
        authMode: "proxy",
        runtimeApiKey: "proxy",
        metering: { kind: "proxy" },
        model: { id: "preset_chat", api: apiShape, provider, baseUrl },
      });
      expect(JSON.stringify(binding?.model)).not.toContain("upstream-model-must-stay-behind-proxy");
      expect(JSON.stringify(binding?.model)).not.toContain("apiKey");
    }
  });

  it("adapts Anthropic and Codex subscriptions to the same binding contract", () => {
    const anthropic = oauthBinding();
    const codex = oauthBinding({
      modelId: "gpt-5.3-codex",
      apiShape: "openai-codex-responses",
      piProvider: "openai-codex",
      baseUrl: "https://chatgpt.com/backend-api",
    });

    expect(anthropic).toMatchObject({
      authMode: "oauth2",
      runtimeApiKey: "subscription",
      metering: { kind: "inline" },
      model: { id: "claude-sonnet-4-5", api: "anthropic-messages", provider: "anthropic" },
    });
    expect(codex).toMatchObject({
      authMode: "oauth2",
      runtimeApiKey: "subscription",
      metering: { kind: "inline" },
      model: { id: "gpt-5.3-codex", api: "openai-codex-responses", provider: "openai-codex" },
    });
  });

  // claude-code resolves to Pi's `anthropic` records: the record's dialect
  // applies, the platform's refusals last (no fallbacks, no long retention).
  it("gives a claude-code subscription the anthropic record's compat", () => {
    const record = getPiModel("anthropic", "claude-fable-5", "anthropic-messages")!;
    expect(record.compat).toHaveProperty("allowedFallbackModels");
    const { model } = oauthBinding({ modelId: "claude-fable-5", dialect: piModelDialect(record) });
    expect(model.compat).toEqual({ ...record.compat, ...PLATFORM_MODEL_COMPAT });
    expect(model.compat).toMatchObject({ forceAdaptiveThinking: true, allowedFallbackModels: [] });
    expect(model.thinkingLevelMap).toEqual(record.thinkingLevelMap);
  });

  it("gives a codex subscription the openai-codex record's compat", () => {
    const record = getPiModel("openai-codex", "gpt-5.6-sol", "openai-codex-responses")!;
    const { model } = oauthBinding({
      modelId: "gpt-5.6-sol",
      apiShape: "openai-codex-responses",
      piProvider: "openai-codex",
      dialect: piModelDialect(record),
      baseUrl: "https://chatgpt.com/backend-api",
    });
    expect(model.provider).toBe("openai-codex");
    expect(model.compat).toEqual({ ...record.compat, ...PLATFORM_MODEL_COMPAT });
  });

  it("flags a model that declares no window, on both credential modes", () => {
    expect(proxyBinding(orgModel(), "openai")?.windowAssumed).toBeUndefined();
    expect(proxyBinding(orgModel({ contextWindow: null }), "openai")?.windowAssumed).toBe(true);
    expect(oauthBinding().windowAssumed).toBeUndefined();
    expect(oauthBinding({ contextWindow: null }).windowAssumed).toBe(true);
  });

  /**
   * Billing-safety invariant, not a preference. pi-ai defaults
   * `supportsLongCacheRetention` to TRUE on a silent record and then resolves
   * retention from `options.cacheRetention` and `process.env.PI_CACHE_RETENTION`
   * — reachable by whoever configures the API deployment. Anthropic bills a 1h
   * cache write at 2x input while the cost record carries a single `cacheWrite`
   * rate, so an unset flag puts silent under-billing one env var away. Both
   * credential modes must refuse it.
   */
  it("refuses long cache retention on both credential modes", () => {
    const compat = { supportsLongCacheRetention: false };
    expect(proxyBinding(orgModel(), "openai")?.model.compat).toMatchObject(compat);
    expect(oauthBinding().model.compat).toMatchObject(compat);
  });
});
