// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { Link } from "react-router";
import { useTranslation } from "react-i18next";
import {
  Hash,
  House,
  LayoutGrid,
  MessageSquare,
  Package,
  Power,
  Share2,
  type LucideIcon,
} from "lucide-react";
import { cn } from "@appstrate/ui/cn";
import type { PackageAvailability } from "@appstrate/shared-types";
import { libraryRow, useCatalogueLibrary } from "../../hooks/use-library";
import { useCatalogueDeeds } from "../../hooks/use-catalogue-deeds";
import { useSheetPath } from "../../hooks/use-scope";
import { useSheetOpens } from "../../hooks/use-sheet-opens";
import { usePackageOwnerNameOf } from "../../hooks/use-spaces";
import { useSpansSpaces } from "../../hooks/use-spans-spaces";
import { useAudienceSpaceIds } from "../../hooks/use-reach-space-targets";
import { availabilityLabel } from "../../lib/package-availability";
import { audienceLineShown, mayOffer } from "../../lib/catalogue-gates";
import { hasOrgAxis } from "../../lib/reach-axes";
import { DetailSectionCard } from "../detail-section-card";
import { PackageAudienceLine } from "../package-audience-line";
import { PackageIdValue } from "../package-id-value";
import { PackageSpaces } from "../package-spaces";
import { SkeletonLine } from "../skeleton-line";
import type { PackageFacts } from "./package-detail-bar";

/**
 * A Studio page's « Package » card: its id, its owner, the spaces it is active in, whether the
 * working space runs it and who can use it, read-only. Its header leads to the package's sheet,
 * where all of it is changed, for a reader the sheet opens for. One card for every package type.
 */
export function PackageCard({
  detail,
  availability,
  conversation = false,
  note,
}: {
  detail: PackageFacts;
  /** The working space's; `null` or absent where it holds nothing of the package. */
  availability?: PackageAvailability | null;
  /** An agent made to be talked to (it names a message field). */
  conversation?: boolean;
  /** What being active means for the type (a skill: who it is offered to), under the rows. */
  note?: ReactNode;
}) {
  const { t } = useTranslation(["settings", "agents", "common"]);
  const spanning = useSpansSpaces();
  const { source, homeSpaceId, spaceIds, type } = detail;
  const owner = usePackageOwnerNameOf()(homeSpaceId);
  const here = !spanning && availability ? availabilityLabel(availability, type) : null;
  return (
    <PackageCardFrame packageId={detail.id} availability={availability} note={note}>
      {/* No source: the package could not be read, only what the page serves of it. */}
      {source !== "" && (
        <PackageRow icon={House} label={t("catalogue.homeSpace")}>
          {source === "system" ? (
            t("catalogue.sourceSystem")
          ) : owner ? (
            owner
          ) : source === undefined || homeSpaceId !== null ? (
            <SkeletonLine className="w-20" />
          ) : (
            <span className="text-muted-foreground">{t("common:packageSpaces.hiddenHome")}</span>
          )}
        </PackageRow>
      )}
      <PackageRow icon={LayoutGrid} label={t("agents:sheet.placements")}>
        {spaceIds === undefined ? (
          <SkeletonLine className="w-24" />
        ) : spaceIds.length > 0 ? (
          <PackageSpaces item={detail} className="text-foreground" />
        ) : (
          <span className="text-muted-foreground">{t("packages.availability.nowhere")}</span>
        )}
      </PackageRow>
      {here && (
        <PackageRow icon={Power} label={t("packages.availability.here")}>
          <span className="flex items-baseline gap-2">
            <span
              aria-hidden
              className={cn(
                "size-2 shrink-0 rounded-full",
                availability?.state === "active" ? "bg-success" : "bg-warning",
              )}
            />
            {t(here.key, here.params)}
          </span>
        </PackageRow>
      )}
      {conversation && (
        <PackageRow icon={MessageSquare} label={t("agents:detail.kind")}>
          {t("agents:detail.conversationAgent")}
        </PackageRow>
      )}
    </PackageCardFrame>
  );
}

/** {@link PackageCard} while its page loads: its rows, the id the address names already drawn. */
export function PackageCardSkeleton({
  packageId,
  note,
}: {
  packageId: string | undefined;
  note?: ReactNode;
}) {
  const { t } = useTranslation(["settings", "agents"]);
  const spanning = useSpansSpaces();
  return (
    <PackageCardFrame packageId={packageId} note={note}>
      <PackageRow icon={House} label={t("catalogue.homeSpace")}>
        <SkeletonLine className="w-20" />
      </PackageRow>
      <PackageRow icon={LayoutGrid} label={t("agents:sheet.placements")}>
        <SkeletonLine className="w-24" />
      </PackageRow>
      {!spanning && (
        <PackageRow icon={Power} label={t("packages.availability.here")}>
          <SkeletonLine className="w-40" />
        </PackageRow>
      )}
    </PackageCardFrame>
  );
}

/** What the loaded card and its skeleton share: the header's way to the sheet, the id, the access. */
function PackageCardFrame({
  packageId,
  availability,
  note,
  children,
}: {
  packageId: string | undefined;
  availability?: PackageAvailability | null;
  note?: ReactNode;
  children: ReactNode;
}) {
  const { t } = useTranslation(["agents", "settings"]);
  const sheet = useSheetPath();
  const { opens } = useSheetOpens();
  return (
    <DetailSectionCard
      title={t("detail.actions.package")}
      icon={Package}
      bodyClassName="p-0"
      headerAction={
        packageId && opens(packageId)
          ? { label: t("detail.overview.viewPackage"), to: sheet(packageId) }
          : undefined
      }
    >
      <dl className="divide-y">
        <PackageRow icon={Hash} label={t("settings:catalogue.identifier")}>
          {packageId ? <PackageIdValue id={packageId} /> : <SkeletonLine className="w-40" />}
        </PackageRow>
        {children}
        {packageId && <AccessRow packageId={packageId} availability={availability} />}
      </dl>
      {note && (
        <div className="text-muted-foreground flex flex-col gap-1 border-t px-4 py-3 text-sm">
          {note}
        </div>
      )}
    </DetailSectionCard>
  );
}

/**
 * Who can use the package, from its organization library entry, then the way to the sheet's
 * « Accès » for a reader who holds a deed on it. No row where there is neither.
 */
function AccessRow({
  packageId,
  availability,
}: {
  packageId: string;
  availability: PackageAvailability | null | undefined;
}) {
  const { t } = useTranslation("agents");
  const sheet = useSheetPath();
  const deedsOf = useCatalogueDeeds();
  const { opens } = useSheetOpens();
  // Decided from the org-wide library row: the availability lacks the facts « Accès » reads.
  const library = useCatalogueLibrary();
  const entry = libraryRow(library.data, packageId);
  const manages = opens(packageId) && !!entry && Object.values(deedsOf(entry)).some(Boolean);
  const audienceSpaces = useAudienceSpaceIds();
  const row = entry && audienceLineShown(entry, audienceSpaces) ? entry : undefined;
  // The skeleton stands only where the availability already proves the line will: one shape,
  // loaded or not.
  const loading =
    library.isLoading &&
    !!availability &&
    (hasOrgAxis(availability.access) || mayOffer(availability) || availability.active_by_default);
  if (!row && !loading && !manages) return null;
  return (
    <PackageRow icon={Share2} label={t("detail.tabAccess")}>
      <span className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        {loading && <SkeletonLine className="w-32" />}
        {row && <PackageAudienceLine item={row} />}
        {manages && (
          <Link
            to={sheet(packageId, { tab: "access" })}
            className="text-primary font-medium hover:underline"
          >
            {t("sheet.manageAccess")}
          </Link>
        )}
      </span>
    </PackageRow>
  );
}

/** One fact of the card: its icon and label, then its value, which wraps. */
function PackageRow({
  icon: Icon,
  label,
  children,
}: {
  icon: LucideIcon;
  label: string;
  children: ReactNode;
}) {
  return (
    <div className="flex min-h-12 items-center gap-3 px-4 py-2 text-sm">
      <dt className="text-muted-foreground flex w-36 shrink-0 items-center gap-2">
        <Icon className="size-4 shrink-0" aria-hidden />
        {label}
      </dt>
      <dd className="min-w-0 flex-1">{children}</dd>
    </div>
  );
}
