// SPDX-License-Identifier: Apache-2.0

import { useCallback, useMemo } from "react";
import { isSpaceId } from "../lib/addresses";
import { sheetOpens } from "../lib/sheet-reach";
import { useCanReach, useReachableSpaceLink } from "./use-can-reach";
import { useCatalogueLibrary } from "./use-library";
import { usePackageAddress, useSheetPath } from "./use-scope";

/** `settled` is false until the library answers, so a caller explaining a closed sheet waits. */
export function useSheetOpens(): { opens: (packageId: string) => boolean; settled: boolean } {
  const canReach = useCanReach();
  const sheet = useSheetPath();
  const { data: library, isSuccess } = useCatalogueLibrary();
  const listed = useMemo(
    () =>
      library &&
      new Set(Object.values(library.packages).flatMap((group) => group.map((p) => p.id))),
    [library],
  );
  const opens = useCallback(
    (packageId: string) =>
      sheetOpens({ routeGranted: canReach(sheet(packageId)), library: listed, packageId }),
    [canReach, sheet, listed],
  );
  return { opens, settled: isSuccess };
}

/**
 * In the page's own scope, or in `spaceId` (a row's, which « Tous les espaces » may repeat per
 * space). `null` where the page does not open for the reader: the caller then draws no link.
 */
export function usePackagePagePath(): (
  type: string,
  packageId: string,
  spaceId?: string,
) => string | null {
  const address = usePackageAddress();
  const canReach = useCanReach();
  return useCallback(
    (type, packageId, spaceId) => {
      if (spaceId !== undefined && !isSpaceId(spaceId)) return null;
      const page = address(type, packageId, spaceId);
      return canReach(page) ? page : null;
    },
    [address, canReach],
  );
}

/** The package's page as space `spaceId` shows it; `undefined` where it does not open for the reader. */
export function useReachablePackageLink(): (
  type: string,
  packageId: string,
  spaceId: string | undefined,
) => string | undefined {
  const packagePage = usePackagePagePath();
  const linkInSpace = useReachableSpaceLink();
  return useCallback(
    (type, packageId, spaceId) => {
      const page = packagePage(type, packageId);
      return page ? linkInSpace(page, spaceId) : undefined;
    },
    [packagePage, linkInSpace],
  );
}
