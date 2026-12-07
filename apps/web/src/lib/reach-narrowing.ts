// SPDX-License-Identifier: Apache-2.0

import type { SubjectAccess } from "./reach-axes";

/** What a save takes away from a subject's reach, shown before it narrows. */
export interface ReachNarrowing {
  /** The team spaces reached now and not after, in the order given. */
  teamSpaceIds: string[];
  /** The personal axis goes from on to off. */
  personal: boolean;
}

/** `teamSpaceIds`: the team spaces the reader sees, the subject's home excluded (always reached). */
export function reachNarrowing(
  current: SubjectAccess,
  next: SubjectAccess,
  teamSpaceIds: readonly string[],
): ReachNarrowing {
  const reaches = (state: SubjectAccess, spaceId: string) =>
    state.all_team_spaces || state.space_ids.includes(spaceId);
  return {
    teamSpaceIds: teamSpaceIds.filter(
      (spaceId) => reaches(current, spaceId) && !reaches(next, spaceId),
    ),
    personal: !!current.all_personal_spaces && !next.all_personal_spaces,
  };
}

/** Whether a save takes any reach away. */
export const narrows = (narrowing: ReachNarrowing): boolean =>
  narrowing.personal || narrowing.teamSpaceIds.length > 0;
