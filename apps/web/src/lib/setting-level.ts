// SPDX-License-Identifier: Apache-2.0

import type { TFunction } from "i18next";
import type { ModelGenerationSettings } from "@appstrate/core/model-generation";
import type { operations } from "../api/schema";

type OrgPackageSettings =
  operations["getOrgPackageSettings"]["responses"][200]["content"]["application/json"];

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

/** A space's model in the overrides popover: none named, it is listed for its generation settings. */
export function overridingModelName(
  t: TFunction,
  modelId: unknown,
  name: (id: string) => string,
): string {
  return modelId == null
    ? t("levelOverrides.ownGeneration", { ns: "settings" })
    : name(String(modelId));
}

/** What the organization holds, named as an inherit option names it: its label, else « aucun défaut ». */
export function inheritedName(t: TFunction, inherited: string | null): string {
  return inherited ?? t("detail.configuration.inheritNothing", { ns: "agents" });
}

/** A space setting its own value, as the organization's settings read lists it (`overrides`). */
export type SpaceOverride = OrgPackageSettings["overrides"]["model"][number];

/** An input field's override: the space's `locked` comes with its value. */
export type ValueOverride = OrgPackageSettings["overrides"]["values"][string][number];

type ResetBody = NonNullable<
  operations["resetOrgPackageSpaceSettings"]["requestBody"]
>["content"]["application/json"];

/** The setting a reset returns spaces to the organization on: an input field names its key. */
export type ResetTarget =
  { setting: Exclude<ResetBody["setting"], "value"> } | { setting: "value"; field: string };

/** `POST …/settings/reset`: `target` in `spaceIds`, `field` only for an input value. */
export function resetBody(target: ResetTarget, spaceIds: readonly string[]): ResetBody {
  return { ...target, space_ids: [...spaceIds] };
}

/** One space of the overrides popover: its value as its setting names values, and what it may do. */
export interface OverrideRow {
  id: string;
  name: string;
  label: string;
  /** Its own value equals the organization's: it still does not follow it. */
  sameAsOrganization: boolean;
  canReset: boolean;
  /** An input field the space locks: it is unlocked there before its value is reset. */
  locked: boolean;
}

export function overrideRows(
  overrides: readonly (SpaceOverride | ValueOverride)[],
  organization: unknown,
  format: (value: unknown) => string,
  same: (a: unknown, b: unknown) => boolean = (a, b) => a === b,
): OverrideRow[] {
  return overrides.map((space) => ({
    id: space.id,
    name: space.name,
    label: format(space.value),
    sameAsOrganization: same(space.value, organization),
    canReset: space.can_reset,
    locked: "locked" in space && space.locked,
  }));
}

/**
 * « Rétablir partout »: the spaces it resets (the ones the caller may configure), and its
 * confirmation naming them, then counting the ones keeping their value: locked, or only read.
 */
export function resetAll(
  t: TFunction,
  language: string,
  rows: readonly OverrideRow[],
  organization: string,
): { ids: string[]; description: string } {
  const reset = rows.filter((row) => row.canReset);
  const locked = rows.filter((row) => row.locked).length;
  const readOnly = rows.length - reset.length - locked;
  const names = new Intl.ListFormat(language, { style: "long", type: "conjunction" }).format(
    reset.map((row) => row.name),
  );
  const lead = t("levelOverrides.resetAllDescription", {
    ns: "settings",
    count: reset.length,
    names,
    value: organization,
  });
  const kept = [
    locked > 0 && t("levelOverrides.resetAllLocked", { ns: "settings", count: locked }),
    readOnly > 0 && t("levelOverrides.resetAllKept", { ns: "settings", count: readOnly }),
  ];
  return {
    ids: reset.map((row) => row.id),
    description: [lead, ...kept].filter(Boolean).join(" "),
  };
}

/**
 * Under a setting a space sets itself: « Organisation : X », X what it would inherit
 * (`inheritedLabel`, as its inherit option names it), « (même valeur) » when its own equals it.
 * Null while the space inherits, or when the organization holds nothing to name (`inherited`
 * undefined).
 */
export function organizationValueNote<T>(
  t: TFunction,
  setting: {
    own: T | null | undefined;
    inherited: T | null | undefined;
    inheritedLabel: string | null;
    same?: (a: T, b: T | null) => boolean;
  },
): string | null {
  const { own, inherited, same = (a, b) => a === b } = setting;
  if (own == null || inherited === undefined) return null;
  return t(
    same(own, inherited)
      ? "detail.configuration.organizationSameValue"
      : "detail.configuration.organizationValue",
    { ns: "agents", name: inheritedName(t, setting.inheritedLabel) },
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
