// SPDX-License-Identifier: Apache-2.0

import { requestScopeChange } from "../../hooks/use-unsaved-changes";

/**
 * One shell for two dialogs: Settings (organization and workspace scopes) and
 * Preferences (the caller's own account, `/preferences`).
 *
 * Each scope is its own menu section in its dialog's rail; only the workspace
 * scope carries a context selector, the organization scope being the current
 * organization. Settings' rail ends on a link to Preferences. The keyed
 * content outlet prevents data from the previous scope flashing after a
 * context switch.
 *
 * On a phone the two panes do not fit, and the rail is a page instead: a
 * scope's index lists the sections (the list-detail pattern iOS and Material
 * collapse a split view into), and every page leads back to it from the band.
 */
import { Fragment, useState, type ReactNode } from "react";
import { useStore } from "zustand";
import { Link, Navigate, Outlet, useLocation } from "react-router-dom";
import { ChevronLeft } from "lucide-react";
import { useTranslation } from "react-i18next";
import { spaceLabel } from "../../lib/space-label";
import { spaceTile } from "../../lib/identity-tile-props";
import { AppVersion } from "../../components/app-version";
import { SettingsHeading } from "../../components/settings/settings-heading";
import { SettingsPageActionTargetProvider } from "../../components/settings/settings-page-actions";
import { RailLink } from "../../components/settings/rail-link";
import { RailGroup, RailHeader } from "../../components/settings/rail-shell";
import { ContextSelector } from "../../components/settings/context-selector";
import { cn } from "@appstrate/ui/cn";
import { Button } from "@appstrate/ui/components/button";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import { PanelLayout } from "../../components/panel-layout";
import { PanelTitleBlock, SettingsSkeleton } from "../../components/loading-skeletons";
import { useSpaces } from "../../hooks/use-spaces";
import { usePermissions } from "../../hooks/use-permissions";
import { useSpaceSwitcher, useCurrentSpaceId } from "../../hooks/use-current-space";
import { isSpaceEnterable } from "../../lib/space-lists";
import { useOrg } from "../../hooks/use-org";
import { useViewer } from "../../hooks/use-viewer";
import { overlayIntent } from "../../lib/overlay-chunks";
import {
  isSettingsIndex,
  SETTINGS_INDEX,
  settingsScopeFromPath,
  type SettingsScope,
} from "../../lib/route-access";
import { inSurface, SETTINGS_SURFACES, surfaceOfScope } from "../../lib/settings-surface";
import { useOverlayBreadcrumb } from "../../hooks/use-overlay-breadcrumb";
import { MD_AND_UP, useMediaQuery } from "../../hooks/use-media-query";
import { breadcrumbStore } from "../../stores/breadcrumb-store";
import {
  activeSettingsItem,
  activeSettingsSection,
  firstSettingsPath,
  SCOPE_LABEL_KEYS,
  scopeSelectorPlacement,
  settingsContentKey,
  type UnifiedSettingsNavItem,
  type UnifiedSettingsSection,
} from "./navigation";
import { useSettingsSections } from "./use-settings-sections";

/** The rails' groups, as they stand before the caller's permissions say which entries exist. */
const RAIL_PLACEHOLDER: { scope: SettingsScope; labelKey: string; rows: number }[] = [
  { scope: "organization", labelKey: SCOPE_LABEL_KEYS.organization, rows: 6 },
  { scope: "workspace", labelKey: SCOPE_LABEL_KEYS.workspace, rows: 4 },
  { scope: "workspace", labelKey: "workspaceSettings.sectionEndUsers", rows: 3 },
  { scope: "account", labelKey: SCOPE_LABEL_KEYS.account, rows: 5 },
];

interface ScopeNavigationProps {
  section: UnifiedSettingsSection;
  activeItem?: UnifiedSettingsNavItem;
  contextSelector?: ReactNode;
  label: (key: string) => string;
  /** The phone's list of sections, a page of its own: touch-sized rows. */
  asList: boolean;
}

function ScopeNavigation({
  section,
  activeItem,
  contextSelector,
  label,
  asList,
}: ScopeNavigationProps) {
  return (
    <RailGroup title={label(section.labelKey)}>
      {contextSelector}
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
  );
}

/**
 * Whether a scope's index shows the list of sections rather than land on the
 * first one: on a phone, where that list is the page the rail stands for.
 */
function useSectionListIsPage(): boolean {
  return !useMediaQuery(MD_AND_UP);
}

export function UnifiedSettingsLayout() {
  const { t } = useTranslation(["settings", "common"]);
  const location = useLocation();
  const { currentOrg } = useOrg();
  const { data: spaces = [] } = useSpaces();
  const viewer = useViewer();
  const spaceId = useCurrentSpaceId();
  const { switchSpace } = useSpaceSwitcher();
  const [actionTarget, setActionTarget] = useState<HTMLDivElement | null>(null);
  const [badgeTarget, setBadgeTarget] = useState<HTMLDivElement | null>(null);
  // A page under the item (a webhook) names itself through its own crumb, which the heading shows.
  const subPageTitle = useStore(breadcrumbStore, (s) => s.overlayPage.entries[0]?.label);

  const activeScope = settingsScopeFromPath(location.pathname);
  const surface = surfaceOfScope(activeScope);
  const sections = inSurface(useSettingsSections(), surface);
  const { ready } = usePermissions();

  const activeItem = activeSettingsItem(sections, location.pathname);
  // A scope's index on a phone: the list of sections is the page (`SettingsIndexRedirect` stays put).
  const showsList = useSectionListIsPage() && isSettingsIndex(location.pathname);
  const indexHref = SETTINGS_INDEX[activeScope];
  const activeSection =
    activeSettingsSection(sections, location.pathname) ??
    sections.find((section) => section.scope === activeScope);
  const contentKey = settingsContentKey(location.pathname, currentOrg?.id ?? null, spaceId);
  const label = (key: string) => t(key, { ns: "settings" });
  const { titleKey, icon: surfaceIcon } = SETTINGS_SURFACES[surface];
  const title = label(titleKey);
  const activeSectionLabel = activeSection ? label(activeSection.labelKey) : null;
  const activeSectionHref = activeSection?.items[0]?.to ?? activeItem?.to;

  useOverlayBreadcrumb(
    activeSectionLabel && activeItem && activeSectionHref
      ? [
          { label: title, href: indexHref },
          // A dialog of one section (Preferences) has no section to tell apart.
          ...(sections.length > 1 ? [{ label: activeSectionLabel, href: activeSectionHref }] : []),
          // A link once a page under the item (a webhook) extends the trail.
          {
            label: label(activeItem.labelKey),
            href: location.pathname === activeItem.to ? undefined : activeItem.to,
          },
        ]
      : [],
  );

  const workspaceSelector = (
    <ContextSelector
      value={spaceId ?? ""}
      label={label("unifiedSettings.workspaceSelector")}
      disabled={spaces.length === 0}
      // Listed is not enterable: a closed space shows, disabled.
      options={spaces.map((space) => ({
        id: space.id,
        name: spaceLabel(space, t),
        tile: spaceTile(space, viewer),
        disabled: !isSpaceEnterable(space),
      }))}
      onValueChange={(id) => requestScopeChange(() => switchSpace(id))}
    />
  );
  const selectors: Partial<Record<SettingsScope, ReactNode>> = {
    workspace: workspaceSelector,
  };
  // The groups and the rail's foot: beside the page from `md` up, the page itself on a phone.
  const sectionList = (asList: boolean) => (
    <>
      {/* One run of groups, no rule between them: a group's title marks its scope. */}
      <div className="flex-1 [&>section+section]:pt-0">
        {ready
          ? sections.map((section, index) => {
              // A scope spans several groups: its context selector heads the first one,
              // under the scope's own name even when that group is not drawn.
              const placement = scopeSelectorPlacement(sections, index);
              const selector = placement ? selectors[section.scope] : null;
              return (
                <Fragment key={section.labelKey}>
                  {placement === "heading" && selector && (
                    <RailGroup title={label(SCOPE_LABEL_KEYS[section.scope])}>{selector}</RailGroup>
                  )}
                  <ScopeNavigation
                    section={section}
                    activeItem={activeItem}
                    contextSelector={placement === "group" ? selector : null}
                    label={label}
                    asList={asList}
                  />
                </Fragment>
              );
            })
          : // Entries are gated per space, so none exists until the permissions
            // land: hold each group's place rather than insert rows later.
            inSurface(RAIL_PLACEHOLDER, surface).map((group, index, groups) => (
              <RailGroup key={group.labelKey} title={label(group.labelKey)}>
                {scopeSelectorPlacement(groups, index) && selectors[group.scope]}
                <div className="mt-1.5 flex flex-col gap-0.5" aria-hidden>
                  {Array.from({ length: group.rows }, (_, i) => (
                    <div
                      key={i}
                      className={cn("flex items-center gap-2 px-2", asList ? "h-11" : "h-8")}
                    >
                      <Skeleton className="size-4 shrink-0 rounded-sm" />
                      <Skeleton className="h-3.5 w-3/5" />
                    </div>
                  ))}
                </div>
              </RailGroup>
            ))}
      </div>
      <div className="flex flex-col items-start gap-2 px-4 py-3">
        {surface === "settings" && (
          <Link
            to={SETTINGS_INDEX.account}
            {...overlayIntent(SETTINGS_INDEX.account)}
            className={cn(
              "text-muted-foreground hover:text-foreground text-sm underline-offset-4 hover:underline",
              // A touch target in the phone's list, whose rows are 44 px too.
              asList && "flex min-h-11 items-center",
            )}
          >
            {label("unifiedSettings.openPreferences")}
          </Link>
        )}
        <AppVersion />
      </div>
    </>
  );
  const rail = (
    <div className="flex h-full flex-col">
      <RailHeader icon={surfaceIcon} title={title} />
      {sectionList(false)}
    </div>
  );

  return (
    <PanelLayout
      rail={rail}
      // The same band as the catalogue: invisible at rest, the section's name
      // once the page has scrolled past its own heading — and an opaque surface
      // under the close control, so the page does not scroll beneath it.
      contentHeader={(stuck) => {
        const name = activeItem && label(activeItem.labelKey);
        return (
          <div className="flex min-w-0 items-center gap-1">
            {/* A page's way back to the list of sections, which the rail is on a phone. */}
            {!showsList && (
              <Button
                variant="ghost"
                size="sm"
                // A 44 px touch target, like the close control.
                className="-ml-2 h-11 shrink-0 gap-0.5 pl-1.5 md:hidden"
                render={<Link to={indexHref} />}
                aria-label={t("unifiedSettings.backTo", { ns: "settings", title })}
              >
                <ChevronLeft />
                {title}
              </Button>
            )}
            {/* The list of sections is titled in the band itself, beside the close control, the
                way a phone's navigation bar is: no heading row of its own above the groups. */}
            {showsList ? (
              <h2 className="truncate text-base font-semibold">{title}</h2>
            ) : (
              name && (
                <span
                  className={cn(
                    "duration-fast truncate text-sm font-semibold transition-opacity",
                    stuck ? "opacity-100" : "opacity-0",
                    // Beside the way back the name would repeat the page's own title, and the band is narrow.
                    "max-md:hidden",
                  )}
                >
                  {name}
                </span>
              )
            )}
          </div>
        );
      }}
    >
      {showsList ? (
        // The rail's groups, inset the way the page's content is.
        <div className="-mx-3 -mt-3 flex flex-col">{sectionList(true)}</div>
      ) : (
        // Until the permissions land no entry is reachable, so none is active yet: hold the
        // title row's place rather than push the page down when it appears.
        !ready && <PanelTitleBlock />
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
      <div key={contentKey} data-settings-content-scope={activeScope}>
        <SettingsPageActionTargetProvider target={actionTarget} badgeTarget={badgeTarget}>
          <Outlet />
        </SettingsPageActionTargetProvider>
      </div>
    </PanelLayout>
  );
}

/**
 * A scope's index (`/org-settings`, `/workspace-settings`, `/preferences`)
 * lands on the first entry the rail lists for this caller in that scope, from
 * `md` up; on a phone it stays, and the layout draws the list of sections.
 */
export function SettingsIndexRedirect() {
  const sections = useSettingsSections();
  const { ready } = usePermissions();
  const { pathname, state } = useLocation();
  const listIsPage = useSectionListIsPage();
  // On a phone the index IS the list of sections, which the layout draws.
  if (listIsPage) return null;
  // Until the permissions load every entry reads as refused.
  if (!ready) return <SettingsSkeleton />;
  // The entry's state rides along: it holds the page beneath the overlay, which would otherwise be
  // restored by a later navigation that can land after the overlay was closed.
  return (
    <Navigate
      to={firstSettingsPath(sections, settingsScopeFromPath(pathname))}
      replace
      state={state}
    />
  );
}
