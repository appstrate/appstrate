// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { usePackageDetail } from "../../hooks/use-packages";
import { skillOffHere } from "../../lib/package-availability";
import { menuSections, type PackageMenuEntry } from "../package-detail/package-menu";
import { placementEntries, usePlacementDeeds } from "../package-detail/use-placement-deeds";
import { usePackageEntries } from "../package-detail/use-package-entries";

/**
 * The skill Studio page's Actions menu: « Voir le package », where everything a skill is gets
 * edited, « Copier l'identifiant », and « Activer » / « Désactiver » in the space the page reads it in (spec §6.3), the one
 * fact a space holds about a skill. Not placed there, « Activer » is the page's band's.
 */
export function useSkillActions(packageId: string) {
  const { t } = useTranslation("agents");
  const { data: detail } = usePackageDetail("skill", packageId);
  const packageEntries = usePackageEntries(packageId);
  const placement = usePlacementDeeds(packageId, detail ? skillOffHere(detail) : null);
  const entries: PackageMenuEntry[] = [...packageEntries, ...placementEntries(placement, t)];
  return menuSections(entries);
}
