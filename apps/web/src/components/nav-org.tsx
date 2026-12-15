// SPDX-License-Identifier: Apache-2.0

import { Link, useLocation } from "react-router";
import { useStore } from "zustand";
import { readAddress, type StudioRest } from "../lib/addresses";
import { isUnder, type SettingsScope } from "../lib/route-access";
import { SETTINGS_RAIL_PLACEHOLDER } from "../lib/settings-surface";
import { activeSettingsItem } from "../pages/settings/navigation";
import { useSettingsSections } from "../pages/settings/use-settings-sections";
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
import { useSpansSpaces } from "../hooks/use-spans-spaces";
import { useCanReach } from "../hooks/use-can-reach";
import { usePermissions } from "../hooks/use-permissions";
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
import { ALL_SPACES } from "@appstrate/core/dashboard-addresses";

/** A run in flight: queued or running, inline runs included. */
const IN_FLIGHT = ["pending", "running"] as const;

/**
 * Whether a run is in flight where the reader stands: the working space, or in « Tous les
 * espaces » any space reached. One definition in both modes: the first page of the runs in flight,
 * which the organization's realtime stream refreshes (`broadRunKeys`).
 */
function useRunning(overview: boolean): boolean {
  const { data } = useFirstRunsPage({ status: [...IN_FLIGHT], spanning: overview, limit: 1 });
  return (data?.total ?? 0) > 0;
}

type NavItem = {
  rest: StudioRest;
  labelKey: string;
  icon: LucideIcon;
};

// Three groups, split by what you are DOING rather than by object type:
// Activité is what happened (dashboard, files, then Runs, rendered specially with its running
// spinner and unread badge), Construire is what you configure and assemble (agents, skills,
// integrations, schedules). A schedule is a trigger you set up, like an agent, so it ends
// Construire. Espace de travail is the open space's own settings (`SPACE_SETTINGS_SCOPES`).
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

/** The space's settings group: the `workspace` scope of the settings rails, gated by the same code. */
const SPACE_SETTINGS_SCOPES = ["workspace"] as const satisfies readonly SettingsScope[];

/** One entry of a group: the page it opens, marked where the reader stands. */
function NavEntry({
  to,
  label,
  icon: Icon,
  active,
}: {
  to: string;
  label: string;
  icon: LucideIcon;
  active: boolean;
}) {
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        isActive={active}
        tooltip={label}
        render={<Link to={to} aria-current={active ? "page" : undefined} />}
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
  const { pathname } = useLocation();
  // The space's settings join the Studio only where a space is open: « Tous les espaces » has none,
  // and the chat draws its own navigation.
  const inSpace = address.level === "work" && address.space !== ALL_SPACES;
  const settingsSections = useSettingsSections(SPACE_SETTINGS_SCOPES);
  const settingsSection = inSpace ? settingsSections[0] : undefined;
  const activeSettings = settingsSection && activeSettingsItem(settingsSections, pathname);

  // Every entry, Runs included, is shown exactly when its route's declaration
  // (`lib/route-access.ts`) opens the page it lands on — a custom space role
  // may hold none of them, so no entry is assumed reachable. In « Tous les espaces » the
  // same entries, each opened where some space admits it (`spanningRouteVerdict`).
  const reachable = (items: readonly NavItem[]) =>
    items.filter((i) => canReach(`/o/:org/s/:space/${i.rest}`));

  const activityItems = reachable(ACTIVITY_ITEMS);
  const buildItems = reachable(BUILD_ITEMS);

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

  // `canReach` answers false until the permission sets land, so the groups would
  // assemble entry by entry. Draw their frame and every row they may hold meanwhile.
  if (!ready) {
    const groups = [
      { id: "activity", rows: ACTIVITY_ITEMS.length + 1 },
      { id: "build", rows: BUILD_ITEMS.length },
      ...(inSpace ? [{ id: "workspace", rows: SETTINGS_RAIL_PLACEHOLDER.workspace.rows }] : []),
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

      {buildItems.length > 0 && (
        <SidebarGroup>
          <SidebarGroupLabel>{t("nav.section.build")}</SidebarGroupLabel>
          <SidebarMenu>{renderItems(buildItems)}</SidebarMenu>
        </SidebarGroup>
      )}

      {settingsSection && (
        <SidebarGroup>
          <SidebarGroupLabel>{t(settingsSection.labelKey, { ns: "settings" })}</SidebarGroupLabel>
          <SidebarMenu>
            {settingsSection.items.map((item) => (
              <NavEntry
                key={item.to}
                to={item.to}
                label={t(item.labelKey, { ns: "settings" })}
                icon={item.icon}
                active={activeSettings?.to === item.to}
              />
            ))}
          </SidebarMenu>
        </SidebarGroup>
      )}
    </>
  );
}
