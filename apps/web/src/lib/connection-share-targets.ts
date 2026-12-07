// SPDX-License-Identifier: Apache-2.0

import { chosenWhenTeamAxisOff, type ConnectionAccess } from "./reach-axes";

/** The share editor's spaces: the shareable ones, then those already shared into that no longer are; the listing's form (with its tile) wins. */
export function connectionShareTargets<T extends { id: string }, L extends { id: string }>(
  listing: readonly L[] | undefined,
  shareable: readonly T[],
  shared: readonly T[],
): (L | T)[] {
  const listed = new Map((listing ?? []).map((space) => [space.id, space]));
  const sharedOnly = shared.filter((space) => !shareable.some((s) => s.id === space.id));
  return [...shareable, ...sharedOnly].map((space) => listed.get(space.id) ?? space);
}

/** The access after the team axis moves: switching it off keeps every team space it reached chosen. */
export function accessAfterAxis(
  current: ConnectionAccess,
  all: boolean,
  teamSpaceIds: readonly string[],
): ConnectionAccess {
  return {
    all_team_spaces: all,
    space_ids: all ? current.space_ids : chosenWhenTeamAxisOff(current.space_ids, teamSpaceIds),
  };
}

/** The access after one space is ticked or unticked. */
export function accessAfterToggle(
  current: ConnectionAccess,
  spaceId: string,
  checked: boolean,
): ConnectionAccess {
  const rest = current.space_ids.filter((id) => id !== spaceId);
  return {
    all_team_spaces: current.all_team_spaces,
    space_ids: checked ? [...rest, spaceId] : rest,
  };
}
