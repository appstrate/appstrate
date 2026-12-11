// SPDX-License-Identifier: Apache-2.0

/** An agent's settings sections: the rail's order, which one opens. */

import { AGENT_DEFINITION_SECTIONS, type AgentSettingsSection } from "./settings-section-href";

/** The rail's groups and their sections, in order; the view adds the icons. */
export const AGENT_SETTINGS_GROUPS = [
  {
    labelKey: "detail.settings.exploreGroup",
    items: [
      { id: "files", labelKey: "detail.overview.explorer" },
      { id: "versions", labelKey: "detail.settings.versions" },
    ],
  },
  {
    labelKey: "detail.settings.configurationGroup",
    items: [
      { id: "model", labelKey: "detail.configuration.model" },
      { id: "proxy", labelKey: "detail.configSectionProxy" },
      { id: "size", labelKey: "detail.configSectionRunSize" },
      { id: "inputs", labelKey: "detail.configuration.inputsShort" },
      { id: "connections", labelKey: "detail.configuration.connections" },
      { id: "schedules", labelKey: "detail.configuration.schedulesShort" },
    ],
  },
  {
    labelKey: "detail.settings.definitionGroup",
    items: [
      { id: "general", labelKey: "editor.tabGeneral" },
      { id: "schema", labelKey: "editor.tabSchema" },
      { id: "skills", labelKey: "common:nav.skills" },
      { id: "integrations", labelKey: "common:nav.integrations" },
    ],
  },
] as const satisfies ReadonlyArray<{
  labelKey: string;
  items: ReadonlyArray<{ id: AgentSettingsSection; labelKey: string }>;
}>;

const SECTION_IDS: readonly AgentSettingsSection[] = AGENT_SETTINGS_GROUPS.flatMap((group) =>
  group.items.map((item) => item.id),
);

/**
 * Whether `section` applies to the agent: a system agent has no history of its own to browse, and
 * the run size sizes the sandbox, so an agent without one has none to set.
 */
export const agentSettingsApplies = (
  section: string,
  agent: Pick<AgentSectionGrants, "isSystem" | "sandboxed">,
) => (section !== "versions" || !agent.isSystem) && (section !== "size" || agent.sandboxed);

/** What decides which sections a reader opens. */
export interface AgentSectionGrants {
  /** Whether some space the section is read from grants `permission`. */
  grants: (permission: string) => boolean;
  readsSchedules: boolean;
  /** The definition is edited where it is read, by whoever may write it. */
  canEditDefinition: boolean;
  isSystem: boolean;
  /** The agent runs in a sandbox (`GET …/run-size` `sandboxed`); true until known. */
  sandboxed: boolean;
}

/** Whether the reader opens `section`; a section they do not is locked in the rail. */
export function agentSectionVisible(section: AgentSettingsSection, g: AgentSectionGrants): boolean {
  const permission = SECTION_PERMISSION[section];
  if (section === "versions" && g.isSystem) return false;
  if (permission) return g.grants(permission);
  if (section === "schedules") return g.readsSchedules;
  if ((AGENT_DEFINITION_SECTIONS as readonly string[]).includes(section))
    return g.canEditDefinition;
  return true;
}

/** The sections that apply to the agent, in the rail's order. */
const agentSettingsSections = (
  agent: Pick<AgentSectionGrants, "isSystem" | "sandboxed">,
): AgentSettingsSection[] => SECTION_IDS.filter((id) => agentSettingsApplies(id, agent));

/**
 * The section the rail opens: the one asked for by name (even locked: its panel explains), else
 * the model when the reader opens it, else the first they open.
 */
export function resolveAgentSettingsSection(
  requested: string | null,
  g: AgentSectionGrants,
): AgentSettingsSection {
  const applicable = agentSettingsSections(g);
  if (requested && (applicable as readonly string[]).includes(requested)) {
    return requested as AgentSettingsSection;
  }
  if (agentSectionVisible("model", g)) return "model";
  return (
    applicable.find((section) => agentSectionVisible(section, g)) ?? applicable[0] ?? "connections"
  );
}

/** The Connexions section's: its integration reads are not implied by the agent's route. */
const CONNECTIONS_PERMISSION = "integrations:read";

/** The permission a section asks of the space it is read or set from. */
export const SECTION_PERMISSION: Partial<Record<AgentSettingsSection, string>> = {
  model: "agents:configure",
  proxy: "agents:configure",
  size: "agents:configure",
  inputs: "agents:configure",
  connections: CONNECTIONS_PERMISSION,
  files: "agents:read",
  versions: "agents:read",
};

/** Whether the agent page's Connexions section shows for the working space's grants. */
export function agentConnectionsTabVisible(can: (permission: string) => boolean): boolean {
  return can(CONNECTIONS_PERMISSION);
}
