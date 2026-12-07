// SPDX-License-Identifier: Apache-2.0

// The organization offer on its two boolean axes: every personal space, every team space.

import type { LibraryPackageItem } from "../hooks/use-library";
import { hasOrgAxis } from "./reach-axes";

/**
 * Reaches every team space, those created later included: the offer says so, or, with no offer,
 * the deployment activates it everywhere. A space that switched it off still counts.
 */
function reachesEveryTeamSpace(
  item: Pick<LibraryPackageItem, "access" | "active_by_default">,
): boolean {
  return hasOrgAxis(item.access) ? item.access.all_team_spaces : item.active_by_default;
}

/**
 * The team spaces the catalogue card counts, as the sheet's summary does: `"all"` when it reaches
 * every team space, else the team spaces its access chooses (a system package's own switches aside).
 */
export function teamReach(
  item: Pick<LibraryPackageItem, "access" | "active_by_default">,
): "all" | number {
  return reachesEveryTeamSpace(item) ? "all" : item.access.space_ids.length;
}

/** Whether a space is a team space: a space the listing does not resolve counts as one. */
export function teamSpacePredicate(
  listing: readonly { id: string; personal: boolean }[] | undefined,
): (spaceId: string) => boolean {
  const personal = new Set((listing ?? []).filter((space) => space.personal).map((s) => s.id));
  return (spaceId) => !personal.has(spaceId);
}
