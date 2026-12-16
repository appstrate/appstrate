// SPDX-License-Identifier: Apache-2.0

/**
 * A skill's Studio page (spec §6.3): what a space does with it, in one tab, Aperçu — whether the
 * space runs it and what that offers its chat and MCP clients. Everything a skill IS (files,
 * versions, access, the agents declaring it) is its package sheet's: a space holds only « active
 * here », which the Actions menu switches, or the band's « Activer » where it is not placed.
 */

import { Link, useParams } from "react-router";
import { useTranslation } from "react-i18next";
import { LayoutGrid } from "lucide-react";
import { Button } from "@appstrate/ui/components/button";
import { usePackageDetail } from "../hooks/use-packages";
import { usePackageOwnerOf } from "../hooks/use-spaces";
import { useSpansSpaces } from "../hooks/use-spans-spaces";
import { useSpacesFor } from "../hooks/use-space-action";
import { useStudioPath } from "../hooks/use-scope";
import { useTabWithHash } from "../hooks/use-tab-with-hash";
import { isQueryInFlight } from "../lib/query-state";
import { UnreadableDetail } from "../components/unreadable-detail";
import { PackageDetailSkeleton } from "../components/loading-skeletons";
import { DetailTabs, DetailTabPanel, type DetailTab } from "../components/detail-tabs";
import { PackageDetailBar } from "../components/package-detail/package-detail-bar";
import { AvailabilityBadge } from "../components/package-detail/availability-card";
import { isOwnedSource } from "../components/package-detail/owned-source";
import { PackageOwnershipNotice } from "../components/package-detail/package-ownership";
import { PackageOffHereAlert } from "../components/package-detail/package-off-here-alert";
import { SkillActions } from "../components/skill-detail/skill-actions";
import { SkillOverview } from "../components/skill-detail/skill-overview";
import { skillOffHere } from "../lib/package-availability";

/** One tab, drawn all the same: the bar always names where the page is. */
const SKILL_TABS = ["overview"] as const;

/** One body per skill: a route change must not carry one skill's dialogs to another. */
export function SkillDetailPage() {
  const { scope, name } = useParams<{ scope: string; name: string }>();
  return <SkillDetailBody key={`${scope}/${name}`} packageId={`${scope}/${name}`} />;
}

function SkillDetailBody({ packageId }: { packageId: string }) {
  const { t } = useTranslation(["agents", "settings"]);
  const detailQuery = usePackageDetail("skill", packageId);
  const { data: detail, error } = detailQuery;
  const spanning = useSpansSpaces();
  const studio = useStudioPath();
  const homeOwner = usePackageOwnerOf()(detail?.home_space_id) ?? null;
  // In « Tous les espaces » the list spans the reader's spaces: some space opening it suffices.
  const canBrowseSkills = useSpacesFor({ route: "/o/:org/s/:space/skills" }).offered;
  const [tab, setTab] = useTabWithHash(SKILL_TABS, "overview");

  if (isQueryInFlight(detailQuery)) return <PackageDetailSkeleton type="skill" />;
  if (error || !detail)
    return (
      <UnreadableDetail kind="skill" id={packageId} error={error}>
        {canBrowseSkills && (
          <Button variant="outline" render={<Link to={studio("skills")} />}>
            {t(spanning ? "skillPage.notInSpace.backAcross" : "skillPage.notInSpace.back")}
          </Button>
        )}
      </UnreadableDetail>
    );

  const tabs: DetailTab<(typeof SKILL_TABS)[number]>[] = [
    { value: "overview", label: t("detail.tabOverview"), icon: LayoutGrid },
  ];

  return (
    <DetailTabs value={tab} onChange={setTab}>
      <PackageDetailBar
        detail={{
          id: packageId,
          displayName: detail.name,
          source: detail.source,
          type: "skill",
          icon: detail.icon,
          homeOwner,
          homeSpaceId: detail.home_space_id,
          spaceIds: detail.space_ids,
        }}
        tabs={tabs}
        status={
          // The working space's: in « Tous les espaces » the spaces it is active in say it.
          !spanning &&
          detail.availability && (
            <AvailabilityBadge type="skill" availability={detail.availability} />
          )
        }
        actions={<SkillActions packageId={packageId} />}
      />

      {/* Read from another of the reader's spaces; switched off here, its availability says it. */}
      <PackageOffHereAlert packageId={packageId} off={skillOffHere(detail)} />

      {/* Nothing published and the working copy is not this reader's. */}
      <PackageOwnershipNotice
        type="skill"
        isOwned={isOwnedSource(detail.source)}
        forkedFrom={detail.forked_from}
        draftReadOnly={detail.definition === "draft" && !detail.home_writable}
      />

      <DetailTabPanel value="overview">
        <SkillOverview packageId={packageId} detail={detail} />
      </DetailTabPanel>
    </DetailTabs>
  );
}
