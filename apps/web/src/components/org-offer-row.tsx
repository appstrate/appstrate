// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { Button } from "@appstrate/ui/components/button";
import type { LibraryPackageItem } from "../hooks/use-library";
import { useUrlModal } from "../hooks/use-url-modal";
import { SkeletonLine } from "./skeleton-line";
import { useSpaces } from "../hooks/use-spaces";
import { mayOpenAudience } from "../lib/catalogue-gates";
import { NO_OFFER, teamSpacePredicate } from "../lib/org-offer-change";
import { reachSummary, reachSummaryText } from "../lib/reach-summary";
import { ACCESS_PARAM } from "./package-audience/audience-dialog";

/**
 * « Qui peut l'utiliser · <espaces personnels> · <espaces d'équipe> »: the package's audience, with
 * « Modifier » opening « Accès » (`?access=`, the dialog the page's Actions menu mounts) for a
 * reader who may change it (`mayOpenAudience`); read-only for anyone else while an offer stands,
 * absent otherwise.
 */
export function OrgOfferRow({ item }: { item: LibraryPackageItem }) {
  const { t } = useTranslation("settings");
  const access = useUrlModal(ACCESS_PARAM);
  const listing = useSpaces();
  const editable = mayOpenAudience(item);
  const defaultActive = item.active_by_default && !item.org_offer;
  if (!defaultActive && !item.org_offer && !editable) return null;
  const offer = item.org_offer ?? NO_OFFER;
  const isTeamSpace = teamSpacePredicate(listing.data);
  // The team spaces holding it, switched off or not: its home is where it lives, not where it reaches.
  const summary = reachSummaryText(
    t,
    reachSummary(
      offer,
      item.placements
        .filter((placement) => isTeamSpace(placement.space_id) && placement.state !== "none")
        .map((placement) => placement.space_id),
      item.home_space_id,
    ),
    t("reach.summary.homeOnly"),
  );
  return (
    <div
      className="border-border flex items-center justify-between gap-3 rounded-lg border px-4 py-3 text-sm"
      data-testid="package-audience-row"
    >
      <div className="min-w-0">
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
      {editable && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="shrink-0"
          aria-label={t("audience.edit", { package: item.name || item.id })}
          onClick={() => access.open(item.id)}
        >
          {t("audience.editAction")}
        </Button>
      )}
    </div>
  );
}

/** {@link OrgOfferRow} while the organization library loads: its frame, one line and the button's height. */
export function OrgOfferRowSkeleton() {
  return (
    <div className="border-border flex items-center justify-between gap-3 rounded-lg border px-4 py-3 text-sm">
      <div className="flex min-h-8 min-w-0 items-center">
        <SkeletonLine className="w-56 text-sm" />
      </div>
    </div>
  );
}
