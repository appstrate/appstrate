// SPDX-License-Identifier: Apache-2.0

import { isOwnPersonalSpace } from "./own-personal-space";
import { isSpaceEnterable } from "./space-lists";
import type { SpaceListed } from "../components/space-name";
import type { TeamSpace } from "./team-space";

/** A space a reach editor can place something in, with what the reader may do in it. */
export type ReachSpaceTarget = TeamSpace & {
  /** The reader belongs to it (a share needs it). */
  member: boolean;
  /** The reader holds `permission` in it. */
  governs: (permission: string) => boolean;
};

type ListedForTargets = SpaceListed & { id: string; access: "member" | "none"; personal: boolean };

/**
 * The library's spaces drawn with the reader's own listing where it knows them. Never the reader's
 * own personal space; other personal ones stay unless `teamOnly`. A space the listing does not know
 * is named by the library and is not the reader's to enter.
 */
export function selectReachSpaceTargets(
  librarySpaces: readonly { id: string; name: string }[],
  listing: readonly ListedForTargets[],
  governsIn: (spaceId: string, permission: string) => boolean,
  { teamOnly = false }: { teamOnly?: boolean } = {},
): ReachSpaceTarget[] {
  const listed = new Map(listing.map((entry) => [entry.id, entry]));
  return librarySpaces.flatMap<ReachSpaceTarget>((space) => {
    const governs = (permission: string) => governsIn(space.id, permission);
    const entry = listed.get(space.id);
    if (!entry) return [{ id: space.id, name: space.name, member: false, governs }];
    if (isOwnPersonalSpace(entry) || (teamOnly && entry.personal)) return [];
    return [{ ...entry, member: isSpaceEnterable(entry), governs }];
  });
}
