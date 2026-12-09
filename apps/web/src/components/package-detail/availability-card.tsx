// SPDX-License-Identifier: Apache-2.0

import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { Share2 } from "lucide-react";
import { Badge } from "@appstrate/ui/components/badge";
import type { PackageType } from "@appstrate/core/validation";
import type { PackageAvailability } from "@appstrate/shared-types";
import { libraryRow, useCatalogueLibrary } from "../../hooks/use-library";
import { useAudienceSpaceIds } from "../../hooks/use-reach-space-targets";
import { availabilityLabel } from "../../lib/package-availability";
import { DetailSectionCard } from "../detail-section-card";
import { OperationalStat } from "../operational-stat";
import { OrgOfferRow, OrgOfferRowSkeleton } from "../org-offer-row";
import { audienceLineShown, mayOffer } from "../../lib/catalogue-gates";
import { hasOrgAxis } from "../../lib/reach-axes";
import { SkeletonLine } from "../skeleton-line";
import { useCatalogueEntry } from "./catalogue-link";

/**
 * Whether the working space runs the package and how it got there, then its audience and where it
 * runs, from its organization library entry (`OrgOfferRow`), and the link to the catalogue. One
 * card for every package type; activation itself stays the page's own control.
 */
export function AvailabilityCard({
  type,
  packageId,
  availability,
  catalogueVersion,
}: {
  type: PackageType;
  packageId: string;
  availability: PackageAvailability;
  /** The version the catalogue sheet opens on, as the page's actions menu (`catalogueVersionFor`). */
  catalogueVersion?: string;
}) {
  const { t } = useTranslation("settings");
  const catalogue = useCatalogueEntry(type, packageId, catalogueVersion);
  const { key, params } = availabilityLabel(availability, type);
  // Decided from the org-wide library row (`mayOpenAudience`, the page menu's criterion): the
  // availability lacks the facts that open « Accès ».
  const library = useCatalogueLibrary();
  const entry = libraryRow(library.data, packageId);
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
      {(row || audienceLoading || catalogue) && (
        <div className="flex flex-col gap-3 border-t p-4">
          {audienceLoading && <OrgOfferRowSkeleton />}
          {row && <OrgOfferRow item={row} audienceSpaces={audienceSpaces} />}
          {catalogue && (
            <Link
              to={catalogue.to}
              state={catalogue.state}
              className="text-primary w-fit text-sm font-medium hover:underline"
            >
              {catalogue.label}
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
 * part every card draws. The audience line stands only where the library row says so, which the
 * skeleton cannot know.
 */
export function AvailabilityCardSkeleton() {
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
    </DetailSectionCard>
  );
}
