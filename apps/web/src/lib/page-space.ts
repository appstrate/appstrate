// SPDX-License-Identifier: Apache-2.0

import { matchPath } from "react-router-dom";
import type { PackageType } from "@appstrate/core/validation";
import { isOwnPersonalSpace } from "./own-personal-space";
import { isSpaceEnterable } from "./space-lists";
import type { RoutePath } from "./route-access";

const PACKAGE_PAGES = [
  ["agent", "/o/:org/s/:space/agents/:scope/:name"],
  ["skill", "/o/:org/s/:space/skills/:scope/:name"],
  ["integration", "/o/:org/s/:space/integrations/:scope/:name"],
] as const satisfies readonly (readonly [PackageType, RoutePath])[];

/**
 * The Studio package page a page is of (its tabs and runs included): `undefined` for any other
 * page. A package sheet names no type in its address: it provides its package itself (`SheetPackageProvider`).
 */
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

/**
 * The one choice of a page's space among its `eligible` spaces: the space `picked` on the page,
 * else `preferred`, else the reader's own personal space; `null` when none is eligible. The read
 * space (`packageReadSpaceId`: `preferred` is the package's home) and the space a page's actions
 * act in (`usePageSpace`: `preferred` is that read space) both make it.
 */
export function pageSpaceId(
  eligible: readonly { id: string; personal: boolean; access: "member" | "none" }[],
  picked: string | null,
  preferred: string | null | undefined,
): string | null {
  const has = (id: string | null | undefined): id is string =>
    !!id && eligible.some((space) => space.id === id);
  if (has(picked)) return picked;
  if (has(preferred)) return preferred;
  return eligible.find(isOwnPersonalSpace)?.id ?? null;
}

/**
 * The space a package's page reads it in under « Tous les espaces » and on its sheet (spec §5.3),
 * derived from the package alone: the space picked on the page, else its home, else the reader's
 * own personal space, else the first space holding it (`holdingIds`), among the spaces of the
 * reader's listing that hold it and that the reader enters (a listed `access: "none"` space 403s
 * every read). `null` when the reader reads it nowhere.
 */
export function packageReadSpaceId(
  holdingIds: readonly string[],
  listed: readonly { id: string; personal: boolean; access: "member" | "none" }[],
  picked: string | null,
  homeSpaceId: string | null | undefined,
): string | null {
  const holding = listed.filter(
    (space) => isSpaceEnterable(space) && holdingIds.includes(space.id),
  );
  return (
    pageSpaceId(holding, picked, homeSpaceId) ??
    holdingIds.find((id) => holding.some((s) => s.id === id)) ??
    null
  );
}

/** The facts of a library row (`GET /api/library`) {@link libraryReadSpaceId} reads. */
interface LibraryHolding {
  source: string;
  home_space_id: string | null;
  placements: readonly { space_id: string }[];
}

/**
 * {@link packageReadSpaceId} from the package's library row: the spaces it is PLACED in, switched
 * on or off (the organization's index lists only those where it is active, so a package switched
 * off everywhere would read nowhere). A system package has no home and is read in every space,
 * placed or not: every space the reader belongs to holds it (their personal space first, then the
 * first they read).
 */
export function libraryReadSpaceId(
  row: LibraryHolding,
  listed: readonly { id: string; personal: boolean; access: "member" | "none" }[],
  picked: string | null,
): string | null {
  const holding =
    row.source === "system"
      ? listed.filter((space) => space.access === "member").map((space) => space.id)
      : row.placements.map((placement) => placement.space_id);
  return packageReadSpaceId(holding, listed, picked, row.home_space_id);
}
