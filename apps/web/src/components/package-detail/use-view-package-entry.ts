// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { Package } from "lucide-react";
import { useSheetPath } from "../../hooks/use-scope";
import { useSheetOpens } from "../../hooks/use-sheet-opens";
import type { PackageMenuEntry } from "./package-menu";

/**
 * « Voir le package », first in a Studio page's Actions menu whatever the package's type: the way
 * to its sheet, where what the package IS gets edited. Hidden for a reader the sheet does not open for.
 */
export function useViewPackageEntry(packageId: string): PackageMenuEntry {
  const { t } = useTranslation("agents");
  const sheet = useSheetPath();
  const { opens } = useSheetOpens();
  return {
    id: "view-package",
    group: "build",
    icon: Package,
    label: t("detail.overview.viewPackage"),
    to: sheet(packageId),
    hidden: !opens(packageId),
  };
}
