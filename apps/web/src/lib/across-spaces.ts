// SPDX-License-Identifier: Apache-2.0

/**
 * Lists spanning several spaces (« Tous les espaces »). Under `all`, a row opens its page under
 * `all` whenever the route accepts that scope (the route table decides, `acceptsScope`): the page
 * then derives the space it reads in from the resource itself. Only a route that accepts no `all`
 * opens in the row's space, the one scope that holds it. In a single-space address a row of another
 * space is retargeted to that space.
 */

import { ALL_SPACES, readAddress } from "./addresses";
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

/**
 * `path`, a Studio address, retargeted to the row's space `spaceId`: unchanged without one, and
 * unchanged under `all` where the route accepts `all`. Query and hash are kept.
 */
export function linkedSpacePath(path: string, spaceId: string | undefined): string {
  if (!spaceId) return path;
  const end = path.search(/[?#]/);
  const pathname = end < 0 ? path : path.slice(0, end);
  const address = readAddress(pathname);
  if (address.frame !== "studio" || address.space === spaceId) return path;
  if (address.space === ALL_SPACES) {
    const route = routeOf(pathname);
    if (route && acceptsScope(route, ALL_SPACES)) return path;
  }
  return `/o/${address.org}/s/${spaceId}/${address.rest}${end < 0 ? "" : path.slice(end)}`;
}

/**
 * Where the page reopens: `target` in the first enterable space of `spaceIds` after the one that
 * refused, so repeated refusals cannot loop; `null` when none is left.
 */
export function detailElsewhere(
  spaceIds: readonly string[],
  target: string,
  currentSpaceId: string | null,
  enterable: (spaceId: string) => boolean,
): string | null {
  if (!currentSpaceId) return null;
  const next = spaceIds.slice(spaceIds.indexOf(currentSpaceId) + 1).find(enterable);
  return next ? linkedSpacePath(target, next) : null;
}

/**
 * The SSE stream is scoped to the current space: a run, schedule, file or agent list spanning
 * spaces polls while mounted, or it would never see a new row (or an agent's run counts) of another
 * space. React Query pauses it in a hidden tab.
 */
export const ACROSS_SPACES_POLL_MS = 10_000;
