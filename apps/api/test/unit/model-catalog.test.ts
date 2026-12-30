// SPDX-License-Identifier: Apache-2.0

/**
 * The catalog IS Pi's pinned registry, so real providers and ids are stable
 * until a deliberate Pi bump. The per-model offer is `model-offer.snapshot.test.ts`.
 */

import { describe, expect, it } from "bun:test";
import { classifyTokenPricing } from "@appstrate/afps-runtime/runner";
import type { ModelProviderDefinition } from "@appstrate/core/module";
import type { Api, Model } from "@appstrate/runner-pi";
import { buildPiModel, getPiModel } from "@appstrate/runner-pi/pi-model";
import codexModule, { PRO_PLAN_MODEL_IDS } from "@appstrate/module-codex";
import claudeCodeModule from "@appstrate/module-claude-code";
import coreProvidersModule from "../../src/modules/core-providers/index.ts";
import {
  describeKnownModel,
  listCatalogModels,
  lookupCatalogDialect,
  lookupCatalogModel,
  modelGeneration,
  piProviderOf,
  restrictsToOffer,
  toCatalogEntry,
} from "../../src/services/model-catalog.ts";

const providers = coreProvidersModule.modelProviders!() as ModelProviderDefinition[];
const codex = codexModule.modelProviders!()[0]!;
const claudeCode = claudeCodeModule.modelProviders!()[0]!;
const provider = (id: string) => providers.find((p) => p.providerId === id)!;
const GATEWAYS = ["openai-compatible", "anthropic-compatible"];

function record(piProvider: string, id: string, api: string): Model<Api> {
  const found = getPiModel(piProvider, id, api);
  if (!found) throw new Error(`Pi has no ${piProvider}/${id} on ${api}`);
  return found;
}

describe("offer", () => {
  it("offers nothing through a user-described gateway", () => {
    for (const id of GATEWAYS) {
      expect(piProviderOf(provider(id))).toBeNull();
      expect(listCatalogModels(provider(id))).toEqual([]);
      expect(lookupCatalogModel(provider(id), "gpt-5.5")).toBeNull();
    }
  });

  it("keeps Codex's Pro-plan models selectable", () => {
    const offered = listCatalogModels(codex).map((m) => m.id);
    for (const id of PRO_PLAN_MODEL_IDS) expect(offered).toContain(id);
  });

  it("features the newest Claude of each family Pi records", () => {
    const newest = (family: string) =>
      listCatalogModels(claudeCode)
        .map((m) => m.id)
        .filter((id) => new RegExp(`^claude-${family}-\\d+(-\\d)?$`).test(id))
        .sort((a, b) => b.localeCompare(a, "en", { numeric: true }))[0];
    expect(claudeCode.featuredModels).toEqual(
      ["opus", "sonnet", "haiku", "fable"].map((family) => newest(family)!),
    );
  });

  it("looks a model up on the provider's own api shape only", () => {
    const anthropic = provider("anthropic");
    expect(lookupCatalogModel(anthropic, "claude-opus-5")?.label).toBe("Claude Opus 5");
    expect(lookupCatalogModel(anthropic, "no-such-model")).toBeNull();
    // Pi records these Fireworks ids on anthropic-messages only.
    expect(
      lookupCatalogModel(provider("fireworks-ai"), "accounts/fireworks/models/kimi-k2p6"),
    ).toBeNull();
  });
});

describe("lookupCatalogDialect through a gateway", () => {
  const dialectOf = (modelId: string, providerId = "anthropic-compatible") =>
    lookupCatalogDialect(provider(providerId), modelId);

  it("reads how a Claude thinks from Anthropic's record, however the gateway names it", () => {
    const { name, thinkingLevelMap } = record(
      "anthropic",
      "claude-sonnet-5-5",
      "anthropic-messages",
    );
    for (const id of [
      "claude-sonnet-5-5",
      "claude-sonnet-5-5@20260901",
      "anthropic/claude-sonnet-5.5",
      "ca.anthropic.claude-sonnet-5-5",
      "us.anthropic.claude-sonnet-5-5-20260901-v1:0",
    ]) {
      expect({ id, dialect: dialectOf(id) }).toEqual({
        id,
        dialect: {
          name,
          thinkingLevelMap: thinkingLevelMap as Record<string, string | null>,
          compat: { forceAdaptiveThinking: true, supportsTemperature: false },
        },
      });
    }
    expect(dialectOf("anthropic.claude-sonnet-5-20260601-v1:0")?.name).toBe(
      record("anthropic", "claude-sonnet-5", "anthropic-messages").name,
    );
  });

  // Pinned by name: which Claudes refuse a token budget is Anthropic's rule, read off Pi's records.
  it("covers every Claude that refuses a token budget, and no older one", () => {
    const covered = listCatalogModels(provider("anthropic"), "bundled")
      .map((m) => m.id)
      .filter((id) => dialectOf(id) !== null);
    expect(covered.sort()).toEqual([
      "claude-fable-5",
      "claude-fable-5-1",
      "claude-fable-5-2",
      "claude-haiku-5-5",
      "claude-opus-4-7",
      "claude-opus-4-8",
      "claude-opus-5",
      "claude-opus-5-5",
      "claude-opus-5-6",
      "claude-sonnet-5",
      "claude-sonnet-5-5",
      "claude-sonnet-5-6",
    ]);
  });

  it("gives each of them the controls it has at Anthropic", () => {
    for (const { id, generation } of listCatalogModels(provider("anthropic"), "bundled")) {
      const dialect = dialectOf(id);
      if (!dialect) continue;
      const served = buildPiModel({
        id,
        dialect,
        apiShape: "anthropic-messages",
        baseUrl: "",
        reasoning: true,
      });
      expect({ id, generation: modelGeneration(served) }).toEqual({ id, generation });
    }
  });

  it("knows nothing of another model, an unknown Claude, or another protocol", () => {
    for (const id of [
      "deepseek-v4-pro",
      "my-model",
      "claude-latest",
      "claude-sonnet-99",
      "claude-3-5-sonnet-20241022",
      "claude-opus-4-20250514",
      "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
    ]) {
      expect({ id, dialect: dialectOf(id) }).toEqual({ id, dialect: null });
    }
    expect(dialectOf("claude-sonnet-5-5", "openai-compatible")).toBeNull();
  });
});

describe("restrictsToOffer", () => {
  it("binds a named provider to its offer", () => {
    expect(restrictsToOffer(provider("anthropic"))).toBe(true);
    expect(restrictsToOffer(codex)).toBe(true);
  });

  it("leaves a provider searched live open", () => {
    expect(restrictsToOffer(provider("openrouter"))).toBe(false);
  });

  it("leaves a user-described gateway open", () => {
    for (const id of GATEWAYS) expect(restrictsToOffer(provider(id))).toBe(false);
  });

  it("reads the declaration, not an empty featured list", () => {
    const featuresNothing: ModelProviderDefinition = {
      ...provider("anthropic"),
      featuredModels: [],
    };
    expect(restrictsToOffer(featuresNothing)).toBe(true);
  });
});

describe("toCatalogEntry", () => {
  it("derives Claude Opus 5's adaptive thinking, levels and temperature from Pi", () => {
    const entry = toCatalogEntry(record("anthropic", "claude-opus-5", "anthropic-messages"));
    expect(entry.label).toBe("Claude Opus 5");
    expect(entry.capabilities).toEqual(["text", "image", "reasoning"]);
    expect(entry.generation?.reasoning.adaptive).toBe(true);
    // Pi 1.5.2's record dropped `thinkingLevelMap.off: null` (1.1.0 carried
    // `{ off: null, xhigh, max }`, 1.5.2 `{ xhigh, max }`): `off` is offered.
    expect(entry.generation?.reasoning.levels).toEqual({
      off: "supported",
      minimal: "supported",
      low: "supported",
      medium: "supported",
      high: "supported",
      xhigh: "supported",
      max: "supported",
    });
    // `supportsTemperature: false` on the record.
    expect(entry.generation?.temperature).toBe("unsupported");
  });

  it("keeps temperature on a Claude that accepts it, never alongside thinking", () => {
    const entry = toCatalogEntry(record("anthropic", "claude-opus-4-5", "anthropic-messages"));
    expect(entry.generation?.temperature).toBe("supported");
    expect(entry.generation?.reasoning.temperature_compatible).toBe("unsupported");
    expect(entry.generation?.reasoning.adaptive).toBe(false);
  });

  it("refuses temperature on a reasoning model behind a Responses API", () => {
    const gpt = toCatalogEntry(record("openai", "gpt-5.5", "openai-responses"));
    expect(gpt.generation?.temperature).toBe("unsupported");
    expect(gpt.generation?.reasoning.temperature_compatible).toBeUndefined();
    expect(gpt.generation?.reasoning.adaptive).toBeNull();
    const codex = toCatalogEntry(record("openai-codex", "gpt-5.6-sol", "openai-codex-responses"));
    expect(codex.generation?.temperature).toBe("unsupported");
    // A non-reasoning Responses model keeps it.
    const gpt4o = toCatalogEntry(record("openai", "gpt-4o", "openai-responses"));
    expect(gpt4o.generation?.temperature).toBe("supported");
    expect(gpt4o.generation?.reasoning.supported).toBe("unsupported");
    expect(gpt4o.generation?.reasoning.levels).toEqual({
      off: "supported",
      minimal: "unsupported",
      low: "unsupported",
      medium: "unsupported",
      high: "unsupported",
      xhigh: "unsupported",
      max: "unsupported",
    });
  });

  it("carries Pi's long-context price tiers", () => {
    const gpt = record("openai", "gpt-5.5", "openai-responses");
    expect(gpt.cost.tiers?.length).toBeGreaterThan(0);
    expect(toCatalogEntry(gpt).cost?.tiers).toEqual(gpt.cost.tiers!);
  });

  it("drops a response cap that would fill the whole context window", () => {
    const grok = record("xai", "grok-4.6", "openai-responses");
    expect(grok.maxTokens).toBeGreaterThanOrEqual(grok.contextWindow);
    expect(toCatalogEntry(grok).maxTokens).toBeNull();
  });

  const synthetic = (id: string): Model<Api> =>
    ({
      id,
      name: id,
      api: "openai-completions",
      provider: "openrouter",
      baseUrl: "https://example.test",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 1000,
      maxTokens: 100,
    }) as Model<Api>;

  it("reads an all-zero price as unpriced", () => {
    expect(toCatalogEntry(synthetic("vendor/model")).cost).toBeNull();
  });

  it("reads a negative (variable) rate as unpriced", () => {
    const variable = synthetic("vendor/model");
    variable.cost = { ...variable.cost, input: -1_000_000, output: -1_000_000 };
    expect(toCatalogEntry(variable).cost).toBeNull();
    const tiered = synthetic("vendor/model");
    tiered.cost = {
      input: 1,
      output: 2,
      cacheRead: 0,
      cacheWrite: 0,
      tiers: [{ inputTokensAbove: 1000, input: -1, output: 2, cacheRead: 0, cacheWrite: 0 }],
    };
    expect(toCatalogEntry(tiered).cost).toBeNull();
  });

  it("leaves OpenRouter's variably priced router unpriced", () => {
    const auto = record("openrouter", "openrouter/auto", "openai-completions");
    // Pi 1.1.0 priced the router at -1e6 (variable); Pi 1.5.2 records all
    // zeros. Either reads as unpriced (negative rates: the synthetic case above).
    expect(auto.cost.input).toBeLessThanOrEqual(0);
    expect(toCatalogEntry(auto).cost).toBeNull();
  });

  it("leaves an unknown cache-read rate absent on a priced model", () => {
    const paid = synthetic("vendor/model");
    paid.cost = { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 };
    const { cost } = toCatalogEntry(paid);
    expect(cost).toEqual({ input: 1, output: 2, cacheWrite: 0 });
    const cached = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 90 };
    expect(classifyTokenPricing(cached, cost)).toBe("partial");
    expect(classifyTokenPricing({ input_tokens: 10, output_tokens: 5 }, cost)).toBe("priced");
  });

  it("reads an all-zero price on a `:free` id as a real zero price", () => {
    expect(toCatalogEntry(synthetic("vendor/model:free")).cost).toEqual({
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
    });
  });
});

describe("describeKnownModel", () => {
  it("describes an id any Pi provider records, without its price", () => {
    const described = describeKnownModel("claude-opus-5");
    expect(described?.label).toBe("Claude Opus 5");
    expect(described).not.toHaveProperty("cost");
  });

  it("returns null for an id Pi does not know", () => {
    expect(describeKnownModel("definitely-not-a-model")).toBeNull();
  });
});

describe("catalog invariants over every core provider's offer", () => {
  const entries = providers.flatMap((def) =>
    listCatalogModels(def).map((m) => ({ key: `${def.providerId}:${m.id}`, ...m })),
  );

  it("never pairs a response cap with the whole context window", () => {
    expect(
      entries
        .filter((e) => e.maxTokens !== null && e.maxTokens >= e.contextWindow)
        .map((e) => e.key),
    ).toEqual([]);
  });

  it("never advertises reasoning without a selectable effort", () => {
    expect(
      entries
        .filter(
          (e) =>
            e.generation?.reasoning.supported === "supported" &&
            !Object.entries(e.generation.reasoning.levels).some(
              ([level, support]) => level !== "off" && support === "supported",
            ),
        )
        .map((e) => e.key),
    ).toEqual([]);
  });
});
