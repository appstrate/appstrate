// SPDX-License-Identifier: Apache-2.0

/**
 * What offering an agent to the organization leaves behind: the integrations it declares that
 * the organization does not offer, so a personal space cannot switch them on. The offer's
 * answer names them (`warnings[]`); offering them too is a decision of its own, one offer each,
 * reaching at least where the agent's does (`widenOffer`).
 */

import type { components } from "../api/schema";
import type { LibraryPackageItem, OrgOffer } from "../hooks/use-library";
import { integrationIdOfField } from "./connection-choice";
import { explicitSpaceIds, widenOffer } from "./org-offer-change";
import type { ReachAccess } from "./reach-axes";

/** The part of an `ActivationWarning` the dialog reads. */
export type OfferWarning = Pick<components["schemas"]["ActivationWarning"], "field" | "required">;

export interface OfferClosureEntry {
  id: string;
  name: string;
  required: boolean;
  /**
   * The integration's own offer; `null` when not offered. Only an owner or admin offers, and an
   * offer always reaches a space they read (every team space, or their own personal space).
   */
  offer: OrgOffer | null;
  /** The team spaces it is placed in one by one: an access write keeps them. */
  spaceIds: string[];
}

/** The integrations a warning list names, with the library's display name and offer when the caller can see the package, else the id. */
export function offerClosureEntries(
  warnings: readonly OfferWarning[],
  integrations: readonly Pick<LibraryPackageItem, "id" | "name" | "org_offer" | "placements">[],
): OfferClosureEntry[] {
  return warnings.map((warning) => {
    const id = integrationIdOfField(warning.field);
    const row = integrations.find((candidate) => candidate.id === id);
    return {
      id,
      name: row?.name || id,
      required: warning.required,
      offer: row?.org_offer ?? null,
      spaceIds: row ? explicitSpaceIds(row.placements) : [],
    };
  });
}

/**
 * The access an integration is offered with alongside the agent: its offer widened to reach at
 * least where the agent's does, its one-by-one spaces kept, none under the team axis.
 */
export function closureAccess(entry: OfferClosureEntry, agentOffer: OrgOffer): ReachAccess {
  const widened = widenOffer(entry.offer, agentOffer);
  return { ...widened, space_ids: widened.all_team_spaces ? [] : entry.spaceIds };
}
