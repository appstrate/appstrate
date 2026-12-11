// SPDX-License-Identifier: Apache-2.0

/**
 * The layout the settings surfaces share: a rail of titled groups, a heading row (title, status
 * pills, actions), the tabs of an entry that has them, and the keyed content outlet. Three frames
 * draw it: the Organization frame (`organization` and `me` scopes, with the catalogue's kinds
 * ahead), the Account frame (`account`) and the Studio's space settings (`workspace`, a secondary
 * rail inside the Work frame's page).
 *
 * On a phone the two panes do not fit, and the rail is a page instead: a scope's index lists the
 * sections (the list-detail pattern iOS and Material collapse a split view into), and every page
 * leads back to it from the top bar.
 */
import { ViewAsBanner } from "../../components/view-as-banner";
import { useState, type ReactNode } from "react";
import { useStore } from "zustand";
import { Link, Navigate, Outlet, useLocation } from "react-router-dom";
import { ChevronLeft } from "lucide-react";
import { useTranslation } from "react-i18next";
import { AppVersion } from "../../components/app-version";
import { SettingsHeading } from "../../components/settings/settings-heading";
import { SettingsPageActionTargetProvider } from "../../components/settings/settings-page-actions";
import { RailLink } from "../../components/settings/rail-link";
import {
  FRAME_BAR_HEIGHT,
  FRAME_RAIL_CLASS,
  RailGroup,
  SETTINGS_PAGE_WIDTH,
} from "../../components/settings/rail-shell";
import { cn } from "@appstrate/ui/cn";
import { Button } from "@appstrate/ui/components/button";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import { Tabs } from "@appstrate/ui/components/tabs";
import { UnderlineTabList } from "../../components/detail-tabs";
import {
  PanelTitleBlock,
  SettingsSkeleton,
  UnderlineTabsSkeleton,
} from "../../components/loading-skeletons";
import { usePermissions } from "../../hooks/use-permissions";
import {
  useCurrentOrgId,
  useCurrentSpaceId,
  useOrgSlug,
  useStudioSpace,
} from "../../hooks/use-scope";
import { MD_AND_UP, useMediaQuery } from "../../hooks/use-media-query";
import { breadcrumbStore, useBreadcrumb } from "../../stores/breadcrumb-store";
import { useDocumentTitle } from "../../hooks/use-document-title";
import { spaceSettingsSectionKey } from "../../lib/frame-title";
import { isSettingsIndex, settingsScopeFromPath, type SettingsScope } from "../../lib/route-access";
import { SETTINGS_RAIL_PLACEHOLDER, settingsTabsAt } from "../../lib/settings-surface";
import {
  activeSettingsItem,
  firstSettingsPath,
  settingsContentKey,
  settingsIndexOf,
  type SettingsAddressScope,
  type SettingsNavItem,
  type SettingsNavSection,
} from "./navigation";
import { useSettingsSections } from "./use-settings-sections";

/**
 * Whether a scope's index shows the list of sections rather than land on the first one: on a
 * phone, where that list is the page the rail stands for.
 */
function useSectionListIsPage(): boolean {
  return !useMediaQuery(MD_AND_UP);
}

/**
 * Whether the rail's entries wait on the caller's permissions: the Account frame's entries are
 * open to the signed-in person, so nothing there waits.
 */
function useRailReady(scopes: readonly SettingsScope[]): boolean {
  const { ready } = usePermissions();
  return ready || scopes.every((scope) => scope === "account");
}

/** The rows a group holds before the permissions say which entries exist: a place held, not rows inserted later. */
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

export interface RailGroupsContext {
  ready: boolean;
  asList: boolean;
}

/** The groups of a rail: one titled group per section, the rows as links. */
function RailGroups({
  scopes,
  sections,
  activeItem,
  ready,
  asList,
  leading,
}: {
  scopes: readonly SettingsScope[];
  sections: SettingsNavSection[];
  activeItem: SettingsNavItem | undefined;
  ready: boolean;
  asList: boolean;
  /** Groups ahead of the sections (the catalogue's kinds). */
  leading?: (context: RailGroupsContext) => ReactNode;
}) {
  const { t } = useTranslation("settings");
  const label = (key: string) => t(key);
  return (
    // One run of groups, no rule between them: a group's title marks its scope.
    <div className="flex-1 [&>section+section]:pt-0">
      {leading?.({ ready, asList })}
      {ready
        ? sections.map((section) => (
            <RailGroup key={section.scope} title={label(section.labelKey)}>
              <nav className="mt-1.5 flex flex-col gap-0.5" aria-label={label(section.labelKey)}>
                {section.items.map((item) => (
                  <RailLink
                    key={item.to}
                    item={item}
                    label={label(item.labelKey)}
                    active={activeItem?.to === item.to}
                    asList={asList}
                  />
                ))}
              </nav>
            </RailGroup>
          ))
        : scopes.map((scope) => {
            const group = SETTINGS_RAIL_PLACEHOLDER[scope];
            return (
              <RailGroup key={scope} title={label(group.labelKey)}>
                <PlaceholderRows rows={group.rows} asList={asList} />
              </RailGroup>
            );
          })}
    </div>
  );
}

/** « Retour »: the last Work address the reader left. */
function BackLink({ to, className }: { to: string; className?: string }) {
  const { t } = useTranslation("common");
  return (
    <Button
      variant="ghost"
      size="sm"
      className={cn("-ml-2 gap-0.5 pl-1.5", className)}
      render={<Link to={to} />}
    >
      <ChevronLeft />
      {t("btn.back")}
    </Button>
  );
}

/**
 * The page under the rail's entry: heading, tabs, outlet. An address the rail lists no entry for
 * (the catalogue, an entry the caller does not reach) draws the outlet alone, whose own gate says
 * why.
 */
function SettingsPane({
  scopes,
  sections,
  ready,
  wide,
}: {
  scopes: readonly SettingsScope[];
  sections: SettingsNavSection[];
  ready: boolean;
  /** The page takes the pane's whole width (the catalogue); else a settings column. */
  wide: boolean;
}) {
  const { t } = useTranslation("settings");
  const { pathname } = useLocation();
  const orgId = useCurrentOrgId();
  const spaceId = useCurrentSpaceId();
  const [actionTarget, setActionTarget] = useState<HTMLDivElement | null>(null);
  const [badgeTarget, setBadgeTarget] = useState<HTMLDivElement | null>(null);
  // A page under the entry (a webhook) names itself through its own crumb, which the heading shows.
  const pageTrail = useStore(breadcrumbStore, (s) => s.page.entries);

  const activeItem = activeSettingsItem(sections, pathname);
  const activeTab = activeItem?.tabs?.find((tab) => tab.to === pathname);
  const subPageTitle =
    activeItem && !activeTab && pathname !== activeItem.to
      ? pageTrail[pageTrail.length - 1]?.label
      : undefined;
  const placeholderTabs = settingsTabsAt(pathname);
  const contentKey = settingsContentKey(pathname, orgId, spaceId);
  const label = (key: string) => t(key);
  const scope = settingsScopeFromPath(pathname) ?? scopes[0];

  return (
    <div className={wide ? undefined : SETTINGS_PAGE_WIDTH}>
      {/* Until the permissions land no entry is reachable, so none is active yet: hold the title
          row's place, and the tab bar's on an entry with tabs, rather than push the page down
          when they appear. */}
      {!ready && (
        <>
          <PanelTitleBlock />
          {placeholderTabs && <UnderlineTabsSkeleton count={placeholderTabs.length} />}
        </>
      )}
      {activeItem && (
        <div className="mb-6 flex min-h-9 items-center justify-between gap-3 md:gap-4">
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
            <SettingsHeading
              className="mb-0 min-w-0"
              title={
                subPageTitle ? (
                  <span className="break-all">{subPageTitle}</span>
                ) : (
                  label(activeItem.labelKey)
                )
              }
            />
            <div ref={setBadgeTarget} className="flex shrink-0 items-center gap-2" />
          </div>
          <div
            ref={setActionTarget}
            data-page-actions
            className="flex shrink-0 items-center gap-2"
          />
        </div>
      )}
      {activeItem?.tabs && (
        // Each tab is an address: the URL is the selection, the router the switch. The page has no
        // shell header to carry them: they sit under the heading, on a rule of their own.
        <Tabs value={activeTab?.to ?? null}>
          <div className="mb-6 shadow-[inset_0_-1px_0_0_var(--color-border)]">
            <UnderlineTabList
              tabs={activeItem.tabs.map((tab) => ({
                value: tab.to,
                label: label(tab.labelKey),
                href: tab.to,
              }))}
            />
          </div>
        </Tabs>
      )}
      <div key={contentKey} data-settings-content-scope={scope}>
        <SettingsPageActionTargetProvider target={actionTarget} badgeTarget={badgeTarget}>
          <Outlet />
        </SettingsPageActionTargetProvider>
      </div>
    </div>
  );
}

/**
 * A full-page frame of settings (Organization, Account): a rail beside the page from `md` up, the
 * list of sections as the index page below it. `leading` draws groups ahead of the sections.
 */
export function SettingsFrame({
  scopes,
  title,
  listTitle,
  returnTo,
  leading,
  wide,
  titleKeyOf,
}: {
  scopes: readonly SettingsScope[];
  /** Names the rail: the organization, the account. */
  title: string;
  /** Names the list of sections on a phone, and the way back to it. */
  listTitle: string;
  /** « Retour »: where the reader left Work. */
  returnTo: string;
  leading?: (context: RailGroupsContext) => ReactNode;
  wide: boolean;
  /** The tab's title key given the active entry's; defaults to the entry's own. */
  titleKeyOf?: (activeLabelKey: string | undefined) => string | undefined;
}) {
  const { t } = useTranslation("settings");
  const { pathname } = useLocation();
  const sections = useSettingsSections(scopes);
  const ready = useRailReady(scopes);
  const activeItem = activeSettingsItem(sections, pathname);
  const titleKey = titleKeyOf ? titleKeyOf(activeItem?.labelKey) : activeItem?.labelKey;
  // These frames draw no shell header, so none feeds the tab's title.
  useDocumentTitle(titleKey ? [{ label: t(titleKey) }] : undefined);
  // A scope's index on a phone: the list of sections is the page (`SettingsIndexRedirect` stays put).
  const showsList = useSectionListIsPage() && isSettingsIndex(pathname);
  const scope = settingsScopeFromPath(pathname) ?? scopes[0]!;
  const address = useSettingsAddress();
  const indexHref = address.index(scope);

  const groups = (asList: boolean) => (
    <RailGroups
      scopes={scopes}
      sections={sections}
      activeItem={activeItem}
      ready={ready}
      asList={asList}
      leading={leading}
    />
  );

  return (
    <div className="bg-background flex h-svh w-full">
      <aside className={FRAME_RAIL_CLASS}>
        <div
          className={cn(
            "border-sidebar-border flex shrink-0 items-center border-b px-2",
            FRAME_BAR_HEIGHT,
          )}
        >
          <BackLink to={returnTo} className="ml-0" />
        </div>
        <div className="truncate px-4 pt-4 pb-1 text-sm font-semibold">{title}</div>
        {groups(false)}
        <div className="px-4 py-3">
          <AppVersion />
        </div>
      </aside>
      <div className="flex min-w-0 flex-1 flex-col overflow-y-auto">
        <div
          className={cn(
            "bg-background sticky top-0 z-10 flex shrink-0 items-center gap-1 border-b px-2 md:hidden",
            FRAME_BAR_HEIGHT,
          )}
        >
          {showsList ? (
            <>
              <BackLink to={returnTo} className="h-11" />
              <h2 className="truncate text-base font-semibold">{listTitle}</h2>
            </>
          ) : (
            // A page's way back to the list of sections, which the rail is on a phone.
            <Button
              variant="ghost"
              size="sm"
              className="h-11 shrink-0 gap-0.5 pl-1.5"
              render={<Link to={indexHref} />}
              aria-label={t("unifiedSettings.backTo", { title: listTitle })}
            >
              <ChevronLeft />
              {listTitle}
            </Button>
          )}
        </div>
        {/* Where the Work frame draws it: atop the page, on every route. It names an organization only
            in the Organization frame; the Account frame's address names none, so it draws nothing. */}
        <ViewAsBanner />
        <main className="min-w-0 flex-1 px-4 py-6 md:px-8 md:py-8">
          {showsList ? (
            <div className="-mx-3 -mt-3 flex flex-col">
              {groups(true)}
              <div className="px-4 py-3">
                <AppVersion />
              </div>
            </div>
          ) : (
            <SettingsPane scopes={scopes} sections={sections} ready={ready} wide={wide} />
          )}
        </main>
      </div>
    </div>
  );
}

/**
 * The space settings, a secondary rail inside the Work frame's page: the rail beside the page from
 * `md` up, the list of sections as the index page below it. The frame around it (its own header,
 * its space selector) is the Work frame's.
 */
export function SettingsSecondaryLayout({
  scopes,
  listTitle,
}: {
  scopes: readonly SettingsScope[];
  listTitle: string;
}) {
  const { t } = useTranslation("settings");
  const { pathname } = useLocation();
  const sections = useSettingsSections(scopes);
  const ready = useRailReady(scopes);
  const activeItem = activeSettingsItem(sections, pathname);
  const showsList = useSectionListIsPage() && isSettingsIndex(pathname);
  const scope = settingsScopeFromPath(pathname) ?? scopes[0]!;
  const indexHref = useSettingsAddress().index(scope);
  const sectionKey = spaceSettingsSectionKey(activeItem, pathname);

  const groups = (asList: boolean) => (
    <RailGroups
      scopes={scopes}
      sections={sections}
      activeItem={activeItem}
      ready={ready}
      asList={asList}
    />
  );

  return (
    <div className="flex min-w-0 flex-1 gap-6">
      {/* The Work frame's header draws this trail and titles the tab from it. */}
      {sectionKey && <SectionTrail label={t(sectionKey)} />}
      {!sectionKey && showsList && <SectionTrail label={listTitle} />}
      <aside className="border-border -ml-3 hidden w-52 shrink-0 border-r md:block">
        {groups(false)}
      </aside>
      <div className="min-w-0 flex-1">
        {showsList ? (
          <div className="-mx-3 -mt-3 flex flex-col">{groups(true)}</div>
        ) : (
          <>
            {/* A page's way back to the list of sections, which the rail is on a phone. */}
            <Button
              variant="ghost"
              size="sm"
              className="mb-2 -ml-2 h-11 shrink-0 gap-0.5 pl-1.5 md:hidden"
              render={<Link to={indexHref} />}
              aria-label={t("unifiedSettings.backTo", { title: listTitle })}
            >
              <ChevronLeft />
              {listTitle}
            </Button>
            <SettingsPane scopes={scopes} sections={sections} ready={ready} wide={false} />
          </>
        )}
      </div>
    </div>
  );
}

/** Publishes a settings section's name as the Work frame's trail. */
function SectionTrail({ label }: { label: string }) {
  useBreadcrumb([{ label }]);
  return null;
}

/** The scope the addresses of this page are filled with, and a scope's index in it. */
function useSettingsAddress(): {
  scope: SettingsAddressScope;
  index: (scope: SettingsScope) => string;
} {
  const org = useOrgSlug() ?? undefined;
  const space = useStudioSpace() ?? undefined;
  return {
    scope: { org, space },
    index: (scope) => settingsIndexOf(scope, { org, space }),
  };
}

/**
 * A scope's index (`/o/<org>/settings`, `/o/<org>/me`, `/account`, `…/settings` of a space) lands
 * on the first entry the rail lists for this caller in that scope, from `md` up; on a phone it
 * stays, and the layout draws the list of sections.
 */
export function SettingsIndexRedirect({ scope }: { scope: SettingsScope }) {
  const sections = useSettingsSections([scope]);
  const { ready } = usePermissions();
  const { scope: address } = useSettingsAddress();
  const listIsPage = useSectionListIsPage();
  // On a phone the index IS the list of sections, which the layout draws.
  if (listIsPage) return null;
  // Until the permissions load every entry reads as refused (the Account frame's are open).
  if (!ready && scope !== "account") return <SettingsSkeleton />;
  return <Navigate to={firstSettingsPath(sections, scope, address)} replace />;
}
