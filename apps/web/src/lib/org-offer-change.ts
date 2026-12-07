// SPDX-License-Identifier: Apache-2.0

// The organization offer on its two boolean axes: every personal space, every team space.

import type { LibraryPackageItem } from "../hooks/use-library";
import { hasOrgAxis } from "./reach-axes";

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

/**
 * Reaches every team space, those created later included: the offer says so, or, with no offer,
 * the deployment activates it everywhere. A space that switched it off still counts.
 */
export function reachesEveryTeamSpace(
  item: Pick<LibraryPackageItem, "access" | "active_by_default">,
): boolean {
  return hasOrgAxis(item.access) ? item.access.all_team_spaces : item.active_by_default;
}

/** Whether a space is a team space: a space the listing does not resolve counts as one. */
export function teamSpacePredicate(
  listing: readonly { id: string; personal: boolean }[] | undefined,
): (spaceId: string) => boolean {
  const personal = new Set((listing ?? []).filter((space) => space.personal).map((s) => s.id));
  return (spaceId) => !personal.has(spaceId);
}
