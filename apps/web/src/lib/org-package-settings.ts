// SPDX-License-Identifier: Apache-2.0

/**
 * A package's settings at the ORGANIZATION level, which every space inherits, and the spaces that
 * replace them. Every request body the SPA sends for either lives here as a pure function (the
 * typed client checks shapes, not values), and so does the reading of `overrides`, so the screens
 * only draw. How the levels combine is the server's rule (`services/package-settings.ts`): nothing
 * here resolves a setting, it only names what each level holds.
 */

import type { ModelGenerationSettings } from "@appstrate/core/model-generation";
import type { components } from "../api/schema";

export type OrgPackageSettings = components["schemas"]["OrgPackageSettings"];
export type SpaceOverride = OrgPackageSettings["overrides"][number];

/** The wire value for « no proxy at all », distinct from `null` (inherit). */
export const NO_PROXY = "none";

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

/** Both members replace their own whole, like the space's input settings. */
export function orgInputsBody(values: Record<string, unknown>, lockedFields: string[]) {
  return { values, locked_fields: lockedFields };
}

export function orgBlockBody(blocked: boolean) {
  return { block_user_connections: blocked };
}

// ─── A space going back to the organization (through the space's own doors) ──────────────────────

/** `PATCH …/model`: clears the space's model AND its generation, which belong together. */
export function spaceModelResetBody() {
  return { modelId: null, generation: null };
}

/** `PUT …/proxy`. */
export function spaceProxyResetBody() {
  return { proxyId: null };
}

/** `PATCH /api/integrations/{packageId}/settings`: the space stops adding the restriction. */
export function spaceBlockResetBody() {
  return { block_user_connections: false };
}

/** The space's own input document, as `input.own` carries it. */
interface OwnInputSettings {
  values: Record<string, unknown>;
  locked_fields: string[];
}

/** `PUT …/input-settings` (a whole replacement): the space's own document without the field's value; its locks are kept. */
export function spaceInputResetBody(own: OwnInputSettings, fieldKey: string): OwnInputSettings {
  const values = { ...own.values };
  delete values[fieldKey];
  return { values, locked_fields: own.locked_fields };
}

/**
 * The space's own input document as the editor saves it: a field the organization locks is left
 * out, value and lock alike (the server refuses a space's value for it, 400 `locked_input_field`).
 */
export function ownInputsBody(
  draft: OwnInputSettings,
  organizationLocked: readonly string[],
): OwnInputSettings {
  const locked = new Set(organizationLocked);
  return {
    values: Object.fromEntries(Object.entries(draft.values).filter(([key]) => !locked.has(key))),
    locked_fields: draft.locked_fields.filter((key) => !locked.has(key)),
  };
}

// ─── The spaces that replace the organization's value ────────────────────────────────────────────

/** A space whose own model pick or generation settings replace the organization's. */
export function modelOverrides(overrides: readonly SpaceOverride[]): SpaceOverride[] {
  return overrides.filter((o) => o.modelId !== undefined || o.generation_config !== undefined);
}

export function proxyOverrides(overrides: readonly SpaceOverride[]): SpaceOverride[] {
  return overrides.filter((o) => o.proxyId !== undefined);
}

/** The spaces that set their own value for the input field `fieldKey`. */
export function inputOverrides(
  overrides: readonly SpaceOverride[],
  fieldKey: string,
): { override: SpaceOverride; value: unknown }[] {
  return overrides.flatMap((override) =>
    override.values && fieldKey in override.values
      ? [{ override, value: override.values[fieldKey] }]
      : [],
  );
}

/** The spaces that block members' personal connections by themselves. */
export function blockOverrides(overrides: readonly SpaceOverride[]): SpaceOverride[] {
  return overrides.filter((o) => o.block_user_connections === true);
}

// ─── What a space reads of the levels above it ───────────────────────────────────────────────────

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
