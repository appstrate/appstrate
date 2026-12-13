// SPDX-License-Identifier: Apache-2.0

/**
 * The catalogue, a page of the Organization shell. Its floor is the space's library read
 * (`ROUTE_ACCESS`); every control inside is graded by what the reader may do. Its kinds are the
 * shell's rail, not the page's; its trail is « Catalogue › <kind> ».
 */
import { useTranslation } from "react-i18next";
import { Navigate, useLocation, useParams } from "react-router-dom";
import { OrgCatalogue } from "../components/org-catalogue";
import { UnavailableState } from "../components/route-gate";
import {
  catalogueKindAddress,
  catalogueViewOf,
  CATALOGUE_KINDS,
  isCatalogueKind,
} from "../lib/catalogue-link";
import { catalogueTrail } from "../lib/catalogue-trail";
import { useOrgSlug } from "../hooks/use-scope";
import { useBreadcrumb } from "../stores/breadcrumb-store";

/**
 * `/o/<org>/catalogue` lands on the first kind from `md` up, on Découvrir unless the query says
 * otherwise; query and entry state ride along. On a phone the index stays: the shell draws the
 * kinds as its page (`OrganizationShell`), as a settings scope's index draws its sections.
 */
export function CatalogueIndexRedirect() {
  const org = useOrgSlug();
  const { search, hash, state } = useLocation();
  if (!org) return <UnavailableState />;
  return (
    <Navigate
      to={catalogueKindAddress(org, CATALOGUE_KINDS[0], { search, hash })}
      replace
      state={state}
    />
  );
}

export function CataloguePage() {
  const org = useOrgSlug();
  const { type = "" } = useParams();
  const { search } = useLocation();
  const { t } = useTranslation(["common", "settings"]);
  useBreadcrumb(catalogueTrail(t, type));

  // A view or a kind the catalogue does not have is an address that does not exist.
  const view = catalogueViewOf(search);
  if (!org || !isCatalogueKind(type) || view === null) return <UnavailableState />;

  return <OrgCatalogue org={org} view={view} type={type} />;
}
