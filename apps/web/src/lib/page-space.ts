// SPDX-License-Identifier: Apache-2.0

import { matchPath } from "react-router-dom";
import type { PackageType } from "@appstrate/core/validation";
import { isOwnPersonalSpace } from "./own-personal-space";
import type { RoutePath } from "./route-access";

const PACKAGE_PAGES = [
  ["agent", "/o/:org/s/:space/agents/:scope/:name"],
  ["skill", "/o/:org/s/:space/skills/:scope/:name"],
  ["integration", "/o/:org/s/:space/integrations/:scope/:name"],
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

/**
 * The space a package's page reads it in under « Tous les espaces » (spec §5.3), derived from the
 * package alone: the space picked on the page, else its home, else the reader's own personal space,
 * else the first space holding it (`holdingIds`, the organization index's `space_ids`, home first),
 * among the spaces of the reader's listing that hold it. `null` when the reader reads it nowhere.
 */
export function packageReadSpaceId(
  holdingIds: readonly string[],
  listed: readonly { id: string; personal: boolean; access: "member" | "none" }[],
  picked: string | null,
  homeSpaceId: string | null | undefined,
): string | null {
  const holding = listed.filter((space) => holdingIds.includes(space.id));
  return (
    pageSpaceId(holding, picked, homeSpaceId) ??
    holdingIds.find((id) => holding.some((s) => s.id === id)) ??
    null
  );
}
