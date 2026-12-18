// SPDX-License-Identifier: Apache-2.0

/**
 * What the settings surfaces share, whichever shell draws them (Organization: `organization` and
 * `me`; Account; Work for `workspace`, railless, `space-layout.tsx`): the rail's groups, the pane
 * under an entry, and a scope's index. On a phone the rail is a page instead: a scope's index
 * lists the sections (list-detail), and every page leads back to it.
 */
import { useState, type ComponentType, type ReactNode } from "react";
import { useStore } from "zustand";
import { Navigate, useLocation } from "react-router";
import { useTranslation } from "react-i18next";
import { AppVersion } from "../../components/app-version";
import { OrgPagesOutlet } from "../../components/route-gate";
import { SettingsPageActionTargetProvider } from "../../components/settings/settings-page-actions";
import { RailLink } from "../../components/settings/rail-link";
import { RailGroup, SETTINGS_PAGE_WIDTH } from "../../components/settings/rail-shell";
import { PageHeading, PAGE_TITLE_CLASS } from "../../components/page-header";
import { CurrentSpacePill } from "../../components/space-name";
import { Tabs } from "@appstrate/ui/components/tabs";
import { cn } from "@appstrate/ui/cn";
import { CollectionTabs, CONTENT_TAB_RULE, UnderlineTabList } from "../../components/detail-tabs";
import {
  PlaceholderRows,
  SettingsHeadSkeleton,
  SettingsSkeleton,
} from "../../components/loading-skeletons";
import { useCurrentOrgId, useCurrentSpaceId } from "../../hooks/use-scope";
import { useRouteHandle } from "../../hooks/use-route-handle";
import {
  breadcrumbStore,
  useBreadcrumb,
  type BreadcrumbEntry,
} from "../../stores/breadcrumb-store";
import type { SettingsScope } from "../../lib/route-access";
import { settingsSectionKey } from "../../lib/settings-section";
import {
  SETTINGS_RAIL_PLACEHOLDER,
  settingsTabsAt,
  settingsTrail,
} from "../../lib/settings-surface";
import {
  activeSettingsItem,
  firstSettingsPath,
  settingsContentKey,
  type SettingsNavItem,
  type SettingsNavSection,
  type SettingsNavTab,
} from "./navigation";
import { useSettingsSections } from "./use-settings-sections";
import { useRailReady, useSectionListIsPage, useSettingsAddress } from "./use-settings-shell";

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

/** A scope's index on a phone: the rail's groups are the page, closed by the app's version. */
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

/** Where a page under the pane portals its status pills (`SettingsPageBadges`). */
function BadgeTarget({ target }: { target: (node: HTMLDivElement | null) => void }) {
  return <div ref={target} className="flex shrink-0 items-center gap-2 empty:hidden" />;
}

/** An entry's tabs as a row of links, the one of the URL marked; `pills` for the lighter row. */
function EntryTabs({
  item,
  pathname,
  pills = false,
}: {
  item: SettingsNavItem & { tabs: readonly SettingsNavTab[] };
  pathname: string;
  pills?: boolean;
}) {
  const { t } = useTranslation("settings");
  const active = item.tabs.find((tab) => tab.to === pathname)?.to;
  if (pills) {
    return (
      <div className="mb-6">
        <CollectionTabs
          value={active ?? ""}
          options={item.tabs.map((tab) => ({ value: tab.to, label: t(tab.labelKey) }))}
          label={t(item.labelKey)}
          hrefOf={(to) => to}
        />
      </div>
    );
  }
  return (
    <Tabs value={active ?? null}>
      <div className={CONTENT_TAB_RULE}>
        <UnderlineTabList
          tabs={item.tabs.map((tab) => ({ value: tab.to, label: t(tab.labelKey), href: tab.to }))}
        />
      </div>
    </Tabs>
  );
}

const hasTabs = (
  item: SettingsNavItem | undefined,
): item is SettingsNavItem & { tabs: readonly SettingsNavTab[] } => !!item?.tabs;

/**
 * The page under a settings entry, Studio-style: the shell header carries the trail alone, the
 * content opens on the title (its one `<h1>`), the pills beside it, the actions at its right, then
 * the entry's tabs. A space's settings, which no rail lists, title the page « Réglages de l'espace »
 * with the space beside it and carry their entries as a row of tabs; the entry is named by an
 * `<h2>` there (seen only on a page under it, a webhook). An address the rail lists no entry for
 * draws the outlet alone (a space's row of entries stays), whose own gate says why.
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
  const pageTrail = useStore(breadcrumbStore, (s) => s.entries);

  const activeItem = activeSettingsItem(sections, pathname);
  const onTab = activeItem?.tabs?.some((tab) => tab.to === pathname) ?? false;
  const sectionKey = settingsSectionKey(activeItem, pathname);
  const subPageTitle =
    activeItem && !onTab && pathname !== activeItem.to
      ? pageTrail[pageTrail.length - 1]?.label
      : undefined;
  const { settingsScope } = useRouteHandle();
  const contentKey = settingsContentKey(settingsScope, orgId, spaceId);
  const scope = settingsScope ?? scopes[0];
  const workspace = scope === "workspace";
  const entries = sections.flatMap((section) => section.items);

  // Until the permissions land no entry is reachable, so none is active yet: the head's places
  // (title, tab rows) are held rather than pushed in later.
  const head = !ready ? (
    <SettingsHeadSkeleton workspace={workspace} entryTabs={settingsTabsAt(pathname)?.length} />
  ) : workspace ? (
    <>
      <PageHeading
        variant="collection"
        title={t("workspaceSettings.title")}
        aside={<CurrentSpacePill />}
        actionsRef={setActionTarget}
      />
      {entries.length > 0 && (
        <Tabs value={activeItem?.to ?? null}>
          <div className={CONTENT_TAB_RULE}>
            <UnderlineTabList
              tabs={entries.map((item) => ({
                value: item.to,
                label: t(item.labelKey),
                href: item.to,
              }))}
            />
          </div>
        </Tabs>
      )}
      {hasTabs(activeItem) && <EntryTabs item={activeItem} pathname={pathname} pills />}
      {activeItem && (
        <div
          className={cn(
            "flex flex-wrap items-center gap-x-3 gap-y-1",
            subPageTitle && "mb-4 min-h-9",
          )}
        >
          <h2 className={subPageTitle ? cn("break-all", PAGE_TITLE_CLASS) : "sr-only"}>
            {subPageTitle ?? t(activeItem.labelKey)}
          </h2>
          <BadgeTarget target={setBadgeTarget} />
        </div>
      )}
    </>
  ) : (
    activeItem && (
      <>
        <PageHeading
          variant="collection"
          title={
            subPageTitle ? (
              <span className="break-all">{subPageTitle}</span>
            ) : (
              t(activeItem.labelKey)
            )
          }
          aside={<BadgeTarget target={setBadgeTarget} />}
          actionsRef={setActionTarget}
        />
        {hasTabs(activeItem) && <EntryTabs item={activeItem} pathname={pathname} />}
      </>
    )
  );

  return (
    <div className={wide ? undefined : SETTINGS_PAGE_WIDTH}>
      {sectionKey && <SectionTrail entries={settingsTrail(t, scope, address.index, sectionKey)} />}
      {head}
      <div key={contentKey} data-settings-content-scope={scope}>
        <SettingsPageActionTargetProvider target={actionTarget} badgeTarget={badgeTarget}>
          <OrgPagesOutlet />
        </SettingsPageActionTargetProvider>
      </div>
    </div>
  );
}

/** A scope's index lands on the first entry the rail lists for this caller, from `md` up. */
export function SettingsIndexRedirect({ scope }: { scope: SettingsScope }) {
  const sections = useSettingsSections([scope]);
  const ready = useRailReady([scope]);
  const { scope: address } = useSettingsAddress();
  const listIsPage = useSectionListIsPage();
  // On a phone the index IS the list of sections, which the shell draws.
  if (listIsPage) return null;
  if (!ready) return <SettingsSkeleton />;
  return <Navigate to={firstSettingsPath(sections, scope, address)} replace />;
}
