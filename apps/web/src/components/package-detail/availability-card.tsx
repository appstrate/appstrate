// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { Share2 } from "lucide-react";
import { Badge } from "@appstrate/ui/components/badge";
import type { PackageType } from "@appstrate/core/validation";
import type { PackageAvailability } from "@appstrate/shared-types";
import { libraryRow, useCatalogueLibrary } from "../../hooks/use-library";
import { useCatalogueDeeds } from "../../hooks/use-catalogue-deeds";
import { usePackageSheet, useSheetPath } from "../../hooks/use-scope";
import { useSheetOpens } from "../../hooks/use-sheet-opens";
import { useAudienceSpaceIds } from "../../hooks/use-reach-space-targets";
import { availabilityLabel } from "../../lib/package-availability";
import { DetailSectionCard } from "../detail-section-card";
import { OperationalStat } from "../operational-stat";
import { OrgOfferRow, OrgOfferRowSkeleton } from "../org-offer-row";
import { audienceLineShown, mayOffer } from "../../lib/catalogue-gates";
import { hasOrgAxis } from "../../lib/reach-axes";
import { SkeletonLine } from "../skeleton-line";

/**
 * Whether the working space runs the package and how it got there, then its audience, from its
 * organization library entry (`OrgOfferRow`), read-only. Where the reader holds a deed on its
 * access (access, activation, owner, « Retirer »), a link to the package's sheet, where access is
 * managed; none on the sheet itself. One card for every package type.
 */
export function AvailabilityCard({
  type,
  packageId,
  availability,
  note,
}: {
  type: PackageType;
  packageId: string;
  availability: PackageAvailability;
  /** What the availability means for the type (a skill: who it is offered to), under the row. */
  note?: ReactNode;
}) {
  const { t } = useTranslation("settings");
  const sheet = useSheetPath();
  const onSheet = usePackageSheet();
  const deedsOf = useCatalogueDeeds();
  const { opens } = useSheetOpens();
  const { key, params } = availabilityLabel(availability, type);
  // Decided from the org-wide library row: the availability lacks the facts « Accès » reads.
  const library = useCatalogueLibrary();
  const entry = libraryRow(library.data, packageId);
  const manages =
    !onSheet && opens(packageId) && !!entry && Object.values(deedsOf(entry)).some(Boolean);
  const audienceSpaces = useAudienceSpaceIds();
  const row = entry && audienceLineShown(entry, audienceSpaces) ? entry : undefined;
  // The skeleton stands only where the availability already proves the line will: one shape,
  // loaded or not.
  const audienceLoading =
    library.isLoading &&
    (hasOrgAxis(availability.access) || mayOffer(availability) || availability.active_by_default);
  return (
    <DetailSectionCard title={t("packages.availability.title")} icon={Share2} bodyClassName="p-0">
      <dl className="divide-y">
        <OperationalStat label={t("packages.availability.here")} value={t(key, params)} size="sm" />
      </dl>
      {note && <AvailabilityNote>{note}</AvailabilityNote>}
      {(row || audienceLoading || manages) && (
        <div className="flex flex-col gap-3 border-t p-4">
          {audienceLoading && <OrgOfferRowSkeleton />}
          {row && <OrgOfferRow item={row} />}
          {manages && (
            <Link
              to={sheet(packageId, { tab: "access" })}
              className="text-primary w-fit text-sm font-medium hover:underline"
            >
              {t("packages.availability.manageOnSheet")}
            </Link>
          )}
        </div>
      )}
    </DetailSectionCard>
  );
}

/**
 * The header pill of a package page: the same sentence as the card's « Dans cet espace » row,
 * green when the working space runs the package. Absent for the expected case, a package active
 * in its home space: it says only what the reader would not assume (switched off here, or
 * running here through a share, the organization or the platform). The page leaves it out in
 * « Tous les espaces », where the spaces it is active in say it.
 */
export function AvailabilityBadge({
  type,
  availability,
}: {
  type: PackageType;
  availability: PackageAvailability;
}) {
  const { t } = useTranslation("settings");
  const { key, params } = availabilityLabel(availability, type);
  if (availability.state === "active" && availability.via === "home") return null;
  return (
    <Badge variant={availability.state === "active" ? "success" : "warning"} className="shrink-0">
      {t(key, params)}
    </Badge>
  );
}

/**
 * {@link AvailabilityCard} while its page loads: the title and the « Dans cet espace » row, the
 * part every card draws, and its `note` when the type has one. The audience line stands only where
 * the library row says so, which the skeleton cannot know.
 */
export function AvailabilityCardSkeleton({ note }: { note?: ReactNode }) {
  const { t } = useTranslation("settings");
  return (
    <DetailSectionCard title={t("packages.availability.title")} icon={Share2} bodyClassName="p-0">
      <dl className="divide-y">
        <OperationalStat
          label={t("packages.availability.here")}
          value={<SkeletonLine className="w-40 text-sm" />}
          size="sm"
        />
      </dl>
      {note && <AvailabilityNote>{note}</AvailabilityNote>}
    </DetailSectionCard>
  );
}

/** {@link AvailabilityCard}'s `note`: muted text under its rows. */
export function AvailabilityNote({ children }: { children: ReactNode }) {
  return (
    <div className="text-muted-foreground flex flex-col gap-1 border-t px-4 py-3 text-sm">
      {children}
    </div>
  );
}
