// SPDX-License-Identifier: Apache-2.0

import { Suspense } from "react";
import { useParams } from "react-router";
import { useTranslation } from "react-i18next";
import { Button } from "@appstrate/ui/components/button";
import { Database, LayoutGrid, Play, SlidersHorizontal } from "lucide-react";
import { useAssistantAccess } from "../hooks/use-assistant";
import { useIsAssistant } from "../hooks/use-library";
import { usePackageOwnerOf } from "../hooks/use-spaces";
import { useTabWithHash } from "../hooks/use-tab-with-hash";
import { usePackageDetail } from "../hooks/use-packages";
import { RUNS_READ_PERMISSIONS } from "@appstrate/core/permissions";
import { UnreadableDetail } from "../components/unreadable-detail";
import { isQueryInFlight } from "../lib/query-state";
import { TOOLBAR_ACTION } from "../lib/toolbar-button";
import { CONFIGURATION_TAB } from "../lib/settings-section-href";
import { PackageDetailSkeleton } from "../components/loading-skeletons";
import { PackageOwnershipNotice } from "../components/package-detail/package-ownership";
import { AvailabilityBadge } from "../components/package-detail/availability-card";
import { AgentActions } from "../components/package-detail/agent-actions";
import { AgentRunsTab, AgentMemoryTab } from "../components/package-detail/agent-tabs";
import { PackageOffHereAlert } from "../components/package-detail/package-off-here-alert";
import { offHere } from "../lib/package-availability";
import { UnplacedPackagePage } from "../components/package-detail/unplaced-package-page";
import {
  AgentDefinitionCard,
  AgentOverviewTab,
} from "../components/agent-detail/agent-overview-tab";
import {
  PackageDetailBar,
  type PackageDetailBarDetail,
} from "../components/package-detail/package-detail-bar";
import { AgentConfigurationRail } from "../components/agent-detail/agent-configuration-rail";
import { DetailTabs, DetailTabPanel, type DetailTab } from "../components/detail-tabs";
import { ConversationBadge } from "../components/conversation-badge";
import { AgentPageButton } from "../components/package-detail/agent-page-button";
import { RoleLimitNotice } from "../components/role-limit-notice";
import { useAgentModelBlocker } from "../hooks/use-agent-readiness";
import { useSpansSpaces } from "../hooks/use-spans-spaces";
import { useCurrentSpaceId } from "../hooks/use-scope";
import { useAgentReach } from "../hooks/use-agent-reach";
import { useSpacesFor } from "../hooks/use-space-action";
import { ModelRequiredAlert } from "../components/agent-detail/model-required-alert";

/** The agent Studio page's tabs: what it does in a space. What it IS is its sheet's. */
const AGENT_TABS = ["overview", "runs", "memory", CONFIGURATION_TAB] as const;

type AgentTab = (typeof AGENT_TABS)[number];

const TAB_SPECS: { value: AgentTab; labelKey: string; icon: DetailTab<AgentTab>["icon"] }[] = [
  { value: "overview", labelKey: "detail.tabOverview", icon: LayoutGrid },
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

/** Switched off, the reader's assistant still answers them. */
function AssistantOffNote() {
  const { t } = useTranslation("chat");
  return t("assistant.offHere");
}

function AgentDetailBody({ packageId }: { packageId: string }) {
  const { t } = useTranslation(["agents", "settings", "common"]);

  const detailQuery = usePackageDetail("agent", packageId);
  const { data: detail, error } = detailQuery;

  // Each tab below is fed by a read of its own, none implied by this route. In « Tous les
  // espaces » a tab listing rows across spaces opens where some space admits its list (runs) or
  // grants its read (memory). The agent's own content is the detail's projection, whatever space.
  const spanning = useSpansSpaces();
  const memoryReach = useSpacesFor({ permission: "persistence:read" });
  // Without `agents:read` where the agent is placed, a runner launches it and follows its own runs,
  // but does not see what it is made of: such a reader opens on Runs (`useAgentReach`, which the
  // skeleton asks too).
  const { readsRuns, fullRead, defaultTab } = useAgentReach(detail);
  // A refused tab speaks of the space its data is read in (the working one out of « Tous les
  // espaces »); its notice blames that space's role only where the role lacks the tab's read.
  // Where no space opens it, the notice names none.
  const readSpaceId = useCurrentSpaceId();
  const noSpace = readSpaceId === null ? t("detail.roleLimit.noSpace") : undefined;
  // The model verdict alone: it holds whatever else blocks the run first. In « Tous les espaces »
  // the run's space is chosen at launch: no one space's pin is read. Read once the detail says the
  // agent is placed here: elsewhere the space pins no model for it, and the read would be a 404.
  const modelBlocker = useAgentModelBlocker(
    detail && detail.availability !== null ? packageId : undefined,
    { spanning },
  );

  const assistant = useIsAssistant(packageId);
  const answersInChat = useAssistantAccess() === "granted" && assistant;
  const homeOwner = usePackageOwnerOf()(detail?.home_space_id) ?? null;

  const [tab, setTab] = useTabWithHash<AgentTab>(AGENT_TABS, defaultTab);

  if (isQueryInFlight(detailQuery)) return <PackageDetailSkeleton type="agent" />;
  if (error || !detail) return <UnreadableDetail kind="agent" id={packageId} error={error} />;

  const bar: PackageDetailBarDetail = {
    id: packageId,
    displayName: detail.display_name ?? packageId,
    type: "agent",
    source: detail.source,
    homeSpaceId: detail.home_space_id ?? null,
    homeOwner,
    spaceIds: detail.space_ids,
    icon: detail.icon,
    color: detail.color,
  };
  const off = offHere(detail);
  // Read from another of the reader's spaces: this one holds nothing of it to show.
  if (off === "unplaced")
    return (
      <UnplacedPackagePage
        bar={bar}
        definition={<AgentDefinitionCard packageId={packageId} detail={detail} />}
      />
    );

  const tabs: DetailTab<AgentTab>[] = TAB_SPECS.map(({ value, labelKey, icon }) => ({
    value,
    label: t(labelKey),
    icon,
  }));

  // The working space's: in « Tous les espaces » the spaces it is active in say it. Absent from a
  // summary read (`agents:run` without `agents:read`), which the library does not answer.
  const availabilityBadge = !spanning && detail.availability && (
    <AvailabilityBadge type="agent" availability={detail.availability} />
  );

  return (
    // The tabs root wraps the whole page, header included: the tab bar is portalled into the shell
    // header and must still answer these tabs.
    <DetailTabs value={tab} onChange={setTab}>
      <PackageDetailBar
        detail={bar}
        status={
          <>
            {availabilityBadge}
            <ConversationBadge messageField={detail.message_field} />
          </>
        }
        tabs={tabs}
        actions={
          <>
            {/* The page's one main button, shared with the empty runs list. */}
            <AgentPageButton
              packageId={packageId}
              variant="outline"
              size="sm"
              className={TOOLBAR_ACTION}
            />
            <AgentActions packageId={packageId} />
          </>
        }
      />

      <ModelRequiredAlert blocker={modelBlocker} />

      {/* Placed here, switched off. The page renders in full — reading and configuring an agent is
          not running it — and says the one thing that would otherwise turn a click into a 404. */}
      <PackageOffHereAlert packageId={packageId} off={off}>
        {answersInChat && (
          <Suspense fallback={null}>
            <AssistantOffNote />
          </Suspense>
        )}
      </PackageOffHereAlert>

      {/* Nothing published and the working copy is not this reader's: says why Run is greyed out. */}
      <PackageOwnershipNotice
        type="agent"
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
                spaceId: readSpaceId,
              }}
            >
              {noSpace}
            </RoleLimitNotice>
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
              spaceId: readSpaceId,
            }}
          >
            {noSpace}
          </RoleLimitNotice>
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
              spaceId: readSpaceId,
            }}
          >
            {noSpace}
          </RoleLimitNotice>
        )}
      </DetailTabPanel>
      <DetailTabPanel value={CONFIGURATION_TAB} framed>
        <AgentConfigurationRail packageId={packageId} detail={detail} />
      </DetailTabPanel>
    </DetailTabs>
  );
}
