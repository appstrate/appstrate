// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { menuSections, type PackageMenuEntry } from "../package-detail/package-menu";
import { placementEntries, usePlacementDeeds } from "../package-detail/use-placement-deeds";
import { useViewPackageEntry } from "../package-detail/use-view-package-entry";

/**
 * The skill Studio page's Actions menu: « Voir le package », where everything a skill is gets
 * edited, and « Activer » / « Désactiver » in the space the page reads it in (spec §6.3), the one
 * fact a space holds about a skill.
 */
export function useSkillActions(packageId: string) {
  const { t } = useTranslation("agents");
  const viewPackage = useViewPackageEntry(packageId);
  const placement = usePlacementDeeds(packageId);
  const entries: PackageMenuEntry[] = [viewPackage, ...placementEntries(placement, t)];
  return { sections: menuSections(entries), dialogs: placement.dialog };
}
