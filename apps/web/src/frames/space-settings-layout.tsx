// SPDX-License-Identifier: Apache-2.0

/**
 * The space's settings, drawn like any Studio page in the Work frame's page area: general,
 * members, API keys, end users (their tabs) and webhooks, each as the space and the role reach it.
 * The entries are the Studio sidebar's « Espace de travail » group (`NavOrg`), so this layout
 * draws no rail: a heading (title, status pills, page actions), the tabs of an entry that has
 * them, and the keyed page.
 */
import { useState } from "react";
import { Navigate, Outlet, useLocation } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import { Tabs } from "@appstrate/ui/components/tabs";
import { UnderlineTabList } from "../components/detail-tabs";
import {
  PanelTitleBlock,
  SettingsSkeleton,
  UnderlineTabsSkeleton,
} from "../components/loading-skeletons";
import { SettingsPageActionTargetProvider } from "../components/settings/settings-page-actions";
import { usePermissions } from "../hooks/use-permissions";
import { useCurrentOrgId, useCurrentSpaceId, useOrgSlug, useStudioSpace } from "../hooks/use-scope";
import { spaceSettingsSectionKey } from "../lib/frame-title";
import type { SettingsScope } from "../lib/route-access";
import { settingsTabsAt } from "../lib/settings-surface";
import { breadcrumbStore, useBreadcrumb } from "../stores/breadcrumb-store";
import {
  activeSettingsItem,
  firstSettingsPath,
  settingsContentKey,
} from "../pages/settings/navigation";
import { useSettingsSections } from "../pages/settings/use-settings-sections";

const SCOPES = ["workspace"] as const satisfies readonly SettingsScope[];

/** Publishes a settings section's name as the Work frame's trail (it titles the tab too). */
function SectionTrail({ label }: { label: string }) {
  useBreadcrumb([{ label }]);
  return null;
}

export function SpaceSettingsLayout() {
  const { t } = useTranslation("settings");
  const { pathname } = useLocation();
  const { ready } = usePermissions();
  const orgId = useCurrentOrgId();
  const spaceId = useCurrentSpaceId();
  const sections = useSettingsSections(SCOPES);
  const [actionTarget, setActionTarget] = useState<HTMLDivElement | null>(null);
  const [badgeTarget, setBadgeTarget] = useState<HTMLDivElement | null>(null);
  // A page under the entry (a webhook) names itself through its own crumb, which the heading shows.
  const pageTrail = useStore(breadcrumbStore, (s) => s.page.entries);

  const activeItem = activeSettingsItem(sections, pathname);
  const activeTab = activeItem?.tabs?.find((tab) => tab.to === pathname);
  const sectionKey = spaceSettingsSectionKey(activeItem, pathname);
  const subPageTitle =
    activeItem && !activeTab && pathname !== activeItem.to
      ? pageTrail[pageTrail.length - 1]?.label
      : undefined;
  const placeholderTabs = settingsTabsAt(pathname);

  return (
    <div>
      {/* The Work frame's header draws this trail and titles the tab from it. */}
      {sectionKey && <SectionTrail label={t(sectionKey)} />}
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
        <div data-page-header className="mb-4 flex min-h-9 items-center justify-between gap-4">
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
            <h1 className="min-w-0 text-lg font-semibold md:text-2xl">
              {subPageTitle ? (
                <span className="break-all">{subPageTitle}</span>
              ) : (
                t(activeItem.labelKey)
              )}
            </h1>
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
        // Each tab is an address: the URL is the selection, the router the switch.
        <Tabs value={activeTab?.to ?? null}>
          <div className="mb-6 shadow-[inset_0_-1px_0_0_var(--color-border)]">
            <UnderlineTabList
              tabs={activeItem.tabs.map((tab) => ({
                value: tab.to,
                label: t(tab.labelKey),
                href: tab.to,
              }))}
            />
          </div>
        </Tabs>
      )}
      <div key={settingsContentKey(pathname, orgId, spaceId)}>
        <SettingsPageActionTargetProvider target={actionTarget} badgeTarget={badgeTarget}>
          <Outlet />
        </SettingsPageActionTargetProvider>
      </div>
    </div>
  );
}

/**
 * The space's settings index (`/o/<org>/s/<space>/settings`): the first entry the sidebar's group
 * lists for this caller, on every width (a phone's sidebar sheet lists them), else the first page,
 * whose gate says why it is refused.
 */
export function SpaceSettingsIndexRedirect() {
  const sections = useSettingsSections(SCOPES);
  const { ready } = usePermissions();
  const org = useOrgSlug() ?? undefined;
  const space = useStudioSpace() ?? undefined;
  // Until the permissions load every entry reads as refused.
  if (!ready) return <SettingsSkeleton />;
  return <Navigate to={firstSettingsPath(sections, "workspace", { org, space })} replace />;
}
