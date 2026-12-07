// SPDX-License-Identifier: Apache-2.0

import { useCatalogueLibrary } from "./use-library";
import { useRowSpaceGrants } from "./use-permissions";
import { useSpaces } from "./use-spaces";
import { selectReachSpaceTargets, type ReachSpaceTarget } from "../lib/reach-space-targets";

/**
 * The organization's spaces the reader can see (`/api/library`) drawn with the reader's own
 * listing where it knows them: every reach editor's list. See {@link selectReachSpaceTargets} for
 * what it leaves out.
 */
export function useReachSpaceTargets({
  enabled = true,
  teamOnly = false,
}: { enabled?: boolean; teamOnly?: boolean } = {}): {
  targets: ReachSpaceTarget[];
  isLoading: boolean;
} {
  const library = useCatalogueLibrary({ enabled });
  const listing = useSpaces(enabled);
  const grants = useRowSpaceGrants();
  const targets = selectReachSpaceTargets(library.data?.spaces ?? [], listing.data ?? [], grants, {
    teamOnly,
  });
  return { targets, isLoading: enabled && (library.isLoading || listing.isLoading) };
}
