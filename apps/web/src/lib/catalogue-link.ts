// SPDX-License-Identifier: Apache-2.0

/**
 * The catalogue's addresses: `/o/:org/catalogue/:type`, the kind, and the view in the
 * query. Links open on Découvrir; a package opens on its sheet (`sheetRest`), not here.
 */

import type { PackageType } from "@appstrate/core/validation";
import { orgPath } from "./addresses";
import { searchOf } from "./url-search";

/** The route's `:type` segment, in the rail's order.  */
export const CATALOGUE_KINDS = [
  "agent",
  "skill",
  "integration",
] as const satisfies readonly PackageType[];

export function isCatalogueKind(value: string): value is PackageType {
  return (CATALOGUE_KINDS as readonly string[]).includes(value);
}

/**
 * The catalogue kind an Organization address belongs to (`rest`, what follows `/o/<org>/`): a
 * kind's list, or a package's sheet, which belongs to its type's list (`typeOf` reads the type from
 * the library, the sheet's address naming none). `undefined` elsewhere.
 */
export function catalogueKindAt(
  rest: string,
  typeOf: (packageId: string) => PackageType | undefined,
): PackageType | undefined {
  const [head, ...tail] = rest.split("/");
  if (head === "catalogue") return tail[0] && isCatalogueKind(tail[0]) ? tail[0] : undefined;
  if (head === "packages" && tail.length >= 2) return typeOf(`${tail[0]}/${tail[1]}`);
  return undefined;
}

/** Spelled out so the locale test sees every key. */
export const CATALOGUE_TYPE_LABEL_KEY: Record<PackageType, string> = {
  agent: "integration.admin.pinManagement.colAgent",
  skill: "catalogue.sheet.type.skill",
  integration: "connections.kindIntegration",
};

/**
 * One set seen two ways: Découvrir's cards, or the table of where each package is
 * placed (`?view=spaces`). Découvrir is the param's absence, so each view has one address.
 */
export type CatalogueView = "discover" | "spaces";
const CATALOGUE_VIEW_PARAM = "view";

/** The view an address asks for, or `null` for one the catalogue does not have. */
export function catalogueViewOf(search: string): CatalogueView | null {
  const values = new URLSearchParams(search).getAll(CATALOGUE_VIEW_PARAM);
  if (values.length === 0) return "discover";
  return values.length === 1 && values[0] === "spaces" ? "spaces" : null;
}

/** A kind's list, on Découvrir. */
export function catalogueHref(org: string, type: PackageType): string {
  return orgPath(org, `catalogue/${type}`);
}

/** A kind's address, keeping the current query (the view, the filters) and hash. */
export function catalogueKindAddress(
  org: string,
  type: PackageType,
  from: { search: string; hash: string },
): string {
  return `${catalogueHref(org, type)}${from.search}${from.hash}`;
}

/**
 * The list of a kind in a view, as the rail and the view switch link to it: search
 * and filters stay, except the state filter, which only the per-space table has,
 * when the view changes.
 */
export function catalogueListAddress(
  org: string,
  type: PackageType,
  view: CatalogueView,
  search: string,
): string {
  const query = new URLSearchParams(search);
  if (view !== catalogueViewOf(search)) query.delete("state");
  if (view === "discover") query.delete(CATALOGUE_VIEW_PARAM);
  else query.set(CATALOGUE_VIEW_PARAM, view);
  return `${catalogueHref(org, type)}${searchOf(query)}`;
}
