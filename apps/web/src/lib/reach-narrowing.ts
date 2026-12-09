// SPDX-License-Identifier: Apache-2.0

import type { ReachAccess } from "./reach-axes";

/** What a save takes away from a subject's reach, shown before it narrows. */
export interface ReachNarrowing {
  /** The team spaces reached now and not after, in the order given. */
  teamSpaceIds: string[];
}

/** `teamSpaceIds`: the team spaces the reader sees, the subject's home excluded (always reached). */
export function reachNarrowing(
  current: ReachAccess,
  next: ReachAccess,
  teamSpaceIds: readonly string[],
): ReachNarrowing {
  const reaches = (state: ReachAccess, spaceId: string) =>
    state.all_team_spaces || state.space_ids.includes(spaceId);
  return {
    teamSpaceIds: teamSpaceIds.filter(
      (spaceId) => reaches(current, spaceId) && !reaches(next, spaceId),
    ),
  };
}

/** Whether a save takes any reach away. */
export const narrows = (narrowing: ReachNarrowing): boolean => narrowing.teamSpaceIds.length > 0;
