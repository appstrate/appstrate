// SPDX-License-Identifier: Apache-2.0

// Section URLs of a rail: the section in the query, the tab in the hash. Nothing else follows
// from the page left, so a modal open there does not.

import { ALL_SPACES } from "@appstrate/core/dashboard-addresses";
import { packageRest, studioPath } from "./addresses";

export const SECTION_PARAM = "section";

export const CONFIGURATION_TAB = "configuration";

export type ConfigurationSection = "model" | "size" | "inputs" | "connections" | "schedules";

/** Every integration shows these; `tools` joins them when the server lists tools to review. */
export const INTEGRATION_CONFIGURATION_SECTIONS = ["authentication", "access"] as const;

export type IntegrationConfigurationSection =
  (typeof INTEGRATION_CONFIGURATION_SECTIONS)[number] | "tools";

/** Edited by one editor. */
export const AGENT_DEFINITION_SECTIONS = ["general", "schema", "skills", "integrations"] as const;

export type AgentDefinitionSection = (typeof AGENT_DEFINITION_SECTIONS)[number];

/** `functioning` is the read of a reader who may not edit it. */
export const INTEGRATION_DEFINITION_SECTIONS = [
  "identity",
  "source",
  "auth-methods",
  "tools",
] as const;

export type IntegrationDefinitionRailSection =
  (typeof INTEGRATION_DEFINITION_SECTIONS)[number] | "functioning";

/** `extra` names what opens inside the section: a file, a modal. */
type Extra = Record<string, string>;

export function sectionHref(
  pathname: string,
  tab: string,
  param: string,
  section: string,
  extra: Extra = {},
) {
  return `${pathname}?${new URLSearchParams({ [param]: section, ...extra }).toString()}#${tab}`;
}

export function agentConfigurationHref(
  pathname: string,
  section: ConfigurationSection,
  extra?: Extra,
) {
  return sectionHref(pathname, CONFIGURATION_TAB, SECTION_PARAM, section, extra);
}

export function integrationConfigurationHref(
  pathname: string,
  section: IntegrationConfigurationSection,
  extra?: Extra,
) {
  return sectionHref(pathname, CONFIGURATION_TAB, SECTION_PARAM, section, extra);
}

/** An integration's connection rules at the organization's level, in « Tous les espaces » of `org`. */
export function organizationConnectionRulesHref(org: string, packageId: string) {
  return integrationConfigurationHref(
    studioPath({ org, space: ALL_SPACES }, packageRest("integration", packageId)),
    "access",
  );
}

/** The definition sections are one editor; a `file` remounts it like a section. */
export function settingsEditorPlace(
  section: string,
  search: URLSearchParams,
  definitionSections: readonly string[] = AGENT_DEFINITION_SECTIONS,
): string {
  const editor = definitionSections.includes(section) ? "definition" : section;
  return `${editor}|${search.get("file") ?? ""}`;
}
