// SPDX-License-Identifier: Apache-2.0

/**
 * The catalogue, a page of the Organization frame. Its floor is the space's library read
 * (`ROUTE_ACCESS`); every control inside is graded by what the reader may do. Its kinds are the
 * frame's rail, not the page's.
 */
import { Navigate, useLocation, useParams } from "react-router-dom";
import { OrgCatalogueModal } from "../components/org-catalogue-modal";
import { UnavailableState } from "../components/route-gate";
import {
  catalogueKindAddress,
  catalogueViewOf,
  CATALOGUE_KINDS,
  isCatalogueKind,
} from "../lib/catalogue-link";
import { useOrgSlug } from "../hooks/use-scope";

/** `/o/<org>/catalogue` lands on the first kind, on Découvrir unless the query says otherwise; query and entry state ride along. */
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

  // A view or a kind the catalogue does not have is an address that does not exist.
  const view = catalogueViewOf(search);
  if (!org || !isCatalogueKind(type) || view === null) return <UnavailableState />;

  return <OrgCatalogueModal org={org} view={view} type={type} />;
}
