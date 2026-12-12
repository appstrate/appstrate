// SPDX-License-Identifier: Apache-2.0

/** An agent's Configuration sections (what is set in a space): the rail's order, which one opens. */

import type { ConfigurationSection } from "./settings-section-href";
import { hasInputFields } from "./agent-input";

/** The rail's sections, in order; the view adds the icons. */
const AGENT_CONFIGURATION_SECTIONS = [
  { id: "model", labelKey: "detail.configuration.model" },
  { id: "proxy", labelKey: "detail.configSectionProxy" },
  { id: "size", labelKey: "detail.configSectionRunSize" },
  { id: "inputs", labelKey: "detail.configuration.inputsShort" },
  { id: "connections", labelKey: "detail.configuration.connections" },
  { id: "schedules", labelKey: "detail.configuration.schedulesShort" },
] as const satisfies ReadonlyArray<{ id: ConfigurationSection; labelKey: string }>;

/** What the agent declares: a section with nothing to configure is not one of its sections. */
export interface AgentDeclares {
  integrations: boolean;
  inputs: boolean;
}

/** What `detail` declares, read from the two fields every agent read carries. */
export function agentDeclares(detail: {
  dependencies: { integrations: readonly unknown[] };
  input: Parameters<typeof hasInputFields>[0];
}): AgentDeclares {
  return {
    integrations: detail.dependencies.integrations.length > 0,
    inputs: hasInputFields(detail.input),
  };
}

/** The rail's sections for an agent: the one list that hides what it has nothing to configure in. */
export function agentConfigurationSections(declares: AgentDeclares) {
  return AGENT_CONFIGURATION_SECTIONS.filter(
    (item) =>
      (item.id !== "connections" || declares.integrations) &&
      (item.id !== "inputs" || declares.inputs),
  );
}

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
 * The section the rail opens: the one asked for by name (even locked: its panel explains; one the
 * agent has nothing to configure in is unknown, as any other name), else the model when the
 * reader opens it, else the first they open.
 */
export function resolveAgentConfigurationSection(
  requested: string | null,
  g: AgentSectionGrants,
  declares: AgentDeclares,
): ConfigurationSection {
  const ids: readonly ConfigurationSection[] = agentConfigurationSections(declares).map(
    (item) => item.id,
  );
  if (requested && (ids as readonly string[]).includes(requested)) {
    return requested as ConfigurationSection;
  }
  return ids.find((section) => agentSectionVisible(section, g)) ?? "model";
}

/** Whether the agent page's Connexions section shows for the working space's grants. */
export function agentConnectionsTabVisible(can: (permission: string) => boolean): boolean {
  return can(CONNECTIONS_PERMISSION);
}
