// SPDX-License-Identifier: Apache-2.0

// The organization offer on its two axes: which personal spaces it reaches (nobody, the
// administrators, every member) and whether it reaches every team space. Pure: the dialog, the
// audience line and the save order read it.

import type { LibraryPackageItem, OrgOffer } from "../hooks/use-library";

export type PersonalSpacesChoice = OrgOffer["personal_spaces"];

/** The personal-space audiences, from the narrowest to the widest. */
export const PERSONAL_SPACES = [
  "none",
  "admins",
  "all",
] as const satisfies readonly PersonalSpacesChoice[];

/** How each personal-space audience is named, and the line saying where it runs. */
export const PERSONAL_SPACES_KEYS: Record<PersonalSpacesChoice, { label: string; help: string }> = {
  none: { label: "audience.personal.none.label", help: "audience.personal.none.help" },
  admins: { label: "audience.personal.admins.label", help: "audience.personal.admins.help" },
  all: { label: "audience.personal.all.label", help: "audience.personal.all.help" },
};

/** No offer: the package runs only where it is placed. */
export const NO_OFFER: OrgOffer = { personal_spaces: "none", all_team_spaces: false };

export function sameOffer(a: OrgOffer, b: OrgOffer): boolean {
  return a.personal_spaces === b.personal_spaces && a.all_team_spaces === b.all_team_spaces;
}

/** What the save sends: `null` withdraws the offer (`DELETE`), which an offer reaching nothing is. */
export function offerToWrite(offer: OrgOffer): OrgOffer | null {
  return sameOffer(offer, NO_OFFER) ? null : offer;
}

/**
 * The offer reaching every space either one reaches, axis by axis: the wider personal audience,
 * and every team space when either does. Offering an agent's integration widens its own offer
 * this way, since an offer is replaced, not added to, and reaching less on one axis would
 * retract it from spaces. `null` (not offered) adds nothing.
 */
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

/**
 * Which axis of the offer reaches fewer spaces going from `current` to `next`: the spaces it
 * stops reaching lose the package, with their schedules, unless it is placed there.
 */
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
 * The offer the dialog opens on: the standing one, and when an activation from a personal space
 * the package reaches only through an offer opened it, at least the administrators, the narrowest
 * audience that reaches that space. A team space is ticked instead: its axis is left as it stands.
 */
export function initialAudience(
  current: OrgOffer | null,
  activation: { offerOnly: boolean } | undefined,
): OrgOffer {
  const standing = current ?? NO_OFFER;
  return activation?.offerOnly && standing.personal_spaces === "none"
    ? { ...standing, personal_spaces: "admins" }
    : standing;
}

/**
 * How many team spaces hold the package outside the offer: its home and the spaces it is placed
 * in, on or off. `personalIds` are the reader's listed personal spaces, which only the offer reaches.
 */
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
