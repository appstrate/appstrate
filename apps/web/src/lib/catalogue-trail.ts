// SPDX-License-Identifier: Apache-2.0

/**
 * The header trails of the catalogue's pages (Organization shell): « Catalogue › <kind> » on a
 * kind's list, « Catalogue › <kind> › <package> [› <version>] » on a package's sheet.
 */

import type { TFunction } from "i18next";
import type { PackageType } from "@appstrate/core/validation";
import { catalogueHref, isCatalogueKind } from "./catalogue-link";
import { CATALOGUE_KIND_TITLE_KEY } from "./settings-surface";
import type { BreadcrumbEntry } from "../stores/breadcrumb-store";

/** A kind's list: the catalogue, then the kind, which closes the trail. */
export function catalogueTrail(t: TFunction, type: string | undefined): BreadcrumbEntry[] {
  return [
    { label: t("nav.catalogue", { ns: "common" }) },
    ...(type && isCatalogueKind(type)
      ? [{ label: t(CATALOGUE_KIND_TITLE_KEY[type], { ns: "settings" }) }]
      : []),
  ];
}

/**
 * A sheet's ancestors: the catalogue, then its kind's list as a link. On a published version's
 * address the package itself, a link back to its sheet, before the version, which then closes the
 * trail (`DetailBar`'s `current`).
 */
export function sheetTrail({
  t,
  org,
  type,
  title,
  sheetHref,
  version,
}: {
  t: TFunction;
  org: string | null | undefined;
  type: PackageType | undefined;
  title?: string;
  sheetHref?: string;
  /** The version read, on a version's address. */
  version?: string | null;
}): BreadcrumbEntry[] {
  return [
    ...catalogueTrail(t, type).map((entry, i) =>
      i === 1 && org && type ? { ...entry, href: catalogueHref(org, type) } : entry,
    ),
    ...(version && title ? [{ label: title, href: sheetHref }] : []),
  ];
}
