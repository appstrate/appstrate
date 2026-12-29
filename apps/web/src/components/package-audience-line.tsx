// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import type { LibraryPackageItem } from "../hooks/use-library";
import { hasOrgAxis } from "../lib/reach-axes";
import { reachSummaryText } from "../lib/reach-summary";

/**
 * Who can use the package, read-only: changing it is its sheet's « Accès ». The caller decides
 * whether the line stands (`audienceLineShown`).
 */
export function PackageAudienceLine({ item }: { item: LibraryPackageItem }) {
  const { t } = useTranslation("settings");
  const defaultActive = item.active_by_default && !hasOrgAxis(item.access);
  // A system package has no home: without the offer, each space switches it on itself.
  const whenEmpty = t(
    item.source === "system" ? "reach.summary.eachSpace" : "reach.summary.homeOnly",
  );
  return (
    <span data-testid="package-audience">
      {defaultActive ? (
        <>
          {t("catalogue.orgOffer.defaultActive")}
          <span className="text-muted-foreground block text-xs">
            {t("catalogue.orgOffer.defaultActiveHelp")}
          </span>
        </>
      ) : (
        reachSummaryText(t, item.access, whenEmpty)
      )}
    </span>
  );
}
