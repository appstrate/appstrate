// SPDX-License-Identifier: Apache-2.0

import type { TFunction } from "i18next";
import type { ModelGenerationSettings } from "@appstrate/core/model-generation";

/**
 * Where an agent's or an integration's settings are edited: the organization's level, which every
 * space inherits (« Tous les espaces »), or the working space's own.
 */
export type SettingLevel = "space" | "organization";

/**
 * What a model, proxy or run size left unset at `level` falls back to: in a space, the
 * organization's choice for the package, else its default; at the organization's level, its default.
 */
export function inheritedValue<T>(
  level: SettingLevel,
  organization: T | null,
  orgDefault: T | null,
): T | null {
  return level === "space" ? (organization ?? orgDefault) : orgDefault;
}

/**
 * The inherit option of a model, proxy or run size select, naming what it inherits (`inherited`,
 * from {@link inheritedValue}; null when nothing): « Hériter de l’organisation (X) » in a space,
 * « Hériter (X) » at the organization's level.
 */
export function inheritOptionLabel(
  t: TFunction,
  level: SettingLevel,
  inherited: string | null,
): string {
  const name = inherited ?? t("detail.configuration.inheritNothing", { ns: "agents" });
  return t(
    level === "space"
      ? "detail.configuration.inheritOrganization"
      : "detail.configuration.inheritDefault",
    { ns: "agents", name },
  );
}

/**
 * Whether a model left unset at `level` takes its generation settings from the organization:
 * they come from the level naming the model, so a space inheriting the organization's own model
 * sets none (the server refuses any sent there).
 */
export function inheritsGeneration(
  level: SettingLevel,
  modelId: string | null,
  organizationModelId: string | null,
): boolean {
  return level === "space" && modelId === null && organizationModelId !== null;
}

/**
 * A space's model write from the editor's draft: no generation setting clears them, and none is
 * sent while the space inherits them (see {@link inheritsGeneration}).
 */
export function spaceModelBody(
  draft: { modelId: string | null; generation: ModelGenerationSettings },
  organizationModelId: string | null,
): { modelId: string | null; generation: ModelGenerationSettings | null } {
  const sends =
    !inheritsGeneration("space", draft.modelId, organizationModelId) &&
    Object.keys(draft.generation).length > 0;
  return { modelId: draft.modelId, generation: sends ? draft.generation : null };
}

/** The organization's model write from the editor's draft: no generation setting clears them. */
export function orgModelBody(draft: {
  modelId: string | null;
  generation: ModelGenerationSettings;
}): { modelId: string | null; generation_config: ModelGenerationSettings | null } {
  return {
    modelId: draft.modelId,
    generation_config: Object.keys(draft.generation).length > 0 ? draft.generation : null,
  };
}

/** A space's model read: its own choice beside the organization's (`GET …/model`). */
interface SpaceModelRead {
  modelId: string | null;
  generation: ModelGenerationSettings | null;
  organization: { modelId: string | null; generation: ModelGenerationSettings | null };
}

/**
 * The model and generation settings a run in the space starts from, before the org-wide default
 * (`null` model): the space's model, else the organization's; the generation settings of the level
 * naming the model, else the space's own, else the organization's. The server's rule,
 * `resolvePackageSettings`.
 */
export function effectiveModelSetting(read: SpaceModelRead | undefined): {
  modelId: string | null;
  generation: ModelGenerationSettings | null;
} {
  if (!read) return { modelId: null, generation: null };
  const { organization } = read;
  return {
    modelId: read.modelId ?? organization.modelId,
    generation: inheritsGeneration("space", read.modelId, organization.modelId)
      ? organization.generation
      : read.modelId === null
        ? (read.generation ?? organization.generation)
        : read.generation,
  };
}

/** The proxy a run in the space starts from, before the org-wide default: its own, else the organization's. */
export function effectiveProxyId(
  read: { proxyId: string | null; organization: { proxyId: string | null } } | undefined,
): string | null {
  return read ? (read.proxyId ?? read.organization.proxyId) : null;
}
