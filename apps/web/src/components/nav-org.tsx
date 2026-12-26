// SPDX-License-Identifier: Apache-2.0

import { Link } from "react-router";
import { useStore } from "zustand";
import { readAddress, type StudioRest } from "../lib/addresses";
import { isUnder } from "../lib/route-access";
import { useAddress, useOrgPath, useStudioPath } from "../hooks/use-scope";
import { breadcrumbStore } from "../stores/breadcrumb-store";
import { useTranslation } from "react-i18next";
import { activeRunStatusValues } from "@appstrate/core/run-status";
import {
  Bot,
  LayoutDashboard,
  Layers,
  Activity,
  Calendar,
  Wrench,
  Boxes,
  FileText,
  Building,
  LibraryBig,
  type LucideIcon,
} from "lucide-react";
import { Spinner } from "@appstrate/ui/components/spinner";
import { useUnreadRunCount } from "../hooks/use-run-reads";
import { CountBadge } from "./count-badge";
import { useFirstRunsPage } from "../hooks/use-paginated-runs";
import { useSpansSpaces } from "../hooks/use-spans-spaces";
import { useAssistantAccess } from "../hooks/use-assistant";
import { useCanReach } from "../hooks/use-can-reach";
import { useInOwnPersonalSpace } from "../hooks/use-current-space";
import { usePermissions } from "../hooks/use-permissions";
import { NavSpaceSettings } from "./nav-space-settings";
import {
  SidebarGroup,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSkeleton,
} from "@appstrate/ui/components/sidebar";
import { Skeleton } from "@appstrate/ui/components/skeleton";

/**
 * Whether a run is in flight where the reader stands: the working space, or in « Tous les
 * espaces » any space reached. One definition in both modes: the first page of the runs in flight,
 * which the organization's realtime stream refreshes (`broadRunKeys`).
 */
function useRunning(overview: boolean): boolean {
  const { data } = useFirstRunsPage({
    status: [...activeRunStatusValues],
    spanning: overview,
    limit: 1,
  });
  return (data?.total ?? 0) > 0;
}

type NavItem = {
  rest: StudioRest;
  labelKey: string;
  icon: LucideIcon;
};

// Three groups, split by what you are DOING rather than by object type. Activité is what happened
// (dashboard, files, then Runs, rendered specially with its running spinner and unread badge).
// Construire is what you configure and assemble (agents, skills, integrations, schedules, then the
// organization's catalogue). Réglages holds the space's settings (`NavSpaceSettings`), then the
// organization's.
const ACTIVITY_ITEMS: readonly NavItem[] = [
  { rest: "dashboard", labelKey: "nav.dashboard", icon: LayoutDashboard },
  { rest: "files", labelKey: "nav.files", icon: FileText },
];

// No "local MCP servers" entry: a server is the engine of a local integration and reached from
// it, never used on its own.
const BUILD_ITEMS: readonly NavItem[] = [
  { rest: "agents", labelKey: "nav.agents", icon: Layers },
  { rest: "skills", labelKey: "nav.skills", icon: Wrench },
  { rest: "integrations", labelKey: "nav.integrations", icon: Boxes },
  { rest: "schedules", labelKey: "nav.schedules", icon: Calendar },
];

/**
 * One entry of a group: the page it opens, marked where the reader stands. `name` says it in full
 * where the label leans on the group's heading, which is no part of the link's accessible name.
 */
function NavEntry({
  to,
  label,
  name,
  icon: Icon,
  active = false,
}: {
  to: string;
  label: string;
  name?: string;
  icon: LucideIcon;
  /** Never for a page outside the Work shell, where this navigation is not drawn. */
  active?: boolean;
}) {
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        isActive={active}
        tooltip={name ?? label}
        render={<Link to={to} aria-label={name} aria-current={active ? "page" : undefined} />}
      >
        <Icon />
        <span>{label}</span>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}

export function NavOrg() {
  const { t } = useTranslation();
  // The entry the header trail roots the page under, so the two never disagree; else the page's own address.
  const address = useAddress();
  const studioPath = useStudioPath();
  const orgPath = useOrgPath();
  const trailRootHref = useStore(breadcrumbStore, (s) => s.entries[0]?.href);
  const trailRoot = trailRootHref ? readAddress(trailRootHref.split(/[?#]/)[0] ?? "") : null;
  const location =
    trailRoot?.level === "work" && trailRoot.rest
      ? trailRoot.rest
      : "rest" in address
        ? address.rest
        : "";
  const entryActive = (rest: StudioRest) => isUnder(location, rest);
  // The badge and the running spinner count the working space's runs, or in « Tous les espaces »
  // every reached space's: the runs page's own unread count, one query shared with it.
  const spanning = useSpansSpaces();
  const unread = useUnreadRunCount({ spanning });
  const hasRunning = useRunning(spanning);
  const canReach = useCanReach();
  const ready = usePermissions().ready;

  // Every entry, Runs included, is shown exactly when its route's declaration
  // (`lib/route-access.ts`) opens the page it lands on — a custom space role
  // may hold none of them, so no entry is assumed reachable. In « Tous les espaces » the
  // same entries, each opened where some space admits it (`spanningRouteVerdict`).
  const reachable = (items: readonly NavItem[]) =>
    items.filter((i) => canReach(`/o/:org/s/:space/${i.rest}`));

  const activityItems = reachable(ACTIVITY_ITEMS);
  const buildItems = reachable(BUILD_ITEMS);

  // The reader's own assistant is an agent of their personal space.
  const personal = useInOwnPersonalSpace();
  const assistantAccess = useAssistantAccess();
  const assistantHere = personal && assistantAccess === "granted";

  const renderItems = (items: readonly NavItem[]) =>
    items.map(({ rest, labelKey, icon }) => (
      <NavEntry
        key={rest}
        to={studioPath(rest)}
        label={t(labelKey)}
        icon={icon}
        active={entryActive(rest)}
      />
    ));

  const canReachRuns = canReach("/o/:org/s/:space/runs");
  const canReachCatalogue = canReach("/o/:org/catalogue");

  // `canReach` answers false until the permission sets land, so the groups would
  // assemble entry by entry. Draw their frame and every row they may hold meanwhile.
  if (!ready) {
    const groups = [
      { id: "activity", rows: ACTIVITY_ITEMS.length + 1 },
      { id: "build", rows: BUILD_ITEMS.length + (personal ? 2 : 1) },
      { id: "settings", rows: 2 },
    ];
    return (
      <>
        {groups.map(({ id, rows }) => (
          <SidebarGroup key={id}>
            <div className="flex h-8 items-center px-2">
              <Skeleton className="h-3 w-20" />
            </div>
            <SidebarMenu>
              {Array.from({ length: rows }, (_, i) => (
                <SidebarMenuItem key={i}>
                  <SidebarMenuSkeleton showIcon />
                </SidebarMenuItem>
              ))}
            </SidebarMenu>
          </SidebarGroup>
        ))}
      </>
    );
  }

  // A group whose entries are all closed to the caller is not drawn: its label
  // would head nothing.
  return (
    <>
      {(activityItems.length > 0 || canReachRuns) && (
        <SidebarGroup>
          <SidebarGroupLabel>{t("nav.section.activity")}</SidebarGroupLabel>
          <SidebarMenu>
            {renderItems(activityItems)}
            {/* Runs — with unread badge + running indicator */}
            {canReachRuns && (
              <SidebarMenuItem className="relative">
                <SidebarMenuButton
                  isActive={entryActive("runs")}
                  tooltip={t("nav.runs")}
                  render={
                    <Link
                      to={studioPath("runs")}
                      aria-current={entryActive("runs") ? "page" : undefined}
                    />
                  }
                >
                  <span className="flex size-4 shrink-0 items-center justify-center">
                    {hasRunning ? <Spinner /> : <Activity size={16} />}
                  </span>
                  <span>{t("nav.runs")}</span>
                </SidebarMenuButton>
                {unread > 0 && (
                  <SidebarMenuBadge>
                    <CountBadge
                      count={unread}
                      label={t("dashboard.unreadRuns", { ns: "agents", count: unread })}
                    />
                  </SidebarMenuBadge>
                )}
              </SidebarMenuItem>
            )}
          </SidebarMenu>
        </SidebarGroup>
      )}

      {(assistantHere || buildItems.length > 0 || canReachCatalogue) && (
        <SidebarGroup>
          <SidebarGroupLabel>{t("nav.section.build")}</SidebarGroupLabel>
          <SidebarMenu>
            {assistantHere && (
              <NavEntry to={studioPath("assistant")} label={t("nav.assistant")} icon={Bot} />
            )}
            {renderItems(buildItems)}
            {canReachCatalogue && (
              <NavEntry to={orgPath("catalogue")} label={t("nav.catalogue")} icon={LibraryBig} />
            )}
          </SidebarMenu>
        </SidebarGroup>
      )}

      <SidebarGroup>
        <SidebarGroupLabel>{t("nav.section.settings")}</SidebarGroupLabel>
        <SidebarMenu>
          <NavSpaceSettings />
          <NavEntry
            to={orgPath("settings")}
            label={t("nav.organization")}
            name={t("unifiedSettings.orgSettings", { ns: "settings" })}
            icon={Building}
          />
        </SidebarMenu>
      </SidebarGroup>
    </>
  );
}
