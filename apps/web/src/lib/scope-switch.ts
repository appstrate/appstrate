// SPDX-License-Identifier: Apache-2.0

/**
 * Where switching the Work shell's space lands: the same page with the segment replaced, unless the
 * page refuses the scope, is a resource of one space, or a conversation the scope does not hold.
 */

import {
  chatConversationOf,
  chatRest,
  readAddress,
  studioPath,
  withSpaceSegment,
} from "./addresses";
import { SPACE_PARAM } from "./space-filter";
import { acceptsScope, switchFallbackOf } from "./route-access";
import { routeOf } from "./route-match";
import { ALL_SPACES, type SpaceSegment } from "@appstrate/core/dashboard-addresses";

/** In a space: one that touched it or none yet (the list endpoint's `?spaceId=` filter). */
export function conversationInScope(spaceIds: readonly string[], space: SpaceSegment): boolean {
  return space === ALL_SPACES || spaceIds.length === 0 || spaceIds.includes(space);
}

export type ChatScopeOutcome = "show" | "pending" | "notFound" | "toAll";

/**
 * `spaceIds` is `undefined` while unread, `null` when the server holds none. Out of scope, one the
 * page already showed here follows to « Tous les espaces », never turning not-found under the eyes.
 */
export function chatScopeOutcome({
  spaceIds,
  space,
  seenInScope,
}: {
  spaceIds: readonly string[] | null | undefined;
  space: SpaceSegment;
  seenInScope: boolean;
}): ChatScopeOutcome {
  if (spaceIds === null) return "show";
  if (spaceIds === undefined) return space === ALL_SPACES || seenInScope ? "show" : "pending";
  if (conversationInScope(spaceIds, space)) return "show";
  return seenInScope ? "toAll" : "notFound";
}

/** An open conversation whose spaces are unknown is not kept in another space. */
export function spaceSwitchTarget(
  from: { pathname: string; search: string; hash: string },
  next: SpaceSegment,
  conversationSpaces?: readonly string[],
): string {
  const address = readAddress(from.pathname);
  if (address.level !== "work") {
    return address.level === "organization"
      ? studioPath({ org: address.org, space: next })
      : from.pathname;
  }
  const scope = { org: address.org, space: next };
  const conversation = chatConversationOf(address);
  if (conversation !== null) {
    const kept = conversationSpaces !== undefined && conversationInScope(conversationSpaces, next);
    return studioPath(scope, chatRest(kept ? conversation : undefined));
  }
  const route = routeOf(from.pathname);
  if (!route || !acceptsScope(route, next)) return studioPath(scope);
  // Under `all` a resource keeps its address; into another space it may not exist.
  const fallback = switchFallbackOf(route);
  if (fallback && next !== ALL_SPACES && next !== address.space) return studioPath(scope, fallback);
  const query = new URLSearchParams(from.search);
  if (next !== ALL_SPACES) query.delete(SPACE_PARAM);
  const search = query.toString();
  return withSpaceSegment(address, next, `${search ? `?${search}` : ""}${from.hash}`);
}
