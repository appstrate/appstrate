// SPDX-License-Identifier: Apache-2.0

/** An agent's Configuration sections (what is set in a space): the rail's order, which one opens. */

import type { ConfigurationSection } from "./settings-section-href";
import { hasInputFields } from "./agent-input";

const AGENT_CONFIGURATION_SECTIONS = [
  { id: "model", labelKey: "detail.configuration.model" },
  { id: "proxy", labelKey: "detail.configSectionProxy" },
  { id: "size", labelKey: "detail.configSectionRunSize" },
  { id: "inputs", labelKey: "detail.configuration.inputsShort" },
  { id: "connections", labelKey: "detail.configuration.connections" },
  { id: "schedules", labelKey: "detail.configuration.schedulesShort" },
] as const satisfies ReadonlyArray<{ id: ConfigurationSection; labelKey: string }>;

/** A section with nothing to configure is not one of the agent's sections. */
export interface AgentDeclares {
  integrations: boolean;
  inputs: boolean;
  /** The agent runs in a sandbox (`GET …/run-size` `sandboxed`): the run size sizes it. */
  sandboxed: boolean;
}

/** `sandboxed`: the server's answer, true until it is known. */
export function agentDeclares(
  detail: {
    dependencies: { integrations: readonly unknown[] };
    input: Parameters<typeof hasInputFields>[0];
  },
  sandboxed: boolean,
): AgentDeclares {
  return {
    integrations: detail.dependencies.integrations.length > 0,
    inputs: hasInputFields(detail.input),
    sandboxed,
  };
}

export function agentConfigurationSections(declares: AgentDeclares) {
  return AGENT_CONFIGURATION_SECTIONS.filter(
    (item) =>
      (item.id !== "connections" || declares.integrations) &&
      (item.id !== "inputs" || declares.inputs) &&
      (item.id !== "size" || declares.sandboxed),
  );
}

export interface AgentSectionGrants {
  grants: (permission: string) => boolean;
  readsSchedules: boolean;
}

/** Not implied by the agent's route. */
const CONNECTIONS_PERMISSION = "integrations:read";

/** The schedules ask `readsSchedules` instead. */
export const SECTION_PERMISSION: Partial<Record<ConfigurationSection, string>> = {
  model: "agents:configure",
  proxy: "agents:configure",
  size: "agents:configure",
  inputs: "agents:configure",
  connections: CONNECTIONS_PERMISSION,
};

/** A section the reader does not open is locked in the rail. */
export function agentSectionVisible(section: ConfigurationSection, g: AgentSectionGrants): boolean {
  const permission = SECTION_PERMISSION[section];
  if (permission) return g.grants(permission);
  return g.readsSchedules;
}

/** The one asked for by name (even locked: its panel explains), else the model, else the first open. */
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

export function agentConnectionsTabVisible(can: (permission: string) => boolean): boolean {
  return can(CONNECTIONS_PERMISSION);
}
