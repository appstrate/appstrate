// SPDX-License-Identifier: Apache-2.0

// The organization offer on its two boolean axes: every personal space, every team space.

import type { LibraryPackageItem, OrgOffer } from "../hooks/use-library";

export const NO_OFFER: OrgOffer = { all_personal_spaces: false, all_team_spaces: false };

/** The offer reaching every space either one reaches: an offer is replaced, never added to. */
export function widenOffer(own: OrgOffer | null, agent: OrgOffer): OrgOffer {
  if (!own) return agent;
  return {
    all_personal_spaces: own.all_personal_spaces || agent.all_personal_spaces,
    all_team_spaces: own.all_team_spaces || agent.all_team_spaces,
  };
}

/** Which axis reaches fewer spaces going from `current` to `next`. */
export function offerNarrows(
  current: OrgOffer,
  next: OrgOffer,
): { personal: boolean; teams: boolean } {
  return {
    personal: current.all_personal_spaces && !next.all_personal_spaces,
    teams: current.all_team_spaces && !next.all_team_spaces,
  };
}

/** The spaces a package is placed in one by one (`via: "shared"`): the `space_ids` of its access. */
export function explicitSpaceIds(placements: LibraryPackageItem["placements"]): string[] {
  return placements
    .filter((placement) => placement.via === "shared")
    .map((placement) => placement.space_id)
    .sort();
}

/**
 * The team spaces that hold the package apart from its home: a placement, switched off or not
 * (`state: "none"` is no placement). The one rule behind the count on the catalogue card and the
 * summary on its page.
 */
export function placedTeamSpaceIds(
  placements: LibraryPackageItem["placements"],
  isTeamSpace: (spaceId: string) => boolean,
): string[] {
  return placements
    .filter(
      (placement) =>
        placement.via !== "home" && placement.state !== "none" && isTeamSpace(placement.space_id),
    )
    .map((placement) => placement.space_id);
}

/** How many team spaces {@link placedTeamSpaceIds} names. */
export function placedTeamSpaces(
  placements: LibraryPackageItem["placements"],
  isTeamSpace: (spaceId: string) => boolean,
): number {
  return placedTeamSpaceIds(placements, isTeamSpace).length;
}

/**
 * Reaches every team space, those created later included: the offer says so, or, with no offer,
 * the deployment activates it everywhere. A space that switched it off still counts.
 */
export function reachesEveryTeamSpace(
  item: Pick<LibraryPackageItem, "org_offer" | "active_by_default">,
): boolean {
  return item.org_offer ? item.org_offer.all_team_spaces : item.active_by_default;
}

/** Whether a space is a team space: a space the listing does not resolve counts as one. */
export function teamSpacePredicate(
  listing: readonly { id: string; personal: boolean }[] | undefined,
): (spaceId: string) => boolean {
  const personal = new Set((listing ?? []).filter((space) => space.personal).map((s) => s.id));
  return (spaceId) => !personal.has(spaceId);
}
