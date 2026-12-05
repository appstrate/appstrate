// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Badge } from "@appstrate/ui/components/badge";
import { Tooltip, TooltipContent, TooltipTrigger } from "@appstrate/ui/components/tooltip";
import { DetailBar, DetailBarId } from "../detail-bar";
import type { DetailTab } from "../detail-tabs";
import { PackageIcon } from "../package-icon";
import { PackageOriginMeta } from "../package-origin-meta";
import { PackageSpaces } from "../package-spaces";
import { HistoricalVersionBadge } from "../package-detail/package-detail-bar";
import { homeOwnerBesideTiles } from "../../lib/package-home";
import { usePackageListCrumb } from "../../hooks/use-package-list-crumb";

interface AgentDetailBarDetail {
  id: string;
  source: string;
  /** The home, when the reader reaches it (`home_space_id`). */
  homeSpaceId: string | null;
  /** Who the agent belongs to, said only when no space tile names its home (`homeOwnerBesideTiles`). */
  homeOwner?: string | null;
  /** The spaces the reader reaches where the agent is active, home first (`space_ids`). */
  spaceIds: readonly string[];
  version?: string | null;
  /**
   * The page shows the latest PUBLISHED version, not the draft: what a caller
   * who may not write the agent reads (`definition: "published"`).
   */
  readsPublished?: boolean;
  icon?: string | null;
  color?: string | null;
}

/**
 * The agent page's title, its version pill when it says something (a draft, an older version),
 * actions and tabs, in the shell header.
 * Its meta line opens with the spaces the agent is active in, as its index row names them, then
 * says where it comes from; its description is the catalogue sheet's.
 */
export function AgentDetailBar<T extends string>({
  title,
  detail,
  isHistoricalVersion,
  hasUnarchivedChanges,
  draftVerdictPending,
  latestPublishedVersion,
  status,
  tabs,
  actions,
}: {
  title: string;
  detail: AgentDetailBarDetail;
  isHistoricalVersion: boolean;
  hasUnarchivedChanges: boolean;
  /** The draft-vs-published comparison is still being read: no pill until it answers. */
  draftVerdictPending?: boolean;
  latestPublishedVersion?: string | null;
  /** A pill after the version: the agent's availability in the working space (`AvailabilityBadge`). */
  status?: ReactNode;
  tabs: readonly DetailTab<T>[];
  actions: ReactNode;
}) {
  const listCrumb = usePackageListCrumb("agent");

  return (
    <DetailBar
      icon={
        <PackageIcon
          type="agent"
          id={detail.id}
          name={title}
          icon={detail.icon}
          color={detail.color}
        />
      }
      title={title}
      badge={
        <>
          <VersionPill
            detail={detail}
            isHistoricalVersion={isHistoricalVersion}
            hasUnarchivedChanges={hasUnarchivedChanges}
            draftVerdictPending={draftVerdictPending}
            latestPublishedVersion={latestPublishedVersion}
          />
          {status}
        </>
      }
      trail={[listCrumb]}
      spaces={detail.spaceIds.length > 0 ? <PackageSpaces item={detail} /> : undefined}
      meta={
        <>
          <DetailBarId id={detail.id} />
          <PackageOriginMeta source={detail.source} homeOwner={homeOwnerBesideTiles(detail)} />
        </>
      }
      actions={actions}
      tabs={tabs}
    />
  );
}

function VersionPill({
  detail,
  isHistoricalVersion,
  hasUnarchivedChanges,
  draftVerdictPending,
  latestPublishedVersion,
}: {
  detail: AgentDetailBarDetail;
  isHistoricalVersion: boolean;
  hasUnarchivedChanges: boolean;
  draftVerdictPending?: boolean;
  latestPublishedVersion?: string | null;
}) {
  const { t } = useTranslation("agents");

  if (isHistoricalVersion) return <HistoricalVersionBadge version={detail.version} />;
  // The current published version is what the reader assumes: no pill (the Versions tab lists
  // it). "Draft" means the draft differs from it, or nothing is published; until the comparison
  // answers, nothing is claimed.
  if (detail.source === "system" || detail.readsPublished || draftVerdictPending) return null;
  if (!hasUnarchivedChanges && detail.version) return null;
  return (
    <Tooltip>
      <TooltipTrigger render={<span tabIndex={0} className="shrink-0" />}>
        <Badge variant="secondary">{t("version.draft")}</Badge>
      </TooltipTrigger>
      <TooltipContent className="max-w-80">
        {latestPublishedVersion
          ? t("version.draftTooltip", { version: latestPublishedVersion })
          : t("version.draftTooltipNoVersion")}
      </TooltipContent>
    </Tooltip>
  );
}
