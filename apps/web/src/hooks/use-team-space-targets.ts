// SPDX-License-Identifier: Apache-2.0

import { useCatalogueLibrary } from "./use-library";
import { useRowSpaceGrants } from "./use-permissions";
import { useSpaces } from "./use-spaces";
import { isOwnPersonalSpace } from "../lib/own-personal-space";
import { isSpaceEnterable } from "../lib/space-lists";
import { isListedSpace, type TeamSpace } from "../lib/team-space";

/** A team space the reader can see, with what the reader may do in it. */
export type TeamSpaceTarget = TeamSpace & {
  /** The reader belongs to it (a share needs it). */
  member: boolean;
  /** The reader holds `permission` in it. */
  governs: (permission: string) => boolean;
};

/**
 * The organization's spaces the reader can see, the one source of every reach editor's list: the
 * organization map (`/api/library`, graded by the caller) drawn with the reader's own listing
 * where it knows the space. Never the reader's own personal space; a listed personal one an
 * administrator is shown (an orphaned one) stays unless `teamOnly`.
 */
export function useTeamSpaceTargets({
  enabled = true,
  teamOnly = false,
}: { enabled?: boolean; teamOnly?: boolean } = {}): {
  targets: TeamSpaceTarget[];
  isLoading: boolean;
} {
  const library = useCatalogueLibrary({ enabled });
  const listing = useSpaces(enabled);
  const grants = useRowSpaceGrants();
  const listed = new Map((listing.data ?? []).map((entry) => [entry.id, entry]));
  const targets = (library.data?.spaces ?? []).flatMap<TeamSpaceTarget>((space) => {
    const governs = (permission: string) => grants(space.id, permission);
    const entry = listed.get(space.id);
    if (!entry) return [{ id: space.id, name: space.name, member: false, governs }];
    if (isOwnPersonalSpace(entry) || (teamOnly && isListedSpace(entry) && entry.personal))
      return [];
    return [{ ...entry, member: isSpaceEnterable(entry), governs }];
  });
  return { targets, isLoading: enabled && (library.isLoading || listing.isLoading) };
}
