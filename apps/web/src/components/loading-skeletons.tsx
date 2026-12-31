// SPDX-License-Identifier: Apache-2.0

/**
 * Data on its way, drawn where it will be and in its shape. The page's frame
 * (header, toolbar, tabs) never waits on a read it does not show; whatever does
 * wait is grey blocks laid out as the content will be. A spinner is a control
 * at work, never content on its way.
 *
 * A route's fallback (the `skeleton` of `pageRoute`, declared in the route tables
 * of `routes/{work,organization,account}.tsx`) is the same skeleton its page
 * draws while loading, so the chunk and the data wait under one shape.
 */

import {
  ComposerSkeleton,
  ConversationListSkeleton,
  ConversationSkeleton,
} from "@appstrate/module-chat/conversation-skeleton";
import { Card } from "@appstrate/ui/components/card";
import { CardList } from "./card-list";
import { PackageCardSkeleton } from "./package-card";
import { AgentOverviewSkeleton } from "./agent-detail/agent-overview-tab";
import { IntegrationOverviewSkeleton } from "./package-detail/integration-overview";
import { IntegrationUsageSkeleton } from "./integration-detail/usage-tab";
import { SkillOverviewSkeleton } from "./skill-detail/skill-overview";
import { ScheduleOverviewSkeleton } from "./schedule-overview-skeleton";
import { RunOverviewSkeleton } from "./run-detail/run-snapshot-inspector";
import { NotificationItemSkeleton } from "./notification-item";
import { DeedSkeleton, SkeletonBadge, SkeletonLine } from "./skeleton-line";
import { RunPanelFrame, RunPanelSubject, RunPanelToggle } from "./run-detail/run-panel-frame";
import { useRunPanel, type RunPanel } from "./run-detail/use-run-panel";
import { PanelColumns } from "./side-panel/panel-columns";
import { PANEL_TEXT_CLASS, PanelPage } from "./side-panel/panel-page";
import { MODEL_ROW_ACTIONS, MODEL_ROW_ITEM, MODEL_ROW_MENUS } from "./model-configs/row-layout";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useLocation, useParams } from "react-router";
import { useQueryClient } from "@tanstack/react-query";
import type { PackageType } from "@appstrate/core/validation";
import { PACKAGE_TYPE_ROUTE_SEGMENT } from "@appstrate/core/package-files";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import { ComposerSkeleton as MessageBoxSkeleton } from "@appstrate/ui/composer/composer-skeleton";
import { AgentTurn, THREAD_COLUMN_CLASS } from "@appstrate/ui/transcript/turn";
import { TurnFooter } from "@appstrate/ui/transcript/turn-footer";
import { AgentTurnSkeleton, ExchangeSkeleton } from "@appstrate/ui/transcript/turn-skeleton";
import { cn } from "@appstrate/ui/cn";
import { SETTINGS_PAGE_WIDTH } from "./settings/rail-shell";
import { SettingsHeading } from "./settings/settings-heading";
import { RailLayout } from "./rail-layout";
import { CATALOGUE_KINDS } from "../lib/catalogue-link";
import { catalogueTrail } from "../lib/catalogue-trail";
import { onboardingSteps } from "../lib/onboarding-entry";
import { useBreadcrumb } from "../stores/breadcrumb-store";
import type { BreadcrumbEntry } from "../stores/breadcrumb-store";
import { useRouteHandle } from "../hooks/use-route-handle";
import {
  CONFIGURATION_TAB,
  INTEGRATION_CONFIGURATION_SECTIONS,
} from "../lib/settings-section-href";
import { agentConfigurationSections } from "../lib/agent-configuration-sections";
import { SCHEDULE_SETTINGS_SECTIONS } from "../lib/schedule-options";
import { SETTINGS_RAIL_ROWS, settingsTabsAt } from "../lib/settings-surface";
import { useAppConfig } from "../hooks/use-app-config";
import { usePermissions, useWritesInChat } from "../hooks/use-permissions";
import { useChatCan, useChatFilter } from "../modules/chat/use-chat-runtime";
import { useRecipients } from "../modules/chat/use-recipients";
import { useListView } from "../stores/list-view-store";
import { useSpansSpaces } from "../hooks/use-spans-spaces";
import { useAgentReach } from "../hooks/use-agent-reach";
import { CardGridSkeleton } from "./card-grid";
import { FILE_ROW_MEDIA, FileTileSkeleton } from "./file-tile";
import { CellPlaceholder } from "./table-cells";
import { RUN_ROW_MEDIA } from "./run-identity";
import { buttonVariants } from "@appstrate/ui/components/button";
import { ShellHeaderActions } from "./shell-header-slots";
import { ShellPageHeading } from "./shell-page-heading";
import { PageHeading } from "./page-header";
import { CONTENT_TAB_RULE } from "./detail-tabs";
import { SpaceSettingsHeading, WorkingSpaceName } from "./space-name";
import { SpaceReadersIcon, SpaceReadersNote } from "./space-readers";
import { AgentWelcomeFrame } from "./run-thread/agent-welcome-frame";
import { SPACE_SETTINGS_ENTRY_COUNT } from "../pages/settings/navigation";
import { ACROSS_SPACES, packageKeys } from "../lib/query-keys";
import { usePackageListCrumb } from "../hooks/use-package-list-crumb";
import { useAgentCrumb, useListedAgent } from "../hooks/use-agent-crumb";
import { DetailBarSkeleton } from "./detail-bar";
import { ItemListSkeleton } from "./item-list";
import {
  useAddress,
  useStudioPath,
  useAllSpaces,
  useCurrentSpaceId,
  useCurrentOrgId,
  useOrgPath,
} from "../hooks/use-scope";
import { chatConversationOf, isChatAddress, startAgentOf } from "../lib/addresses";
import type { RunPanelTab } from "../lib/run-panel";
import { takesWords } from "../lib/run-said";

/** One `status` for assistive technology; the blocks themselves are hidden from it. */
export function Waiting({ className, children }: { className?: string; children: ReactNode }) {
  const { t } = useTranslation("common");
  return (
    <div role="status" aria-busy="true" aria-label={t("loading")} className={className}>
      <div aria-hidden className="contents">
        {children}
      </div>
    </div>
  );
}

const LINE_WIDTHS = ["w-full", "w-11/12", "w-4/5", "w-full", "w-3/4"];

function Lines({ lines }: { lines: number }) {
  return (
    <div className="flex flex-col gap-2.5">
      {Array.from({ length: lines }, (_, i) => (
        <Skeleton
          key={i}
          className={cn("h-3.5", i === lines - 1 && lines > 1 ? "w-2/5" : LINE_WIDTHS[i % 5])}
        />
      ))}
    </div>
  );
}

/** A block of text, a panel or a modal body whose content is prose or a short list. */
export function TextSkeleton({ lines = 3, className }: { lines?: number; className?: string }) {
  return (
    <Waiting className={className}>
      <Lines lines={lines} />
    </Waiting>
  );
}

/**
 * `PageHeader`'s box on a collection page, drawn by `PageHeading` itself, so the real title
 * replaces it in place. Publishes the part of the trail the page already knows from its address.
 */
function HeaderBlocks({
  breadcrumbs,
  deeds = 1,
  description = false,
}: {
  breadcrumbs: BreadcrumbEntry[];
  /** The header's buttons: its primary deed and its « Actions » trigger (`PageActionsMenu`). */
  deeds?: 0 | 1 | 2;
  /** The page draws one line under its title (`PageHeader`'s `description`). */
  description?: boolean;
}) {
  useBreadcrumb(breadcrumbs);
  return (
    <PageHeading
      variant="collection"
      title={undefined}
      actions={
        // On a phone each deed is a 32px icon square (`TOOLBAR_PHONE_ICON`).
        deeds > 0 &&
        Array.from({ length: deeds }, (_, i) => (
          <DeedSkeleton key={i} className="w-28 max-sm:w-8" />
        ))
      }
      description={description && <SkeletonLine className="w-56" />}
    />
  );
}

function CardBlocks({ count }: { count: number }) {
  return (
    <div className="grid gap-4 md:grid-cols-3">
      {Array.from({ length: count }, (_, i) => (
        <div key={i} className="flex flex-col gap-4 rounded-lg border p-4">
          <Skeleton className="h-4 w-24" />
          <Lines lines={3} />
        </div>
      ))}
    </div>
  );
}

/**
 * A resource's page: its identity, controls and tabs are in the shell header
 * (`DetailBar`), so the page waits with its panel alone. Each detail route draws
 * the same element as its fallback and as its page's loading state, so the two
 * waits share one shape. `title` is drawn as text when known; `trail` is the
 * part of the header's trail the address already tells.
 */
export function DetailPageSkeleton({
  title,
  trail,
  tabCount,
  panel,
  spaces,
  actions,
  badges,
}: {
  title?: string;
  trail?: readonly BreadcrumbEntry[];
  tabCount: number;
  /** The next three: `DetailBarSkeleton`'s own. */
  actions?: boolean | number;
  spaces?: boolean;
  badges?: number;
  /** The first tab's own skeleton, when the page has one; generic blocks otherwise. */
  panel?: ReactNode;
}) {
  return (
    <Waiting>
      <DetailBarSkeleton
        title={title}
        trail={trail}
        tabCount={tabCount}
        spaces={spaces}
        actions={actions}
        badges={badges}
      />
      {/* The first tab lays its blocks on the page, like `DetailTabPanel`: no frame around them. */}
      {panel ?? <CardBlocks count={3} />}
    </Waiting>
  );
}

/** The detail tab the address opens on (`useTabWithHash`): its skeleton is the one to draw. */
function useOpenTab(): string {
  return useLocation().hash.replace(/^#/, "");
}

/** {@link ListTabBlocks} on its own, while a tab's rows load inside the page. */
export function ListTabSkeleton({
  sectionHeader = false,
  twoLine = false,
}: {
  sectionHeader?: boolean;
  twoLine?: boolean;
}) {
  return (
    <Waiting>
      <ListTabBlocks sectionHeader={sectionHeader} twoLine={twoLine} />
    </Waiting>
  );
}

/** A list tab (runs, connections, usage): its toolbar over the table's own card. */
function ListTabBlocks({
  footerLine = false,
  sectionHeader = false,
  twoLine = false,
  identity,
}: {
  /** Rows of two lines (an integration's connections: account over its method, owner and scopes). */
  twoLine?: boolean;
  /** The one line under the table: an integration's default account (`DefaultConnectionLine`). */
  footerLine?: boolean;
  /** The list's own header, title and add action (an integration's connections). */
  sectionHeader?: boolean;
  /** The table's rows lead with their object's identity. */
  identity?: IdentityRow;
}) {
  return (
    <>
      {sectionHeader && (
        <div className="mb-2 flex items-center justify-between gap-2">
          <SkeletonLine className="w-36 text-sm" />
          <Skeleton className="h-8 w-40" />
        </div>
      )}
      <ToolbarBlocks columns />
      <TableBlocks framed twoLine={twoLine} identity={identity} />
      {footerLine && <SkeletonLine className="mt-4 w-72 text-sm" />}
    </>
  );
}

/** A framed two-pane tab (`AgentDetailSplit`): `rows` rail rows, then `children` (a form by default). */
export function RailPanelBlocks({ rows, children }: { rows: number; children?: ReactNode }) {
  return (
    <Card className="@container/split overflow-hidden">
      <div className="grid min-h-[610px] grid-cols-1 @xl/split:grid-cols-[14rem_minmax(0,1fr)]">
        <div className="bg-card hidden flex-col gap-2 border-r p-3 @xl/split:flex">
          {Array.from({ length: rows }, (_, i) => (
            <Skeleton key={i} className="h-7 w-full" />
          ))}
        </div>
        <div className="min-w-0">
          {/* Below the rail's breakpoint, `PhoneNavigation`'s menu button stands in for it. */}
          <div className="p-4 pb-0 @xl/split:hidden">
            <Skeleton className="h-11 w-full" />
          </div>
          {/* The open section's own blocks (`children`), else its `SettingsHeading` (title over
              its hint) then its rows. */}
          {children ?? (
            <div className="p-6">
              <header className="mb-6">
                <SkeletonLine className="w-32 text-xl font-semibold" />
                <div className="mt-1 max-w-2xl">
                  <SkeletonLine className="w-full text-sm leading-relaxed" />
                  <SkeletonLine className="w-1/3 text-sm leading-relaxed" />
                </div>
              </header>
              <SettingsSkeleton />
            </div>
          )}
        </div>
      </div>
    </Card>
  );
}

/**
 * A run's Results before its sections are known: their row, then the open one's heading and text. The
 * page's skeleton and `RunResultsView` draw this one.
 */
export function RunResultsSkeleton() {
  return (
    <Waiting className="flex min-w-0 flex-col gap-4 p-4">
      <div className="flex flex-wrap gap-1.5">
        <Skeleton className="desktop-pointer:h-7 h-11 w-28 rounded-full" />
        <Skeleton className="desktop-pointer:h-7 h-11 w-24 rounded-full" />
      </div>
      <div>
        <SettingsHeading
          title={<SkeletonLine className="w-32" />}
          description={<SkeletonLine className="w-3/4" />}
        />
        <Lines lines={4} />
      </div>
    </Waiting>
  );
}

/** An agent's memory: its toolbar, the one-line hint under it, then the table's own card. */
function MemoryTabBlocks() {
  return (
    <>
      <ToolbarBlocks />
      <SkeletonLine className="mb-2 w-2/3 text-xs" />
      <TableBlocks framed />
    </>
  );
}

/**
 * The column a run's thread is read in, its parts one under the other. Its end keeps the room of the
 * band that may come over it (`run-thread/running-sub-runs.tsx`), whether it is there or not.
 */
export function ThreadColumn({ children }: { children: ReactNode }) {
  return <div className={cn("pt-6 pb-14", THREAD_COLUMN_CLASS)}>{children}</div>;
}

const ANSWER = { activity: "w-28", lines: ["w-full", "w-11/12", "w-3/5"] };

/** What a run of a thread did and answered, on its way. */
export function ThreadAnswerSkeleton() {
  return <AgentTurnSkeleton {...ANSWER} />;
}

/**
 * A run's thread, on its way, in `ThreadScroller`'s box, which keeps the room of its scrollbar.
 * `numbered`, as its parts are; `wordless`: its run was told nothing, and opens on what it did.
 */
export function ThreadSkeleton({
  numbered = true,
  wordless = false,
}: {
  numbered?: boolean;
  wordless?: boolean;
}) {
  // Which run it is.
  const row = numbered && <SkeletonLine className="ml-auto w-24 text-xs" />;
  return (
    <Waiting className="min-h-0 flex-1 [scrollbar-gutter:stable_both-edges] overflow-hidden">
      <ThreadColumn>
        {wordless ? (
          <AgentTurn>
            <ThreadAnswerSkeleton />
            <TurnFooter>{row}</TurnFooter>
          </AgentTurn>
        ) : (
          <ExchangeSkeleton said="w-2/5" {...ANSWER}>
            {row}
          </ExchangeSkeleton>
        )}
      </ThreadColumn>
    </Waiting>
  );
}

/** A run's Trace: its toolbar, with the actions menu, then its lines. */
export function RunTraceSkeleton() {
  const { t } = useTranslation("agents");
  return (
    <Waiting className="h-full">
      <PanelColumns label={t("log.lineDetail")} detail={<TextSkeleton lines={3} className="p-4" />}>
        <div className="px-4 pt-4">
          <ToolbarBlocks action={<Skeleton className="ml-auto h-8 w-24 @max-xl/bar:w-8" />} />
        </div>
        <div className={cn(PANEL_TEXT_CLASS, "px-4")}>
          <ThreadAnswerSkeleton />
        </div>
      </PanelColumns>
    </Waiting>
  );
}

export function RunTabSkeleton({ tab }: { tab: RunPanelTab }) {
  switch (tab) {
    case "overview":
      return (
        <Waiting>
          <RunOverviewSkeleton />
        </Waiting>
      );
    case "results":
      return <RunResultsSkeleton />;
    case "trace":
      return <RunTraceSkeleton />;
  }
}

/** The name the family's list (the space's, or the one across spaces it was opened from) already holds for this package, when it was read. */
function useCachedPackageName(type: PackageType, packageId: string | undefined) {
  const qc = useQueryClient();
  const orgId = useCurrentOrgId();
  const spaceId = useCurrentSpaceId();
  const agent = useListedAgent(packageId);
  if (type === "agent") return agent?.display_name;
  const segment = PACKAGE_TYPE_ROUTE_SEGMENT[type];
  return [spaceId, ACROSS_SPACES]
    .flatMap(
      (space) =>
        qc.getQueryData<{ id: string; name?: string }[]>(packageKeys.list(segment, orgId, space)) ??
        [],
    )
    .find((row) => row.id === packageId)?.name;
}

const PACKAGE_TAB_COUNT: Record<PackageType, number> = { agent: 4, integration: 4, skill: 1 };
/**
 * The controls at a package page's bar end: an agent's « Lancer » and an integration's one deed in
 * the space, then the « Actions » every type has.
 */
const PACKAGE_HEADER_CONTROLS: Record<PackageType, number> = { agent: 2, integration: 2, skill: 1 };

/** The Configuration rail's rows: its heading, then the sections every package of the type shows. */
const CONFIGURATION_RAIL_ROWS: Record<"agent" | "integration", number> = {
  agent:
    1 + agentConfigurationSections({ integrations: false, inputs: false, sandboxed: true }).length,
  integration: 1 + INTEGRATION_CONFIGURATION_SECTIONS.length,
};

/**
 * A package's page while its detail loads (and its route's fallback): its
 * family's list as the parent, and its name when the list was read on the way here.
 */
export function PackageDetailSkeleton({ type }: { type: PackageType }) {
  const { scope, name } = useParams();
  const packageId = scope && name ? `${scope}/${name}` : undefined;
  const listCrumb = usePackageListCrumb(type, packageId);
  const title = useCachedPackageName(type, packageId);
  const spanning = useSpansSpaces();
  // The tab the address names, else the one the page opens on: an agent's runs for a reader who
  // reads them without `agents:read` (`useAgentReach`, which the page asks too).
  const { defaultTab } = useAgentReach();
  const tab = useOpenTab() || (type === "agent" ? defaultTab : "overview");
  return (
    <DetailPageSkeleton
      title={title}
      trail={[listCrumb]}
      tabCount={PACKAGE_TAB_COUNT[type]}
      // Most readers reach a space it is active in, so its spaces are drawn where the page names them.
      spaces={spanning}
      actions={PACKAGE_HEADER_CONTROLS[type]}
      panel={
        type !== "skill" && tab === CONFIGURATION_TAB ? (
          <RailPanelBlocks rows={CONFIGURATION_RAIL_ROWS[type]} />
        ) : tab === "memory" ? (
          <MemoryTabBlocks />
        ) : tab === "runs" || tab === "connections" ? (
          <ListTabBlocks
            footerLine={type === "integration" && tab === "connections" && !spanning}
            sectionHeader={type === "integration" && tab === "connections"}
            twoLine={type === "integration" && tab === "connections"}
            identity={type === "agent" ? ONE_AGENT_RUN_ROW : undefined}
          />
        ) : type === "integration" && tab === "usage" ? (
          <IntegrationUsageSkeleton />
        ) : type === "agent" ? (
          <AgentOverviewSkeleton />
        ) : type === "skill" ? (
          <SkillOverviewSkeleton packageId={packageId} />
        ) : (
          <IntegrationOverviewSkeleton packageId={packageId} />
        )
      }
    />
  );
}

/**
 * A run's page, under its agent (an inline run, which has no agent page, under the runs list; a
 * sub-run is told apart only once read): its
 * Journal, on a run of no exchange, beside the page's own `panel`, open or closed as the page will have it.
 */
export function RunDetailSkeleton({ panel }: { panel: RunPanel }) {
  const { t } = useTranslation("agents");
  const { scope, name } = useParams();
  const packageId = `${scope}/${name}`;
  const listCrumb = usePackageListCrumb("agent", packageId);
  const agent = useListedAgent(packageId);
  const agentCrumb = useAgentCrumb(packageId, agent, true);
  const studio = useStudioPath();
  const inline = scope === "@inline";
  const mayRerun = usePermissions().can("agents:run") && !inline;
  return (
    <div data-page-fill className="flex min-h-80 flex-1 flex-col">
      <DetailBarSkeleton
        trail={
          inline ? [{ label: t("runs.title"), href: studio("runs") }] : [listCrumb, agentCrumb]
        }
        tabCount={0}
        titleWidth="w-20"
        tile={inline}
        actions={Number(mayRerun)}
        badges={1}
        panelToggle={<RunPanelToggle panel={panel} />}
      />
      <ThreadSkeleton wordless={!takesWords({ package_ephemeral: inline }, agent)} />
      <RunPanelFrame
        panel={panel}
        subject={
          <RunPanelSubject agent={agentCrumb}>
            {!inline && <SkeletonLine className="w-20" />}
          </RunPanelSubject>
        }
        pages={panel.state.pages}
        renderPage={(_page, nav) => (
          <PanelPage nav={nav}>
            <TextSkeleton lines={3} className="p-4" />
          </PanelPage>
        )}
      >
        <RunTabSkeleton tab={panel.tab} />
      </RunPanelFrame>
    </div>
  );
}

/** {@link RunDetailSkeleton} while the page's code loads. */
export function RunRouteSkeleton() {
  const { runId = "" } = useParams();
  return <RunDetailSkeleton panel={useRunPanel(runId)} />;
}

/** A notification's page: the bar, then the card holding its message. */
export function NotificationDetailSkeleton() {
  const { t } = useTranslation("common");
  // The page names its notification's space in « Tous les espaces ».
  const spanning = useSpansSpaces();
  const orgPath = useOrgPath();
  return (
    <DetailPageSkeleton
      trail={[{ label: t("notifications.ariaLabel"), href: orgPath("me/notifications") }]}
      tabCount={0}
      actions={2}
      spaces={spanning}
      panel={
        <div className="bg-muted/40 flex min-w-0 flex-col overflow-hidden rounded-lg border">
          <div className="flex min-h-5 items-center gap-2 px-4 py-3">
            <SkeletonLine className="w-24 text-sm font-semibold" />
          </div>
          <div className="bg-card rounded-t-lg border-t p-4">
            <Lines lines={3} />
          </div>
        </div>
      }
    />
  );
}

/** The height of a file's frame on its page (the reader), shared with its skeleton. */
export const FILE_READER_FRAME = "h-[max(28rem,calc(100svh-16rem))]";

/**
 * A file's page (the reader), under the files list: the bar, then the file's frame. The address
 * names the file's space, so the space and « Ouvrir dans l'espace » are drawn exactly when the
 * page will draw them: while the switcher does not name that space.
 */
export function FileReaderSkeleton() {
  const { t } = useTranslation("common");
  const studio = useStudioPath();
  // The file's own space is unknown until it loads: across spaces it may be another.
  const elsewhere = useAllSpaces();
  return (
    <DetailPageSkeleton
      trail={[{ label: t("nav.files"), href: studio("files") }]}
      tabCount={0}
      spaces={elsewhere}
      actions={elsewhere}
      panel={
        <div
          className={`${FILE_READER_FRAME} flex min-w-0 flex-col overflow-hidden rounded-lg border`}
        >
          <div className="flex min-h-12 items-center gap-2.5 border-b px-4 py-2">
            <Skeleton className="size-4 shrink-0" />
            <SkeletonLine className="w-32 text-xs leading-5" />
          </div>
          <Skeleton className="min-h-0 flex-1 rounded-none" />
        </div>
      }
    />
  );
}

/** A schedule's page, under the schedules list. */
export function ScheduleDetailSkeleton() {
  const { t } = useTranslation("agents");
  const studio = useStudioPath();
  const tab = useOpenTab();
  return (
    <DetailPageSkeleton
      trail={[{ label: t("common:nav.schedules"), href: studio("schedules") }]}
      tabCount={3}
      badges={1}
      panel={
        tab === "settings" ? (
          <RailPanelBlocks rows={1 + SCHEDULE_SETTINGS_SECTIONS.length} />
        ) : tab === "runs" ? (
          <ListTabBlocks identity={ONE_AGENT_RUN_ROW} />
        ) : (
          <ScheduleOverviewSkeleton />
        )
      }
    />
  );
}

/**
 * A collection page: title, toolbar, then the table's frame with its header and rows — or the
 * card grid, when `list` names a screen the reader (or its default) shows as cards. The count
 * footer is not drawn: it stays silent until the list answers.
 */
export function ListPageSkeleton({
  list,
  titleKey,
  deeds = 1,
  views = false,
  runs = false,
}: {
  list?: ViewedList;
  /** The namespaced key of the page's title, published as its crumb like the page does. */
  titleKey?: string;
  /** The header's buttons (`HeaderBlocks`): `/o/:org/s/:space/files` has none, an index its catalogue and menu. */
  deeds?: 0 | 1 | 2;
  /** The bar ends with the cards-or-table switch. */
  views?: boolean;
  /** The runs page: its rows are a run's. */
  runs?: boolean;
}) {
  const { t } = useTranslation(["common", "settings", "agents"]);
  return (
    <Waiting>
      <HeaderBlocks breadcrumbs={titleKey ? [{ label: t(titleKey) }] : []} deeds={deeds} />
      {list ? (
        <ViewedCollectionBlocks list={list} views={views} />
      ) : (
        <CollectionBlocks columns identity={runs ? RUN_ROW : undefined} />
      )}
    </Waiting>
  );
}

/** A table row that leads with its object's identity (`CellIdentity`). */
interface IdentityRow {
  /** The media tile's size and radius, as the column's `placeholder` draws it; none without. */
  media?: string;
  /** The row ends with the agent's run button, taller than the two lines on a touch screen. */
  run?: boolean;
}

/** The runs table's rows, and an agent's tab's. */
const RUN_ROW: IdentityRow = { media: RUN_ROW_MEDIA };
const ONE_AGENT_RUN_ROW: IdentityRow = {};

/** The screens a collection page shows as cards or a table, and the identity row of their table. */
const IDENTITY_ROWS = {
  // `usePackageNameColumn`'s agent tile.
  agent: { media: "size-8 rounded-md", run: true },
  skill: {},
  // `PackageIcon size="sm"`'s box.
  integrations: { media: "size-7 rounded-md" },
  documents: { media: FILE_ROW_MEDIA },
} as const satisfies Record<string, IdentityRow>;

type ViewedList = keyof typeof IDENTITY_ROWS;

function ViewedCollectionBlocks({ list, views }: { list: ViewedList; views: boolean }) {
  const [view] = useListView(list);
  // « Tous les espaces » names each card's space.
  const spanning = useSpansSpaces();
  return (
    <CollectionBlocks
      cards={view === "cards"}
      runnable={list === "agent"}
      files={list === "documents"}
      // An integration's card footer says its source.
      cardMeta={list === "integrations"}
      views={views}
      spaceName={spanning}
      identity={IDENTITY_ROWS[list]}
    />
  );
}

/** `ListToolbar`'s bar: an `h-8` search, the filter and columns buttons, the view switch. */
function ToolbarBlocks({
  search = true,
  lead,
  filters = true,
  columns = false,
  views = false,
  action = false,
}: {
  /** The search bar: absent on a list its endpoint does not search. */
  search?: boolean;
  /** The list's own switch (`ListToolbar`'s `lead`), its box. */
  lead?: ReactNode;
  /** The filter button: absent on a list that only searches. */
  filters?: boolean;
  columns?: boolean;
  views?: boolean;
  /** What is at the bar's end (`ListToolbar`'s `actions`); `true`: one button of `TOOLBAR_ACTION` size. */
  action?: ReactNode;
}) {
  return (
    <div className="@container/bar mb-3">
      <div className="flex flex-wrap items-center gap-2">
        {search && <Skeleton className="h-8 min-w-40 flex-1 @xl/bar:max-w-[280px]" />}
        {lead}
        {/* Their icon alone in a narrow bar. */}
        {filters && <Skeleton className="h-8 w-[2.375rem] @xl/bar:w-[5.5rem]" />}
        {columns && <Skeleton className="h-8 w-[2.375rem] @xl/bar:w-[6.5rem]" />}
        {views && <Skeleton className="ml-auto h-8 w-[5.25rem]" />}
        {action === true ? <Skeleton className="ml-auto h-8 w-24" /> : action}
      </div>
    </div>
  );
}

/**
 * `DataTable`'s head and rows: in its own card on a page, frameless (the head ruled above and
 * below) on an integrated surface. `twoLine`: rows that carry a name over a description.
 * `identity`: rows built from the loaded row's own pieces — `DataTable`'s cell box (`py-2`,
 * `gap-1.5`) around the name column's `CellPlaceholder` — so their height is the real row's.
 */
function TableBlocks({
  framed,
  twoLine = false,
  identity,
}: {
  framed: boolean;
  twoLine?: boolean;
  identity?: IdentityRow;
}) {
  const body = (
    <>
      <div
        className={cn(
          "border-border flex h-10 items-center px-3",
          framed ? "border-b" : "border-y",
        )}
      >
        <Skeleton className="h-3 w-1/3" />
      </div>
      {Array.from({ length: 3 }, (_, i) => (
        <div
          key={i}
          className={cn(
            "border-border/60 flex items-center border-b px-3",
            identity ? "min-h-12 gap-1.5 py-2" : twoLine ? "h-16" : "h-12",
            framed && "last:border-b-0",
          )}
        >
          {identity ? (
            <>
              <CellPlaceholder icon={identity.media} twoLines />
              {identity.run && (
                // The run button's box (`size="icon-sm"`), held but not drawn.
                <span
                  className={cn(
                    buttonVariants({ variant: "ghost", size: "icon-sm" }),
                    "invisible shrink-0",
                  )}
                />
              )}
            </>
          ) : (
            <Skeleton className="h-3.5 w-full" />
          )}
        </div>
      ))}
    </>
  );
  return framed ? <Card className="@container/table overflow-hidden">{body}</Card> : body;
}

/** A collection under its title: `ListToolbar`, then `DataTable`'s frame, head and rows — or its cards. */
function CollectionBlocks({
  cards = false,
  runnable = false,
  spaceName = false,
  files = false,
  cardMeta = false,
  views = false,
  columns = false,
  frameless = false,
  identity,
}: {
  /** Inside a surface that is already framed, the table draws no card of its own. */
  frameless?: boolean;
  cards?: boolean;
  /** The cards are agents': a run button and the stack of their integrations. */
  runnable?: boolean;
  /** The cards name their space (a list spanning spaces). */
  spaceName?: boolean;
  /** The cards are file tiles (the gallery). */
  files?: boolean;
  /** The cards' footer carries a line of text. */
  cardMeta?: boolean;
  views?: boolean;
  /** The table's column menu (a table view only). */
  columns?: boolean;
  /** The table's rows lead with their object's identity. */
  identity?: IdentityRow;
}) {
  return (
    <>
      <ToolbarBlocks views={views} columns={!cards && (columns || views)} />
      {cards ? (
        files ? (
          <CardGridSkeleton min="12rem" placeholder={<FileTileSkeleton />} />
        ) : (
          <CardGridSkeleton
            placeholder={
              <PackageCardSkeleton
                runnable={runnable}
                integrations={runnable}
                meta={cardMeta}
                spaceName={spaceName}
              />
            }
          />
        )
      ) : (
        <TableBlocks framed={!frameless} identity={identity} />
      )}
    </>
  );
}

/**
 * A settings page or section: `SettingRow`s, label over description over control, each bar in a
 * box of its line's height (`text-sm`, then `mt-1 text-xs leading-relaxed`, then an `h-10` field)
 * so the rows that replace them stand where they did.
 */
export function SettingsSkeleton({ rows = 3, className }: { rows?: number; className?: string }) {
  return (
    <Waiting className={className}>
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="pb-8 last:pb-0">
          <div className="flex h-5 items-center">
            <Skeleton className="h-3.5 w-36" />
          </div>
          <div className="mt-1 flex h-[1.21875rem] items-center">
            <Skeleton className="h-3 w-72 max-w-full" />
          </div>
          <Skeleton className="mt-3 h-10 w-full max-w-md" />
        </div>
      ))}
    </Waiting>
  );
}

/**
 * Settings › Models (the default model, the heading, collapsed rows with their badges, menu and
 * chevron) and Moi ici › Mes clés de modèles (`withDefault={false}`: intro, then label over description,
 * the state most rows are in). Rows share `row-layout.ts` with the pages.
 */
export function ModelsPageSkeleton({ withDefault = true }: { withDefault?: boolean }) {
  return (
    <Waiting>
      {withDefault ? (
        <>
          <SettingsSkeleton rows={1} className="mb-8" />
          <div className="mb-4 flex h-6 items-center">
            <Skeleton className="h-4 w-32" />
          </div>
        </>
      ) : (
        <SkeletonLine className="mb-4 w-3/4 max-w-full text-sm leading-normal" />
      )}
      <div className="flex flex-col gap-2">
        {Array.from({ length: 3 }, (_, i) => (
          <div key={i} className="@container/row rounded-md border">
            <div className={cn("flex items-center gap-2.5 px-4 py-3", MODEL_ROW_ITEM)}>
              <Skeleton className="size-8 shrink-0 rounded-sm" />
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <div className="flex min-w-0 items-center gap-2">
                  <SkeletonLine className="w-40 max-w-full text-sm leading-snug" />
                  {withDefault && <SkeletonBadge className="shrink-0" />}
                </div>
                <SkeletonLine className="w-64 max-w-full text-sm leading-normal" />
              </div>
              {withDefault && (
                <div className={cn("flex items-center gap-2", MODEL_ROW_ACTIONS)}>
                  <SkeletonBadge />
                  <div className={MODEL_ROW_MENUS}>
                    <Skeleton className="size-7" />
                    <Skeleton className="size-7" />
                  </div>
                </div>
              )}
            </div>
          </div>
        ))}
      </div>
    </Waiting>
  );
}

/**
 * A package's definition editor while its code loads: `PackageEditorFrame`'s padded column, its
 * section heading, then the section's rows.
 */
export function EditorPanelSkeleton() {
  return (
    <Waiting className="flex flex-1 flex-col gap-4 p-6">
      <div className="mb-2">
        <Skeleton className="h-7 w-48" />
        <Skeleton className="mt-1.5 h-4 w-80 max-w-full" />
      </div>
      <SettingsSkeleton />
    </Waiting>
  );
}

/**
 * An integration's sheet › « Outils »: its heading, then the main column (the server's listing, the
 * rule card, the toolbar, a group of tools) beside the requested scopes, stacked when narrow.
 */
export function ToolsTabSkeleton() {
  return (
    <Waiting className="flex flex-1 flex-col gap-4 p-6">
      <div className="mb-2">
        <Skeleton className="h-7 w-48" />
        <Skeleton className="mt-1.5 h-4 w-80 max-w-full" />
      </div>
      <div className="@container/tools">
        <div className="grid gap-6 @5xl/tools:grid-cols-[minmax(0,1fr)_18rem]">
          <div className="flex min-w-0 flex-col gap-6">
            <Skeleton className="h-20 w-full rounded-lg" />
            <Skeleton className="h-40 w-full rounded-lg" />
            <div className="flex flex-col gap-4">
              <Skeleton className="h-8 w-72 max-w-full" />
              <TableBlocks framed={false} />
            </div>
          </div>
          <Skeleton className="h-24 w-full rounded-lg" />
        </div>
      </div>
    </Waiting>
  );
}

/**
 * `ToolBatchList`'s shape: a group's header, then its tools (a box, a name, a description). Blocks
 * alone: the screen around it says in words what is awaited.
 */
export function ToolBatchListSkeleton() {
  return (
    <div
      className="overflow-hidden rounded-lg border"
      data-testid="tool-batch-list-skeleton"
      aria-hidden
    >
      <div className="bg-muted/40 flex h-10 items-center gap-2 px-3">
        <Skeleton className="size-4 rounded" />
        <Skeleton className="h-3.5 w-36" />
        <Skeleton className="ml-auto h-3 w-28" />
        <Skeleton className="mx-2 size-4 rounded" />
      </div>
      <div className="divide-y border-t">
        {Array.from({ length: 4 }, (_, i) => (
          <div key={i} className="flex items-start gap-2 px-3 py-4">
            <Skeleton className="size-4 rounded" />
            <div className="flex min-w-0 flex-1 flex-col gap-2">
              <Skeleton className="h-3.5 w-40 max-w-full" />
              <Skeleton className={cn("h-3", LINE_WIDTHS[i % 5])} />
            </div>
            <Skeleton className="mx-2 size-4 rounded" />
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * A settings page that is a table (`DataTable` on the panel's integrated surface: no frame, the
 * head ruled above and below), with what leads it: a hint paragraph and the list's toolbar. With
 * `groups`, the page is that many titled tables (`SettingsGroup`) under the hint.
 */
export function SettingsTableSkeleton({
  toolbar = false,
  columns = false,
  intro,
  groups,
}: {
  /** The list's search bar. */
  toolbar?: boolean;
  /** The bar also holds the column menu. */
  columns?: boolean;
  intro?: "hint";
  groups?: number;
}) {
  return (
    <Waiting>
      {intro === "hint" && (
        <SkeletonLine className="mb-6 w-full max-w-2xl text-sm leading-relaxed" />
      )}
      {toolbar && <ToolbarBlocks filters={false} columns={columns} />}
      {groups ? (
        Array.from({ length: groups }, (_, i) => (
          <div key={i} className="mb-8">
            <SkeletonLine className="mb-4 w-32 text-base font-semibold" />
            <TableBlocks framed={false} />
          </div>
        ))
      ) : (
        <TableBlocks framed={false} />
      )}
    </Waiting>
  );
}

/**
 * Moi ici › Connecter une application: how to connect a client, the table of the reader's apps here, then, for a
 * holder of `access-grants:read`, every member's.
 */
export function AppsPageSkeleton() {
  // The page's blocks, under the same gates (`MeAppsPage`).
  const { features } = useAppConfig();
  const { can } = usePermissions();
  const grantTable = (
    <div className="mb-8">
      <SkeletonLine className="mb-4 w-48 text-base font-semibold" />
      <TableBlocks framed={false} />
    </div>
  );
  return (
    <Waiting>
      {features.mcp && (
        <div className="mb-8">
          <SkeletonLine className="mb-4 w-48 text-base font-semibold" />
          <SkeletonLine className="mb-4 w-full max-w-2xl text-sm" />
          <Skeleton className="h-40 w-full max-w-2xl" />
        </div>
      )}
      {features.oidc && grantTable}
      {features.oidc && can("access-grants:read") && grantTable}
    </Waiting>
  );
}

/** « Moi ici › Notifications »: its bar, then a day; without the bar, the list alone while it loads. */
export function NotificationHistorySkeleton({ toolbar = true }: { toolbar?: boolean }) {
  return (
    <Waiting>
      {toolbar && (
        <ToolbarBlocks
          search={false}
          lead={<Skeleton className="desktop-pointer:h-8 h-11 w-36" />}
        />
      )}
      <SkeletonLine className="mb-2 w-28 text-sm" />
      <div className="bg-card divide-y overflow-hidden rounded-lg border">
        {Array.from({ length: 5 }, (_, i) => (
          <NotificationItemSkeleton key={i} menu />
        ))}
      </div>
    </Waiting>
  );
}

/** A connection source group of `AccountConnectionsPage`, folded, while the connections load. */
export function SourceGroupCardSkeleton() {
  return (
    <Card className="p-5">
      <div className="flex items-center gap-3">
        <Skeleton className="size-7 shrink-0 rounded-md" />
        <div className="flex-1">
          <div className="flex items-center gap-2">
            <SkeletonLine className="w-32 text-[0.95rem] font-semibold" />
            <span className="bg-muted w-20 animate-pulse rounded-full border border-transparent px-2 py-px text-[0.65rem] text-transparent uppercase">
              {" "}
            </span>
          </div>
          {/* An inline span on the card's own line, as the count is. */}
          <SkeletonLine className="w-28" inline="text-sm" />
        </div>
      </div>
    </Card>
  );
}

/** Compte › Connexions: the heading line and its count, the intro card, then the source groups. */
export function ConnectionsPageSkeleton() {
  return (
    <Waiting>
      <div className="mb-4 flex items-center justify-between">
        <SkeletonLine className="w-32 text-sm font-medium" />
        <SkeletonLine className="w-20 text-xs" />
      </div>
      <Card className="mb-4 p-5">
        <SkeletonLine className="w-full max-w-2xl text-sm" />
      </Card>
      <ItemListSkeleton placeholder={<SourceGroupCardSkeleton />} />
    </Waiting>
  );
}

/** Settings › Mon accès: the organization role, then the table of the role in each space. */
export function MyAccessSkeleton() {
  const heading = <SkeletonLine className="mb-4 w-48 text-base font-semibold" />;
  const name = <SkeletonLine className="w-32 text-sm" />;
  const sentence = <SkeletonLine className="mt-1 w-full max-w-2xl text-sm leading-relaxed" />;
  return (
    <Waiting>
      <div className="mb-8">
        {heading}
        {name}
        {sentence}
      </div>
      <div className="mb-8">
        <div className="mb-4">
          <SkeletonLine className="w-48 text-base font-semibold" />
          {sentence}
        </div>
        <TableBlocks framed={false} twoLine />
      </div>
    </Waiting>
  );
}

/** « Mon accès »'s permission matrix, in a space's rights modal, while its vocabulary loads. */
export function PermissionMatrixSkeleton() {
  return (
    <Waiting>
      <TableBlocks framed />
    </Waiting>
  );
}

/**
 * The editor's own box, drawn as text lines: the same block waits for the data
 * and for the lazy chunk, so the editor replaces it in place.
 */
export function EditorSkeleton({ height }: { height?: string | number }) {
  return (
    <div className="overflow-hidden" style={{ height: height ?? "300px" }}>
      <TextSkeleton lines={8} className="p-4" />
    </div>
  );
}

/** A form page with its title in the shell header and no tabs (the MCP URL wizard). */
export function FormPageSkeleton() {
  return (
    <Waiting>
      <DetailBarSkeleton tabCount={0} />
      <SettingsSkeleton rows={4} />
    </Waiting>
  );
}

/** A page titled by a heading alone in the shell header (`ShellPageHeading`), over a form. */
export function HeadingFormSkeleton() {
  return (
    <Waiting>
      <ShellPageHeading title={undefined} />
      <SettingsSkeleton rows={4} />
    </Waiting>
  );
}

/** `SectionHeading` of the dashboard: its `<h2>` and its link. */
function DashboardSectionHeadingSkeleton() {
  return (
    <div className="mb-3 flex items-center justify-between gap-4">
      <SkeletonLine className="w-36 text-base font-semibold" />
      <SkeletonLine className="w-20 text-xs font-medium" />
    </div>
  );
}

/** The dashboard's `MetricCard`: label, figure, detail. */
function MetricCardSkeleton() {
  return (
    <Card className="flex min-h-32 flex-col justify-between p-4">
      <SkeletonLine className="w-20 text-xs font-medium" />
      <div>
        <SkeletonLine className="w-12 text-3xl font-semibold" />
        <SkeletonLine className="mt-1 w-32 text-xs" />
      </div>
    </Card>
  );
}

/** `RowSpaceName`: a space's small tile and its name, the tile alone in a narrow row. */
function RowSpaceNameSkeleton() {
  return (
    <span className="flex shrink-0 items-center gap-1.5">
      <Skeleton className="size-4 shrink-0 rounded-[4px]" />
      <SkeletonLine className="w-16 text-xs @max-lg:hidden" />
    </span>
  );
}

/** `RunRow`: its identity, its space when `spanning`, its status's icon. */
function RunRowSkeleton({ spanning = false }: { spanning?: boolean }) {
  return (
    <div className="@container flex min-h-16 items-center gap-3 px-4 py-3">
      <CellPlaceholder icon={RUN_ROW_MEDIA} twoLines />
      {spanning && <RowSpaceNameSkeleton />}
      <Skeleton className="size-4 shrink-0 rounded-full" />
    </div>
  );
}

/** The dashboard's schedule row: icon, label and agent, its space when `spanning`, state badge and next run. */
function ScheduleRowSkeleton({ spanning }: { spanning: boolean }) {
  return (
    <div className="flex min-h-[74px] items-center gap-3 px-4 py-3">
      <Skeleton className="size-9 shrink-0 rounded-lg" />
      <div className="min-w-0 flex-1">
        <SkeletonLine className="w-36 text-sm font-medium" />
        <SkeletonLine className="mt-0.5 w-24 text-xs" />
      </div>
      {spanning && <RowSpaceNameSkeleton />}
      <div className="flex shrink-0 flex-col items-end">
        <SkeletonBadge className="w-14" />
        <SkeletonLine className="mt-1 w-24 text-[11px]" />
      </div>
    </div>
  );
}

/**
 * The dashboard below its greeting: the figures, recent agents, the two lists —
 * each block built like the component it stands for, in the same layout
 * (`DashboardContent`), so nothing moves when the data lands. Recent runs at
 * their cap (`RecentRuns`, 7); schedules at two, their count being the data's.
 * In « Tous les espaces » the agent cards and the rows name their space.
 */
export function DashboardBodySkeleton() {
  const spanning = useSpansSpaces();
  return (
    <Waiting className="flex flex-col gap-8">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {Array.from({ length: 4 }, (_, i) => (
          <MetricCardSkeleton key={i} />
        ))}
      </div>
      <div>
        <DashboardSectionHeadingSkeleton />
        <div className="flex gap-3 overflow-hidden pb-1">
          {Array.from({ length: 4 }, (_, i) => (
            <div key={i} className="w-[19rem] shrink-0">
              <PackageCardSkeleton runnable integrations spaceName={spanning} />
            </div>
          ))}
        </div>
      </div>
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1.45fr)_minmax(20rem,0.8fr)]">
        <div className="min-w-0">
          <DashboardSectionHeadingSkeleton />
          <CardList>
            {Array.from({ length: 7 }, (_, i) => (
              <RunRowSkeleton key={i} spanning={spanning} />
            ))}
          </CardList>
        </div>
        <div className="min-w-0">
          <DashboardSectionHeadingSkeleton />
          <CardList>
            {Array.from({ length: 2 }, (_, i) => (
              <ScheduleRowSkeleton key={i} spanning={spanning} />
            ))}
          </CardList>
        </div>
      </div>
    </Waiting>
  );
}

/** What the Work scope's gate draws while the spaces load: the chat's or My assistant's, else the dashboard's. */
export function WorkScopeSkeleton() {
  const address = useAddress();
  if (address.level === "work" && address.rest === "assistant") return <AssistantSkeleton />;
  if (!isChatAddress(address)) return <DashboardSkeleton />;
  return chatConversationOf(address) === null ? (
    <NewConversationSkeleton />
  ) : (
    <ChatConversationSkeleton />
  );
}

/**
 * The dashboard while its route's code loads: the greeting's box (collection title, a line under
 * it, the actions menu), then the body.
 */
export function DashboardSkeleton() {
  const { t } = useTranslation("common");
  return (
    <div>
      <HeaderBlocks breadcrumbs={[{ label: t("nav.dashboard") }]} description />
      <DashboardBodySkeleton />
    </div>
  );
}

/** An underlined tab bar (`UnderlineTabList`) in a page's body, on its own rule. */
export function UnderlineTabsSkeleton({ count }: { count: number }) {
  return (
    <div className={cn("flex h-11 items-center gap-4", CONTENT_TAB_RULE)} aria-hidden>
      {Array.from({ length: count }, (_, i) => (
        <Skeleton key={i} className="h-4 w-20" />
      ))}
    </div>
  );
}

/** A row of pill tabs (`CollectionTabs`): the muted track, a label's place in each tab. */
function PillTabsSkeleton({ count, className }: { count: number; className?: string }) {
  return (
    <div className={className} aria-hidden>
      <div className="bg-muted inline-flex h-8 items-center gap-1 rounded-md p-0.5">
        {Array.from({ length: count }, (_, i) => (
          <div key={i} className="flex h-7 items-center px-2.5">
            <Skeleton className="bg-background h-3 w-20" />
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * The head of a settings page (`SettingsPane`) while it loads or the caller's permissions are not
 * yet known. A rail entry's title waits; a space's title is constant, drawn as is, over the row of
 * its entries and, for an entry split in tabs (`entryTabs`), the lighter row of those.
 */
export function SettingsHeadSkeleton({
  workspace,
  entryTabs,
}: {
  workspace: boolean;
  entryTabs: number | undefined;
}) {
  return workspace ? (
    <>
      <SpaceSettingsHeading />
      <UnderlineTabsSkeleton count={SPACE_SETTINGS_ENTRY_COUNT} />
      {entryTabs && <PillTabsSkeleton count={entryTabs} className="mb-6" />}
    </>
  ) : (
    <div aria-hidden>
      <PageHeading variant="collection" title={undefined} />
    </div>
  );
}

/** A rail group's rows before its entries are known: a place held, not rows inserted later. */
export function PlaceholderRows({ rows, asList }: { rows: number; asList: boolean }) {
  return (
    <div className="mt-1.5 flex flex-col gap-0.5" aria-hidden>
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className={cn("flex items-center gap-2 px-2", asList ? "h-11" : "h-8")}>
          <Skeleton className="size-4 shrink-0 rounded-sm" />
          <Skeleton className="h-3.5 w-3/5" />
        </div>
      ))}
    </div>
  );
}

/**
 * The groups of a shell's rail (`RailGroups`) while its code loads, one per entry of `rails` (its
 * rows), each laid out as `RailGroup` draws it.
 */
function RailGroupsSkeleton({ rails, asList }: { rails: readonly number[]; asList: boolean }) {
  return (
    <div className="flex-1 [&>section+section]:pt-0" aria-hidden>
      {rails.map((rows, i) => (
        <section key={i} className="px-3 py-3">
          <div className="mb-0.5 flex h-8 items-center px-2">
            <Skeleton className="h-3 w-24" />
          </div>
          <PlaceholderRows rows={rows} asList={asList} />
        </section>
      ))}
    </div>
  );
}

/** A settings page's first paint: its head (title and tab rows), then form rows. */
export function SettingsPageSkeleton() {
  const tabs = settingsTabsAt(useLocation().pathname);
  const workspace = useRouteHandle().settingsScope === "workspace";
  return (
    <div className={SETTINGS_PAGE_WIDTH}>
      <SettingsHeadSkeleton workspace={workspace} entryTabs={tabs?.length} />
      <SettingsSkeleton />
    </div>
  );
}

/**
 * A rail shell whose code is not loaded yet, drawn with its own `RailLayout`. On an index
 * (`sectionList`) a phone's page is the rail's list; from `md` up the index lands on its first
 * entry, whose page `page` is.
 */
function RailShellSkeleton({
  rails,
  sectionList,
  page,
}: {
  rails: readonly number[];
  sectionList?: boolean;
  page: ReactNode;
}) {
  return (
    <RailLayout
      identity={null}
      returnTo={null}
      back={null}
      rail={<RailGroupsSkeleton rails={rails} asList={false} />}
    >
      {sectionList ? (
        <>
          <div className="-mx-3 -mt-3 flex flex-col md:hidden">
            <RailGroupsSkeleton rails={rails} asList />
          </div>
          <div className="max-md:hidden">{page}</div>
        </>
      ) : (
        page
      )}
    </RailLayout>
  );
}

/** The catalogue's page while it loads; it publishes the trail its address tells. */
export function CataloguePageSkeleton() {
  const { t } = useTranslation(["common", "settings"]);
  useBreadcrumb(catalogueTrail(t, useParams().type));
  return (
    <Waiting>
      <SkeletonLine className="mb-4 w-32 text-xl font-semibold" />
      <CollectionBlocks frameless columns />
    </Waiting>
  );
}

/**
 * The Organization shell while its code loads, in the layout its address draws: the catalogue's
 * kinds, the onboarding's steps, or the settings then « Moi ici ».
 */
export function OrganizationShellSkeleton() {
  const { features } = useAppConfig();
  const handle = useRouteHandle();
  const layout = handle.organizationLayout ?? "settings";
  if (layout === "catalogue") {
    return (
      <RailShellSkeleton
        rails={[CATALOGUE_KINDS.length]}
        sectionList={handle.sectionList}
        page={<CataloguePageSkeleton />}
      />
    );
  }
  if (layout === "onboarding") {
    return (
      <RailShellSkeleton
        rails={[onboardingSteps(!!features.billing).length]}
        sectionList={false}
        page={
          <div className={SETTINGS_PAGE_WIDTH}>
            <HeadingFormSkeleton />
          </div>
        }
      />
    );
  }
  return (
    <RailShellSkeleton
      rails={[SETTINGS_RAIL_ROWS.organization, SETTINGS_RAIL_ROWS.me]}
      sectionList={handle.sectionList}
      page={<SettingsPageSkeleton />}
    />
  );
}

/** The Account shell while its code loads. */
export function AccountShellSkeleton() {
  return (
    <RailShellSkeleton
      rails={[SETTINGS_RAIL_ROWS.account]}
      sectionList={useRouteHandle().sectionList}
      page={<SettingsPageSkeleton />}
    />
  );
}

/**
 * The chat's header actions (`ChatModulePage`), icon buttons 44 px on touch and 32 px under a
 * mouse: for a stored conversation its « … » (a reader's too), then the button of the closed panel.
 */
export function ChatHeaderActionsBlocks({
  conversation,
  panelOpen = false,
}: {
  conversation: boolean;
  panelOpen?: boolean;
}) {
  return (
    <ShellHeaderActions>
      {conversation && <Skeleton className="desktop-pointer:size-8 size-11 rounded-md" />}
      {!panelOpen && <Skeleton className="desktop-pointer:size-8 size-11 rounded-md" />}
    </ShellHeaderActions>
  );
}

/**
 * `/o/:org/s/:space/chat` while its code loads: `ThreadWelcome` — the greeting and hint over the
 * composer (with its limit chip in a space), centred in the thread's 42rem column. The module's own wait for a stored conversation is
 * {@link ChatConversationSkeleton}'s shape.
 */
export function ChatPanelSkeleton() {
  const canWrite = useChatCan()("chat:write");
  // A new conversation in a space is limited to it, and its composer shows the chip.
  const limited = useChatFilter().spaceId !== null;
  const recipients = useRecipients();
  return (
    <Waiting className="flex h-full min-h-0 flex-col items-center overflow-y-auto px-4 md:justify-center-safe">
      <ChatHeaderActionsBlocks conversation={false} />
      <div className="flex w-full max-w-2xl flex-1 flex-col items-stretch gap-6 max-md:pb-4 md:flex-none">
        <div className="flex flex-1 flex-col items-center justify-center md:flex-none">
          {/* The `text-2xl` greeting's 32px line. */}
          <div className="flex h-8 items-center">
            <Skeleton className="h-6 w-44" />
          </div>
          {/* What the chat does, on two lines on a phone. */}
          <div className="mt-1 flex h-12 flex-col items-center justify-around sm:h-6 md:h-5">
            <Skeleton className="h-3.5 w-72 sm:w-96" />
            <Skeleton className="h-3.5 w-56 sm:hidden" />
          </div>
        </div>
        {canWrite ? (
          <ComposerSkeleton
            recipient={
              (recipients.pending || recipients.agents.length > 0) && <RecipientLineSkeleton />
            }
            placeholder={<Skeleton className="h-4 w-48" />}
            limited={limited}
          />
        ) : (
          // A reader's composer is a read-only note.
          <Skeleton className="h-[46px] w-full rounded-xl" />
        )}
      </div>
    </Waiting>
  );
}

/**
 * `/o/:org/s/:space/chat/:conversationId` while its code loads: the stored conversation's wait, as the module
 * draws it (`ConversationSkeleton`) — turns at the top, the composer and its line at the bottom.
 */
export function ChatConversationSkeleton({ panelOpen }: { panelOpen?: boolean }) {
  // The chat namespace loads with the module: its disclaimer text once loaded, a line until then.
  const { t, i18n } = useTranslation("common");
  const canWrite = useChatCan()("chat:write");
  return (
    <>
      <ChatHeaderActionsBlocks conversation panelOpen={panelOpen} />
      <ConversationSkeleton
        label={t("loading")}
        placeholder={canWrite ? <Skeleton className="h-4 w-48" /> : null}
        disclaimer={
          i18n.hasLoadedNamespace("chat") ? (
            t("chat:thread.disclaimer")
          ) : (
            <Skeleton className="mx-auto my-0.5 h-3 w-64" />
          )
        }
      />
    </>
  );
}

/**
 * A conversation with an agent in the chat, below its own header, while its runs are read: its last
 * one and, for who may go on with it (`deleted`, its agent: no one), the box.
 */
export function AgentConversationSkeleton({
  spaceId,
  deleted,
}: {
  spaceId: string | null;
  deleted: boolean;
}) {
  const { can } = usePermissions();
  const box = useWritesInChat() && can("agents:run") && !deleted;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <ThreadSkeleton numbered={false} />
      {box && (
        <div aria-hidden className={cn("pb-4", THREAD_COLUMN_CLASS)}>
          <MessageBoxBlocks spaceId={spaceId} />
        </div>
      )}
    </div>
  );
}

/** Whom a new conversation is for (`RecipientLine`), while it is read; `children`: what is known of it. */
export function RecipientLineSkeleton({ children }: { children?: ReactNode }) {
  return (
    <div className="desktop-pointer:h-8 flex h-11 items-center gap-2 px-2" aria-hidden>
      <SkeletonLine className="w-40 text-sm" />
      {children}
    </div>
  );
}

/** The box of a conversation with an agent; what it says of its space is known. */
function MessageBoxBlocks({
  spaceId,
  recipient,
}: {
  spaceId: string | null;
  recipient?: ReactNode;
}) {
  return (
    <>
      <MessageBoxSkeleton
        recipient={recipient}
        placeholder={<SkeletonLine className="w-40" />}
        attaches={false}
      />
      <SpaceReadersNote spaceId={spaceId} />
    </>
  );
}

/** A new conversation with an agent while the agent is read: `AgentWelcome`. */
export function AgentWelcomeSkeleton({ spaceId }: { spaceId: string }) {
  return (
    <Waiting className="bg-canvas flex size-full min-h-0 flex-col">
      <ShellHeaderActions>
        <SpaceReadersIcon spaceId={spaceId} />
      </ShellHeaderActions>
      <AgentWelcomeFrame
        icon={<Skeleton className="size-10 rounded-[10px]" />}
        name={<SkeletonLine className="w-44" />}
        description={<SkeletonLine className="w-80 max-w-full" />}
        box={
          <div>
            <MessageBoxBlocks
              spaceId={spaceId}
              recipient={
                <RecipientLineSkeleton>
                  <WorkingSpaceName spaceId={spaceId} />
                </RecipientLineSkeleton>
              }
            />
          </div>
        }
      />
    </Waiting>
  );
}

/** `/o/:org/s/:space/chat` while its code loads: a new conversation, with the agent its address names. */
export function NewConversationSkeleton() {
  const address = useAddress();
  const { search } = useLocation();
  const start = address.level === "work" ? startAgentOf(search, address.space) : null;
  return start?.spaceId ? <AgentWelcomeSkeleton spaceId={start.spaceId} /> : <ChatPanelSkeleton />;
}

/** Two rows of a list of My assistant; `integrations`: each between its icon and its status. */
function AssistantRowBlocks({ integrations }: { integrations?: boolean }) {
  return (
    <div className="divide-border divide-y">
      {Array.from({ length: 2 }, (_, i) => (
        <div key={i} className="flex min-h-14 items-center gap-3 px-4">
          {integrations && <Skeleton className="size-7 shrink-0" />}
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            <Skeleton className="h-3.5 w-32" />
            <Skeleton className="h-3 w-48 max-w-full" />
          </div>
          {integrations && <Skeleton className="h-5 w-20 shrink-0 rounded-full" />}
        </div>
      ))}
    </div>
  );
}

/** A list of My assistant while its rows load. */
export function AssistantRowsSkeleton({ integrations }: { integrations?: boolean }) {
  return (
    <Waiting>
      <AssistantRowBlocks integrations={integrations} />
    </Waiting>
  );
}

/** A field of My assistant: its label, its control, then the lines of its hint. */
function AssistantFieldBlocks({ control, hints = 0 }: { control: string; hints?: number }) {
  return (
    <div className="pb-8">
      <SkeletonLine className="w-28 text-sm" />
      <Skeleton className={cn("mt-3 w-full", control)} />
      {hints > 0 && (
        <div className="mt-3">
          {Array.from({ length: hints }, (_, i) => (
            <SkeletonLine key={i} className="w-full max-w-2xl text-sm" />
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * A titled section of My assistant; `action`: its title has the height of a button beside it;
 * `hints`: the lines of its description.
 */
function AssistantSectionBlocks({
  action,
  hints = 0,
  children,
}: {
  action?: boolean;
  hints?: number;
  children: ReactNode;
}) {
  return (
    <div className="mb-10">
      <div className="mb-4">
        <div className={cn("flex items-center", action && "min-h-8 max-sm:min-h-10")}>
          <SkeletonLine className="w-32 text-base" />
        </div>
        {hints > 0 && (
          <div className="mt-1 max-w-2xl text-sm leading-relaxed">
            {Array.from({ length: hints }, (_, i) => (
              <SkeletonLine key={i} className="w-full" />
            ))}
          </div>
        )}
      </div>
      {children}
    </div>
  );
}

/**
 * My assistant under its title: the instructions, the model and its settings, then the skills, the
 * integrations, the memory, and the schedules.
 */
export function AssistantBodySkeleton() {
  return (
    <Waiting>
      <AssistantFieldBlocks control="h-44" />
      <AssistantFieldBlocks control="h-10" />
      <AssistantFieldBlocks control="h-10" hints={1} />
      <AssistantFieldBlocks control="h-10" hints={2} />
      <AssistantSectionBlocks action>
        <TableBlocks framed />
      </AssistantSectionBlocks>
      <AssistantSectionBlocks action hints={1}>
        <Card>
          <AssistantRowBlocks integrations />
        </Card>
      </AssistantSectionBlocks>
      <AssistantSectionBlocks>
        <Skeleton className="mb-4 h-6 w-72 max-w-full" />
        <ToolbarBlocks filters={false} action />
        <TableBlocks framed />
      </AssistantSectionBlocks>
      <AssistantSectionBlocks action hints={3}>
        <Card>
          <AssistantRowBlocks />
        </Card>
      </AssistantSectionBlocks>
    </Waiting>
  );
}

/** `/o/:org/s/:space/assistant` while its code loads. */
export function AssistantSkeleton() {
  const { t } = useTranslation("common");
  return (
    <div>
      <HeaderBlocks breadcrumbs={[{ label: t("nav.assistant") }]} deeds={2} />
      <AssistantBodySkeleton />
    </div>
  );
}

/** The conversation list's shape while its permissions and chunk load: the module's own. */
export function ChatSidebarSkeleton() {
  const { t } = useTranslation("chat");
  return <ConversationListSkeleton newConversation={t("threads.new")} />;
}
