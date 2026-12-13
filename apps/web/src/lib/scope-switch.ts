// SPDX-License-Identifier: Apache-2.0

/**
 * Where switching the Work shell's space lands (spec §5.1, §7): the same page with the segment
 * replaced, unless the page does not accept the new scope (space settings under `all`: the
 * dashboard) or is a resource of one space switched to another space (its parent list), or a
 * conversation the new scope does not hold (that scope's chat). The list filter `?space=` narrows
 * `all` only, so it does not follow into a space.
 */

import {
  ALL_SPACES,
  chatConversationOf,
  chatRest,
  readAddress,
  studioPath,
  withSpaceSegment,
  type StudioSpace,
} from "./addresses";
import { SPACE_PARAM } from "./space-filter";
import { acceptsScope, switchFallbackOf } from "./route-access";
import { routeOf } from "./route-match";

/**
 * Whether a conversation that touched `spaceIds` belongs to `space`: every conversation under
 * « Tous les espaces »; in a space, one that touched it or touched none yet (the list endpoint's
 * `?spaceId=` filter, its origin being touched by definition).
 */
export function conversationInScope(spaceIds: readonly string[], space: StudioSpace): boolean {
  return space === ALL_SPACES || spaceIds.length === 0 || spaceIds.includes(space);
}

/** What the chat page does with its open conversation in the address's scope. */
export type ChatScopeOutcome = "show" | "pending" | "notFound" | "toAll";

/**
 * `spaceIds`: the spaces the open conversation touched; `undefined` while unread, `null` when the
 * server holds no such conversation (the thread says so itself). A conversation in scope shows.
 * Out of it, one the page already showed in this scope (it left during the session: a turn touched
 * other spaces only) follows to « Tous les espaces », so it never turns into not-found under the
 * reader's eyes; one first met outside it is not found. Unread, it waits, unless the scope holds
 * every conversation or the page started or showed it here.
 */
export function chatScopeOutcome({
  spaceIds,
  space,
  seenInScope,
}: {
  spaceIds: readonly string[] | null | undefined;
  space: StudioSpace;
  seenInScope: boolean;
}): ChatScopeOutcome {
  if (spaceIds === null) return "show";
  if (spaceIds === undefined) return space === ALL_SPACES || seenInScope ? "show" : "pending";
  if (conversationInScope(spaceIds, space)) return "show";
  return seenInScope ? "toAll" : "notFound";
}

/**
 * `conversationSpaces`: the spaces the open conversation touched, when the page opens one and they
 * are known; unknown, it is not kept in another space.
 */
export function spaceSwitchTarget(
  from: { pathname: string; search: string; hash: string },
  next: StudioSpace,
  conversationSpaces?: readonly string[],
): string {
  const address = readAddress(from.pathname);
  if (address.level !== "work") {
    // Outside the Work shell (the Organization shell): its landing in the new scope.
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
  // Under `all` the resource keeps its address (the API finds its space); into another space it
  // may not exist.
  const fallback = switchFallbackOf(route);
  if (fallback && next !== ALL_SPACES && next !== address.space) return studioPath(scope, fallback);
  const query = new URLSearchParams(from.search);
  if (next !== ALL_SPACES) query.delete(SPACE_PARAM);
  const search = query.toString();
  return withSpaceSegment(address, next, `${search ? `?${search}` : ""}${from.hash}`);
}
