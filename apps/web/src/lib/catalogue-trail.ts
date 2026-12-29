// SPDX-License-Identifier: Apache-2.0

import type { TFunction } from "i18next";
import type { PackageType } from "@appstrate/core/validation";
import { catalogueHref, isCatalogueKind } from "./catalogue-link";
import { CATALOGUE_KIND_TITLE_KEY } from "./settings-surface";
import type { BreadcrumbEntry } from "../stores/breadcrumb-store";

export function catalogueTrail(t: TFunction, type: string | undefined): BreadcrumbEntry[] {
  return [
    { label: t("nav.catalogue", { ns: "common" }) },
    ...(type && isCatalogueKind(type)
      ? [{ label: t(CATALOGUE_KIND_TITLE_KEY[type], { ns: "settings" }) }]
      : []),
  ];
}

/** A sheet's ancestors: the catalogue, then the list of its kind. */
export function sheetTrail({
  t,
  org,
  type,
}: {
  t: TFunction;
  org: string | null | undefined;
  type: PackageType | undefined;
}): BreadcrumbEntry[] {
  return catalogueTrail(t, type).map((entry, i) =>
    i === 1 && org && type ? { ...entry, href: catalogueHref(org, type) } : entry,
  );
}
