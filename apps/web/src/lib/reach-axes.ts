// SPDX-License-Identifier: Apache-2.0

import type { components } from "../api/client";

/** The axes every reach subject has (an org offer, an OAuth client's access); a subject without a personal axis keeps `false`. */
export type ReachAxes = components["schemas"]["OrgOffer"];

/** Whether a draft's axes are the stored ones. */
export function sameAxes(a: ReachAxes, b: ReachAxes): boolean {
  return a.all_personal_spaces === b.all_personal_spaces && a.all_team_spaces === b.all_team_spaces;
}

/** A package offer's or an OAuth client's whole access; a connection's has no personal axis. */
export type ReachAccess = components["schemas"]["ReachAccess"];
export type ConnectionAccess = components["schemas"]["ConnectionAccess"];
export type SubjectAccess = ConnectionAccess & { all_personal_spaces?: boolean };

/** Whether two id lists hold the same ids in the same order. */
export function sameIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

/** Whether two accesses are the same state (ids compared in order: normalise first). */
export function sameAccess(a: SubjectAccess, b: SubjectAccess): boolean {
  return (
    !!a.all_personal_spaces === !!b.all_personal_spaces &&
    a.all_team_spaces === b.all_team_spaces &&
    sameIds(a.space_ids, b.space_ids)
  );
}

/** The chosen list once the team axis goes off: what it reached stays chosen until unticked. */
export function chosenWhenTeamAxisOff(
  chosen: readonly string[],
  teamSpaceIds: readonly string[],
): string[] {
  return [...new Set([...chosen, ...teamSpaceIds])];
}
