// SPDX-License-Identifier: Apache-2.0

import { useCatalogueLibrary } from "./use-library";
import { useSpaces } from "./use-spaces";
import {
  audienceSpaceIds,
  selectReachSpaceTargets,
  type ReachSpaceTarget,
} from "../lib/reach-space-targets";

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
  const targets = selectReachSpaceTargets(library.data?.spaces ?? [], listing.data ?? [], {
    teamOnly,
  });
  return { targets, isLoading: enabled && (library.isLoading || listing.isLoading) };
}

/** {@link audienceSpaceIds} for the reader: the spaces where a placement deed opens « Accès ». */
export function useAudienceSpaceIds(): ReadonlySet<string> {
  const library = useCatalogueLibrary();
  const listing = useSpaces();
  return audienceSpaceIds(library.data?.spaces ?? [], listing.data);
}
