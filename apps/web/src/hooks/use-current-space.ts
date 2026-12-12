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
import { studioScopeVerdict, workReturnAddress, type StudioScopeVerdict } from "../lib/space-lists";
import { conversationSpacesOf } from "../modules/chat/conversation-spaces";
import { authStore } from "../stores/auth-store";
import {
  lastSpaceOf,
  leaseActingSpace,
  rememberStudioScope,
  rememberWorkAddress,
  scopeMemoryStore,
  setActingSpace,
} from "../stores/scope-memory-store";
import { useAddress, useCurrentOrgId, useCurrentSpaceId, useStudioSpace } from "./use-scope";
import { useOwnPersonalSpaceId, useSpaces } from "./use-spaces";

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
 * write target of the action about to run, and answers the release that ends it
 * (`leaseActingSpace`); from the Organization frame it opens the Studio there.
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
    (spaceId: string): (() => void) | undefined => {
      if (!isSpaceId(spaceId)) return;
      if (address.frame === "studio" && address.space !== ALL_SPACES) {
        goToScope(spaceId);
        return;
      }
      // Under « Tous les espaces », the target of the action about to run: no read moves.
      if (address.frame === "studio" && orgId) return leaseActingSpace(orgId, spaceId);
      // A package sheet acts across spaces as « Tous les espaces » does.
      if (isSheetAddress(address) && orgId) return leaseActingSpace(orgId, spaceId);
      if (address.frame === "organization")
        navigate(studioPath({ org: address.org, space: spaceId }));
    },
    [address, orgId, goToScope, navigate],
  );

  return { switchSpace, goToScope };
}

/** The Studio address's space segment and the scope gate's verdict on it (`studioScopeVerdict`). */
export function useStudioScopeVerdict(): {
  space: StudioSpace | null;
  verdict: StudioScopeVerdict;
} {
  const space = useStudioSpace();
  const { data: spaces, isError } = useSpaces();
  return { space, verdict: studioScopeVerdict(space, spaces, isError) };
}

/**
 * The Work frame's scope bookkeeping (render inside it, above the scope gate): the scope and the
 * address the gate accepts are remembered (the last scope, the other frames' « Retour »), never
 * ones it refuses; under « Tous les espaces » an action's target is forgotten when the page changes.
 */
export function useWorkScope(): void {
  const { pathname, search, hash } = useLocation();
  const orgId = useCurrentOrgId();
  const userId = useStore(authStore, (s) => s.user?.id);
  const { space, verdict } = useStudioScopeVerdict();
  const accepted = verdict === "accepted" ? space : null;
  const returnAddress = workReturnAddress(verdict, `${pathname}${search}${hash}`);

  useEffect(() => {
    if (userId && orgId && accepted) rememberStudioScope(userId, orgId, accepted);
  }, [userId, orgId, accepted]);

  useEffect(() => {
    if (orgId && returnAddress) rememberWorkAddress(orgId, returnAddress);
  }, [orgId, returnAddress]);

  // Backstop of the action's own release (`actInSpace`): a target never outlives its page.
  const allSpaces = space === ALL_SPACES;
  useEffect(() => {
    if (allSpaces && orgId) setActingSpace(orgId, null);
  }, [allSpaces, orgId, pathname]);
}
