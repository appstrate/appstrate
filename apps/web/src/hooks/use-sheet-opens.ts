// SPDX-License-Identifier: Apache-2.0

import { useCallback, useMemo } from "react";
import { sheetOpens } from "../lib/sheet-reach";
import { useCanReach } from "./use-can-reach";
import { useCatalogueLibrary } from "./use-library";
import { usePackageAddress, useSheetPath } from "./use-scope";

/**
 * What every link to a package's sheet asks (`sheetOpens`): whether the sheet opens for the reader.
 * `settled` is false until the library answers, so a caller that says why a sheet is closed
 * waits for it instead of flashing the refusal.
 */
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
 * Where a link to a package leads (`usePackageAddress`), or `null` when it would lead to a sheet
 * that does not open for the reader (`useSheetOpens`, `null` too while the library loads): the
 * caller then draws no link.
 */
export function usePackagePagePath(): (type: string, packageId: string) => string | null {
  const address = usePackageAddress();
  const { opens } = useSheetOpens();
  return useCallback(
    (type, packageId) => (type === "skill" && !opens(packageId) ? null : address(type, packageId)),
    [address, opens],
  );
}
