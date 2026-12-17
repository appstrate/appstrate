// SPDX-License-Identifier: Apache-2.0

import { scopedNameRegex } from "@appstrate/core/validation";

/** Checked by shape, not against the loaded agents: the list never widens while they load. */
export function isPackageId(value: string): value is string {
  return scopedNameRegex.test(value);
}

export interface AgentChoice {
  id: string;
  label: string;
  icon: string | null;
  color: string | null;
}

/**
 * The agents by name; namesakes (a fork keeps its source's) add their package name, or id. The
 * chosen one is offered even when the index lists it no more: the filter shows what narrows.
 */
export function agentChoices(
  agents: readonly {
    id: string;
    display_name?: string;
    icon: string | null;
    color: string | null;
  }[],
  chosen: string | undefined,
): AgentChoice[] {
  const named = agents.map((agent) => ({ ...agent, name: agent.display_name || agent.id }));
  const short = (agentId: string) => agentId.slice(agentId.indexOf("/") + 1);
  const choices = named
    .map(({ id, name, icon, color }) => {
      const namesakes = named.filter((other) => other.name === name);
      const shortIsUnique =
        new Set(namesakes.map((other) => short(other.id))).size === namesakes.length;
      const label = namesakes.length > 1 ? `${name} (${shortIsUnique ? short(id) : id})` : name;
      return { id, label, icon, color };
    })
    .sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: "base" }));
  if (chosen && !choices.some((choice) => choice.id === chosen)) {
    choices.unshift({ id: chosen, label: chosen, icon: null, color: null });
  }
  return choices;
}
