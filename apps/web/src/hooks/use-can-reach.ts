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
import {
  ALL_SPACES,
  isSpaceId,
  packageRest,
  readAddress,
  studioPath,
  type StudioRest,
} from "../lib/addresses";
import { lastOpenedOrg } from "../lib/onboarding-entry";
import { lastScopeOf, scopeMemoryStore } from "../stores/scope-memory-store";
import { homeOf, type Home } from "../lib/home-route";
import {
  grantedInSomeActingSpace,
  opensInScope,
  rememberedStudioScope,
  spacesWhere,
  spanningRouteVerdict,
} from "../lib/space-lists";

/** The working space's permissions, except a route spanning spaces (`spanningRouteVerdict`). */
export function useRouteVerdict() {
  const { can, showsStudio, inPersonalSpace } = usePermissions();
  const { features } = useAppConfig();
  const spanning = useSpansSpaces();
  const { data: spaces } = useSpaces();
  return useCallback(
    /** `across`: judged as « Tous les espaces » whatever the page's scope. */
    (path: RoutePath, across = spanning) => {
      const own = routeVerdict(path, can, showsStudio, features, inPersonalSpace);
      return (own !== "absent" && spanningRouteVerdict(path, spaces, across)) || own;
    },
    [spanning, spaces, can, showsStudio, features, inPersonalSpace],
  );
}

/** A Studio address naming another space than the working one is judged in that space. */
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
      if (address.level === "work" && address.space === ALL_SPACES) {
        return verdict(route, true) === "granted";
      }
      if (address.level !== "work") return verdict(route) === "granted";
      if (address.space === workingSpaceId) return verdict(route, false) === "granted";
      const space = spaces?.find((s) => s.id === address.space);
      if (!space) return false;
      const gate = (permission: string) => grants(address.space, permission);
      return routeVerdict(route, gate, space.shows_studio, features, space.personal) === "granted";
    },
    [verdict, grants, workingSpaceId, features, spaces],
  );
}

export function useCanReachInSpace(): (target: string, spaceId: string | undefined) => boolean {
  const canReach = useCanReach();
  const spaceLink = useSpaceLink();
  return useCallback(
    (target, spaceId) => canReach(spaceLink(target, spaceId)),
    [canReach, spaceLink],
  );
}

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
 * An agent's page in the space a row speaks of, « Tous les espaces » included, where the same agent
 * may have a row per space, or in the page's own scope; none where the reader cannot open it there.
 */
export function useAgentLinkInSpace(): (packageId: string, spaceId?: string) => string | undefined {
  const studio = useStudioPath();
  const canReach = useCanReach();
  return useCallback(
    (packageId, spaceId) => {
      if (spaceId !== undefined && !isSpaceId(spaceId)) return undefined;
      const link = studio(packageRest("agent", packageId), spaceId);
      return canReach(link) ? link : undefined;
    },
    [studio, canReach],
  );
}

/** In the page's space, or in some space under « Tous les espaces » and outside the Work shell. */
export function useStudioReach(): boolean {
  const { showsStudio } = usePermissions();
  const spanning = useSpansSpaces();
  const address = useAddress();
  const across = spanning || address.level === "organization";
  const { data: spaces } = useSpaces();
  return (
    showsStudio || (across && spacesWhere(spaces, (_can, space) => space.shows_studio).length > 0)
  );
}

/** The chat where it opens (with the Studio, only where it may write), else the dashboard. */
export function useHome(): { kind: Home; to: string | null } {
  const { ready } = usePermissions();
  const { data: spaces, isPending } = useSpaces();
  const studio = useStudioReach();
  const space = useStudioScope()?.space;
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

/** For the Account shell: the organization opened last, in its last scope; `null` until known. */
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
  const space = rememberedStudioScope(last, spaces, false);
  const target = studioPath({ org: org.slug, space }, rest);
  const route = routeOf(target);
  return route && opensInScope(route, spaces, space === ALL_SPACES ? null : space) ? target : null;
}
