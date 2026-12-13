// SPDX-License-Identifier: Apache-2.0

/**
 * Model Providers — runtime execution registry.
 *
 * Single source of truth for every LLM model provider Appstrate knows
 * about at runtime. The registry is **populated at boot** from module
 * contributions: every loaded module's `modelProviders()` hook is
 * collected and registered here. The three core API-key providers (openai,
 * anthropic, openai-compatible) ship as the `core-providers` module;
 * OAuth-flavoured providers ship as opt-in workspace modules
 * (`@appstrate/module-*`) or external npm specifiers. There is no in-code
 * seed.
 *
 * Lookups during the request hot path (token resolver, llm-proxy,
 * credential refresh sweep) MUST go through this registry — never reach into a
 * module's internal state directly. The provider id is the only stable
 * identifier between the DB row and the runtime.
 *
 * Why a runtime registry and not "ask the module loader each time": the
 * loader returns a fresh array on each call (collation across all
 * modules); the runtime registry indexes by id and stays cheap. Also,
 * future contributors can register providers programmatically without
 * being modules (e.g. test fixtures, ad-hoc OEM bundles) by calling
 * `registerModelProvider()` directly.
 */

import type { ModelProviderDefinition } from "@appstrate/core/module";
import { isAliasClientShape } from "@appstrate/core/model-swap";
import { LLM_PROXY_ROUTES, isProxiedApiShape } from "@appstrate/runner-pi/llm-proxy-routes";
import { listCatalogModels, lookupCatalogModel, piProviderOf } from "../model-catalog.ts";

// ---------------------------------------------------------------------------
// Singleton state
// ---------------------------------------------------------------------------

const _byId = new Map<string, ModelProviderDefinition>();

// ---------------------------------------------------------------------------
// Registration (called at boot — must be idempotent within a single process)
// ---------------------------------------------------------------------------

/**
 * Register one model provider definition.
 *
 * Throws on duplicate `providerId`. Provider ids must be globally unique
 * because they identify DB credential rows; a silent overwrite would mean
 * one of the two definitions is unreachable at lookup time, which is
 * exactly the class of bug the module-loader guards against for Drizzle
 * tables and Better Auth model names.
 *
 * Also throws when an `authMode: "oauth2"` provider omits
 * `modelDiscovery: { mode: "static" }` — see {@link assertSubscriptionNeverEnumerated} —
 * when an api-key provider's shape is not one the LLM proxy serves — see
 * {@link assertApiKeyShapeProxied} — when any provider declares the alias
 * client dialect — see {@link assertNotAliasClientShape} — and when two providers would share a
 * family no registered provider stands for — see {@link assertOneConfigurationProviderPerFamily}.
 */
export function registerModelProvider(def: ModelProviderDefinition): void {
  registerModelProviders([def]);
}

/**
 * Bulk-register from a contribution array (e.g. `getModuleModelProviders()`). Each entry is
 * checked on its own first, then the family rule over the registry plus the whole batch (a
 * family's own provider may come after its members); nothing is registered unless all pass.
 */
export function registerModelProviders(defs: readonly ModelProviderDefinition[]): void {
  const batch = new Set<string>();
  for (const def of defs) {
    assertRegistrable(def, batch);
    batch.add(def.providerId);
  }
  assertOneConfigurationProviderPerFamily([..._byId.values(), ...defs]);
  for (const def of defs) _byId.set(def.providerId, def);
}

function assertRegistrable(def: ModelProviderDefinition, batch: ReadonlySet<string>): void {
  if (_byId.has(def.providerId) || batch.has(def.providerId)) {
    throw new Error(
      `Model provider ${JSON.stringify(def.providerId)} is already registered. ` +
        `Provider ids must be unique — the second definition would silently shadow the first.`,
    );
  }
  assertSubscriptionNeverEnumerated(def);
  assertApiKeyShapeProxied(def);
  assertNotAliasClientShape(def);
  validateCatalogReferences(def);
  assertInferenceProbeable(def);
}

/**
 * An oauth2 credential is a subscription token, and
 * `docs/architecture/SUBSCRIPTION_COMPLIANCE.md` allows no platform-side
 * request on one. Only `modelDiscovery: { mode: "static" }` keeps the listing
 * path from sending it upstream, so declaring it is checked at boot.
 */
function assertSubscriptionNeverEnumerated(def: ModelProviderDefinition): void {
  if (def.authMode === "oauth2" && def.modelDiscovery?.mode !== "static") {
    throw new Error(
      `Model provider ${JSON.stringify(def.providerId)} is an oauth2 (subscription) provider ` +
        `and must declare modelDiscovery: { mode: "static" }. A subscription provider's models ` +
        `are never enumerated by the platform — without it, model discovery would spend the ` +
        `user's access token on an upstream model listing.`,
    );
  }
}

/**
 * Every api-key model, platform-provided or an org's own, is served to runs by
 * the LLM proxy, so an api-key provider's shape must be one the proxy routes.
 */
function assertApiKeyShapeProxied(def: ModelProviderDefinition): void {
  if (def.authMode === "api_key" && !isProxiedApiShape(def.apiShape)) {
    throw new Error(
      `Model provider ${JSON.stringify(def.providerId)} is an api_key provider on apiShape ` +
        `${JSON.stringify(def.apiShape)}, which the platform LLM proxy does not serve ` +
        `(served: ${Object.keys(LLM_PROXY_ROUTES).join(", ")}).`,
    );
  }
}

/**
 * `pi-messages` is pi-ai's vendor-neutral dialect (`ALIAS_CLIENT_API_SHAPE`), never a
 * vendor protocol: no provider declares it, whatever the auth mode.
 */
function assertNotAliasClientShape(def: ModelProviderDefinition): void {
  if (isAliasClientShape(def.apiShape)) {
    throw new Error(
      `Model provider ${JSON.stringify(def.providerId)} declares apiShape ` +
        `${JSON.stringify(def.apiShape)}, the client dialect of aliased runs — not a vendor ` +
        `protocol a provider can serve.`,
    );
  }
}

/** `validateKeyByInference` speaks `openai-completions` and calls a model of the offer. */
function assertInferenceProbeable(def: ModelProviderDefinition): void {
  if (!def.publicModelListing) return;
  if (def.apiShape !== "openai-completions") {
    throw new Error(
      `Model provider ${JSON.stringify(def.providerId)} declares publicModelListing on ` +
        `apiShape ${JSON.stringify(def.apiShape)}; the inference probe that replaces the listing ` +
        `speaks openai-completions only.`,
    );
  }
  if (listCatalogModels(def, "bundled").length === 0) {
    throw new Error(
      `Model provider ${JSON.stringify(def.providerId)} declares publicModelListing but its ` +
        `offer is empty; the inference probe needs a model to call.`,
    );
  }
}

/**
 * Boot-time check that every featured id is in the provider's offer (Pi's
 * records of its Pi provider on its `apiShape`). Pi's registry is pinned with
 * the SDK version, so a failure here is a declaration error (or a deliberate
 * Pi bump dropping a model), never refreshed data.
 */
function validateCatalogReferences(def: ModelProviderDefinition): void {
  for (const modelId of def.featuredModels) {
    if (!lookupCatalogModel(def, modelId, "bundled")) {
      throw new Error(
        `Model provider ${JSON.stringify(def.providerId)} features ${JSON.stringify(modelId)}, ` +
          `which is not in its offer (Pi provider ${JSON.stringify(piProviderOf(def))} on ` +
          `${JSON.stringify(def.apiShape)}). Featured ids must be offered — drop the entry.`,
      );
    }
  }
}

/** The catalog family a provider's models belong to (a wrapper serves its catalog provider's ids). */
export function catalogFamilyOf(providerId: string): string {
  const def = _byId.get(providerId);
  return def ? familyOf(def) : providerId;
}

function familyOf(def: ModelProviderDefinition): string {
  return def.catalogProviderId ?? def.providerId;
}

/**
 * A configuration is stored under its family's provider (`configProviderOf`) and accepts every
 * connection of that family (`connectionFitsConfig`). Both agree only if a family that is no
 * registered provider (`openai-codex`) has a single member: with two, each would store
 * configurations of its own that accept the other's connections.
 */
function assertOneConfigurationProviderPerFamily(defs: readonly ModelProviderDefinition[]): void {
  const registered = new Set(defs.map((def) => def.providerId));
  const members = new Map<string, string[]>();
  for (const def of defs) {
    const family = familyOf(def);
    if (registered.has(family)) continue;
    const list = members.get(family) ?? [];
    list.push(def.providerId);
    members.set(family, list);
  }
  for (const [family, ids] of members) {
    if (ids.length > 1) {
      throw new Error(
        `Model providers ${ids.map((id) => JSON.stringify(id)).join(", ")} share the catalog ` +
          `family ${JSON.stringify(family)}, which is no registered provider: their ` +
          `configurations could not be told apart. Register ${JSON.stringify(family)} itself, or ` +
          `give them distinct families.`,
      );
    }
  }
}

/**
 * Reset the registry. **Test-only** — never called in production. The
 * module loader has its own `resetModules()`; this is its model-provider
 * counterpart for unit tests that reuse the registry across cases.
 */
export function resetModelProviders(): void {
  _byId.clear();
}

// ---------------------------------------------------------------------------
// Lookups (runtime hot path — keep O(1))
// ---------------------------------------------------------------------------

/** Returns the runtime config for a model provider, or null if unknown. */
export function getModelProvider(providerId: string): ModelProviderDefinition | null {
  return _byId.get(providerId) ?? null;
}

/** True iff the id resolves to an OAuth model provider. */
export function isOAuthModelProvider(providerId: string): boolean {
  const def = _byId.get(providerId);
  return def?.authMode === "oauth2";
}

/** Iterate all registered model providers (insertion order). */
export function listModelProviders(): readonly ModelProviderDefinition[] {
  return Array.from(_byId.values());
}
