// SPDX-License-Identifier: Apache-2.0

/**
 * The platform model catalog: Pi's builtin registry, pinned with the
 * `@earendil-works/pi-ai` version. It is the only source of per-model
 * metadata (label, limits, capabilities, generation controls) and of the
 * catalog price.
 *
 * A provider definition's OFFER is the records of its Pi provider
 * (`catalogProviderId ?? providerId`) served over its `apiShape`. A
 * definition naming no Pi provider (the user-described gateways) offers
 * nothing — its ids are free-form.
 *
 * The live catalog (`model-catalog-overlay.ts`) adds the records a later Pi
 * registry holds and the pinned code can serve, never replacing a bundled one.
 */

import type { CatalogModelEntry } from "@appstrate/shared-types";
import type { ModelCost, ModelProviderDefinition } from "@appstrate/core/module";
import type { PiModelDialect } from "@appstrate/core/sidecar-types";
import {
  MODEL_REASONING_LEVELS,
  type ModelCapabilitySupport,
  type ModelGenerationCapabilities,
} from "@appstrate/core/model-generation";
import type { Api, Model } from "@appstrate/runner-pi";
import {
  findPiModelsById,
  getPiModel,
  isPiProvider,
  listPiModels,
  piModelDialect,
  piReasoningLevels,
  usableRecordMaxTokens,
} from "@appstrate/runner-pi/pi-model";
import { piReasoningOff } from "@appstrate/runner-pi/pi-reasoning-off";
import { findOverlayModelsById, listOverlayModels } from "./model-catalog-overlay.ts";
import { hasLiveModelSearch } from "./model-search.ts";

type CatalogProvider = Pick<
  ModelProviderDefinition,
  "providerId" | "catalogProviderId" | "apiShape"
>;

/**
 * The bundled registry alone, or it and the live catalog. Boot rules and
 * system models read `bundled`: remote data decides neither whether an
 * instance starts nor what a model the platform pays for costs.
 */
export type CatalogScope = "bundled" | "all";

/** The Pi builtin provider a definition resolves against, or null for a gateway. */
export function piProviderOf(
  def: Pick<CatalogProvider, "providerId" | "catalogProviderId">,
): string | null {
  const key = def.catalogProviderId ?? def.providerId;
  return isPiProvider(key) ? key : null;
}

/**
 * Whether a model bound to this provider must be in its offer: not for a
 * gateway (no Pi provider) nor for a provider searched live.
 */
export function restrictsToOffer(def: CatalogProvider): boolean {
  return piProviderOf(def) !== null && !hasLiveModelSearch(def.providerId);
}

function catalogRecord(
  def: CatalogProvider,
  modelId: string,
  scope: CatalogScope,
): Model<Api> | undefined {
  const provider = piProviderOf(def);
  if (!provider) return undefined;
  const bundled = getPiModel(provider, modelId, def.apiShape);
  if (bundled || scope === "bundled") return bundled;
  return listOverlayModels(provider, def.apiShape).find((record) => record.id === modelId);
}

export function listCatalogModels(
  def: CatalogProvider,
  scope: CatalogScope = "all",
): Array<CatalogModelEntry & { id: string }> {
  const provider = piProviderOf(def);
  if (!provider) return [];
  return [
    ...listPiModels(provider, def.apiShape),
    ...(scope === "all" ? listOverlayModels(provider, def.apiShape) : []),
  ].map((record) => ({ id: record.id, ...toCatalogEntry(record) }));
}

export function lookupCatalogModel(
  def: CatalogProvider,
  modelId: string,
  scope: CatalogScope = "all",
): CatalogModelEntry | null {
  const record = catalogRecord(def, modelId, scope);
  return record ? toCatalogEntry(record) : null;
}

/** The dialect of the provider's record of `modelId`, else of the Claude a gateway serves, or null. */
export function lookupCatalogDialect(
  def: CatalogProvider,
  modelId: string,
  scope: CatalogScope = "all",
): PiModelDialect | null {
  const record = catalogRecord(def, modelId, scope);
  return record ? piModelDialect(record) : gatewayClaudeDialect(def, modelId, scope);
}

const ANTHROPIC = { providerId: "anthropic", apiShape: "anthropic-messages" } as const;

/** Anthropic's own id inside a gateway's: `ca.anthropic.claude-sonnet-5-5`, `anthropic/claude-sonnet-5.5`. */
const CLAUDE_ID = /claude-[a-z]+-\d+(?:[.-]\d{1,2})?(?!\d)/;

/**
 * Claude 4.7 and later refuse the token budget Pi asks a model without a dialect to think with,
 * wherever they are served. Pi's record says so by forcing adaptive thinking at the `xhigh` effort
 * those models introduced; Claude 4.6 takes both forms and keeps the budget.
 *
 * Only what shapes thinking and temperature is borrowed. The record's other `compat` keys turn on
 * `anthropic-beta` features, whose fields the model refuses once a gateway drops that header.
 */
function gatewayClaudeDialect(
  def: CatalogProvider,
  modelId: string,
  scope: CatalogScope,
): PiModelDialect | null {
  if (piProviderOf(def) !== null || def.apiShape !== ANTHROPIC.apiShape) return null;
  const claudeId = CLAUDE_ID.exec(modelId)?.[0].replace(".", "-");
  const record = claudeId ? catalogRecord(ANTHROPIC, claudeId, scope) : undefined;
  if (!record?.thinkingLevelMap?.xhigh) return null;
  const { forceAdaptiveThinking, supportsTemperature } = (record.compat ?? {}) as AnthropicCompat;
  if (!forceAdaptiveThinking) return null;
  return {
    name: record.name,
    thinkingLevelMap: record.thinkingLevelMap,
    compat: {
      forceAdaptiveThinking,
      ...(supportsTemperature === false && { supportsTemperature }),
    },
  };
}

/**
 * What any Pi provider records about `modelId` — never its price: an endpoint
 * serving a vendor's id is not billed at the vendor's rate.
 */
export function describeKnownModel(modelId: string): Omit<CatalogModelEntry, "cost"> | null {
  const record = findPiModelsById(modelId)[0] ?? findOverlayModelsById(modelId)[0];
  if (!record) return null;
  const { cost: _cost, ...described } = toCatalogEntry(record);
  return described;
}

export function toCatalogEntry(record: Model<Api>): CatalogModelEntry {
  return {
    label: record.name,
    contextWindow: record.contextWindow,
    maxTokens: usableRecordMaxTokens(record),
    capabilities: [...record.input, ...(record.reasoning ? ["reasoning"] : [])],
    generation: modelGeneration(record),
    cost: costOf(record),
  };
}

/**
 * Unpriced: Pi writes zero for a price it does not know (only a `:free` id is
 * really free) and a negative rate for a variable one (OpenRouter's `auto`).
 * An unknown cache-read rate alone stays ABSENT, never `0`:
 * `classifyTokenPricing` reads a stored `0` as a real (free) price.
 */
function costOf(record: Model<Api>): ModelCost | null {
  const { input, output, cacheRead, cacheWrite, tiers } = record.cost;
  const rates = [input, output, cacheRead, cacheWrite];
  const tierRates = (tiers ?? []).flatMap((t) => [t.input, t.output, t.cacheRead, t.cacheWrite]);
  if ([...rates, ...tierRates].some((rate) => rate < 0)) return null;
  const free = record.id.endsWith(":free");
  if (rates.every((rate) => rate === 0) && !free) return null;
  return {
    input,
    output,
    ...(cacheRead > 0 || free ? { cacheRead } : {}),
    cacheWrite,
    ...(tiers?.length ? { tiers: tiers.map((tier) => ({ ...tier })) } : {}),
  };
}

const RESPONSES_APIS: ReadonlySet<string> = new Set(["openai-responses", "openai-codex-responses"]);

interface AnthropicCompat {
  supportsTemperature?: boolean;
  supportsMidConvoEffort?: boolean;
  forceAdaptiveThinking?: boolean;
}

/**
 * Anthropic: the temperature Pi sends (`supportsTemperature`, never with
 * mid-conversation effort, never while thinking) and adaptive thinking.
 * Responses APIs: a reasoning model takes no temperature.
 * `off`: what Pi puts on the wire for level `off` on this record.
 */
export function modelGeneration(record: Model<Api>): ModelGenerationCapabilities {
  const anthropic = record.api === "anthropic-messages";
  const compat = (anthropic ? record.compat : undefined) as AnthropicCompat | undefined;
  const temperatureSupported = anthropic
    ? (compat?.supportsTemperature ?? true) && compat?.supportsMidConvoEffort !== true
    : !(record.reasoning && RESPONSES_APIS.has(record.api));
  const levels = new Set<string>(piReasoningLevels(record));
  const support = (on: boolean): ModelCapabilitySupport => (on ? "supported" : "unsupported");
  const off = piReasoningOff(record);
  return {
    temperature: support(temperatureSupported),
    reasoning: {
      supported: support(record.reasoning),
      ...(record.reasoning && temperatureSupported
        ? { temperature_compatible: support(!anthropic) }
        : {}),
      adaptive: anthropic ? compat?.forceAdaptiveThinking === true : null,
      levels: Object.fromEntries(
        MODEL_REASONING_LEVELS.map((level) => [level, support(levels.has(level))]),
      ),
      ...(off ? { off } : {}),
    },
  };
}
