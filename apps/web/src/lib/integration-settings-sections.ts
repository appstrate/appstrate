// SPDX-License-Identifier: Apache-2.0

/** Which section an integration's rails open: its Studio Configuration, its sheet's Définition. */

import {
  INTEGRATION_DEFINITION_SECTIONS,
  type IntegrationConfigurationSection,
  type IntegrationDefinitionRailSection,
} from "./settings-section-href";

/** The tool review only for an integration listing tools to review, else the Authentification. */
export function resolveIntegrationConfigurationSection(
  requested: string | null,
  { reviewsTools }: { reviewsTools: boolean },
): IntegrationConfigurationSection {
  if (requested === "access") return requested;
  if (requested === "tools" && reviewsTools) return requested;
  return "authentication";
}

/** An editor section for whoever edits the draft, else `functioning`; the tool catalogue for all. */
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
