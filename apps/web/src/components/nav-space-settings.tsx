// SPDX-License-Identifier: Apache-2.0

/**
 * The Studio sidebar's one entry to a space's settings, in a group « Espace » after Construire,
 * drawn as the other groups are (a heading, no rule). In a space, « Réglages » opens the settings
 * index and a « ⋯ » lists its pages; its tooltip, its menu's title and its accessible name keep
 * « Réglages de l'espace », since the heading is hidden on the collapsed bar and is no part of the
 * link's name. In « Tous les espaces », « Réglages d'un espace » has no page of its own and opens a
 * menu of the spaces whose settings the caller reaches, each page judged in that space: a space
 * opens its settings index, its submenu its pages. Absent when no page qualifies.
 */
import type { ReactNode } from "react";
import { Link, useLocation } from "react-router";
import { useTranslation } from "react-i18next";
import { Check, Ellipsis, LayoutGrid, Settings } from "lucide-react";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuLinkItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@appstrate/ui/components/dropdown-menu";
import {
  SidebarGroup,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuAction,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSkeleton,
} from "@appstrate/ui/components/sidebar";
import { ALL_SPACES } from "../lib/addresses";
import { isUnder } from "../lib/route-access";
import { settingsIndexOf, type SettingsNavItem } from "../pages/settings/navigation";
import { useCanReach } from "../hooks/use-can-reach";
import { useAddress, useOrgPath, useOrgSlug } from "../hooks/use-scope";
import { useSpaces } from "../hooks/use-spaces";
import { useSpaceSettingsPages, useSpacesSettingsPages } from "../hooks/use-space-settings-pages";
import { SpaceName } from "./space-name";

/** Bounded under the viewport's room: a long list scrolls instead of leaving the screen. */
const MENU_CLASS = "max-h-[min(24rem,var(--available-height))] min-w-56 md:max-w-72";

/** A space's pages as menu links, the page on screen checked as the other menus mark theirs. */
function PageLinks({ items, current }: { items: SettingsNavItem[]; current?: SettingsNavItem }) {
  const { t } = useTranslation();
  return items.map(({ to, icon: Icon, labelKey }) => (
    <DropdownMenuLinkItem
      key={to}
      render={<Link to={to} aria-current={current?.to === to ? "page" : undefined} />}
    >
      <Icon />
      {t(labelKey, { ns: "settings" })}
      {current?.to === to && <Check strokeWidth={2.5} className="text-primary ml-auto shrink-0" />}
    </DropdownMenuLinkItem>
  ));
}

/** The entry in a space: its settings index, and their pages under the « ⋯ ». */
function InSpaceEntry({ spaceId }: { spaceId: string }) {
  const { t } = useTranslation();
  const { pathname } = useLocation();
  const org = useOrgSlug() ?? undefined;
  const { items, current } = useSpaceSettingsPages();
  const space = useSpaces().data?.find((s) => s.id === spaceId);
  if (items.length === 0) return null;
  const index = settingsIndexOf("workspace", { org, space: spaceId });
  const active = isUnder(pathname, index);
  const label = t("nav.spaceSettings");
  return (
    <EntryFrame>
      <SidebarMenuButton
        isActive={active}
        tooltip={label}
        render={<Link to={index} aria-label={label} aria-current={active ? "page" : undefined} />}
      >
        <Settings />
        <span>{t("nav.spaceSettingsShort")}</span>
      </SidebarMenuButton>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={<SidebarMenuAction showOnHover aria-label={t("nav.spaceSettingsPages")} />}
        >
          <Ellipsis />
        </DropdownMenuTrigger>
        <DropdownMenuContent side="right" align="start" sheetTitle={label} className={MENU_CLASS}>
          {space && (
            <>
              <DropdownMenuLabel className="font-normal">
                <SpaceName space={space} size="md" className="font-medium" />
              </DropdownMenuLabel>
              <DropdownMenuSeparator />
            </>
          )}
          <PageLinks items={items} current={current} />
        </DropdownMenuContent>
      </DropdownMenu>
    </EntryFrame>
  );
}

/**
 * The entry in « Tous les espaces »: one button opening the menu of the spaces, its « ⋯ » drawn
 * inside it where a space's entry has its own, revealed the same way.
 */
function AllSpacesEntry() {
  const { t } = useTranslation();
  const canReach = useCanReach();
  const orgPath = useOrgPath();
  const org = useOrgSlug() ?? undefined;
  const spaces = useSpacesSettingsPages();
  if (spaces.length === 0) return null;
  const label = t("nav.settingsOfASpace");
  return (
    <EntryFrame>
      <DropdownMenu>
        <DropdownMenuTrigger render={<SidebarMenuButton tooltip={label} />}>
          <Settings />
          <span className="min-w-0 flex-1 truncate">{label}</span>
          <Ellipsis
            aria-hidden
            className="desktop-pointer:opacity-0 desktop-pointer:group-hover/menu-item:opacity-100 desktop-pointer:group-focus-within/menu-item:opacity-100 desktop-pointer:group-has-[[data-popup-open]]/menu-item:opacity-100 ml-auto transition-opacity group-data-[collapsible=icon]:hidden"
          />
        </DropdownMenuTrigger>
        <DropdownMenuContent side="right" align="start" sheetTitle={label} className={MENU_CLASS}>
          {spaces.map(({ space, items }) => (
            <DropdownMenuSub key={space.id}>
              <DropdownMenuSubTrigger
                closeOnClick
                render={<Link to={settingsIndexOf("workspace", { org, space: space.id })} />}
              >
                <SpaceName space={space} size="md" />
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="min-w-48">
                <PageLinks items={items} />
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          ))}
          {canReach("/o/:org/settings/spaces") && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuLinkItem render={<Link to={orgPath("settings/spaces")} />}>
                <LayoutGrid />
                {t("nav.allOrgSpaces")}
              </DropdownMenuLinkItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </EntryFrame>
  );
}

/** A group « Espace » after Construire, headed as Activité and Construire are (`NavOrg`). */
function EntryFrame({ heading, children }: { heading?: ReactNode; children: ReactNode }) {
  const { t } = useTranslation();
  return (
    <SidebarGroup>
      {heading ?? <SidebarGroupLabel>{t("nav.section.space")}</SidebarGroupLabel>}
      <SidebarMenu>
        <SidebarMenuItem>{children}</SidebarMenuItem>
      </SidebarMenu>
    </SidebarGroup>
  );
}

/**
 * The group's place while the permissions load, its heading drawn as `NavOrg` draws the other
 * groups', so the sidebar does not move when it lands.
 */
export function NavSpaceSettingsSkeleton() {
  return (
    <EntryFrame
      heading={
        <div className="flex h-8 items-center px-2">
          <Skeleton className="h-3 w-20" />
        </div>
      }
    >
      <SidebarMenuSkeleton showIcon />
    </EntryFrame>
  );
}

export function NavSpaceSettings() {
  const address = useAddress();
  if (address.level !== "work") return null;
  return address.space === ALL_SPACES ? (
    <AllSpacesEntry />
  ) : (
    <InSpaceEntry spaceId={address.space} />
  );
}
