// SPDX-License-Identifier: Apache-2.0

// The organization offer on its two axes: which personal spaces it reaches, and whether it
// reaches every team space.

import type { LibraryPackageItem, OrgOffer } from "../hooks/use-library";
import { sameAxes } from "./reach-axes";

export type PersonalSpacesChoice = OrgOffer["personal_spaces"];

/** From the narrowest to the widest. */
export const PERSONAL_SPACES = [
  "none",
  "admins",
  "all",
] as const satisfies readonly PersonalSpacesChoice[];

export const PERSONAL_SPACES_KEYS: Record<PersonalSpacesChoice, { label: string; help: string }> = {
  none: {
    label: "audience.personal.none.label",
    help: "audience.personal.none.help",
  },
  admins: {
    label: "audience.personal.admins.label",
    help: "audience.personal.admins.help",
  },
  all: {
    label: "audience.personal.all.label",
    help: "audience.personal.all.help",
  },
};

export const NO_OFFER: OrgOffer = { personal_spaces: "none", all_team_spaces: false };

/** What the save sends: `null` (`DELETE`) for an offer reaching nothing. */
export function offerToWrite(offer: OrgOffer): OrgOffer | null {
  return sameAxes(offer, NO_OFFER) ? null : offer;
}

/** The offer reaching every space either one reaches: an offer is replaced, never added to. */
export function widenOffer(own: OrgOffer | null, agent: OrgOffer): OrgOffer {
  if (!own) return agent;
  return {
    personal_spaces:
      PERSONAL_SPACES.indexOf(own.personal_spaces) > PERSONAL_SPACES.indexOf(agent.personal_spaces)
        ? own.personal_spaces
        : agent.personal_spaces,
    all_team_spaces: own.all_team_spaces || agent.all_team_spaces,
  };
}

/** Which axis reaches fewer spaces going from `current` to `next`. */
export function offerNarrows(
  current: OrgOffer,
  next: OrgOffer,
): { personal: boolean; teams: boolean } {
  return {
    personal:
      PERSONAL_SPACES.indexOf(next.personal_spaces) <
      PERSONAL_SPACES.indexOf(current.personal_spaces),
    teams: current.all_team_spaces && !next.all_team_spaces,
  };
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
