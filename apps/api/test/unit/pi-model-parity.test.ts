// SPDX-License-Identifier: Apache-2.0

/**
 * Guards that proxying, fed the platform's own inputs, reproduces the request
 * Pi sends the vendor natively, for every model a provider offers — core
 * providers and the codex / claude-code subscriptions alike. "Natively" is
 * Pi's record, looked up by the provider's Pi key; the platform build takes
 * everything from that record except the wire fields (id, baseUrl) and the
 * org's explicit values, which here are the resolved catalog values — Pi's
 * record again. Two documented differences are modelled, not hidden:
 * `PLATFORM_MODEL_COMPAT` wins over the record's compat, and both sides use
 * the client's id (`llmProxyClientTarget`): the preset's on a wire whose body
 * names the model, so quirks Pi keys on `model.id` are out of scope there. On
 * Gemini's wire that id is the upstream one, and the quirks are the point: its
 * parity is with Pi's record untouched.
 *
 * A run's loop, hosted by the platform, builds its model through its bindings
 * (`createPiProxyModelBinding` for a key, `createPiOAuthModelBinding` for a
 * subscription), fed the same resolved values as the run plan carries them: it
 * must land on the same model as the in-process build (chat, CLI) and send Pi's
 * native request.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { ModelProviderDefinition } from "@appstrate/core/module";
import claudeCodeModule from "@appstrate/module-claude-code";
import codexModule from "@appstrate/module-codex";
import {
  RUN_LLM_PROXY_MOUNT,
  llmProxyClientTarget,
  type Api,
  type Model,
} from "@appstrate/runner-pi";
import {
  createPiOAuthModelBinding,
  createPiProxyModelBinding,
} from "@appstrate/runner-pi/model-binding";
import { PLATFORM_MODEL_COMPAT } from "@appstrate/runner-pi/model-compat";
import { buildPiModel, listPiModels, type PiModelSpec } from "@appstrate/runner-pi/pi-model";
import { DEFAULT_MAX_TOKENS } from "@appstrate/core/token-budget";
import coreProvidersModule from "../../src/modules/core-providers/index.ts";
import {
  listCatalogModels,
  lookupCatalogDialect,
  piProviderOf,
} from "../../src/services/model-catalog.ts";
import { resolveCatalogDefaults } from "../../src/services/org-models.ts";
import {
  registerModelProviders,
  resetModelProviders,
} from "../../src/services/model-providers/registry.ts";
import { seedTestModelProviders } from "../helpers/model-providers.ts";
import { capturePayload, recordSpec } from "../../../../packages/runner-pi/src/pi-payload.ts";
import { nativeModel } from "../../../../packages/runner-pi/test/pi-payload.ts";
import { IN_PROCESS_PLATFORM_ORIGIN } from "../../src/services/run-launcher/run-transport.ts";

const ORIGIN = "https://appstrate.test";
const PRESET_ID = "0c6d1f0e-2b1a-4c8e-9d3f-5a7b8c9d0e1f";
const REASONING = [undefined, "medium"] as const;

const providers = [coreProvidersModule, codexModule, claudeCodeModule].flatMap(
  (module) => module.modelProviders!() as ModelProviderDefinition[],
);

/** What the platform hands `buildPiModel`: its Pi key, the record's dialect and resolved catalog values. */
function platformSpec(def: ModelProviderDefinition, modelId: string): PiModelSpec {
  const defaults = resolveCatalogDefaults(def.providerId, modelId);
  const target = llmProxyClientTarget(ORIGIN, {
    id: PRESET_ID,
    modelId,
    apiShape: def.apiShape,
  });
  return {
    id: target?.id ?? modelId,
    dialect: lookupCatalogDialect(def, modelId),
    apiShape: def.apiShape,
    piProvider: piProviderOf(def),
    baseUrl: target?.baseUrl ?? "https://subscription.test",
    reasoning: defaults.reasoning,
    input: defaults.input,
    cost: defaults.cost,
    contextWindow: defaults.contextWindow,
    maxTokens: defaults.maxTokens,
  };
}

/**
 * A hosted run's model: its proxy binding at the run llm-proxy for a model the proxy serves, its
 * subscription binding otherwise, both given the run plan's resolved values.
 */
function hostedModel(def: ModelProviderDefinition, modelId: string): Model<Api> {
  const defaults = resolveCatalogDefaults(def.providerId, modelId);
  const listed = { pi_provider: piProviderOf(def), pi_dialect: lookupCatalogDialect(def, modelId) };
  const resolved = {
    input: defaults.input ?? null,
    contextWindow: defaults.contextWindow ?? null,
    maxTokens: defaults.maxTokens ?? null,
    cost: defaults.cost ?? null,
  };
  const proxied = createPiProxyModelBinding({
    model: {
      ...listed,
      ...resolved,
      id: PRESET_ID,
      modelId,
      apiShape: def.apiShape,
      reasoning: defaults.reasoning ?? null,
    },
    origin: IN_PROCESS_PLATFORM_ORIGIN,
    mintBearer: () => "run-token",
    mount: RUN_LLM_PROXY_MOUNT,
  });
  if (proxied) return proxied.model;
  return createPiOAuthModelBinding(
    {
      ...resolved,
      modelId,
      apiShape: def.apiShape,
      baseUrl: "https://subscription.test",
      reasoning: defaults.reasoning ?? false,
      credentialId: "cred_parity",
      accessToken: "subscription",
    },
    listed,
  ).model;
}

const limitsOf = ({ contextWindow, maxTokens }: Model<Api>) => ({ contextWindow, maxTokens });

/** Everything of a model but its wire fields and its price. */
const shapeOf = (model: Model<Api>) => ({
  ...limitsOf(model),
  name: model.name,
  reasoning: model.reasoning,
  input: model.input,
  thinkingLevelMap: model.thinkingLevelMap,
  compat: model.compat,
});

/** Pi's own record under the wire id, with the platform's refusals on top. */
function nativeReference(
  def: ModelProviderDefinition,
  spec: PiModelSpec,
  modelId: string,
): Model<Api> {
  const record = nativeModel(piProviderOf(def)!, modelId)!;
  expect(record.api).toBe(def.apiShape);
  return { ...record, id: spec.id, compat: { ...record.compat, ...PLATFORM_MODEL_COMPAT } };
}

async function expectParity(def: ModelProviderDefinition, modelId: string) {
  const spec = platformSpec(def, modelId);
  const proxied = buildPiModel(spec);
  // The hosted loop's binding builds the same model: the dialect survives the run plan.
  const hosted = hostedModel(def, modelId);
  expect({ modelId, ...shapeOf(hosted) }).toEqual({ modelId, ...shapeOf(proxied) });
  const native = nativeReference(def, spec, modelId);
  for (const reasoning of REASONING) {
    for (const model of [proxied, hosted]) {
      expect({ modelId, reasoning, payload: await capturePayload(model, reasoning) }).toEqual({
        modelId,
        reasoning,
        payload: await capturePayload(native, reasoning),
      });
    }
  }
}

describe("proxied Pi model payload parity", () => {
  beforeAll(() => {
    resetModelProviders();
    registerModelProviders(providers);
  });
  afterAll(() => seedTestModelProviders());

  it("covers every provider, the subscriptions included", () => {
    const ids = providers.map((p) => p.providerId);
    expect(ids).toEqual(expect.arrayContaining(["anthropic", "codex", "claude-code"]));
    for (const id of ["codex", "claude-code"]) {
      expect(listCatalogModels(providers.find((p) => p.providerId === id)!).length).toBeGreaterThan(
        0,
      );
    }
  });

  for (const def of providers) {
    const modelIds = listCatalogModels(def).map((m) => m.id);
    describe(def.providerId, () => {
      for (const modelId of modelIds) it(modelId, () => expectParity(def, modelId));
    });
  }

  // pi-ai 1.0.4 records a cap equal to the window: no room left for the prompt.
  it("mistral-medium-2604: a record cap filling the window resolves to the default on every path", () => {
    const def = providers.find((p) => p.providerId === "mistral")!;
    const record = nativeModel("mistral", "mistral-medium-2604")!;
    expect(record.maxTokens).toBe(record.contextWindow);
    const expected = { contextWindow: record.contextWindow, maxTokens: DEFAULT_MAX_TOKENS };
    expect(limitsOf(buildPiModel(platformSpec(def, record.id)))).toEqual(expected);
    expect(limitsOf(hostedModel(def, record.id))).toEqual(expected);
  });

  // A custom gateway serving a Claude id borrows the `anthropic` key but is not
  // Anthropic: the record's adaptive thinking would be the wrong dialect.
  it("anthropic-compatible: a claude-* id gets no record of Pi's", async () => {
    const def = providers.find((p) => p.providerId === "anthropic-compatible")!;
    const recorded = nativeModel("anthropic", "claude-sonnet-4-6")!;
    expect(recorded.compat).toMatchObject({ forceAdaptiveThinking: true });

    const model = buildPiModel({ ...platformSpec(def, recorded.id), reasoning: true });
    expect(model.provider).toBe("anthropic");
    expect(model.compat).toEqual({ ...PLATFORM_MODEL_COMPAT });
    const payload = await capturePayload(model, "medium");
    expect(payload).toMatchObject({ thinking: { type: "enabled" } });
    expect(payload).not.toEqual(await capturePayload({ ...recorded, id: model.id }, "medium"));
  });
});

// Pi picks Gemini's request format from the model id: thinking level or budget, an image inside
// a function response or after it, call ids, thought signatures.
describe("Gemini payload parity through the run's binding", () => {
  type Messages = NonNullable<Parameters<typeof capturePayload>[2]>;
  const LEVELS = [undefined, "low", "medium", "high"] as const;

  /** A turn that called a tool, whose result holds an image, as a run on `record` keeps it. */
  function conversation(record: Model<Api>): Messages {
    const usage = {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    return [
      { role: "user", content: "Look at the page.", timestamp: 0 },
      {
        role: "assistant",
        api: record.api,
        provider: record.provider,
        model: record.id,
        usage,
        stopReason: "toolUse",
        timestamp: 0,
        content: [
          { type: "thinking", thinking: "I look.", thinkingSignature: btoa("signature") },
          { type: "toolCall", id: "call_1", name: "screenshot", arguments: { page: 1 } },
        ],
      },
      {
        role: "toolResult",
        toolCallId: "call_1",
        toolName: "screenshot",
        isError: false,
        timestamp: 0,
        content: [
          { type: "text", text: "The page." },
          { type: "image", data: btoa("png"), mimeType: "image/png" },
        ],
      },
    ];
  }

  /** The model a run's loop is given for `record`, listed under the Appstrate id `id`. */
  function boundModel(record: Model<Api>, id: string): Model<Api> {
    const { dialect, ...values } = recordSpec(record);
    return createPiProxyModelBinding({
      model: {
        ...values,
        cost: values.cost ?? null,
        id,
        modelId: record.id,
        apiShape: "google-generative-ai",
        pi_provider: "google",
        pi_dialect: dialect,
      },
      origin: IN_PROCESS_PLATFORM_ORIGIN,
      mintBearer: () => "run-token",
      mount: RUN_LLM_PROXY_MOUNT,
    })!.model;
  }

  const records = listPiModels("google", "google-generative-ai");

  it("covers the generations whose formats differ", () => {
    const ids = records.map(({ id }) => id).join();
    for (const generation of ["gemini-4-", "gemini-3.", "gemini-2.5-"]) {
      expect(ids).toContain(generation);
    }
  });

  for (const record of records) {
    // An alias differs from any other model by its id alone.
    for (const [kind, id] of [
      ["model", PRESET_ID],
      ["alias", "house/fast 100%"],
    ] as const) {
      it(`${record.id}, as ${kind === "alias" ? "an alias" : "a model"}`, async () => {
        const model = boundModel(record, id);
        expect(model.baseUrl).toBe(
          `${IN_PROCESS_PLATFORM_ORIGIN}${RUN_LLM_PROXY_MOUNT}/google-generative-ai/${encodeURIComponent(id)}/v1beta`,
        );
        const messages = conversation(record);
        for (const reasoning of record.reasoning ? LEVELS : [undefined]) {
          expect({ reasoning, payload: await capturePayload(model, reasoning, messages) }).toEqual({
            reasoning,
            payload: await capturePayload(record, reasoning, messages),
          });
        }
      });
    }
  }

  it("would send another format under the Appstrate id", async () => {
    const record = records.find(({ id }) => id.startsWith("gemini-4-"))!;
    const messages = conversation(record);
    expect(await capturePayload({ ...record, id: PRESET_ID }, "medium", messages)).not.toEqual(
      await capturePayload(record, "medium", messages),
    );
  });
});
