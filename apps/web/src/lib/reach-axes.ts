// SPDX-License-Identifier: Apache-2.0

import type { components } from "../api/client";

/** A package's or an OAuth client's whole access; a connection's has no personal axis. */
export type ReachAccess = components["schemas"]["ReachAccess"];
export type TeamReachAccess = components["schemas"]["TeamReachAccess"];
export type SubjectAccess = TeamReachAccess & { all_personal_spaces?: boolean };

/** The two axes of a {@link ReachAccess}, its chosen spaces aside. */
export type ReachAxes = Omit<ReachAccess, "space_ids">;

/** How a subject reaches team spaces: its own alone, every one (the team axis), or those chosen. */
export type ReachMode = "own" | "all" | "chosen";

/** No reach beyond the home: neither axis, no space chosen. */
export const NO_TEAM_ACCESS: TeamReachAccess = { all_team_spaces: false, space_ids: [] };
export const NO_ACCESS: ReachAccess = { all_personal_spaces: false, ...NO_TEAM_ACCESS };

/** An axis reaching beyond chosen spaces: for a package, an offer to the organization. */
export function hasOrgAxis(axes: ReachAxes): boolean {
  return axes.all_personal_spaces || axes.all_team_spaces;
}

/** Whether two accesses are the same state: the chosen spaces compared as sets, as a draft lists them in the order they were ticked. */
export function sameAccess(a: SubjectAccess, b: SubjectAccess): boolean {
  const ids = new Set(a.space_ids);
  return (
    !!a.all_personal_spaces === !!b.all_personal_spaces &&
    a.all_team_spaces === b.all_team_spaces &&
    ids.size === new Set(b.space_ids).size &&
    b.space_ids.every((id) => ids.has(id))
  );
}

/** The chosen list once the team axis goes off: what it reached stays chosen until unticked. */
export function chosenWhenTeamAxisOff(
  chosen: readonly string[],
  teamSpaceIds: readonly string[],
): string[] {
  return [...new Set([...chosen, ...teamSpaceIds])];
}

/**
 * The draft once the team axis moves. On, the chosen list is empty: the axis covers every team
 * space. Off, it starts from what is STORED: every team space when the stored axis was on, the
 * stored list otherwise.
 */
export function accessAfterAxis<A extends SubjectAccess>(
  draft: A,
  stored: SubjectAccess,
  all: boolean,
  teamSpaceIds: readonly string[],
): A {
  const kept = stored.all_team_spaces
    ? chosenWhenTeamAxisOff(stored.space_ids, teamSpaceIds)
    : [...stored.space_ids];
  return { ...draft, all_team_spaces: all, space_ids: all ? [] : kept };
}

/** The draft once one team space is ticked or unticked; none is chosen under the team axis. */
export function accessAfterToggle<A extends SubjectAccess>(
  draft: A,
  spaceId: string,
  checked: boolean,
): A {
  if (draft.all_team_spaces) return draft;
  const rest = draft.space_ids.filter((id) => id !== spaceId);
  return { ...draft, space_ids: checked ? [...rest, spaceId] : rest };
}

/**
 * A team space's row of a subject that only reaches it, with nothing to switch there: under the
 * team axis it is reached and nothing is left to choose, so ticked and locked.
 */
export function chosenSpaceRow(access: TeamReachAccess, spaceId: string) {
  return {
    checked: access.all_team_spaces || access.space_ids.includes(spaceId),
    disabled: access.all_team_spaces,
  };
}

/** The mode a team access stands in: the axis, else the chosen spaces, else none beyond its own. */
export function reachMode(access: TeamReachAccess): ReachMode {
  if (access.all_team_spaces) return "all";
  return access.space_ids.length > 0 ? "chosen" : "own";
}

/**
 * The draft once a mode is picked. Its own: no axis, nothing chosen. « Toute l'organisation »: the
 * axis. « Espaces choisis »: leaving the axis starts from what is stored, as unticking it did;
 * from its own, nothing is ticked yet.
 */
export function accessAfterMode<A extends SubjectAccess>(
  draft: A,
  stored: SubjectAccess,
  mode: ReachMode,
  teamSpaceIds: readonly string[],
): A {
  if (mode === "own") return { ...draft, all_team_spaces: false, space_ids: [] };
  if (mode === "all") return accessAfterAxis(draft, stored, true, teamSpaceIds);
  return draft.all_team_spaces ? accessAfterAxis(draft, stored, false, teamSpaceIds) : draft;
}
