// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { Share2 } from "lucide-react";
import type { OrgPackageItemDetail } from "@appstrate/shared-types";
import { useSpansSpaces } from "../../hooks/use-spans-spaces";
import { useSpaceLabelOf } from "../../hooks/use-spaces";
import { DetailSectionCard } from "../detail-section-card";
import { OperationalStat } from "../operational-stat";
import { SkeletonLine } from "../skeleton-line";
import {
  AvailabilityCard,
  AvailabilityCardSkeleton,
  AvailabilityNote,
} from "../package-detail/availability-card";
import { DefinitionCard } from "../package-detail/definition-card";

/**
 * A skill's Aperçu (spec §6.3), its page's one tab: what it is, read-only, and whether the space
 * runs it and what that means (offered to the space's chat and MCP clients). Everything else about
 * a skill is the organization's, on its sheet — the agents declaring it included.
 */
export function SkillOverview({
  packageId,
  detail,
}: {
  packageId: string;
  detail: OrgPackageItemDetail;
}) {
  const { t } = useTranslation("agents");
  const spanning = useSpansSpaces();
  return (
    <div className="grid items-start gap-6 lg:grid-cols-2">
      <DefinitionCard packageId={packageId} description={detail.description} />
      {spanning ? (
        <ActiveSpacesCard spaceIds={detail.space_ids} />
      ) : (
        detail.availability && (
          <AvailabilityCard
            type="skill"
            packageId={packageId}
            availability={detail.availability}
            note={
              <>
                <p>
                  {t(
                    detail.availability.state === "active"
                      ? "skillPage.availability.served"
                      : "skillPage.availability.notServed",
                  )}
                </p>
                <p>{t("skillPage.availability.runs")}</p>
              </>
            }
          />
        )
      )}
    </div>
  );
}

const NOTE_SKELETON = (
  <>
    <SkeletonLine className="w-full text-sm" />
    <SkeletonLine className="w-2/3 text-sm" />
  </>
);

/**
 * « Tous les espaces »: the spaces the skill is active in, each serving it to its chat and MCP
 * clients. Without `spaceIds`, the skill is still loading.
 */
function ActiveSpacesCard({ spaceIds }: { spaceIds?: readonly string[] }) {
  const { t } = useTranslation(["settings", "agents"]);
  const labelOf = useSpaceLabelOf();
  const names = spaceIds?.flatMap((id) => labelOf(id) ?? []);
  return (
    <DetailSectionCard title={t("packages.availability.title")} icon={Share2} bodyClassName="p-0">
      <dl className="divide-y">
        <OperationalStat
          size="sm"
          label={t("agents:skillPage.availability.activeIn")}
          value={
            !names ? (
              <SkeletonLine className="w-32" />
            ) : names.length > 0 ? (
              names.join(", ")
            ) : (
              <span className="text-muted-foreground">
                {t("agents:skillPage.availability.activeNowhere")}
              </span>
            )
          }
        />
      </dl>
      <AvailabilityNote>
        {!names ? (
          NOTE_SKELETON
        ) : (
          <>
            {names.length > 0 && <p>{t("agents:skillPage.availability.servedAcross")}</p>}
            <p>{t("agents:skillPage.availability.runs")}</p>
          </>
        )}
      </AvailabilityNote>
    </DetailSectionCard>
  );
}

/** {@link SkillOverview} while the skill loads (`PackageDetailSkeleton`): the same cards. */
export function SkillOverviewSkeleton({ packageId }: { packageId: string | undefined }) {
  const spanning = useSpansSpaces();
  return (
    <div className="grid items-start gap-6 lg:grid-cols-2">
      <DefinitionCard packageId={packageId} description={<SkeletonLine className="w-32" />} />
      {spanning ? <ActiveSpacesCard /> : <AvailabilityCardSkeleton note={NOTE_SKELETON} />}
    </div>
  );
}
