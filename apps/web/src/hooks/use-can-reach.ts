// SPDX-License-Identifier: Apache-2.0

import { useCallback } from "react";
import { useStore } from "zustand";
import { usePermissions, useRowSpaceGrants } from "./use-permissions";
import { useAppConfig } from "./use-app-config";
import { useSpansSpaces } from "./use-spans-spaces";
import { useSpaces, useSpacesByOrg } from "./use-spaces";
import { useOrg } from "./use-org";
import { useViewer } from "./use-viewer";
import { useSpaceLink } from "./use-current-space";
import {
  useAddress,
  useChatPath,
  useStudioPath,
  useStudioScope,
  useCurrentSpaceId,
} from "./use-scope";
import { routeVerdict, type RoutePath } from "../lib/route-access";
import { routeOf } from "../lib/route-match";
import { ALL_SPACES, isSpaceId, readAddress, studioPath, type StudioRest } from "../lib/addresses";
import { lastOpenedOrg } from "../lib/onboarding-entry";
import { lastScopeOf, scopeMemoryStore } from "../stores/scope-memory-store";
import { homeOf, type Home } from "../lib/home-route";
import {
  grantedInSomeActingSpace,
  isSpaceEnterable,
  opensInScope,
  spacesWhere,
  spanningRouteVerdict,
} from "../lib/space-lists";

/**
 * The verdict on a declared route, read by `RouteGate` and every link: the working space's
 * permissions, except a route spanning spaces: the chat in every mode, a list and its rows in « Tous les espaces »,
 * which open where some space admits them. A route the module does not load stays absent.
 */
export function useRouteVerdict() {
  const { can, showsStudio, inPersonalSpace } = usePermissions();
  const { features } = useAppConfig();
  const spanning = useSpansSpaces();
  const { data: spaces } = useSpaces();
  return useCallback(
    /** `across`: judged as « Tous les espaces » whatever the page's scope (a link to `/s/all`). */
    (path: RoutePath, across = spanning) => {
      const own = routeVerdict(path, can, showsStudio, features, inPersonalSpace);
      return (own !== "absent" && spanningRouteVerdict(path, spaces, across)) || own;
    },
    [spanning, spaces, can, showsStudio, features, inPersonalSpace],
  );
}

/**
 * Whether a link to `target` — a declared route or a concrete address — lands on a page
 * `RouteGate` opens. A Studio address naming a space other than the working one is judged in that
 * space (its grants, its Studio display), as the page opens there; `all` and every other address
 * are the working verdict's. An address outside every declaration is not gated here.
 */
export function useCanReach(): (target: string) => boolean {
  const verdict = useRouteVerdict();
  const grants = useRowSpaceGrants();
  const workingSpaceId = useCurrentSpaceId();
  const { features } = useAppConfig();
  const { data: spaces } = useSpaces();
  return useCallback(
    (target: string) => {
      const route = routeOf(target);
      if (!route) return true;
      const address = readAddress(target.split(/[?#]/, 1)[0]!);
      if (address.frame === "studio" && address.space === ALL_SPACES) {
        return verdict(route, true) === "granted";
      }
      if (address.frame !== "studio") return verdict(route) === "granted";
      if (address.space === workingSpaceId) return verdict(route, false) === "granted";
      const space = spaces?.find((s) => s.id === address.space);
      if (!space) return false;
      const gate = (permission: string) => grants(address.space, permission);
      return routeVerdict(route, gate, space.shows_studio, features, space.personal) === "granted";
    },
    [verdict, grants, workingSpaceId, features, spaces],
  );
}

/**
 * {@link useCanReach} judged where a row's link opens (`linkedSpacePath`): in the row's space from a
 * single-space address, under « Tous les espaces » when the route accepts it. A row of no space is
 * judged as is.
 */
export function useCanReachInSpace(): (target: string, spaceId: string | undefined) => boolean {
  const canReach = useCanReach();
  const spaceLink = useSpaceLink();
  return useCallback(
    (target, spaceId) => canReach(spaceLink(target, spaceId)),
    [canReach, spaceLink],
  );
}

/**
 * The link to `address` (a Studio address) in a row's space, or `undefined` where the page does not
 * open for the reader: judged in the row's space, or in « Tous les espaces » where some space
 * admits it (a resource page stays under `all`).
 */
export function useReachableSpaceLink(): (
  address: string,
  spaceId: string | undefined,
) => string | undefined {
  const spaceLink = useSpaceLink();
  const canReach = useCanReach();
  return useCallback(
    (address, spaceId) => {
      const link = spaceLink(address, spaceId);
      return canReach(link) ? link : undefined;
    },
    [spaceLink, canReach],
  );
}

/**
 * Whether the reader reaches the Studio: in the space the page acts in, or, in « Tous les espaces »
 * and from the Organization frame (no space), in some space.
 */
export function useStudioReach(): boolean {
  const { showsStudio } = usePermissions();
  const spanning = useSpansSpaces();
  const address = useAddress();
  const across = spanning || address.frame === "organization";
  const { data: spaces } = useSpaces();
  return (
    showsStudio || (across && spacesWhere(spaces, (_can, space) => space.shows_studio).length > 0)
  );
}

/** Whether the reach verdicts are answers yet: until the permission set loads every one reads as refused. */
export function useReachReady(): boolean {
  return usePermissions().ready;
}

/**
 * Where an organization's home (`/o/<org>`) sends the reader (`homeOf`): the chat where it opens,
 * for a role with the Studio only where it may also write there (a read-only chat only rereads
 * past sessions), judged across the acting spaces once their listing answers; else the Studio's
 * dashboard; else a refusal, or `pending` while the grants are unknown. Both open in the reader's
 * last scope (`useStudioScope`), « Tous les espaces » when none or when its space can no longer be
 * entered. `to` is the address of `chat` and `studio`.
 */
export function useHome(): { kind: Home; to: string | null } {
  const { ready } = usePermissions();
  const { data: spaces, isPending } = useSpaces();
  const studio = useStudioReach();
  const last = useStudioScope()?.space;
  const stale =
    isSpaceId(last) && !!spaces && !spaces.some((s) => s.id === last && isSpaceEnterable(s));
  const space = stale ? ALL_SPACES : last;
  const toChat = useChatPath()(undefined, space);
  const toStudio = useStudioPath()(undefined, space);
  const reachable = useCanReach()(toChat);
  // The listing also decides the Studio in « Tous les espaces »: wait for it.
  const chat =
    reachable && isPending
      ? undefined
      : reachable && (!studio || grantedInSomeActingSpace(spaces, "chat:write"));
  const kind = homeOf({ ready, studio, chat });
  return { kind, to: kind === "chat" ? toChat : kind === "studio" ? toStudio : null };
}

/**
 * A Studio page for a page whose address names no organization (the Account frame), by the home's
 * rule (`RootRedirect`, `useHome`): the organization the reader opened last, else their first, in
 * its last scope, « Tous les espaces » when none or when that space can no longer be entered.
 * `null` until that organization's space listing answers, and where the page does not open for
 * the reader there (`opensInScope`).
 */
export function useLastOrgStudioPath(rest: StudioRest): string | null {
  const { orgs } = useOrg();
  const viewer = useViewer();
  const lastOrgId = useStore(scopeMemoryStore, (s) => s.lastOrgId);
  const org = lastOpenedOrg(orgs, lastOrgId);
  const last = useStore(scopeMemoryStore, (s) =>
    viewer && org ? lastScopeOf(s, viewer.id, org.id) : null,
  );
  const spaces = useSpacesByOrg(org ? [org.id] : []).get(org?.id ?? "");
  if (!org || !spaces) return null;
  const space =
    isSpaceId(last) && spaces.some((s) => s.id === last && isSpaceEnterable(s)) ? last : ALL_SPACES;
  const target = studioPath({ org: org.slug, space }, rest);
  const route = routeOf(target);
  return route && opensInScope(route, spaces, space === ALL_SPACES ? null : space) ? target : null;
}
