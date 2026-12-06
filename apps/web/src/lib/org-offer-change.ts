// SPDX-License-Identifier: Apache-2.0

// The organization offer on its two axes: which personal spaces it reaches, and whether it
// reaches every team space.

import type { LibraryPackageItem, OrgOffer } from "../hooks/use-library";

export type PersonalSpacesChoice = OrgOffer["personal_spaces"];

/** From the narrowest to the widest. */
export const PERSONAL_SPACES = [
  "none",
  "admins",
  "all",
] as const satisfies readonly PersonalSpacesChoice[];

/** `helpIntegration`: the help in the feminine, which an integration takes in French. */
export const PERSONAL_SPACES_KEYS: Record<
  PersonalSpacesChoice,
  { label: string; help: string; helpIntegration: string }
> = {
  none: {
    label: "audience.personal.none.label",
    help: "audience.personal.none.help",
    helpIntegration: "audience.personal.none.help",
  },
  admins: {
    label: "audience.personal.admins.label",
    help: "audience.personal.admins.help",
    helpIntegration: "audience.personal.admins.help_integration",
  },
  all: {
    label: "audience.personal.all.label",
    help: "audience.personal.all.help",
    helpIntegration: "audience.personal.all.help_integration",
  },
};

export const NO_OFFER: OrgOffer = { personal_spaces: "none", all_team_spaces: false };

export function sameOffer(a: OrgOffer, b: OrgOffer): boolean {
  return a.personal_spaces === b.personal_spaces && a.all_team_spaces === b.all_team_spaces;
}

/** What the save sends: `null` withdraws the offer (`DELETE`), which an offer reaching nothing is. */
export function offerToWrite(offer: OrgOffer): OrgOffer | null {
  return sameOffer(offer, NO_OFFER) ? null : offer;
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
 * The offer the dialog opens on: the standing one, reaching at least the administrators when it
 * must serve the reader's personal space (`offerOnly`).
 */
export function initialAudience(current: OrgOffer | null, offerOnly: boolean): OrgOffer {
  const standing = current ?? NO_OFFER;
  return offerOnly && standing.personal_spaces === "none"
    ? { ...standing, personal_spaces: "admins" }
    : standing;
}

/** How many team spaces hold the package outside the offer: its home and its placements. */
export function placedTeamSpaces(
  placements: LibraryPackageItem["placements"],
  personalIds: ReadonlySet<string>,
): number {
  return placements.filter(
    (placement) =>
      !personalIds.has(placement.space_id) &&
      placement.via !== "organization" &&
      (placement.via === "home" || placement.state !== "none"),
  ).length;
}

/**
 * Runs in every team space, those created later included: the offer says so, or, with no offer,
 * the deployment activates it everywhere.
 */
export function runsInEveryTeamSpace(
  item: Pick<LibraryPackageItem, "org_offer" | "active_by_default">,
): boolean {
  return item.org_offer ? item.org_offer.all_team_spaces : item.active_by_default;
}
