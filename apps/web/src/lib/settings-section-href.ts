// SPDX-License-Identifier: Apache-2.0

// Section URLs of a rail: the section in the query (`section`), the tab in the hash. A link
// carries nothing else from the page it leaves, so a modal open there does not follow. Two pages
// have rails: a package's Studio page (its Configuration tab, what is set in a space) and a
// package's sheet (its Définition tab, what the package is for every space).

/** The query parameter naming a section of a package's rails (Configuration, Définition). */
export const SECTION_PARAM = "section";

/** The Studio tab of a package's space-level settings. */
export const CONFIGURATION_TAB = "configuration";

/** An agent's Configuration sections: what is set in each space (spec §4.1). */
export type ConfigurationSection =
  "model" | "proxy" | "size" | "inputs" | "connections" | "schedules";

/** An integration's Configuration sections: its authentication, its access, its tool review. */
export type IntegrationConfigurationSection = "authentication" | "access" | "tools";

/** An agent's Définition sections on its sheet, edited by one editor. */
export const AGENT_DEFINITION_SECTIONS = ["general", "schema", "skills", "integrations"] as const;

export type AgentDefinitionSection = (typeof AGENT_DEFINITION_SECTIONS)[number];

/** An integration's Définition sections on its sheet; `functioning` is the read of a reader who may not edit it. */
export const INTEGRATION_DEFINITION_SECTIONS = [
  "identity",
  "source",
  "auth-methods",
  "tools",
] as const;

export type IntegrationDefinitionRailSection =
  (typeof INTEGRATION_DEFINITION_SECTIONS)[number] | "functioning";

/** The sheet tabs every package has (`PackageCommonSection`). */
export type PackageCommonSectionId = "files" | "versions";

/**
 * Whether a Configuration section, in « Tous les espaces », says in one sentence that what it holds
 * is set in each space: an agent's connections; an integration's default connection and exceptions
 * (`access`), and its OAuth clients (`authentication`) for a reader who does not configure the
 * organization's (`configuresOrganization`, read only there).
 */
export function setInEachSpace(
  type: "agent" | "integration",
  section: string,
  configuresOrganization = false,
): boolean {
  if (type === "agent") return section === "connections";
  return section === "access" || (section === "authentication" && !configuresOrganization);
}

/** `extra` names what opens inside the section: a file, a modal. */
type Extra = Record<string, string>;

/** A rail section's address on `pathname`: `tab` in the hash, `section` under `param` (and `extra`) in the query. */
export function sectionHref(
  pathname: string,
  tab: string,
  param: string,
  section: string,
  extra: Extra = {},
) {
  return `${pathname}?${new URLSearchParams({ [param]: section, ...extra }).toString()}#${tab}`;
}

/** An agent's Configuration section, on its Studio page at `pathname`. */
export function agentConfigurationHref(
  pathname: string,
  section: ConfigurationSection,
  extra?: Extra,
) {
  return sectionHref(pathname, CONFIGURATION_TAB, SECTION_PARAM, section, extra);
}

/** An integration's Configuration section, on its Studio page at `pathname`. */
export function integrationConfigurationHref(
  pathname: string,
  section: IntegrationConfigurationSection,
  extra?: Extra,
) {
  return sectionHref(pathname, CONFIGURATION_TAB, SECTION_PARAM, section, extra);
}

/** The editor a rail URL mounts, for `EditorPlaceContext`: the definition sections are one editor, and the `file` remounts it like a section. */
export function settingsEditorPlace(
  section: string,
  search: URLSearchParams,
  definitionSections: readonly string[] = AGENT_DEFINITION_SECTIONS,
): string {
  const editor = definitionSections.includes(section) ? "definition" : section;
  return `${editor}|${search.get("file") ?? ""}`;
}
