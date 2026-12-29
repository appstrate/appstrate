// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { Copy, Package } from "lucide-react";
import { toast } from "sonner";
import { useCopyToClipboard } from "@appstrate/ui/use-copy-to-clipboard";
import { useSheetPath } from "../../hooks/use-scope";
import { useSheetOpens } from "../../hooks/use-sheet-opens";
import type { PackageMenuEntry } from "./package-menu";

/**
 * What opens a Studio page's Actions menu whatever the package's type: « Voir le package », the way
 * to its sheet, where what the package IS gets edited, hidden for a reader the sheet does not open
 * for; then « Copier l'identifiant », which the page shows on its « Aperçu » alone.
 */
export function usePackageEntries(packageId: string): PackageMenuEntry[] {
  const { t } = useTranslation("agents");
  const sheet = useSheetPath();
  const { opens } = useSheetOpens();
  const { copy } = useCopyToClipboard();
  return [
    {
      id: "view-package",
      group: "build",
      icon: Package,
      label: t("detail.overview.viewPackage"),
      to: sheet(packageId),
      hidden: !opens(packageId),
    },
    {
      id: "copy-id",
      group: "build",
      icon: Copy,
      label: t("detail.copyId"),
      onSelect: () =>
        // Nothing on screen shows the clipboard changed; a refused copy says so itself.
        void copy(packageId).then((copied) => {
          if (copied) toast.success(t("detail.idCopied"));
        }),
    },
  ];
}
