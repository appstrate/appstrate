// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { Package } from "lucide-react";
import { useSheetPath } from "../../hooks/use-scope";
import { useSheetOpens } from "../../hooks/use-sheet-opens";
import { menuSections, type PackageMenuEntry } from "../package-detail/package-menu";
import { placementEntries, usePlacementDeeds } from "../package-detail/use-placement-deeds";

/**
 * The skill Studio page's Actions menu: « Voir le package », where everything a skill is gets
 * edited, and « Activer » / « Désactiver » in the space the page reads it in (spec §6.3), the one
 * fact a space holds about a skill.
 */
export function useSkillActions(packageId: string) {
  const { t } = useTranslation("agents");
  const sheet = useSheetPath();
  const { opens } = useSheetOpens();
  const placement = usePlacementDeeds(packageId);
  const entries: PackageMenuEntry[] = [
    {
      id: "view-package",
      group: "build",
      icon: Package,
      label: t("detail.overview.viewPackage"),
      to: sheet(packageId),
      hidden: !opens(packageId),
    },
    ...placementEntries(placement, t),
  ];
  return { sections: menuSections(entries), dialogs: placement.dialog };
}
