// SPDX-License-Identifier: Apache-2.0

import { useCallback, useEffect } from "react";
import { useStore } from "zustand";
import { useQueryClient } from "@tanstack/react-query";
import { useLocation, useNavigate } from "react-router-dom";
import { linkedSpacePath, rowSpace } from "../lib/across-spaces";
import {
  ALL_SPACES,
  chatConversationOf,
  isSheetAddress,
  isSpaceId,
  studioPath,
  type StudioSpace,
} from "../lib/addresses";
import { spaceSwitchTarget } from "../lib/scope-switch";
import { conversationSpacesOf } from "../modules/chat/conversation-spaces";
import { authStore } from "../stores/auth-store";
import {
  lastScopeOf,
  lastSpaceOf,
  rememberStudioScope,
  scopeMemoryStore,
  setActingSpace,
} from "../stores/scope-memory-store";
import { useAddress, useCurrentOrgId, useCurrentSpaceId } from "./use-scope";
import { useOwnPersonalSpaceId } from "./use-spaces";

export { useCurrentSpaceId } from "./use-scope";

/** Whether the space the page acts in is the caller's own personal space. */
/**
 * The last single space the reader worked in, in this organization (spec §5.3): what a button that
 * must pick a space offers first. Never what a page shows.
 */
export function useLastSpaceId(): string | null {
  const orgId = useCurrentOrgId();
  const userId = useStore(authStore, (s) => s.user?.id);
  return useStore(scopeMemoryStore, (s) =>
    userId && orgId ? lastSpaceOf(s, userId, orgId) : null,
  );
}

/** The last Studio scope the reader worked in, in this organization: a space, `all`, or `null`. */
export function useLastScope(): StudioSpace | null {
  const orgId = useCurrentOrgId();
  const userId = useStore(authStore, (s) => s.user?.id);
  return useStore(scopeMemoryStore, (s) =>
    userId && orgId ? lastScopeOf(s, userId, orgId) : null,
  );
}

/**
 * The space a dialog that picks one offers first: the one its trigger is about, else the one the
 * address names, else the last one worked in (the Organization frame names none).
 */
export function useSpaceOfferedFirst(about?: string | null): string | null {
  const current = useCurrentSpaceId();
  const last = useLastSpaceId();
  return about ?? current ?? last;
}

export function useInOwnPersonalSpace(): boolean {
  const working = useCurrentSpaceId();
  const { spaceId } = useOwnPersonalSpaceId();
  return working !== null && working === spaceId;
}

/**
 * Where a row opens: `path` (a Studio address) kept under « Tous les espaces » when its route
 * accepts that scope, else retargeted to the row's space (`linkedSpacePath`); in a single-space
 * address a row of another space opens in its own. A row listed in several spaces passes them all
 * and, in a single-space address, opens in {@link rowSpace}.
 */
export function useSpaceLink(): (
  path: string,
  space: string | readonly string[] | undefined,
) => string {
  const currentSpaceId = useCurrentSpaceId();
  return useCallback(
    (path, space) =>
      linkedSpacePath(path, typeof space === "object" ? rowSpace(space, currentSpaceId) : space),
    [currentSpaceId],
  );
}

/**
 * `switchSpace` acts in a space: where the address names one, it moves to the same page in the new
 * space (`spaceSwitchTarget`); under « Tous les espaces » (and on a package sheet) it only names the
 * next write's target and the page stays; from the Organization frame it opens the Studio there.
 * `goToScope` is the space selector's: it changes the Work address, « Tous les espaces » included,
 * keeping an open conversation when the new scope holds it.
 */
export function useSpaceSwitcher() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const location = useLocation();
  const address = useAddress();
  const orgId = useCurrentOrgId();

  const goToScope = useCallback(
    (space: StudioSpace) => {
      const conversation = chatConversationOf(address);
      const touched =
        conversation !== null && orgId
          ? conversationSpacesOf(queryClient, orgId, conversation)
          : undefined;
      navigate(spaceSwitchTarget(location, space, touched));
    },
    [address, orgId, queryClient, navigate, location],
  );

  const switchSpace = useCallback(
    (spaceId: string) => {
      if (!isSpaceId(spaceId)) return;
      if (address.frame === "studio" && address.space !== ALL_SPACES) return goToScope(spaceId);
      // Under « Tous les espaces », the target of the action about to run: no read moves.
      if (address.frame === "studio" && orgId) return setActingSpace(orgId, spaceId);
      // A package sheet acts across spaces as « Tous les espaces » does.
      if (isSheetAddress(address) && orgId) return setActingSpace(orgId, spaceId);
      if (address.frame === "organization")
        navigate(studioPath({ org: address.org, space: spaceId }));
    },
    [address, orgId, goToScope, navigate],
  );

  return { switchSpace, goToScope };
}

/**
 * The Work frame's scope bookkeeping (render inside it): a Work address is remembered as the last
 * scope; under « Tous les espaces » an action's target is forgotten when the page changes.
 */
export function useWorkScope(): void {
  const address = useAddress();
  const { pathname } = useLocation();
  const orgId = useCurrentOrgId();
  const userId = useStore(authStore, (s) => s.user?.id);
  const named = address.frame === "studio" ? address.space : null;

  useEffect(() => {
    if (userId && orgId && named) rememberStudioScope(userId, orgId, named);
  }, [userId, orgId, named]);

  // Under « Tous les espaces » an action's target lasts until the page changes: the next write of
  // another page names its own (`actInSpace`) or is refused, never sent to the last one's.
  const allSpaces = named === ALL_SPACES;
  useEffect(() => {
    if (allSpaces && orgId) setActingSpace(orgId, null);
  }, [allSpaces, orgId, pathname]);
}
