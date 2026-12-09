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
  return t(
    level === "space"
      ? "detail.configuration.inheritOrganization"
      : "detail.configuration.inheritDefault",
    { ns: "agents", name: inheritedName(t, inherited) },
  );
}

function inheritedName(t: TFunction, inherited: string | null): string {
  return inherited ?? t("detail.configuration.inheritNothing", { ns: "agents" });
}

/** A space the caller may see, as the organization's settings read names it. */
export interface NamedSpace {
  id: string;
  name: string;
}

/**
 * Under a setting of the organization's level, the spaces keeping their own value
 * (« Ventes et Marketing gardent leur propre valeur »), or their own block of members'
 * connections. Null when no space does.
 */
export function overridingSpacesNote(
  t: TFunction,
  language: string,
  spaces: readonly NamedSpace[],
  setting: "value" | "block",
): string | null {
  if (spaces.length === 0) return null;
  const names = new Intl.ListFormat(language, { style: "long", type: "conjunction" }).format(
    spaces.map((space) => space.name),
  );
  return setting === "value"
    ? t("detail.configuration.keptBySpaces", { ns: "agents", count: spaces.length, names })
    : t("integration.admin.creation.blockedBySpaces", {
        ns: "settings",
        count: spaces.length,
        names,
      });
}

/** The spaces whose own block still counts: none once the organization blocks in every space. */
export function spacesBlockingOnTheirOwn(
  organizationBlocks: boolean,
  spaces: readonly NamedSpace[],
): readonly NamedSpace[] {
  return organizationBlocks ? [] : spaces;
}

/**
 * The quiet note under a setting: at the organization's level, the spaces keeping their own value;
 * in a space setting its own, « Organisation : X », X what it would inherit (`inheritedLabel`, as
 * its inherit option names it), only when that differs from its own. `inherited` undefined: the
 * organization holds nothing to name.
 */
export function levelNote<T>(
  t: TFunction,
  language: string,
  level: SettingLevel,
  setting: {
    overriding: readonly NamedSpace[];
    own: T | null | undefined;
    inherited: T | null | undefined;
    inheritedLabel: string | null;
    same?: (a: T, b: T | null) => boolean;
  },
): string | null {
  if (level === "organization")
    return overridingSpacesNote(t, language, setting.overriding, "value");
  const { own, inherited, same = (a, b) => a === b } = setting;
  if (own == null || inherited === undefined || same(own, inherited)) return null;
  return t("detail.configuration.organizationValue", {
    ns: "agents",
    name: inheritedName(t, setting.inheritedLabel),
  });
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
