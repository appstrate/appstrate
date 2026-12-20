// SPDX-License-Identifier: Apache-2.0

/**
 * The Studio sidebar's group « Espace ». In a space, « Réglages » opens the space's settings and a
 * « ⋯ » lists their pages; under « Tous les espaces », « Réglages d'un espace » opens a menu of the
 * spaces whose settings the caller reaches, a space leading to its settings, its submenu to its pages.
 */
import type { ReactNode } from "react";
import { Link, useLocation } from "react-router";
import { useTranslation } from "react-i18next";
import { Check, Ellipsis, LayoutGrid, Settings } from "lucide-react";
import { cn } from "@appstrate/ui/cn";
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
  SIDEBAR_REVEAL_ON_HOVER,
  SidebarGroup,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuAction,
  SidebarMenuButton,
  SidebarMenuItem,
} from "@appstrate/ui/components/sidebar";
import { ALL_SPACES } from "../lib/addresses";
import { isUnder } from "../lib/route-access";
import { spaceLabel } from "../lib/space-label";
import type { SettingsNavItem } from "../pages/settings/navigation";
import { useSettingsAddress } from "../pages/settings/use-settings-shell";
import { useAddress } from "../hooks/use-scope";
import { useSpaces } from "../hooks/use-spaces";
import {
  useAllSpacesSettingsMenu,
  useWorkingSpaceSettingsPages,
} from "../hooks/use-space-settings-pages";
import { SpaceName } from "./space-name";

/** At most 24rem tall within the room the viewport leaves, so a long list scrolls. */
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
  const space = useSpaces().data?.find((s) => s.id === spaceId);
  const index = useSettingsAddress().index("workspace");
  const { items, current } = useWorkingSpaceSettingsPages();
  if (items.length === 0) return null;
  const active = isUnder(pathname, index);
  const label = t("workspaceSettings.title", { ns: "settings" });
  return (
    <EntryFrame>
      <SidebarMenuButton
        isActive={active}
        tooltip={label}
        // The group's heading is no part of the link's name: it names itself, « Réglages » its prefix.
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
  const { spaces, orgSpacesHref } = useAllSpacesSettingsMenu();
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
            className={cn(SIDEBAR_REVEAL_ON_HOVER, "ml-auto transition-opacity")}
          />
        </DropdownMenuTrigger>
        <DropdownMenuContent side="right" align="start" sheetTitle={label} className={MENU_CLASS}>
          {spaces.map(({ space, index, items }) => (
            <DropdownMenuSub key={space.id}>
              <DropdownMenuSubTrigger
                closeOnClick
                label={spaceLabel(space, t)}
                render={<Link to={index} />}
              >
                <SpaceName space={space} size="md" />
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="min-w-48">
                <PageLinks items={items} />
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          ))}
          {orgSpacesHref && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuLinkItem render={<Link to={orgSpacesHref} />}>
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
function EntryFrame({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  return (
    <SidebarGroup>
      <SidebarGroupLabel>{t("nav.section.space")}</SidebarGroupLabel>
      <SidebarMenu>
        <SidebarMenuItem>{children}</SidebarMenuItem>
      </SidebarMenu>
    </SidebarGroup>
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
