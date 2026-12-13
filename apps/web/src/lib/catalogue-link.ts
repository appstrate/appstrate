// SPDX-License-Identifier: Apache-2.0

/** The catalogue's addresses: `/o/:org/catalogue/:type`, the view in the query. */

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

/** A package's sheet belongs to its type's list (`typeOf` reads it from the library). */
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
  agent: "catalogue.sheet.type.agent",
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

export function catalogueHref(org: string, type: PackageType): string {
  return orgPath(org, `catalogue/${type}`);
}

export function catalogueKindAddress(
  org: string,
  type: PackageType,
  from: { search: string; hash: string },
): string {
  return `${catalogueHref(org, type)}${from.search}${from.hash}`;
}

/** Search and filters stay, except the state filter, which only the per-space table has. */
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
