// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import type { OrgPackageItemDetail } from "@appstrate/shared-types";
import { useSpansSpaces } from "../../hooks/use-spans-spaces";
import { SkeletonLine } from "../skeleton-line";
import { DefinitionCard } from "../package-detail/definition-card";
import { PackageCard, PackageCardSkeleton } from "../package-detail/package-card";
import type { PackageFacts } from "../package-detail/package-detail-bar";

/**
 * A skill's Studio page (spec §6.3): what it is, read-only, and the spaces that run it and what
 * that means (offered to their chat and MCP clients). Everything else about a skill is the
 * organization's, on its sheet — the agents declaring it included.
 */
export function SkillOverview({
  facts,
  detail,
}: {
  facts: PackageFacts;
  detail: OrgPackageItemDetail;
}) {
  const { t } = useTranslation("agents");
  const spanning = useSpansSpaces();
  const { availability } = detail;
  const served = spanning
    ? detail.space_ids.length > 0 && "skillPage.availability.servedAcross"
    : availability &&
      (availability.state === "active"
        ? "skillPage.availability.served"
        : "skillPage.availability.notServed");
  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <DefinitionCard packageId={facts.id} description={detail.description} />
      <PackageCard
        detail={facts}
        availability={availability}
        // Not placed here, the page's band says it.
        note={
          (spanning || availability) && (
            <>
              {served && <p>{t(served)}</p>}
              <p>{t("skillPage.availability.runs")}</p>
            </>
          )
        }
      />
    </div>
  );
}

/** {@link SkillOverview} while the skill loads (`PackageDetailSkeleton`): the same cards. */
export function SkillOverviewSkeleton({ packageId }: { packageId: string | undefined }) {
  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <DefinitionCard packageId={packageId} description={<SkeletonLine className="w-32" />} />
      <PackageCardSkeleton
        packageId={packageId}
        note={
          <>
            <SkeletonLine className="w-full text-sm" />
            <SkeletonLine className="w-2/3 text-sm" />
          </>
        }
      />
    </div>
  );
}
