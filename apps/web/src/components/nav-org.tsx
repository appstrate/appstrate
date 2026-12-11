// SPDX-License-Identifier: Apache-2.0

import { Link } from "react-router-dom";
import { useStore } from "zustand";
import { readAddress, type StudioRest } from "../lib/addresses";
import { isUnder } from "../lib/route-access";
import { useAddress, useStudioPath } from "../hooks/use-scope";
import { breadcrumbStore } from "../stores/breadcrumb-store";
import { useTranslation } from "react-i18next";
import {
  LayoutDashboard,
  Layers,
  Activity,
  Calendar,
  Wrench,
  Boxes,
  FileText,
  type LucideIcon,
} from "lucide-react";
import { Spinner } from "@appstrate/ui/components/spinner";
import { useUnreadRunCount } from "../hooks/use-run-reads";
import { CountBadge } from "./count-badge";
import { useFirstRunsPage } from "../hooks/use-paginated-runs";
import { useOverviewMode } from "../hooks/use-overview-mode";
import { useCanReach, useReachReady } from "../hooks/use-can-reach";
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

/** A run in flight: queued or running, inline runs included. */
const IN_FLIGHT = ["pending", "running"] as const;

/**
 * Whether a run is in flight where the reader stands: the working space, or in « Tous les
 * espaces » any space reached. One definition in both modes: the first page of the runs in flight,
 * which the realtime stream refreshes (`broadRunKeys`) and the mode polls.
 */
function useRunning(overview: boolean): boolean {
  const { data } = useFirstRunsPage({ status: [...IN_FLIGHT], spanning: overview, limit: 1 });
  return (data?.total ?? 0) > 0;
}

type NavItem = {
  rest: StudioRest;
  label: string;
  icon: LucideIcon;
};

export function NavOrg() {
  const { t } = useTranslation();
  // The entry the header trail roots the page under, so the two never disagree; else the page's own address.
  const address = useAddress();
  const studioPath = useStudioPath();
  const trailRootHref = useStore(breadcrumbStore, (s) => s.page.entries[0]?.href);
  const trailRoot = trailRootHref ? readAddress(trailRootHref.split(/[?#]/)[0] ?? "") : null;
  const location =
    trailRoot?.frame === "studio" && trailRoot.rest
      ? trailRoot.rest
      : "rest" in address
        ? address.rest
        : "";
  const entryActive = (rest: StudioRest) => isUnder(location, rest);
  // The badge and the running spinner count the working space's runs, or in « Tous les espaces »
  // every reached space's: the runs page's own unread count, one query shared with it.
  const { on: overview } = useOverviewMode();
  const unread = useUnreadRunCount({ spanning: overview });
  const hasRunning = useRunning(overview);
  const canReach = useCanReach();
  const ready = useReachReady();

  // Two groups, split by what you are DOING rather than by object type:
  // Activité is what happened (dashboard, runs, files), Construire is what you
  // configure and assemble (agents, skills, integrations, schedules). A schedule
  // is a trigger you set up, like an agent, so it ends Construire.
  // Runs is rendered specially (running spinner + unread badge) inside Activité.
  // Every entry, Runs included, is shown exactly when its route's declaration
  // (`lib/route-access.ts`) opens the page it lands on — a custom space role
  // may hold none of them, so no entry is assumed reachable. In « Tous les espaces » the
  // same entries, each opened where some space admits it (`spanningRouteVerdict`).
  const reachable = (items: NavItem[]) =>
    items.filter((i) => canReach(`/o/:org/s/:space/${i.rest}`));

  const activityItems = reachable([
    { rest: "dashboard", label: t("nav.dashboard"), icon: LayoutDashboard },
    { rest: "files", label: t("nav.files"), icon: FileText },
  ]);

  // No "local MCP servers" entry: a server is the engine of a local
  // integration and reached from it, never used on its own.
  const buildItems = reachable([
    { rest: "agents", label: t("nav.agents"), icon: Layers },
    { rest: "skills", label: t("nav.skills"), icon: Wrench },
    { rest: "integrations", label: t("nav.integrations"), icon: Boxes },
    { rest: "schedules", label: t("nav.schedules"), icon: Calendar },
  ]);

  const renderItems = (items: NavItem[]) =>
    items.map(({ rest, label, icon: Icon }) => (
      <SidebarMenuItem key={rest}>
        <SidebarMenuButton
          isActive={entryActive(rest)}
          tooltip={label}
          render={<Link to={studioPath(rest)} />}
        >
          <Icon />
          <span>{label}</span>
        </SidebarMenuButton>
      </SidebarMenuItem>
    ));

  const canReachRuns = canReach("/o/:org/s/:space/runs");

  // `canReach` answers false until the permission sets land, so the groups would
  // assemble entry by entry. Draw their frame and rows meanwhile.
  if (!ready) {
    return (
      <>
        {[3, 4].map((rows) => (
          <SidebarGroup key={rows}>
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
                  render={<Link to={studioPath("runs")} />}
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

      {buildItems.length > 0 && (
        <SidebarGroup>
          <SidebarGroupLabel>{t("nav.section.build")}</SidebarGroupLabel>
          <SidebarMenu>{renderItems(buildItems)}</SidebarMenu>
        </SidebarGroup>
      )}
    </>
  );
}
