// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import type { LibraryPackageItem } from "../hooks/use-library";
import { SkeletonLine } from "./skeleton-line";
import { hasOrgAxis } from "../lib/reach-axes";
import { reachSummaryText } from "../lib/reach-summary";

/**
 * « Qui peut l'utiliser · <espaces d'équipe> »: the package's audience, read-only. Changing it is
 * the catalogue's « Gérer l'accès… », which the card holding this line links to. The caller
 * decides whether the line stands (`audienceLineShown`).
 */
export function OrgOfferRow({ item }: { item: LibraryPackageItem }) {
  const { t } = useTranslation("settings");
  const defaultActive = item.active_by_default && !hasOrgAxis(item.access);
  // A system package has no home: without the offer, each space switches it on itself.
  const whenEmpty = t(
    item.source === "system" ? "reach.summary.eachSpace" : "reach.summary.homeOnly",
  );
  const summary = reachSummaryText(t, item.access, whenEmpty);
  return (
    <div
      className="border-border rounded-lg border px-4 py-3 text-sm"
      data-testid="package-audience-row"
    >
      {defaultActive ? (
        <>
          <p className="font-medium">{t("catalogue.orgOffer.defaultActive")}</p>
          <p className="text-muted-foreground mt-0.5 text-xs">
            {t("catalogue.orgOffer.defaultActiveHelp")}
          </p>
        </>
      ) : (
        <p>
          <span className="text-muted-foreground">{t("audience.label")} · </span>
          <span className="font-medium">{summary}</span>
        </p>
      )}
    </div>
  );
}

/** {@link OrgOfferRow} while the organization library loads: its frame and one line. */
export function OrgOfferRowSkeleton() {
  return (
    <div className="border-border rounded-lg border px-4 py-3 text-sm">
      <SkeletonLine className="w-56 text-sm" />
    </div>
  );
}
