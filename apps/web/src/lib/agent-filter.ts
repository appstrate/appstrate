// SPDX-License-Identifier: Apache-2.0

import { scopedNameRegex } from "@appstrate/core/validation";
import type { FilterOption } from "../components/list-toolbar";

/**
 * The `agent` URL parameter, user input: a package id (`@scope/name`) or nothing. It is checked
 * by shape, not against the loaded agents, so the list is never widened while they load.
 */
export function readAgentParam(raw: string | null): string | undefined {
  return raw && scopedNameRegex.test(raw) ? raw : undefined;
}

/**
 * The agents to pick from, by name. The chosen one is offered even when the index does not list
 * it (removed since, or not readable here): the filter has to show what narrows the list.
 */
export function agentFilterOptions(
  agents: readonly { id: string; display_name?: string }[],
  chosen: string | undefined,
): FilterOption[] {
  const options = agents
    .map((agent) => ({ value: agent.id, label: agent.display_name || agent.id }))
    .sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: "base" }));
  if (chosen && !options.some((option) => option.value === chosen)) {
    options.unshift({ value: chosen, label: chosen });
  }
  return options;
}
