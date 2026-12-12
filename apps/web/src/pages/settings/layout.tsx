// SPDX-License-Identifier: Apache-2.0

/**
 * What the settings surfaces share, whichever shell draws them: the rail's groups (one titled
 * group per section), the pane under an entry (its heading, status pills and actions in the
 * shared header's lead row, its tabs in the header's tab row, its trail, the keyed content), and
 * a scope's index. Three shells draw them: the Organization shell (`organization` and `me`
 * scopes), the Account shell (`account`), and the Work shell for the space's settings
 * (`workspace`, whose entries are the Studio sidebar's group, so no rail: `space-layout.tsx`).
 *
 * On a phone the rail is not drawn, and it is a page instead: a scope's index lists the sections
 * (the list-detail pattern iOS and Material collapse a split view into), and every page leads back
 * to it from the header's way back.
 */
import { useState, type ComponentType, type ReactNode } from "react";
import { useStore } from "zustand";
import { Navigate, useLocation } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { AppVersion } from "../../components/app-version";
import { OrgPagesOutlet } from "../../components/route-gate";
import { SettingsPageActionTargetProvider } from "../../components/settings/settings-page-actions";
import { RailLink } from "../../components/settings/rail-link";
import { RailGroup, SETTINGS_PAGE_WIDTH } from "../../components/settings/rail-shell";
import { ShellPageHeading } from "../../components/shell-page-heading";
import { ShellHeaderActions, ShellHeaderTabs } from "../../components/shell-header-slots";
import { Tabs } from "@appstrate/ui/components/tabs";
import { HeaderTabBar } from "../../components/detail-tabs";
import {
  PlaceholderRows,
  SettingsSkeleton,
  UnderlineTabsSkeleton,
} from "../../components/loading-skeletons";
import { usePermissions } from "../../hooks/use-permissions";
import { useCurrentOrgId, useCurrentSpaceId } from "../../hooks/use-scope";
import {
  breadcrumbStore,
  useBreadcrumb,
  type BreadcrumbEntry,
} from "../../stores/breadcrumb-store";
import { settingsScopeFromPath, type SettingsScope } from "../../lib/route-access";
import { settingsSectionKey } from "../../lib/settings-section";
import {
  SETTINGS_RAIL_PLACEHOLDER,
  SETTINGS_TRAIL_ROOT_KEY,
  settingsTabsAt,
} from "../../lib/settings-surface";
import {
  activeSettingsItem,
  firstSettingsPath,
  settingsContentKey,
  type SettingsNavItem,
  type SettingsNavSection,
} from "./navigation";
import { useSettingsSections } from "./use-settings-sections";
import { useSectionListIsPage, useSettingsAddress } from "./use-settings-shell";

export interface RailGroupsContext {
  ready: boolean;
  asList: boolean;
}

/** The groups of a rail: one titled group per section, the rows as links. */
export function RailGroups({
  scopes,
  sections,
  activeItem,
  ready,
  asList,
  leading: Leading,
}: {
  scopes: readonly SettingsScope[];
  sections: SettingsNavSection[];
  activeItem: SettingsNavItem | undefined;
  ready: boolean;
  asList: boolean;
  /** A group ahead of the sections (the catalogue's kinds, the onboarding's steps). */
  leading?: ComponentType<RailGroupsContext>;
}) {
  const { t } = useTranslation("settings");
  const label = (key: string) => t(key);
  return (
    // One run of groups, no rule between them: a group's title marks its scope.
    <div className="flex-1 [&>section+section]:pt-0">
      {Leading && <Leading ready={ready} asList={asList} />}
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

/**
 * A scope's index on a phone: the rail's groups are the page, under a trail naming the list. The
 * application's version, which the rail carries, closes it.
 */
export function SectionListPage({ title, children }: { title: string; children: ReactNode }) {
  useBreadcrumb([{ label: title }]);
  return (
    <div className="-mx-3 -mt-3 flex flex-col">
      {children}
      <div className="px-4 py-3">
        <AppVersion />
      </div>
    </div>
  );
}

/** Publishes a settings entry's trail (it titles the tab too). */
function SectionTrail({ entries }: { entries: BreadcrumbEntry[] }) {
  useBreadcrumb(entries);
  return null;
}

/**
 * The page under a settings entry: its heading, status pills and actions in the header's lead
 * row, its tabs in the header's tab row, its trail, and the keyed outlet. An address the rail
 * lists no entry for (an entry the caller does not reach) draws the outlet alone, whose own gate
 * says why. `wide` takes the column's whole width; else a settings column.
 */
export function SettingsPane({
  scopes,
  sections,
  ready,
  wide = false,
}: {
  scopes: readonly SettingsScope[];
  sections: SettingsNavSection[];
  ready: boolean;
  wide?: boolean;
}) {
  const { t } = useTranslation(["settings", "common"]);
  const { pathname } = useLocation();
  const orgId = useCurrentOrgId();
  const spaceId = useCurrentSpaceId();
  const address = useSettingsAddress();
  const [actionTarget, setActionTarget] = useState<HTMLDivElement | null>(null);
  const [badgeTarget, setBadgeTarget] = useState<HTMLDivElement | null>(null);
  // A page under the entry (a webhook) names itself through its own crumb, which the heading shows.
  const pageTrail = useStore(breadcrumbStore, (s) => s.page.entries);

  const activeItem = activeSettingsItem(sections, pathname);
  const activeTab = activeItem?.tabs?.find((tab) => tab.to === pathname);
  const sectionKey = settingsSectionKey(activeItem, pathname);
  const subPageTitle =
    activeItem && !activeTab && pathname !== activeItem.to
      ? pageTrail[pageTrail.length - 1]?.label
      : undefined;
  const placeholderTabs = settingsTabsAt(pathname);
  const contentKey = settingsContentKey(pathname, orgId, spaceId);
  const scope = settingsScopeFromPath(pathname) ?? scopes[0];
  const rootKey = scope ? SETTINGS_TRAIL_ROOT_KEY[scope] : null;
  const root: BreadcrumbEntry[] =
    scope && rootKey ? [{ label: t(rootKey), href: address.index(scope) }] : [];

  return (
    <>
      {/* The entry's trail; a page under it (a webhook) publishes its own. */}
      {sectionKey && <SectionTrail entries={[...root, { label: t(sectionKey) }]} />}
      {/* Until the permissions land no entry is reachable, so none is active yet: the heading's
          place is held, and the tab row's on an entry with tabs, rather than pushed in later. */}
      {!ready && (
        <>
          <ShellPageHeading title={undefined} />
          {placeholderTabs && (
            <ShellHeaderTabs>
              <UnderlineTabsSkeleton count={placeholderTabs.length} />
            </ShellHeaderTabs>
          )}
        </>
      )}
      {activeItem && (
        <>
          <ShellPageHeading
            title={
              subPageTitle ? (
                <span className="break-all">{subPageTitle}</span>
              ) : (
                t(activeItem.labelKey)
              )
            }
            aside={<div ref={setBadgeTarget} className="flex shrink-0 items-center gap-2" />}
          />
          <ShellHeaderActions>
            <div ref={setActionTarget} data-page-actions className="flex items-center gap-2" />
          </ShellHeaderActions>
        </>
      )}
      {activeItem?.tabs && (
        // Each tab is an address: the URL is the selection, the router the switch.
        <Tabs value={activeTab?.to ?? null}>
          <HeaderTabBar
            tabs={activeItem.tabs.map((tab) => ({
              value: tab.to,
              label: t(tab.labelKey),
              href: tab.to,
            }))}
          />
        </Tabs>
      )}
      <div
        key={contentKey}
        data-settings-content-scope={scope}
        className={wide ? undefined : SETTINGS_PAGE_WIDTH}
      >
        <SettingsPageActionTargetProvider target={actionTarget} badgeTarget={badgeTarget}>
          <OrgPagesOutlet />
        </SettingsPageActionTargetProvider>
      </div>
    </>
  );
}

/**
 * A scope's index (`/o/<org>/settings`, `/o/<org>/me`, `/account`) lands on the first entry the
 * rail lists for this caller in that scope, from `md` up; on a phone it stays, and the shell draws
 * the list of sections.
 */
export function SettingsIndexRedirect({ scope }: { scope: SettingsScope }) {
  const sections = useSettingsSections([scope]);
  const { ready } = usePermissions();
  const { scope: address } = useSettingsAddress();
  const listIsPage = useSectionListIsPage();
  // On a phone the index IS the list of sections, which the shell draws.
  if (listIsPage) return null;
  // Until the permissions load every entry reads as refused (the Account shell's are open).
  if (!ready && scope !== "account") return <SettingsSkeleton />;
  return <Navigate to={firstSettingsPath(sections, scope, address)} replace />;
}
