// SPDX-License-Identifier: Apache-2.0

/**
 * Where switching the Studio's space lands (spec §5.1, §7): the same page with the segment
 * replaced, unless the page does not accept the new scope (space settings under `all`: the
 * dashboard) or is a resource of one space switched to another space (its parent list). The list
 * filter `?space=` narrows `all` only, so it does not follow into a space.
 */

import { ALL_SPACES, readAddress, studioPath, type StudioSpace } from "./addresses";
import { SPACE_PARAM } from "./space-filter";
import { acceptsScope, switchFallbackOf } from "./route-access";
import { routeOf } from "./route-match";

export function spaceSwitchTarget(
  from: { pathname: string; search: string; hash: string },
  next: StudioSpace,
): string {
  const address = readAddress(from.pathname);
  if (address.frame !== "studio") {
    // Outside the Studio (the chat): its landing in the new scope.
    return address.frame === "chat" || address.frame === "organization"
      ? studioPath({ org: address.org, space: next })
      : from.pathname;
  }
  const scope = { org: address.org, space: next };
  const route = routeOf(from.pathname);
  if (!route || !acceptsScope(route, next)) return studioPath(scope);
  // Under `all` the resource keeps its address (the API finds its space); into another space it
  // may not exist.
  const fallback = switchFallbackOf(route);
  if (fallback && next !== ALL_SPACES && next !== address.space) return studioPath(scope, fallback);
  const query = new URLSearchParams(from.search);
  if (next !== ALL_SPACES) query.delete(SPACE_PARAM);
  const search = query.toString();
  return `/o/${address.org}/s/${next}/${address.rest}${search ? `?${search}` : ""}${from.hash}`;
}
