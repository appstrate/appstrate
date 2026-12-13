// SPDX-License-Identifier: Apache-2.0

import { ALL_SPACES, isSpaceId, readAddress, withSpaceSegment } from "./addresses";
import { acceptsScope } from "./route-access";
import { routeOf } from "./route-match";

/**
 * The space a row listed in several spaces (a package index) opens in: the current one when it is
 * among them, else the first.
 */
export function rowSpace(
  spaceIds: readonly string[] | undefined,
  currentSpaceId: string | null,
): string | undefined {
  if (currentSpaceId && spaceIds?.includes(currentSpaceId)) return currentSpaceId;
  return spaceIds?.[0];
}

/** Unchanged under `all` where the route accepts it: the page reads the space off the resource. */
export function linkedSpacePath(path: string, spaceId: string | undefined): string {
  if (!isSpaceId(spaceId)) return path;
  const end = path.search(/[?#]/);
  const pathname = end < 0 ? path : path.slice(0, end);
  const address = readAddress(pathname);
  if (address.level !== "work" || address.space === spaceId) return path;
  if (address.space === ALL_SPACES) {
    const route = routeOf(pathname);
    if (route && acceptsScope(route, ALL_SPACES)) return path;
  }
  return withSpaceSegment(address, spaceId, end < 0 ? "" : path.slice(end));
}

/**
 * The first enterable space after the refusing one, so refusals cannot loop; `null` when none is
 * left or the page's pick did not move the read space.
 */
export function nextReadSpace(
  spaceIds: readonly string[],
  currentSpaceId: string | null,
  enterable: (spaceId: string) => boolean,
  picked: string | null,
): string | null {
  if (!currentSpaceId) return null;
  const next = spaceIds.slice(spaceIds.indexOf(currentSpaceId) + 1).find(enterable);
  return next && next !== picked ? next : null;
}

/** The SSE stream carries the current space only: a list spanning spaces polls. */
export const ACROSS_SPACES_POLL_MS = 10_000;
