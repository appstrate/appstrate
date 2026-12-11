// SPDX-License-Identifier: Apache-2.0

import { useParams } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { Button } from "@appstrate/ui/components/button";
import { Database, LayoutGrid, Play, SlidersHorizontal } from "lucide-react";
import { usePermissions } from "../hooks/use-permissions";
import { usePackageOwnerOf } from "../hooks/use-spaces";
import { useTabWithHash } from "../hooks/use-tab-with-hash";
import { usePackageDetail, useVersionDetail, useVersionInfo } from "../hooks/use-packages";
import { canReadRuns, RUNS_READ_PERMISSIONS } from "@appstrate/core/permissions";
import { UnreadableDetail } from "../components/unreadable-detail";
import { hasActualChanges } from "../lib/version-helpers";
import { isQueryInFlight } from "../lib/query-state";
import { TOOLBAR_ACTION } from "../lib/toolbar-button";
import { CONFIGURATION_TAB } from "../lib/settings-section-href";
import { PackageDetailSkeleton } from "../components/loading-skeletons";
import { isOwnedSource } from "../components/package-detail/owned-source";
import { PackageOwnershipNotice } from "../components/package-detail/package-ownership";
import { AvailabilityBadge } from "../components/package-detail/availability-card";
import { AgentActions } from "../components/package-detail/agent-actions";
import { AgentRunsTab, AgentMemoryTab } from "../components/package-detail/agent-tabs";
import { AgentInactiveAlert } from "../components/package-detail/agent-inactive-alert";
import { AgentOverviewTab } from "../components/agent-detail/agent-overview-tab";
import { AgentDetailBar } from "../components/agent-detail/agent-detail-bar";
import { AgentConfigurationRail } from "../components/agent-detail/agent-configuration-rail";
import { DetailTabs, DetailTabPanel, type DetailTab } from "../components/detail-tabs";
import { AgentRunButton } from "../components/package-detail/agent-run-button";
import { RoleLimitNotice } from "../components/role-limit-notice";
import { useAgentModelBlocker } from "../hooks/use-agent-readiness";
import { useAdmittingSpaces, useOverviewMode } from "../hooks/use-overview-mode";
import { useSpacesFor } from "../hooks/use-space-action";
import { usePageSpace } from "../hooks/use-page-space";
import { ModelRequiredAlert } from "../components/agent-detail/model-required-alert";

/** The agent Studio page's tabs: what it does in a space. What it IS is its sheet's. */
const AGENT_TABS = ["overview", "runs", "memory", CONFIGURATION_TAB] as const;

type AgentTab = (typeof AGENT_TABS)[number];

const TAB_SPECS: { value: AgentTab; labelKey: string; icon: DetailTab<AgentTab>["icon"] }[] = [
  { value: "overview", labelKey: "detail.overview.summary", icon: LayoutGrid },
  { value: "runs", labelKey: "detail.tabRuns", icon: Play },
  { value: "memory", labelKey: "detail.tabMemory", icon: Database },
  { value: CONFIGURATION_TAB, labelKey: "detail.tabConfiguration", icon: SlidersHorizontal },
];

/** What a tab refused to the role asks: an agent's content, its memory. */
const AGENT_FULL_READ = ["agents:read"];
const MEMORY_READ = ["persistence:read"];

/** One body per agent: the modals it opens hold that agent's state, and a route change must not carry them to another. */
export function AgentDetailPage() {
  const { scope, name } = useParams<{ scope: string; name: string }>();
  return <AgentDetailBody key={`${scope}/${name}`} packageId={`${scope}/${name}`} />;
}

function AgentDetailBody({ packageId }: { packageId: string }) {
  const { t } = useTranslation(["agents", "settings", "common"]);
  const { can } = usePermissions();

  const detailQuery = usePackageDetail("agent", packageId);
  const { data: detail, error } = detailQuery;

  // Each tab below is fed by a read of its own, none implied by this route. In « Tous les
  // espaces » a tab listing rows across spaces opens where some space admits its list (runs) or
  // grants its read (memory); the agent's own content where a readable placement grants full access.
  const { on: overview } = useOverviewMode();
  const runSpaces = useAdmittingSpaces("runs");
  const memoryReach = useSpacesFor({ permission: "persistence:read" });
  const agentReach = useSpacesFor({ permission: "agents:read" }, detail?.read_space_ids);
  const readsRuns = overview ? runSpaces.length > 0 : canReadRuns(can);
  // Without `agents:read` a runner launches the agent and follows its own runs, but does not see
  // what it is made of.
  const fullRead = agentReach.offered;
  // A refused tab speaks of the page's space in « Tous les espaces », of the working one out of
  // it; its notice blames that space's role only where the role lacks the tab's read.
  const pageSpace = usePageSpace();
  const refusalSpaceId = pageSpace.on ? pageSpace.spaceId : undefined;
  const { data: versionInfo } = useVersionInfo("agent", packageId);
  // The model verdict alone: it holds whatever else blocks the run first. Read here, beside the
  // detail, so the alert does not wait for the loading gate. In « Tous les espaces » the run's
  // space is chosen at launch: no one space's pin is read.
  const modelBlocker = useAgentModelBlocker(packageId, { spanning: overview });

  // The header names the draft against the latest published version, as the sheet does.
  const hasTimestampChanges = detail?.source !== "system" && !!detail?.has_unarchived_changes;
  const latestDiffQuery = useVersionDetail(
    "agent",
    packageId,
    hasTimestampChanges ? "latest" : undefined,
  );
  const draftVerdictPending = isQueryInFlight(latestDiffQuery);
  const hasArchivableChanges =
    hasTimestampChanges &&
    (!latestDiffQuery.data ||
      hasActualChanges(latestDiffQuery.data, detail?.manifest, detail?.prompt));
  const homeOwner = usePackageOwnerOf()(detail?.home_space_id) ?? null;

  // An agent the reader may only run opens on its runs when that role reads them.
  const defaultTab: AgentTab = !fullRead && readsRuns ? "runs" : "overview";
  const [tab, setTab] = useTabWithHash<AgentTab>(AGENT_TABS, defaultTab);

  if (isQueryInFlight(detailQuery)) return <PackageDetailSkeleton type="agent" />;
  if (error || !detail)
    return (
      <UnreadableDetail
        kind="agent"
        version={false}
        id={packageId}
        error={error}
        pending={<PackageDetailSkeleton type="agent" />}
      />
    );

  const tabs: DetailTab<AgentTab>[] = TAB_SPECS.map(({ value, labelKey, icon }) => ({
    value,
    label: t(labelKey),
    icon,
  }));

  // The working space's: in « Tous les espaces » the spaces it is active in say it. Absent from a
  // summary read (`agents:run` without `agents:read`), which the library does not answer.
  const availabilityBadge = !overview && detail.availability && (
    <AvailabilityBadge type="agent" availability={detail.availability} />
  );

  return (
    // The tabs root wraps the whole page, header included: the tab bar is portalled into the shell
    // header and must still answer these tabs.
    <DetailTabs value={tab} onChange={setTab}>
      <AgentDetailBar
        title={detail.display_name ?? packageId}
        detail={{
          id: packageId,
          source: detail.source,
          homeSpaceId: detail.home_space_id ?? null,
          homeOwner,
          spaceIds: detail.space_ids,
          version: detail.version,
          readsPublished: detail.definition === "published",
          icon: detail.icon,
          color: detail.color,
        }}
        isHistoricalVersion={false}
        draftVerdictPending={draftVerdictPending}
        hasUnarchivedChanges={!!hasArchivableChanges}
        latestPublishedVersion={versionInfo?.latest_published_version}
        status={availabilityBadge}
        tabs={tabs}
        actions={
          <>
            {/* The page's one launch verdict, shared with the empty runs list. */}
            <AgentRunButton
              packageId={packageId}
              versionLabel={undefined}
              variant="outline"
              size="sm"
              className={TOOLBAR_ACTION}
              picker
            />
            <AgentActions packageId={packageId} />
          </>
        }
      />

      <ModelRequiredAlert blocker={modelBlocker} />

      {/* Placed here, switched off. The page renders in full — reading and configuring an agent is
          not running it — and says the one thing that would otherwise turn a click into a 404. */}
      <AgentInactiveAlert packageId={packageId} inactive={!detail.active} />

      {/* Nothing published and the working copy is not this reader's: says why Run is greyed out. */}
      <PackageOwnershipNotice
        type="agent"
        isOwned={isOwnedSource(detail.source)}
        forkedFrom={detail.forked_from ?? null}
        draftReadOnly={detail.definition === "draft" && !detail.home_writable}
      />

      <DetailTabPanel value="overview">
        {fullRead ? (
          <AgentOverviewTab packageId={packageId} detail={detail} />
        ) : (
          // Without `agents:read` the summary's fields (manifest, prompt, authoring history) are not
          // served: say what the role allows.
          <div className="flex flex-col gap-4">
            <RoleLimitNotice
              refusal={{
                refusal: "agents:detail.roleLimit.overview",
                needs: AGENT_FULL_READ,
                spaceId: refusalSpaceId,
              }}
            />
            {readsRuns && (
              <Button
                variant="outline"
                size="sm"
                className="self-start"
                onClick={() => setTab("runs")}
              >
                {t("detail.roleLimit.seeRuns")}
              </Button>
            )}
          </div>
        )}
      </DetailTabPanel>
      <DetailTabPanel value="runs">
        {readsRuns ? (
          <AgentRunsTab packageId={packageId} />
        ) : (
          <RoleLimitNotice
            refusal={{
              refusal: "agents:detail.roleLimit.runs",
              needs: RUNS_READ_PERMISSIONS,
              spaceId: refusalSpaceId,
            }}
          />
        )}
      </DetailTabPanel>
      <DetailTabPanel value="memory">
        {memoryReach.offered ? (
          <AgentMemoryTab packageId={packageId} />
        ) : (
          <RoleLimitNotice
            refusal={{
              refusal: "agents:detail.roleLimit.memory",
              needs: MEMORY_READ,
              spaceId: refusalSpaceId,
            }}
          />
        )}
      </DetailTabPanel>
      <DetailTabPanel value={CONFIGURATION_TAB} framed>
        <AgentConfigurationRail packageId={packageId} detail={detail} />
      </DetailTabPanel>
    </DetailTabs>
  );
}
