// SPDX-License-Identifier: Apache-2.0

/**
 * The Organization frame: a full page of its own around the organization's catalogue, its
 * settings and « Moi ici » (what concerns the reader in this organization). Its rail leads back
 * (« Retour ») to the last Work address the reader left here.
 */
import { useStore } from "zustand";
import { useLocation } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { RailGroup } from "../components/settings/rail-shell";
import { RailLink } from "../components/settings/rail-link";
import { SettingsFrame, PlaceholderRows, type RailGroupsContext } from "../pages/settings/layout";
import { useCanReach } from "../hooks/use-can-reach";
import { useCatalogueLibrary } from "../hooks/use-library";
import { useOrg } from "../hooks/use-org";
import { useCurrentOrgId, useOrgSlug } from "../hooks/use-scope";
import { catalogueListAddress, catalogueViewOf, CATALOGUE_KINDS } from "../lib/catalogue-link";
import { orgHomePath, readAddress } from "../lib/addresses";
import { isUnder, type SettingsScope } from "../lib/route-access";
import { PACKAGE_TYPE_ICON } from "../lib/package-type-icon";
import { CATALOGUE_KIND_TITLE_KEY } from "../lib/settings-surface";
import { organizationTitleKey } from "../lib/frame-title";
import { scopeMemoryStore } from "../stores/scope-memory-store";

/** What follows `/o/<org>/` in an address; empty where the address names no frame. */
function restOf(pathname: string): string {
  const address = readAddress(pathname);
  return "rest" in address ? address.rest : "";
}

const SCOPES = ["organization", "me"] as const satisfies readonly SettingsScope[];

/** The catalogue's kinds, the rail's first group: each kind is an address, the view and filters follow the reader along it. */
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
  const activeKind = onCatalogue ? rest.split("/")[1] : undefined;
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

/** The page of the organization's catalogue, settings and « Moi ici »: the routed page is `SettingsFrame`'s `<Outlet />`. */
export function OrganizationFrame() {
  const { t } = useTranslation("common");
  const { currentOrg } = useOrg();
  const slug = useOrgSlug();
  const orgId = useCurrentOrgId();
  const { pathname } = useLocation();
  const returnTo = useStore(
    scopeMemoryStore,
    (s) => (orgId ? s.workReturn[orgId] : undefined) ?? (slug ? orgHomePath(slug) : "/"),
  );
  const rest = restOf(pathname);
  // The catalogue's table and cards and a package's sheet take the page's width; a settings page reads as a column.
  const wide = isUnder(rest, "catalogue") || isUnder(rest, "packages");
  return (
    <SettingsFrame
      scopes={SCOPES}
      title={currentOrg?.name ?? ""}
      listTitle={t("nav.settings")}
      returnTo={returnTo}
      leading={CatalogueGroup}
      wide={wide}
      titleKeyOf={(activeLabelKey) => organizationTitleKey(rest, activeLabelKey)}
    />
  );
}

export { OrganizationFrameSkeleton } from "../components/loading-skeletons";
