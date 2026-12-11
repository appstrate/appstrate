// SPDX-License-Identifier: Apache-2.0

/** An agent's Configuration sections (what is set in a space): the rail's order, which one opens. */

import type { ConfigurationSection } from "./settings-section-href";

/** The rail's sections, in order; the view adds the icons. */
export const AGENT_CONFIGURATION_SECTIONS = [
  { id: "model", labelKey: "detail.configuration.model" },
  { id: "proxy", labelKey: "detail.configSectionProxy" },
  { id: "size", labelKey: "detail.configSectionRunSize" },
  { id: "inputs", labelKey: "detail.configuration.inputsShort" },
  { id: "connections", labelKey: "detail.configuration.connections" },
  { id: "schedules", labelKey: "detail.configuration.schedulesShort" },
] as const satisfies ReadonlyArray<{ id: ConfigurationSection; labelKey: string }>;

/** What decides which sections a reader opens. */
export interface AgentSectionGrants {
  /** Whether some space the section is read from grants `permission`. */
  grants: (permission: string) => boolean;
  readsSchedules: boolean;
}

/** The Connexions section's: its integration reads are not implied by the agent's route. */
const CONNECTIONS_PERMISSION = "integrations:read";

/** The permission a section asks of the space it is read or set from; the schedules ask `readsSchedules`. */
export const SECTION_PERMISSION: Partial<Record<ConfigurationSection, string>> = {
  model: "agents:configure",
  proxy: "agents:configure",
  size: "agents:configure",
  inputs: "agents:configure",
  connections: CONNECTIONS_PERMISSION,
};

/** Whether the reader opens `section`; a section they do not is locked in the rail. */
export function agentSectionVisible(section: ConfigurationSection, g: AgentSectionGrants): boolean {
  const permission = SECTION_PERMISSION[section];
  if (permission) return g.grants(permission);
  return g.readsSchedules;
}

/**
 * The section the rail opens: the one asked for by name (even locked: its panel explains), else
 * the model when the reader opens it, else the first they open.
 */
export function resolveAgentConfigurationSection(
  requested: string | null,
  g: AgentSectionGrants,
): ConfigurationSection {
  const ids: readonly ConfigurationSection[] = AGENT_CONFIGURATION_SECTIONS.map((item) => item.id);
  if (requested && (ids as readonly string[]).includes(requested)) {
    return requested as ConfigurationSection;
  }
  return ids.find((section) => agentSectionVisible(section, g)) ?? "model";
}

/** Whether the agent page's Connexions section shows for the working space's grants. */
export function agentConnectionsTabVisible(can: (permission: string) => boolean): boolean {
  return can(CONNECTIONS_PERMISSION);
}
