// SPDX-License-Identifier: Apache-2.0

/** Which section an integration's rails open: its Studio Configuration, its sheet's Définition. */

import {
  INTEGRATION_DEFINITION_SECTIONS,
  type IntegrationConfigurationSection,
  type IntegrationDefinitionRailSection,
} from "./settings-section-href";

/**
 * The Configuration section the rail opens: the one asked for by name where it is drawn (the tool
 * review only for an integration listing tools to review), else the Authentification.
 */
export function resolveIntegrationConfigurationSection(
  requested: string | null,
  { reviewsTools }: { reviewsTools: boolean },
): IntegrationConfigurationSection {
  if (requested === "access") return requested;
  if (requested === "tools" && reviewsTools) return requested;
  return "authentication";
}

/**
 * The Définition section the sheet's rail opens: an editor section for whoever edits the draft,
 * else what the integration is (`functioning`); the tool catalogue for every reader.
 */
export function resolveIntegrationDefinitionSection(
  requested: string | null,
  { hasDefinition }: { hasDefinition: boolean },
): IntegrationDefinitionRailSection {
  if (requested === "tools") return requested;
  if (hasDefinition) {
    return requested && (INTEGRATION_DEFINITION_SECTIONS as readonly string[]).includes(requested)
      ? (requested as IntegrationDefinitionRailSection)
      : "identity";
  }
  return "functioning";
}
