// SPDX-License-Identifier: Apache-2.0

import { isOwnPersonalSpace } from "./own-personal-space";
import { isSpaceEnterable } from "./space-lists";
import type { SpaceListed } from "../components/space-name";
import type { TeamSpace } from "./team-space";

/** A space a reach editor can place something in. */
export type ReachSpaceTarget = TeamSpace & {
  /** The reader belongs to it (a share needs it). */
  member: boolean;
};

type ListedForTargets = SpaceListed & { id: string; access: "member" | "none"; personal: boolean };

/**
 * The spaces « Accès » lists ({@link selectReachSpaceTargets}, `teamOnly`), as ids: the only ones
 * where a placement deed opens the dialog. Empty until the reader's listing is known, so no deed
 * counts in a space the dialog would leave out (the reader's own personal space above all).
 */
export function audienceSpaceIds(
  librarySpaces: readonly { id: string; name: string }[],
  listing: readonly ListedForTargets[] | undefined,
): ReadonlySet<string> {
  if (!listing) return new Set();
  const targets = selectReachSpaceTargets(librarySpaces, listing, { teamOnly: true });
  return new Set(targets.map((target) => target.id));
}

/**
 * The library's spaces drawn with the reader's own listing where it knows them. Never the reader's
 * own personal space; other personal ones stay unless `teamOnly`. A space the listing does not know
 * is named by the library and is not the reader's to enter.
 */
export function selectReachSpaceTargets(
  librarySpaces: readonly { id: string; name: string }[],
  listing: readonly ListedForTargets[],
  { teamOnly = false }: { teamOnly?: boolean } = {},
): ReachSpaceTarget[] {
  const listed = new Map(listing.map((entry) => [entry.id, entry]));
  return librarySpaces.flatMap<ReachSpaceTarget>((space) => {
    const entry = listed.get(space.id);
    if (!entry) return [{ id: space.id, name: space.name, member: false }];
    if (isOwnPersonalSpace(entry) || (teamOnly && entry.personal)) return [];
    return [{ ...entry, member: isSpaceEnterable(entry) }];
  });
}
