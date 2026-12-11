// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { useLocation } from "react-router-dom";
import type { PackageType } from "@appstrate/core/validation";
import { useCanReach } from "../../hooks/use-can-reach";
import { useOrgSlug } from "../../hooks/use-scope";
import { useCatalogueDeeds } from "../../hooks/use-catalogue-deeds";
import { libraryRow, useCatalogueLibrary } from "../../hooks/use-library";
import { modalOpeningState } from "../../hooks/use-url-modal";
import { catalogueHref, CATALOGUE_PACKAGE_PARAM } from "../../lib/catalogue-link";

/**
 * A package page's way over to the package's sheet in the catalogue: where it
 * is placed, and what the reader may do about it. Worded « Gérer dans le
 * catalogue » when the reader holds a deed there (access, activation, owner,
 * « Retirer »): the catalogue is where those are. Pinned to `version` when the
 * page reads a published version the reader chose, so the sheet opens on that
 * version instead of the current one (`catalogueVersionFor`).
 *
 * `null` for a reader the catalogue's own gate would refuse: an entry leading to
 * a page that answers "unavailable" is not worth drawing. The destination is
 * pushed as the sheet's own opening, so closing it goes back to this page.
 */
export function useCatalogueEntry(type: PackageType, packageId: string, version?: string) {
  const { t } = useTranslation("settings");
  const canReach = useCanReach();
  const org = useOrgSlug();
  const location = useLocation();
  const library = useCatalogueLibrary();
  const deedsOf = useCatalogueDeeds();
  if (!org || !canReach(catalogueHref(org, type))) return null;
  const row = libraryRow(library.data, packageId);
  const manages = !!row && Object.values(deedsOf(row)).some(Boolean);
  return {
    to: catalogueHref(org, type, { packageId, version }),
    state: modalOpeningState(location.state, CATALOGUE_PACKAGE_PARAM),
    label: manages
      ? t("catalogue.manageInCatalogue")
      : version
        ? t("catalogue.openInCatalogueVersion", { version })
        : t("catalogue.openInCatalogue"),
  };
}
