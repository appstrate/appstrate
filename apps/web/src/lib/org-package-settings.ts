// SPDX-License-Identifier: Apache-2.0

/**
 * A package's settings at the ORGANIZATION level: the defaults a space takes where it sets nothing
 * of its own. Every request body the SPA sends for them lives here as a pure function (the typed
 * client checks shapes, not values). The resolution is the server's (`services/package-settings.ts`);
 * the two picks below only name what a space's launch resolves to, for the screens that warn
 * before it.
 */

import type { ModelGenerationSettings } from "@appstrate/core/model-generation";

/** The wire value for « no proxy at all », distinct from `null` (inherit). */
export const NO_PROXY = "none";

/** A proxy pick as shown: « no proxy » for {@link NO_PROXY}, else the proxy's label, else its id. */
export function proxyLabelOf(
  proxies: readonly { id: string; label: string }[],
  proxyId: string,
  noneLabel: string,
): string {
  return proxyId === NO_PROXY
    ? noneLabel
    : (proxies.find((p) => p.id === proxyId)?.label ?? proxyId);
}

// ─── The organization's writes (`PATCH /api/org-packages/{scope}/{name}/settings`) ───────────────

/** The organization's model pick and its generation settings; an empty generation clears them. */
export function orgModelBody(modelId: string | null, generation: ModelGenerationSettings) {
  return {
    modelId,
    generation_config: Object.keys(generation).length > 0 ? generation : null,
  };
}

export function orgProxyBody(proxyId: string | null) {
  return { proxyId };
}

/** The organization's input values, a whole replacement like the space's input settings. */
export function orgInputsBody(values: Record<string, unknown>) {
  return { values };
}

export function orgBlockBody(blocked: boolean) {
  return { block_user_connections: blocked };
}

// ─── What a space resolves to ────────────────────────────────────────────────────────────────────

/** The model pick a launch in the space resolves to, before the org-wide default: the space's own, else the organization's. */
export function effectiveModelPick(model: {
  modelId: string | null;
  generation: ModelGenerationSettings | null;
  organization: { modelId: string | null; generation: ModelGenerationSettings | null };
}): { modelId: string | null; generation: ModelGenerationSettings | null } {
  // The generation settings go with the layer that names the model (the server's rule).
  const spaceNamesModel = model.modelId !== null || model.generation !== null;
  return {
    modelId: model.modelId ?? model.organization.modelId,
    generation: spaceNamesModel ? model.generation : model.organization.generation,
  };
}

/** The proxy pick a launch in the space resolves to, before the org-wide default. */
export function effectiveProxyPick(proxy: {
  proxyId: string | null;
  organization: { proxyId: string | null };
}): string | null {
  return proxy.proxyId ?? proxy.organization.proxyId;
}
