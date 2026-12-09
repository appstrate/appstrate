// SPDX-License-Identifier: Apache-2.0

import { useCallback } from "react";
import type { LibraryPackageItem } from "./use-library";
import { useHereSpaceId } from "./use-overview-mode";
import { useRowSpaceGrants } from "./use-permissions";
import { useAudienceSpaceIds } from "./use-reach-space-targets";
import { useSpaces } from "./use-spaces";
import { catalogueDeeds, type CatalogueDeeds } from "../lib/catalogue-deeds";

/**
 * The reader's deeds on a library row ({@link catalogueDeeds}), standing where they stand: the
 * catalogue's menus, and the package page's link over to them.
 */
export function useCatalogueDeeds(): (pkg: LibraryPackageItem) => CatalogueDeeds {
  const here = useHereSpaceId();
  const audienceSpaces = useAudienceSpaceIds();
  const { data: spaces } = useSpaces();
  const grants = useRowSpaceGrants();
  return useCallback(
    (pkg) => catalogueDeeds(pkg, { here, audienceSpaces, spaces: spaces ?? [], grants }),
    [here, audienceSpaces, spaces, grants],
  );
}
