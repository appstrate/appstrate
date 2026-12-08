// SPDX-License-Identifier: Apache-2.0

import type { TFunction } from "i18next";
import type { ModelGenerationSettings } from "@appstrate/core/model-generation";

/** Where settings are edited: the organization's level (« Tous les espaces »), or the working space's. */
export type SettingLevel = "space" | "organization";

/** What an unset model, proxy or run size falls back to: in a space the organization's choice, else its default. */
export function inheritedValue<T>(
  level: SettingLevel,
  organization: T | null,
  orgDefault: T | null,
): T | null {
  return level === "space" ? (organization ?? orgDefault) : orgDefault;
}

/** The inherit option of a select, naming what it inherits (« Hériter de l’organisation (X) » in a space). */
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
 * Generation settings come from the level naming the model: a space inheriting the organization's
 * model sets none (the server refuses any sent there).
 */
export function inheritsGeneration(
  level: SettingLevel,
  modelId: string | null,
  organizationModelId: string | null,
): boolean {
  return level === "space" && modelId === null && organizationModelId !== null;
}

/**
 * The editor's draft at mount. An inheriting space's stored generation settings are hidden
 * behind the organization's, so they must not seed a draft a later model pick would reconcile.
 */
export function initialModelDraft(
  level: SettingLevel,
  stored: { modelId: string | null; generation: ModelGenerationSettings },
  organizationModelId: string | null,
): { modelId: string | null; generation: ModelGenerationSettings } {
  return inheritsGeneration(level, stored.modelId, organizationModelId)
    ? { modelId: stored.modelId, generation: {} }
    : stored;
}

/** A space's model write: no generation setting clears them, and none is sent while inheriting. */
export function spaceModelBody(
  draft: { modelId: string | null; generation: ModelGenerationSettings },
  organizationModelId: string | null,
): { modelId: string | null; generation: ModelGenerationSettings | null } {
  const sends =
    !inheritsGeneration("space", draft.modelId, organizationModelId) &&
    Object.keys(draft.generation).length > 0;
  return { modelId: draft.modelId, generation: sends ? draft.generation : null };
}

/** The organization's model write: no generation setting clears them. */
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

/** The server's `resolvePackageSettings`: the model and generation settings a run in the space starts from. */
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

/** The proxy a run in the space starts from: its own, else the organization's. */
export function effectiveProxyId(
  read: { proxyId: string | null; organization: { proxyId: string | null } } | undefined,
): string | null {
  return read ? (read.proxyId ?? read.organization.proxyId) : null;
}
