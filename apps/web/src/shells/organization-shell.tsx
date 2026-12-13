// SPDX-License-Identifier: Apache-2.0

/**
 * The Organization shell, layout of the Organization table (`routes/organization.tsx`, every
 * `/o/:org/…` address outside a space): the organization's catalogue and a package's sheet, its
 * settings and « Moi ici » (what concerns the reader in this organization), its onboarding's
 * steps, and an address of the organization that does not exist. Its rail is about the
 * organization: « Retour » to the last Work address the reader left here, its tile and name, then
 * the groups the address picks — the catalogue's kinds, the onboarding's steps, or the settings
 * then « Moi ici ». Its header is the shared `ShellHeader`.
 *
 * Below `md` the rail is a page, one rule for the settings and the catalogue: the index
 * (`/o/<org>/settings`, `/o/<org>/me`, `/o/<org>/catalogue`) shows the rail's groups as its page,
 * and a page under it leads back to that list from the header's way back.
 */
import { useStore } from "zustand";
import { useLocation } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { RailLayout } from "../components/rail-layout";
import { RailGroup, SETTINGS_PAGE_WIDTH } from "../components/settings/rail-shell";
import { RailLink } from "../components/settings/rail-link";
import { OnboardingRailGroup } from "../components/onboarding-layout";
import { PlaceholderRows } from "../components/loading-skeletons";
import { OrgPagesOutlet } from "../components/route-gate";
import { useCanReach } from "../hooks/use-can-reach";
import { useCatalogueLibrary } from "../hooks/use-library";
import { useOrg } from "../hooks/use-org";
import { useCurrentOrgId, useOrgSlug } from "../hooks/use-scope";
import {
  catalogueKindAt,
  catalogueListAddress,
  catalogueViewOf,
  CATALOGUE_KINDS,
} from "../lib/catalogue-link";
import { orgHomePath, orgPath, readAddress } from "../lib/addresses";
import { orgTile } from "../lib/identity-tile-props";
import {
  isSectionListIndex,
  isUnder,
  organizationLayoutOf,
  settingsScopeFromPath,
  type SettingsScope,
} from "../lib/route-access";
import { PACKAGE_TYPE_ICON } from "../lib/package-type-icon";
import { CATALOGUE_KIND_TITLE_KEY } from "../lib/settings-surface";
import {
  RailGroups,
  SectionListPage,
  SettingsPane,
  type RailGroupsContext,
} from "../pages/settings/layout";
import {
  useRailReady,
  useSectionListIsPage,
  useSettingsAddress,
} from "../pages/settings/use-settings-shell";
import { activeSettingsItem } from "../pages/settings/navigation";
import { useSettingsSections } from "../pages/settings/use-settings-sections";
import { scopeMemoryStore } from "../stores/scope-memory-store";

/** What follows `/o/<org>/` in an address; empty where the address names no organization page. */
function restOf(pathname: string): string {
  const address = readAddress(pathname);
  return "rest" in address ? address.rest : "";
}

const SCOPES = ["organization", "me"] as const satisfies readonly SettingsScope[];
const NO_SCOPES: readonly SettingsScope[] = [];

/** The catalogue's kinds, the rail's group on the catalogue: each kind is an address, the view and filters follow the reader along it. */
function CatalogueGroup({ ready, asList }: RailGroupsContext) {
  const { t } = useTranslation(["common", "settings"]);
  const org = useOrgSlug();
  const { pathname, search } = useLocation();
  const canReach = useCanReach();
  const reachable = ready && canReach("/o/:org/catalogue");
  // The counts are the catalogue page's own read.
  const { data: library } = useCatalogueLibrary({ enabled: reachable });
  if (!org) return null;
  const title = t("nav.catalogue", { ns: "common" });
  if (!ready) {
    return (
      <RailGroup title={title}>
        <PlaceholderRows rows={CATALOGUE_KINDS.length} asList={asList} />
      </RailGroup>
    );
  }
  if (!reachable) return null;
  const rest = restOf(pathname);
  const onCatalogue = isUnder(rest, "catalogue");
  const view = (onCatalogue && catalogueViewOf(search)) || "discover";
  // A sheet marks its package's kind: the sheet is a row of that list, opened.
  const activeKind = catalogueKindAt(rest, (id) =>
    CATALOGUE_KINDS.find((kind) => library?.packages[kind]?.some((row) => row.id === id)),
  );
  return (
    <RailGroup title={title}>
      <nav className="mt-1.5 flex flex-col gap-0.5" aria-label={title}>
        {CATALOGUE_KINDS.map((kind) => (
          <RailLink
            key={kind}
            item={{
              to: catalogueListAddress(org, kind, view, onCatalogue ? search : ""),
              icon: PACKAGE_TYPE_ICON[kind],
            }}
            label={t(CATALOGUE_KIND_TITLE_KEY[kind], { ns: "settings" })}
            count={library?.packages[kind]?.length}
            active={activeKind === kind}
            asList={asList}
          />
        ))}
      </nav>
    </RailGroup>
  );
}

/** The onboarding's steps, the rail's group on a step. */
function OnboardingGroup({ asList }: RailGroupsContext) {
  return <OnboardingRailGroup asList={asList} />;
}

export function OrganizationShell() {
  const { t } = useTranslation(["common", "settings"]);
  const { currentOrg } = useOrg();
  const slug = useOrgSlug();
  const orgId = useCurrentOrgId();
  const { pathname, search } = useLocation();
  const returnTo = useStore(
    scopeMemoryStore,
    (s) => (orgId ? s.workReturn[orgId] : undefined) ?? (slug ? orgHomePath(slug) : "/"),
  );
  const rest = restOf(pathname);
  const layout = organizationLayoutOf(rest);
  const scopes = layout === "settings" ? SCOPES : NO_SCOPES;
  const sections = useSettingsSections(scopes);
  const ready = useRailReady(scopes);
  const activeItem = activeSettingsItem(sections, pathname);
  const address = useSettingsAddress();
  const canReach = useCanReach();
  // An index on a phone: the rail's groups are the page (`SettingsIndexRedirect` stays put; the
  // catalogue's index is not followed to its first kind). A catalogue the reader is refused draws
  // its gate's refusal instead, as from `md` up.
  const showsList =
    useSectionListIsPage() &&
    isSectionListIndex(pathname) &&
    (layout !== "catalogue" || !ready || canReach("/o/:org/catalogue"));
  const scope = layout === "settings" ? settingsScopeFromPath(pathname) : null;
  const listTitle = layout === "catalogue" ? t("nav.catalogue") : t("nav.settings");
  // Below `md`: a settings page leads back to its scope's list of sections, a kind's list to the
  // catalogue's list (the view and the filters riding along, as the list's links carry them);
  // anything else (a list itself, a sheet, a step) out of the shell, to Work.
  const listIndex = scope
    ? address.index(scope)
    : slug && rest.startsWith("catalogue/")
      ? `${orgPath(slug, "catalogue")}${search}`
      : null;
  const groups = (asList: boolean) => (
    <RailGroups
      scopes={scopes}
      sections={sections}
      activeItem={activeItem}
      ready={ready}
      asList={asList}
      leading={
        layout === "catalogue"
          ? CatalogueGroup
          : layout === "onboarding"
            ? OnboardingGroup
            : undefined
      }
    />
  );

  return (
    <RailLayout
      identity={{
        tile: currentOrg
          ? orgTile(currentOrg)
          : { icon: null, color: null, seed: orgId ?? "", label: "" },
        name: currentOrg?.name ?? "",
      }}
      returnTo={returnTo}
      rail={groups(false)}
      back={
        listIndex && !showsList
          ? {
              to: listIndex,
              label: t("settings:unifiedSettings.backTo", { title: listTitle }),
            }
          : { to: returnTo, label: t("btn.back") }
      }
    >
      {showsList ? (
        <SectionListPage title={listTitle}>{groups(true)}</SectionListPage>
      ) : layout === "settings" ? (
        <SettingsPane scopes={scopes} sections={sections} ready={ready} />
      ) : layout === "onboarding" ? (
        // A step is a form: a readable column.
        <div className={SETTINGS_PAGE_WIDTH}>
          <OrgPagesOutlet />
        </div>
      ) : (
        // The catalogue's table and cards and a package's sheet take the column's width.
        <OrgPagesOutlet />
      )}
    </RailLayout>
  );
}
