// SPDX-License-Identifier: Apache-2.0

/**
 * The space a page of « Tous les espaces » acts in: the reader's pick, else a default by page kind.
 * A list defaults to the reader's own personal space; a package's page to the package's home space,
 * else the personal one. A default that is not eligible is no default: the reader chooses.
 */

import { matchPath } from "react-router-dom";
import type { PackageType } from "@appstrate/core/validation";
import { isOwnPersonalSpace } from "./own-personal-space";
import type { RoutePath } from "./route-access";

const PACKAGE_PAGES = [
  ["agent", "/agents/:scope/:name"],
  ["skill", "/skills/:scope/:name"],
  ["integration", "/integrations/:scope/:name"],
] as const satisfies readonly (readonly [PackageType, RoutePath])[];

/** The package a page is of (its tabs and runs included): `undefined` for any other page. */
export function packageOfPage(
  pathname: string,
  route: RoutePath | undefined,
): { type: PackageType; id: string } | undefined {
  for (const [type, pattern] of PACKAGE_PAGES) {
    if (!route?.startsWith(pattern)) continue;
    const params = matchPath({ path: pattern, end: false }, pathname)?.params;
    if (params?.scope && params.name) return { type, id: `${params.scope}/${params.name}` };
  }
  return undefined;
}

/** The id of the space the page acts in, among its `eligible` spaces; `null` when none applies. */
export function pageSpaceId(
  eligible: readonly { id: string; personal: boolean; access: "member" | "none" }[],
  picked: string | null,
  homeSpaceId: string | null | undefined,
): string | null {
  const has = (id: string | null | undefined): id is string =>
    !!id && eligible.some((space) => space.id === id);
  if (has(picked)) return picked;
  if (has(homeSpaceId)) return homeSpaceId;
  return eligible.find(isOwnPersonalSpace)?.id ?? null;
}
