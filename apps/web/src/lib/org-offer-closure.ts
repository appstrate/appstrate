// SPDX-License-Identifier: Apache-2.0

/**
 * What offering an agent to the organization leaves behind: the integrations it declares that
 * the organization does not offer, so a personal space cannot switch them on. The offer's
 * answer names them (`warnings[]`); offering them too is a decision of its own, one offer each,
 * reaching at least where the agent's does (`closureAccess`).
 */

import type { components } from "../api/schema";
import type { LibraryPackageItem } from "../hooks/use-library";
import { integrationIdOfField } from "./connection-choice";
import { NO_ACCESS, type ReachAccess, type ReachAxes } from "./reach-axes";

/** The part of an `ActivationWarning` the dialog reads. */
export type OfferWarning = Pick<components["schemas"]["ActivationWarning"], "field" | "required">;

export interface OfferClosureEntry {
  id: string;
  name: string;
  required: boolean;
  /**
   * The integration's own access; none when the caller cannot see the package. Only an owner or
   * admin offers, and an offer always reaches a space they read (every team space, or their own
   * personal space).
   */
  access: ReachAccess;
}

/** The integrations a warning list names, with the library's display name and offer when the caller can see the package, else the id. */
export function offerClosureEntries(
  warnings: readonly OfferWarning[],
  integrations: readonly Pick<LibraryPackageItem, "id" | "name" | "access">[],
): OfferClosureEntry[] {
  return warnings.map((warning) => {
    const id = integrationIdOfField(warning.field);
    const row = integrations.find((candidate) => candidate.id === id);
    return {
      id,
      name: row?.name || id,
      required: warning.required,
      access: row?.access ?? NO_ACCESS,
    };
  });
}

/**
 * The access an integration is offered with alongside the agent: each axis on where either has it,
 * so neither is narrowed; its one-by-one spaces kept, none under the team axis.
 */
export function closureAccess({ access }: OfferClosureEntry, agent: ReachAxes): ReachAccess {
  const all_team_spaces = access.all_team_spaces || agent.all_team_spaces;
  return {
    all_personal_spaces: access.all_personal_spaces || agent.all_personal_spaces,
    all_team_spaces,
    space_ids: all_team_spaces ? [] : access.space_ids,
  };
}
